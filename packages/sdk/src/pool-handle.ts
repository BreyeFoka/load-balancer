import type { Backend, Pool } from '@balancer/core';
import { RetryBudget, SessionStore } from '@balancer/runtime';

import { NoBackendAvailableError, type BackendHandle, type PickOptions, type PickResult, type ReleaseOutcome } from './types.ts';

export interface RunOptions extends PickOptions {
  /** Per-attempt budget the caller's function should respect; not enforced here. */
  readonly timeoutMs?: number;
}

export interface FetchOptions extends PickOptions {
  readonly timeoutMs?: number;
}

/**
 * A handle to one configured pool: pick a backend yourself, or let `run`/
 * `fetch` retry across the pool per its configured retry policy.
 *
 * This is the embedding surface — everything here operates in-process, in the
 * caller's own event loop, with no listener and no socket bound. The same
 * `Pool` object (health, outlier detection, algorithms) that backs the
 * standalone proxy backs this.
 */
export class PoolHandle {
  readonly #pool: Pool;
  readonly #budget = new RetryBudget();
  readonly #now: () => number;
  #sessions: SessionStore | undefined;

  constructor(pool: Pool, now: () => number = Date.now) {
    this.#pool = pool;
    this.#now = now;
  }

  get name(): string {
    return this.#pool.name;
  }

  /** Live counts, health, and latency for every backend — for logging or a custom dashboard. */
  snapshot() {
    return this.#pool.snapshot();
  }

  /**
   * Pick one backend without doing anything else.
   *
   * The escape hatch for protocols `run()`/`fetch()` don't model — raw sockets,
   * a database driver, a gRPC channel. Call `.release()` exactly once when
   * you're done; a second call is a silent no-op rather than a throw, since a
   * balancer misuse shouldn't be the thing that crashes a request path.
   */
  pick(options: PickOptions = {}): PickResult {
    const now = options.now ?? this.#now();
    const preferBackendId = this.#resolveAffinity(options.affinityKey, now);

    const picked = this.#pool.pick({
      now,
      hashKey: options.affinityKey,
      preferBackendId,
      exclude: options.exclude,
    });

    if (!picked.ok) return { ok: false, reason: picked.reason };

    const backend = picked.backend;
    backend.acquire();
    const startedAt = now;
    let released = false;

    return {
      ok: true,
      backend: toHandle(backend),
      release: (outcome: ReleaseOutcome = { ok: true }) => {
        if (released) return;
        released = true;
        const latencyMs = outcome.latencyMs ?? this.#now() - startedAt;
        this.#pool.release(backend, { ok: outcome.ok, latencyMs, status: outcome.status });
        if (options.affinityKey && outcome.ok) {
          this.#sessionStore().set(options.affinityKey, backend.id, this.#now());
        }
      },
    };
  }

  /**
   * Run `fn` against a picked backend, retrying against a different one on
   * any thrown error, per the pool's retry policy.
   *
   * Protocol-agnostic, which is both the point and the limitation: unlike the
   * HTTP-aware `fetch()`, this can't distinguish "backend said no" from
   * "backend is fine but the query was bad" — every throw counts as a backend
   * failure toward outlier detection and toward `retry.maxAttempts`. Prefer
   * `fetch()` for HTTP, and reserve `run()` for other protocols where you
   * accept that trade-off.
   */
  async run<T>(fn: (backend: BackendHandle) => Promise<T> | T, options: RunOptions = {}): Promise<T> {
    const maxAttempts = this.#pool.config.retry.enabled ? this.#pool.config.retry.maxAttempts : 1;
    const exclude = new Set<string>(options.exclude);
    let lastError: unknown;

    this.#budget.begin();
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let retryTokenHeld = false;
        if (attempt > 1) {
          if (!this.#budget.tryBeginRetry(this.#pool.config.retry.budgetRatio)) break;
          retryTokenHeld = true;
        }

        const picked = this.pick({ ...options, exclude });
        if (!picked.ok) {
          if (retryTokenHeld) this.#budget.endRetry();
          // On a retry attempt, "no backend left to exclude to" is a
          // consequence of the previous attempt's real failure — that failure
          // is the useful thing to surface, not a generic "none available".
          if (lastError !== undefined) break;
          throw new NoBackendAvailableError(picked.reason);
        }

        try {
          const result = await fn(picked.backend);
          picked.release({ ok: true });
          if (retryTokenHeld) this.#budget.endRetry();
          return result;
        } catch (error) {
          picked.release({ ok: false });
          if (retryTokenHeld) this.#budget.endRetry();
          exclude.add(picked.backend.id);
          lastError = error;
        }
      }
    } finally {
      this.#budget.end();
    }

    throw lastError instanceof Error ? lastError : new NoBackendAvailableError('all attempts failed');
  }

  /**
   * A `fetch()`-compatible call to whichever backend the pool picks, with
   * retries that understand HTTP: a connect/network failure or a 5xx (per
   * `retry.on`) tries the next backend; anything else is returned as-is for
   * the caller to inspect, exactly like a normal `fetch()` response.
   */
  async fetch(path: string, init: RequestInit = {}, options: FetchOptions = {}): Promise<Response> {
    const retry = this.#pool.config.retry;
    const maxAttempts = retry.enabled ? retry.maxAttempts : 1;
    const exclude = new Set<string>(options.exclude);
    let lastError: unknown;
    // A retryable 5xx we chose to try past — held onto rather than discarded,
    // because if the *next* attempt has no backend left to try, this is what
    // a plain `fetch()` caller would expect back: a response, not a throw.
    let heldResponse: Response | undefined;

    this.#budget.begin();
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let retryTokenHeld = false;
        if (attempt > 1) {
          if (!this.#budget.tryBeginRetry(retry.budgetRatio)) break;
          retryTokenHeld = true;
        }

        const picked = this.pick({ ...options, exclude });
        if (!picked.ok) {
          if (retryTokenHeld) this.#budget.endRetry();
          if (heldResponse) return heldResponse;
          if (lastError !== undefined) break;
          throw new NoBackendAvailableError(picked.reason);
        }

        // Committing to a new attempt: any held 5xx from a prior one is now
        // definitely superseded, so free its body.
        if (heldResponse) {
          await heldResponse.body?.cancel().catch(() => {});
          heldResponse = undefined;
        }

        const url = buildUrl(picked.backend, path);
        const controller = new AbortController();
        const timeout = options.timeoutMs
          ? setTimeout(() => controller.abort(), options.timeoutMs)
          : undefined;
        timeout?.unref?.();

        try {
          const response = await globalThis.fetch(url, { ...init, signal: controller.signal });
          const retryableStatus = response.status >= 500 && retry.on.includes('5xx') && attempt < maxAttempts;

          if (!retryableStatus) {
            picked.release({ ok: response.status < 500, status: response.status });
            if (retryTokenHeld) this.#budget.endRetry();
            return response;
          }

          heldResponse = response;
          picked.release({ ok: false, status: response.status });
          if (retryTokenHeld) this.#budget.endRetry();
          exclude.add(picked.backend.id);
        } catch (error) {
          const kind = controller.signal.aborted ? 'timeout' : 'connect-failure';
          picked.release({ ok: false });
          if (retryTokenHeld) this.#budget.endRetry();
          exclude.add(picked.backend.id);
          lastError = error;
          if (!retry.on.includes(kind) || attempt >= maxAttempts) break;
        } finally {
          if (timeout) clearTimeout(timeout);
        }
      }
    } finally {
      this.#budget.end();
    }

    if (heldResponse) return heldResponse;
    throw lastError instanceof Error ? lastError : new NoBackendAvailableError('all attempts failed');
  }

  #resolveAffinity(affinityKey: string | undefined, now: number): string | undefined {
    if (!affinityKey || !this.#pool.config.session.enabled) return undefined;
    return this.#sessionStore().get(affinityKey, now);
  }

  #sessionStore(): SessionStore {
    this.#sessions ??= new SessionStore(this.#pool.config.session.ttlMs);
    return this.#sessions;
  }

  close(): void {
    this.#sessions?.close();
  }
}

function toHandle(backend: Backend): BackendHandle {
  return backend.spec;
}

function buildUrl(backend: BackendHandle, path: string): string {
  const protocol = backend.tls ? 'https' : 'http';
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${protocol}://${backend.host}:${backend.port}${suffix}`;
}
