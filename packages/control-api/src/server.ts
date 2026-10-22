import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { BalancerConfig } from '@balancer/core';
import {
  ConfigError,
  formatFromPath,
  parseConfigText,
  serializeConfig,
  writeConfigFile,
  type ConfigFormat,
} from '@balancer/config';
import type { Balancer } from '@balancer/runtime';

import { EventLog } from './event-log.ts';
import { serveStatic } from './static.ts';

export interface ControlApiOptions {
  readonly balancer: Balancer;
  /** File the config was loaded from; PUT /api/config validates, writes here, and applies. */
  readonly configPath: string;
  /** Directory of static UI assets (must contain index.html), or omit to serve API only. */
  readonly staticDir?: string;
  /** Bearer token required on every `/api/*` route except `/api/health`. Omit to leave open. */
  readonly token?: string;
  readonly eventLog?: EventLog;
  readonly now?: () => number;
}

/**
 * The HTTP surface the UI (and any other client) talks to: read/validate/write
 * the config file, apply it to the running `Balancer`, and read a live
 * snapshot. Bound to the listener the config calls `admin`.
 */
export class ControlApi {
  readonly #balancer: Balancer;
  readonly #configPath: string;
  readonly #staticDir: string | undefined;
  readonly #token: string | undefined;
  readonly #eventLog: EventLog;
  readonly #now: () => number;
  readonly #server: Server;

  constructor(options: ControlApiOptions) {
    this.#balancer = options.balancer;
    this.#configPath = options.configPath;
    this.#staticDir = options.staticDir;
    this.#token = options.token;
    this.#eventLog = options.eventLog ?? new EventLog();
    this.#now = options.now ?? Date.now;

    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
    });
  }

  get eventLog(): EventLog {
    return this.#eventLog;
  }

  listen(port: number, address: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, address, () => {
        this.#server.removeListener('error', reject);
        resolve();
      });
    });
  }

  address(): { address: string; port: number } | null {
    const address = this.#server.address();
    if (address === null || typeof address === 'string') return null;
    return { address: address.address, port: address.port };
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://placeholder.invalid');
    const method = req.method ?? 'GET';

    if (!url.pathname.startsWith('/api/')) {
      if (!this.#staticDir) {
        json(res, 404, { error: 'not found' });
        return;
      }
      await serveStatic(this.#staticDir, url.pathname === '/' ? '/index.html' : url.pathname, res);
      return;
    }

    if (url.pathname === '/api/health') {
      json(res, 200, { ok: true });
      return;
    }

    if (!this.#authorized(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    if (url.pathname === '/api/config' && method === 'GET') {
      this.#getConfig(res);
      return;
    }
    if (url.pathname === '/api/config' && method === 'PUT') {
      await this.#putConfig(req, res, { apply: true });
      return;
    }
    if (url.pathname === '/api/config/validate' && method === 'POST') {
      await this.#putConfig(req, res, { apply: false });
      return;
    }
    if (url.pathname === '/api/snapshot' && method === 'GET') {
      json(res, 200, this.#balancer.snapshot());
      return;
    }
    if (url.pathname === '/api/events' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? '50');
      json(res, 200, { events: this.#eventLog.recent(Number.isFinite(limit) ? limit : 50) });
      return;
    }

    const drain = matchDrainRoute(url.pathname);
    if (drain && method === 'POST') {
      this.#drain(res, drain.pool, drain.backendId);
      return;
    }
    if (drain && method === 'DELETE') {
      this.#undrain(res, drain.pool, drain.backendId);
      return;
    }

    json(res, 404, { error: 'not found' });
  }

  #authorized(req: IncomingMessage): boolean {
    if (!this.#token) return true;
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return false;

    const provided = Buffer.from(header.slice('Bearer '.length));
    const expected = Buffer.from(this.#token);
    // Equal-length check first: timingSafeEqual throws on mismatched lengths,
    // and a length-dependent throw would itself leak timing information.
    if (provided.length !== expected.length) return false;
    return timingSafeEqual(provided, expected);
  }

  #getConfig(res: ServerResponse): void {
    const format = formatFromPath(this.#configPath);
    const config = this.#balancer.config;
    json(res, 200, { path: this.#configPath, format, raw: serializeConfig(config, format), config });
  }

  async #putConfig(
    req: IncomingMessage,
    res: ServerResponse,
    options: { apply: boolean },
  ): Promise<void> {
    let body: { raw?: unknown; format?: unknown };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      json(res, 400, { error: 'invalid JSON body' });
      return;
    }

    if (typeof body.raw !== 'string') {
      json(res, 400, { error: 'expected { raw: string }' });
      return;
    }
    const format: ConfigFormat =
      body.format === 'json' || body.format === 'yaml' ? body.format : formatFromPath(this.#configPath);

    let config: BalancerConfig;
    try {
      config = parseConfigText(body.raw, format, this.#configPath);
    } catch (error) {
      if (error instanceof ConfigError) {
        json(res, 400, { error: error.message, issues: error.issues });
        return;
      }
      throw error;
    }

    if (!options.apply) {
      json(res, 200, { valid: true, config });
      return;
    }

    await writeConfigFile(this.#configPath, config);
    const diff = this.#balancer.apply(config);
    this.#eventLog.push('config-applied', { pools: diff.poolsAdded.length + diff.poolsChanged.length + diff.poolsRemoved.length }, this.#now());
    json(res, 200, { config });
  }

  #drain(res: ServerResponse, poolName: string, backendId: string): void {
    const pool = this.#balancer.getPool(poolName);
    const backend = pool?.find(backendId);
    if (!pool || !backend) {
      json(res, 404, { error: 'no such pool/backend' });
      return;
    }
    backend.setHealth('draining');
    this.#eventLog.push('backend-drained', { pool: poolName, backendId }, this.#now());
    json(res, 200, { ok: true });
  }

  #undrain(res: ServerResponse, poolName: string, backendId: string): void {
    const pool = this.#balancer.getPool(poolName);
    const backend = pool?.find(backendId);
    if (!pool || !backend) {
      json(res, 404, { error: 'no such pool/backend' });
      return;
    }
    // Back to 'unknown' rather than 'healthy': let the active health checker
    // (or optimistic-start) re-establish health rather than lying about it.
    backend.setHealth('unknown');
    this.#eventLog.push('backend-undrained', { pool: poolName, backendId }, this.#now());
    json(res, 200, { ok: true });
  }
}

function matchDrainRoute(pathname: string): { pool: string; backendId: string } | null {
  const match = /^\/api\/pools\/([^/]+)\/backends\/([^/]+)\/drain$/.exec(pathname);
  if (!match) return null;
  const pool = match[1];
  const backendId = match[2];
  if (!pool || !backendId) return null;
  return { pool: decodeURIComponent(pool), backendId: decodeURIComponent(backendId) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
  });
}
