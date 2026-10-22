import type { IncomingMessage, ServerResponse } from 'node:http';

import { RetryBudget, SessionStore, type Balancer } from '@balancer/runtime';

import { resolveKey, generateSessionKey } from './affinity.ts';
import { runAttempts } from './attempts.ts';
import { prepareBody } from './body.ts';
import { serializeCookie, stripHopByHop } from './headers.ts';
import { RouteTable, type RouteRequest } from './route.ts';

export interface PipelineOptions {
  readonly balancer: Balancer;
  readonly routeTable: RouteTable;
  readonly forwardedHeaders: boolean;
  readonly maxRetryBufferBytes?: number;
  readonly now?: () => number;
  readonly onRequestComplete?: (info: RequestCompleteInfo) => void;
}

export interface RequestCompleteInfo {
  readonly pool: string | undefined;
  readonly route: string | undefined;
  readonly status: number;
  readonly backendId: string | undefined;
  readonly durationMs: number;
  readonly attempts: number;
}

const DEFAULT_MAX_RETRY_BUFFER_BYTES = 64 * 1024;

/**
 * One HTTP listener's request pipeline: route -> pick -> forward -> retry ->
 * stream -> account.
 *
 * Deliberately independent of *how* it's bound to a socket (see `server.ts`),
 * so it can be exercised directly in tests without a real listener.
 */
export class RequestPipeline {
  readonly #balancer: Balancer;
  #routeTable: RouteTable;
  #forwardedHeaders: boolean;
  readonly #maxRetryBufferBytes: number;
  readonly #now: () => number;
  readonly #onRequestComplete: ((info: RequestCompleteInfo) => void) | undefined;

  readonly #sessionStores = new Map<string, SessionStore>();
  readonly #retryBudgets = new Map<string, RetryBudget>();

  constructor(options: PipelineOptions) {
    this.#balancer = options.balancer;
    this.#routeTable = options.routeTable;
    this.#forwardedHeaders = options.forwardedHeaders;
    this.#maxRetryBufferBytes = options.maxRetryBufferBytes ?? DEFAULT_MAX_RETRY_BUFFER_BYTES;
    this.#now = options.now ?? Date.now;
    this.#onRequestComplete = options.onRequestComplete;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = this.#now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://placeholder.invalid');
    const clientIp = req.socket.remoteAddress ?? undefined;

    const routeRequest: RouteRequest = {
      method,
      path: url.pathname,
      host: req.headers.host,
      headers: req.headers,
    };
    const matched = this.#routeTable.match(routeRequest);

    if (!matched) {
      this.#respondPlain(res, 404, 'no route matched');
      this.#report(startedAt, { pool: undefined, route: undefined, status: 404, backendId: undefined, attempts: 0 });
      return;
    }

    const pool = this.#balancer.getPool(matched.pool);
    if (!pool) {
      // The schema ties routes to declared pools, so this means the pool was
      // removed by a reload racing this request — rare, but must not crash.
      this.#respondPlain(res, 502, `pool "${matched.pool}" is not available`);
      this.#report(startedAt, { pool: matched.pool, route: matched.routeName, status: 502, backendId: undefined, attempts: 0 });
      return;
    }

    const budget = this.#retryBudgetFor(matched.pool);
    budget.begin();

    try {
      await this.#run(req, res, matched, pool, routeRequest, url, clientIp, budget, startedAt);
    } finally {
      budget.end();
    }
  }

  async #run(
    req: IncomingMessage,
    res: ServerResponse,
    matched: { pool: string; routeName: string | undefined; forwardPath: string; timeoutMs: number },
    pool: NonNullable<ReturnType<Balancer['getPool']>>,
    routeRequest: RouteRequest,
    url: URL,
    clientIp: string | undefined,
    budget: RetryBudget,
    startedAt: number,
  ): Promise<void> {
    const affinityRequest = { headers: req.headers, path: url.pathname, query: url.searchParams, clientIp };

    let preferBackendId: string | undefined;
    let sessionKeyValue: string | undefined;
    let issueCookie = false;
    const session = pool.config.session;

    if (session.enabled) {
      sessionKeyValue = resolveKey(session.key, affinityRequest);
      if (!sessionKeyValue && session.key.source === 'cookie') {
        sessionKeyValue = generateSessionKey();
        issueCookie = true;
      }
      if (sessionKeyValue) {
        const store = this.#sessionStoreFor(matched.pool, session.ttlMs);
        preferBackendId = store.get(sessionKeyValue, this.#now());
      }
    }

    let hashKey: string | undefined;
    if (pool.config.algorithm.type === 'consistent-hash') {
      hashKey = resolveKey(pool.config.algorithm.key, affinityRequest);
    }

    const bodyPlan = await prepareBody(req, this.#maxRetryBufferBytes);
    const effectiveRetry = bodyPlan.retryable
      ? pool.config.retry
      : { ...pool.config.retry, enabled: false, maxAttempts: 1 };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), matched.timeoutMs);
    timeout.unref?.();
    res.once('close', () => controller.abort());

    const forwardHeaders = this.#buildForwardHeaders(req, clientIp, url);

    const outcome = await runAttempts({
      pool,
      retry: effectiveRetry,
      budget,
      method: routeRequest.method,
      path: matched.forwardPath + url.search,
      headers: forwardHeaders,
      body: bodyPlan.body,
      timeoutMs: matched.timeoutMs,
      signal: controller.signal,
      clientIp,
      hashKey,
      preferBackendId,
      now: this.#now,
    });

    clearTimeout(timeout);

    if (!outcome.ok) {
      const status = statusForFailure(outcome.kind);
      this.#respondPlain(res, status, `upstream unavailable: ${outcome.message}`);
      this.#report(startedAt, {
        pool: matched.pool,
        route: matched.routeName,
        status,
        backendId: undefined,
        attempts: outcome.attempts,
      });
      return;
    }

    if (session.enabled && sessionKeyValue) {
      // Pin (or refresh, sliding-TTL) the mapping regardless of whether this
      // was a brand new key, a first-time header/query/path value, or a
      // cookie we've seen before — every path needs the mapping to exist.
      this.#sessionStoreFor(matched.pool, session.ttlMs).set(sessionKeyValue, outcome.backend.id, this.#now());
      if (issueCookie && session.setCookie && session.key.source === 'cookie') {
        res.setHeader(
          'set-cookie',
          serializeCookie(session.key.name, sessionKeyValue, { maxAgeMs: session.ttlMs }),
        );
      }
    }

    await this.#stream(res, outcome, pool, startedAt, matched);
  }

  #stream(
    res: ServerResponse,
    outcome: Extract<Awaited<ReturnType<typeof runAttempts>>, { ok: true }>,
    pool: NonNullable<ReturnType<Balancer['getPool']>>,
    startedAt: number,
    matched: { pool: string; routeName: string | undefined },
  ): Promise<void> {
    return new Promise((resolve) => {
      const { backend, response } = outcome;
      const status = response.statusCode ?? 502;

      res.writeHead(status, stripHopByHop(response.headers));

      let streamOk = true;
      response.once('error', () => {
        streamOk = false;
      });
      res.once('error', () => {
        streamOk = false;
      });

      response.pipe(res);

      res.once('close', () => {
        const latencyMs = this.#now() - startedAt;
        pool.release(backend, { ok: streamOk && status < 500, latencyMs, status });
        this.#report(startedAt, {
          pool: matched.pool,
          route: matched.routeName,
          status,
          backendId: backend.id,
          attempts: outcome.attempt,
        });
        resolve();
      });
    });
  }

  /** Forwarded headers plus hop-by-hop stripping. Host is preserved, not rewritten. */
  #buildForwardHeaders(
    req: IncomingMessage,
    clientIp: string | undefined,
    url: URL,
  ): Record<string, string | string[]> {
    const headers = stripHopByHop(req.headers);

    if (this.#forwardedHeaders) {
      const existing = req.headers['x-forwarded-for'];
      const chain = Array.isArray(existing) ? existing.join(', ') : existing;
      headers['x-forwarded-for'] = clientIp ? (chain ? `${chain}, ${clientIp}` : clientIp) : chain ?? '';
      if (!headers['x-forwarded-for']) delete headers['x-forwarded-for'];

      headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] ?? url.protocol.replace(':', '');
      if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
    }

    return headers;
  }

  #respondPlain(res: ServerResponse, status: number, message: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(message);
  }

  #report(startedAt: number, info: Omit<RequestCompleteInfo, 'durationMs'>): void {
    this.#onRequestComplete?.({ ...info, durationMs: this.#now() - startedAt });
  }

  #sessionStoreFor(pool: string, ttlMs: number): SessionStore {
    let store = this.#sessionStores.get(pool);
    if (!store) {
      store = new SessionStore(ttlMs);
      this.#sessionStores.set(pool, store);
    }
    return store;
  }

  #retryBudgetFor(pool: string): RetryBudget {
    let budget = this.#retryBudgets.get(pool);
    if (!budget) {
      budget = new RetryBudget();
      this.#retryBudgets.set(pool, budget);
    }
    return budget;
  }

  /** Swap in a new route table (and forwarded-headers setting) from a hot reload. */
  updateRoutes(routeTable: RouteTable, forwardedHeaders: boolean): void {
    this.#routeTable = routeTable;
    this.#forwardedHeaders = forwardedHeaders;
  }

  close(): void {
    for (const store of this.#sessionStores.values()) store.close();
    this.#sessionStores.clear();
  }
}

function statusForFailure(kind: string): number {
  switch (kind) {
    case 'timeout':
      return 504;
    case 'no-backend':
      return 503;
    default:
      return 502;
  }
}
