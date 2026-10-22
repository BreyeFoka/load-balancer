import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';

import type { Backend, Pool, RetryPolicyConfig } from '@balancer/core';
import type { NetworkFailureKind, RetryBudget } from '@balancer/runtime';

import { connectAttempt } from './connect.ts';
import { proxyProtocolV1Header } from './proxy-protocol.ts';

export interface HandleConnectionOptions {
  readonly pool: Pool;
  readonly retry: RetryPolicyConfig;
  readonly budget: RetryBudget;
  readonly connectTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly proxyProtocol: boolean;
  readonly now: () => number;
  readonly onClose?: (info: ConnectionCloseInfo) => void;
}

export interface ConnectionCloseInfo {
  readonly pool: string;
  readonly backendId: string | undefined;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly bytesToBackend: number;
  readonly bytesToClient: number;
}

type RetryableKind = 'connect-failure' | 'timeout' | 'reset';
const RETRYABLE_KINDS: ReadonlySet<NetworkFailureKind> = new Set<RetryableKind>([
  'connect-failure',
  'timeout',
  'reset',
]);

function isRetryableKind(kind: NetworkFailureKind): kind is RetryableKind {
  return RETRYABLE_KINDS.has(kind);
}

/**
 * Route, connect, and pipe one client TCP connection end to end.
 *
 * Mirrors the L7 pipeline's shape — retry loop before commit, then a
 * one-way-door streaming phase — but there is no response to inspect: once a
 * backend connection is established, this function has committed to it. There
 * is no such thing as "retry mid-stream" for an opaque byte pipe.
 */
export async function handleConnection(
  client: Socket,
  options: HandleConnectionOptions,
): Promise<void> {
  const startedAt = options.now();
  const clientIp = client.remoteAddress;
  options.budget.begin();

  try {
    const outcome = await connectWithRetry(client, options, clientIp);

    if (!outcome.ok) {
      client.destroy();
      options.onClose?.({
        pool: options.pool.name,
        backendId: undefined,
        ok: false,
        durationMs: options.now() - startedAt,
        bytesToBackend: 0,
        bytesToClient: 0,
      });
      return;
    }

    await pipeConnection(client, outcome.socket, outcome.backend, options, startedAt);
  } finally {
    options.budget.end();
  }
}

type ConnectOutcome =
  | { readonly ok: true; readonly socket: Socket | TLSSocket; readonly backend: Backend }
  | { readonly ok: false };

async function connectWithRetry(
  client: Socket,
  options: HandleConnectionOptions,
  clientIp: string | undefined,
): Promise<ConnectOutcome> {
  const maxAttempts = options.retry.enabled ? options.retry.maxAttempts : 1;
  const exclude = new Set<string>();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryTokenHeld = false;
    if (attempt > 1) {
      if (!options.budget.tryBeginRetry(options.retry.budgetRatio)) break;
      retryTokenHeld = true;
    }

    const pick = options.pool.pick({ now: options.now(), clientIp, hashKey: clientIp, exclude });
    if (!pick.ok) {
      if (retryTokenHeld) options.budget.endRetry();
      break;
    }

    const backend = pick.backend;
    backend.acquire();

    const result = await connectAttempt({ backend: backend.spec, timeoutMs: options.connectTimeoutMs });

    if (result.ok) {
      if (retryTokenHeld) options.budget.endRetry();

      if (options.proxyProtocol) {
        const local = client.localAddress;
        const localPort = client.localPort;
        if (clientIp !== undefined && client.remotePort !== undefined && local && localPort) {
          result.socket.write(
            proxyProtocolV1Header({
              srcAddress: clientIp,
              srcPort: client.remotePort,
              dstAddress: local,
              dstPort: localPort,
            }),
          );
        }
      }

      return { ok: true, socket: result.socket, backend };
    }

    options.pool.release(backend, { ok: false, latencyMs: result.latencyMs });
    if (retryTokenHeld) options.budget.endRetry();
    exclude.add(backend.id);

    if (!isRetryableKind(result.kind) || !options.retry.on.includes(result.kind)) break;
  }

  return { ok: false };
}

/**
 * Bidirectionally pipe bytes between client and backend until either side
 * closes, then release the backend exactly once with the connection's outcome.
 *
 * The latency reported to the pool is the *connect* handshake time, not the
 * session duration — a long-lived connection (a pooled DB session, a
 * websocket) isn't "slow" just because it stayed open, and conflating the two
 * would make latency-aware algorithms actively avoid backends serving the
 * longest-lived, often most successful, connections.
 */
function pipeConnection(
  client: Socket,
  backendSocket: Socket | TLSSocket,
  backend: Backend,
  options: HandleConnectionOptions,
  startedAt: number,
): Promise<void> {
  return new Promise((resolve) => {
    const connectLatencyMs = options.now() - startedAt;
    let bytesToBackend = 0;
    let bytesToClient = 0;
    let hadError = false;
    let settled = false;

    let idleHandle: NodeJS.Timeout | undefined;
    const resetIdle = (): void => {
      if (options.idleTimeoutMs <= 0) return;
      if (idleHandle) clearTimeout(idleHandle);
      idleHandle = setTimeout(() => {
        hadError = true;
        client.destroy();
        backendSocket.destroy();
      }, options.idleTimeoutMs);
      idleHandle.unref?.();
    };
    resetIdle();

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (idleHandle) clearTimeout(idleHandle);

      const durationMs = options.now() - startedAt;
      options.pool.release(backend, { ok: !hadError, latencyMs: connectLatencyMs });
      options.onClose?.({
        pool: options.pool.name,
        backendId: backend.id,
        ok: !hadError,
        durationMs,
        bytesToBackend,
        bytesToClient,
      });
      resolve();
    };

    client.on('data', (chunk: Buffer) => {
      bytesToBackend += chunk.length;
      resetIdle();
    });
    backendSocket.on('data', (chunk: Buffer) => {
      bytesToClient += chunk.length;
      resetIdle();
    });

    client.pipe(backendSocket);
    backendSocket.pipe(client);

    client.once('error', () => {
      hadError = true;
    });
    backendSocket.once('error', () => {
      hadError = true;
    });

    // Either side ending is the end of the whole connection; destroy the
    // other so we don't leak a half-open socket waiting forever.
    client.once('close', () => {
      backendSocket.destroy();
      finish();
    });
    backendSocket.once('close', () => {
      client.destroy();
      finish();
    });
  });
}
