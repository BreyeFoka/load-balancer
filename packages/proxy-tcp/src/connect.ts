import { connect, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from 'node:tls';

import type { BackendSpec } from '@balancer/core';
import { classifyNetworkError, type NetworkFailureKind } from '@balancer/runtime';

export type ConnectResult =
  | { readonly ok: true; readonly socket: Socket | TLSSocket; readonly latencyMs: number }
  | { readonly ok: false; readonly kind: NetworkFailureKind; readonly message: string; readonly latencyMs: number };

export interface ConnectAttemptOptions {
  readonly backend: BackendSpec;
  readonly timeoutMs: number;
}

/**
 * Open a connection to one backend and resolve as soon as the handshake
 * completes — before any bytes are exchanged.
 *
 * That boundary is what makes connect-failure retries safe for TCP: nothing
 * has been sent to or received from this backend yet, so abandoning the
 * attempt and dialing the next one loses nothing. Once the caller starts
 * piping data, this function is out of the picture — there is no "retry
 * mid-stream" for a raw TCP passthrough, because we cannot know what the
 * client and backend already told each other at the application layer.
 */
export function connectAttempt(options: ConnectAttemptOptions): Promise<ConnectResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;

    const finish = (result: ConnectResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    // allowHalfOpen mirrors the listener side: the client's half-close is
    // piped straight to this socket, and without it here too, a backend that
    // is still writing when the client finishes sending gets its reply path
    // torn down before it can flush.
    // allowHalfOpen is accepted at runtime by both `net.connect` and
    // `tls.connect` (the latter forwards unrecognised options to the
    // underlying net.Socket) but this Node version's tls.ConnectionOptions
    // type doesn't declare it — hence the cast rather than a type error.
    const socket: Socket | TLSSocket = options.backend.tls
      ? connectTls({
          host: options.backend.host,
          port: options.backend.port,
          timeout: options.timeoutMs,
          allowHalfOpen: true,
          rejectUnauthorized: false,
        } as ConnectionOptions)
      : connect({
          host: options.backend.host,
          port: options.backend.port,
          timeout: options.timeoutMs,
          allowHalfOpen: true,
        });

    socket.once('connect', () => {
      socket.removeAllListeners('timeout');
      socket.removeAllListeners('error');
      finish({ ok: true, socket, latencyMs: performance.now() - startedAt });
    });

    socket.once('timeout', () => {
      socket.destroy();
      finish({
        ok: false,
        kind: 'timeout',
        message: `connect timed out after ${options.timeoutMs}ms`,
        latencyMs: performance.now() - startedAt,
      });
    });

    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        kind: classifyNetworkError(error),
        message: error.message,
        latencyMs: performance.now() - startedAt,
      });
    });
  });
}
