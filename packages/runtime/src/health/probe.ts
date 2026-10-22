import { connect } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** Outcome of a single health probe. */
export interface ProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  /** Short reason, present when `ok` is false. Surfaced in the UI and logs. */
  readonly detail?: string;
}

export interface TcpProbeOptions {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
}

/**
 * Probe by opening a TCP connection and immediately closing it.
 *
 * `destroy()` rather than `end()`: a graceful FIN makes some servers log a
 * spurious connection error, and we have already learned everything we need the
 * moment the handshake completes.
 */
export function tcpProbe(options: TcpProbeOptions): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;

    const finish = (ok: boolean, detail?: string): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const latencyMs = performance.now() - startedAt;
      resolve(detail === undefined ? { ok, latencyMs } : { ok, latencyMs, detail });
    };

    const socket = connect({ host: options.host, port: options.port });
    socket.setTimeout(options.timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, `connect timed out after ${options.timeoutMs}ms`));
    socket.once('error', (error) => finish(false, error.message));
  });
}

export interface HttpProbeOptions {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly method: 'GET' | 'HEAD';
  readonly expectStatus: readonly number[];
  readonly timeoutMs: number;
  readonly tls: boolean;
  /** Value for the `Host` header, when the backend is name-based. */
  readonly hostHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * Probe with an HTTP request, requiring one of the expected status codes.
 *
 * A backend that accepts connections but returns 503 is unhealthy; only an
 * application-level check can tell the difference, which is why HTTP pools
 * should prefer this over {@link tcpProbe}.
 */
export function httpProbe(options: HttpProbeOptions): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;

    const finish = (ok: boolean, detail?: string): void => {
      if (settled) return;
      settled = true;
      const latencyMs = performance.now() - startedAt;
      resolve(detail === undefined ? { ok, latencyMs } : { ok, latencyMs, detail });
    };

    const send = options.tls ? httpsRequest : httpRequest;
    const headers: Record<string, string> = { ...options.headers };
    if (options.hostHeader) headers['host'] = options.hostHeader;

    const request = send({
      host: options.host,
      port: options.port,
      path: options.path,
      method: options.method,
      headers,
      timeout: options.timeoutMs,
      // Health checks must not be queued behind proxied traffic on a pooled
      // socket, or a saturated backend looks unhealthy purely from queueing.
      agent: false,
      // A self-signed cert on an internal backend is normal; we are checking
      // liveness, not authenticating the peer.
      rejectUnauthorized: false,
    });

    request.once('response', (response) => {
      const status = response.statusCode ?? 0;
      // Drain so the socket can be freed rather than left half-read.
      response.resume();
      const ok = options.expectStatus.includes(status);
      finish(ok, ok ? undefined : `unexpected status ${status}`);
      request.destroy();
    });

    request.once('timeout', () => {
      finish(false, `timed out after ${options.timeoutMs}ms`);
      request.destroy();
    });

    request.once('error', (error) => finish(false, error.message));
    request.end();
  });
}
