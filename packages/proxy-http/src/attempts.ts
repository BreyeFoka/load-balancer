import type { IncomingMessage } from 'node:http';

import type { Backend, BackendSpec, Pool, RetryPolicyConfig } from '@balancer/core';
import type { RetryBudget } from '@balancer/runtime';

import { forwardAttempt, type AttemptFailureKind } from './forward.ts';

export interface RunAttemptsOptions {
  readonly pool: Pool;
  readonly retry: RetryPolicyConfig;
  readonly budget: RetryBudget;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[]>;
  readonly body: Buffer | NodeJS.ReadableStream | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly clientIp: string | undefined;
  readonly hashKey: string | undefined;
  readonly preferBackendId: string | undefined;
  readonly now: () => number;
}

export type AttemptsOutcome =
  | {
      readonly ok: true;
      readonly backend: Backend;
      readonly response: IncomingMessage;
      readonly attempt: number;
    }
  | {
      readonly ok: false;
      /** Undefined only when no backend was ever eligible (e.g. empty pool). */
      readonly kind: AttemptFailureKind | 'no-backend';
      readonly message: string;
      readonly attempts: number;
    };

type RetryableKind = 'connect-failure' | 'timeout' | 'reset';
const RETRYABLE_KINDS: ReadonlySet<AttemptFailureKind> = new Set<RetryableKind>([
  'connect-failure',
  'timeout',
  'reset',
]);

function isRetryableKind(kind: AttemptFailureKind): kind is RetryableKind {
  return RETRYABLE_KINDS.has(kind);
}

/**
 * Try backends in sequence per the pool's retry policy, committing to the
 * first response that isn't itself a retry candidate.
 *
 * Every backend picked here is `acquire()`d. Attempts that end in a failure or
 * a discarded 5xx are `release()`d immediately, inside this function — the one
 * exception is the attempt this function commits to, whose response body is
 * still unread when it returns; the caller owns that release once streaming
 * finishes, because only then is the true outcome (and latency) known.
 */
export async function runAttempts(options: RunAttemptsOptions): Promise<AttemptsOutcome> {
  const maxAttempts = options.retry.enabled ? options.retry.maxAttempts : 1;
  const exclude = new Set<string>();
  let lastFailureKind: AttemptFailureKind | 'no-backend' = 'no-backend';
  let lastFailureMessage = 'no eligible backend';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryTokenHeld = false;
    if (attempt > 1) {
      if (!options.budget.tryBeginRetry(options.retry.budgetRatio)) {
        lastFailureMessage = 'retry budget exhausted';
        break;
      }
      retryTokenHeld = true;
    }

    const pick = options.pool.pick({
      now: options.now(),
      clientIp: options.clientIp,
      hashKey: options.hashKey,
      // Session affinity only applies to the first attempt; a backend that
      // just failed a retried request must not be re-selected via stickiness.
      preferBackendId: attempt === 1 ? options.preferBackendId : undefined,
      exclude,
    });

    if (!pick.ok) {
      if (retryTokenHeld) options.budget.endRetry();
      lastFailureKind = 'no-backend';
      lastFailureMessage = `no backend available (${pick.reason})`;
      break;
    }

    const backend = pick.backend;
    backend.acquire();

    const result = await forwardAttempt({
      backend: toSpec(backend),
      method: options.method,
      path: options.path,
      headers: options.headers,
      body: options.body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });

    if (result.ok) {
      const status = result.response.statusCode ?? 0;
      const shouldRetryStatus =
        status >= 500 && options.retry.on.includes('5xx') && attempt < maxAttempts;

      if (!shouldRetryStatus) {
        if (retryTokenHeld) options.budget.endRetry();
        return { ok: true, backend, response: result.response, attempt };
      }

      // Discard: nothing was written to the client, so it's safe to try again.
      result.response.resume();
      result.response.destroy();
      options.pool.release(backend, { ok: false, latencyMs: result.latencyMs, status });
      if (retryTokenHeld) options.budget.endRetry();
      exclude.add(backend.id);
      lastFailureKind = 'other';
      lastFailureMessage = `backend returned ${status}`;
      continue;
    }

    options.pool.release(backend, { ok: false, latencyMs: result.latencyMs });
    if (retryTokenHeld) options.budget.endRetry();
    exclude.add(backend.id);
    lastFailureKind = result.kind;
    lastFailureMessage = result.message;

    if (!isRetryableKind(result.kind) || !options.retry.on.includes(result.kind)) break;
  }

  return { ok: false, kind: lastFailureKind, message: lastFailureMessage, attempts: exclude.size };
}

function toSpec(backend: Backend): BackendSpec {
  return backend.spec;
}
