import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

import type { BackendSpec } from '@balancer/core';
import { classifyNetworkError, type NetworkFailureKind } from '@balancer/runtime';

/** Why a forwarding attempt failed, mapped from the retry policy's vocabulary. */
export type AttemptFailureKind = NetworkFailureKind;

export type AttemptResult =
  | { readonly ok: true; readonly response: IncomingMessage; readonly latencyMs: number }
  | {
      readonly ok: false;
      readonly kind: AttemptFailureKind;
      readonly message: string;
      readonly latencyMs: number;
    };

export interface ForwardAttemptOptions {
  readonly backend: BackendSpec;
  readonly method: string;
  /** Path plus query string, already rewritten by routing. */
  readonly path: string;
  readonly headers: Record<string, string | string[]>;
  /** Buffered body for retryable requests, or a live stream when not buffered. */
  readonly body: Buffer | NodeJS.ReadableStream | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * Perform one forwarding attempt and resolve as soon as response *headers*
 * arrive — deliberately before the body is read.
 *
 * The caller (the retry pipeline) needs to decide whether to retry before any
 * byte reaches the client, and that decision depends on the backend's status
 * code. Resolving here, with the body still unread on `response`, is what
 * keeps that decision reversible: the caller can either stream `response` to
 * the client or discard it and try the next backend.
 */
export function forwardAttempt(options: ForwardAttemptOptions): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;

    const finish = (result: AttemptResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const send = options.backend.tls ? httpsRequest : httpRequest;
    const request = send({
      host: options.backend.host,
      port: options.backend.port,
      method: options.method,
      path: options.path,
      headers: options.headers,
      timeout: options.timeoutMs,
      signal: options.signal,
      // Each attempt is a fresh connection. Pooling belongs to a later
      // performance pass; correctness of retries and health accounting come
      // first, and a shared agent would complicate both.
      agent: false,
      rejectUnauthorized: false,
    });

    request.once('response', (response) => {
      finish({ ok: true, response, latencyMs: performance.now() - startedAt });
    });

    request.once('timeout', () => {
      request.destroy();
      finish({
        ok: false,
        kind: 'timeout',
        message: `no response within ${options.timeoutMs}ms`,
        latencyMs: performance.now() - startedAt,
      });
    });

    request.once('error', (error) => {
      finish({
        ok: false,
        kind: classifyNetworkError(error),
        message: error.message,
        latencyMs: performance.now() - startedAt,
      });
    });

    if (options.body === null) {
      request.end();
    } else if (Buffer.isBuffer(options.body)) {
      request.end(options.body);
    } else {
      options.body.pipe(request);
    }
  });
}
