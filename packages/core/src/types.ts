/**
 * Protocol-agnostic contracts shared by the L4 and L7 data planes and the SDK.
 *
 * Nothing in this file may import from `node:*`. The core package is pure so the
 * same algorithms can run in-process inside a user's app (SDK), inside the
 * standalone proxy, and — later — be mirrored by a native engine.
 */

/** Lifecycle state of a single backend, as decided by health checks and outlier detection. */
export type HealthState =
  /** Passing checks; eligible for traffic. */
  | 'healthy'
  /** Failing checks or ejected by outlier detection; not eligible. */
  | 'unhealthy'
  /** Administratively removed; finishes in-flight work but takes no new traffic. */
  | 'draining'
  /** No check has completed yet. Eligible only if the pool allows optimistic start. */
  | 'unknown';

/** How a request finished, fed back into latency and failure tracking. */
export interface RequestOutcome {
  /** False marks the attempt as a failure for outlier detection. */
  readonly ok: boolean;
  /** Wall time from dispatch to completion (or to first byte, for streaming L7). */
  readonly latencyMs: number;
  /** Optional protocol status (HTTP code, or a socket error label for L4). */
  readonly status?: number | undefined;
}

/**
 * Everything an algorithm is allowed to know about a request.
 *
 * The data planes normalise their protocol-specific details into this shape:
 * L7 resolves `hashKey` from a header/cookie/path per config, L4 falls back to
 * the client IP. Algorithms never see a socket or an HTTP message.
 */
export interface PickContext {
  /** Monotonic-ish timestamp in ms. Injected so tests and replay are deterministic. */
  readonly now: number;
  /** Remote peer address, when known. */
  readonly clientIp?: string | undefined;
  /** Pre-resolved affinity key for hashing algorithms. */
  readonly hashKey?: string | undefined;
  /** Backend id requested by an existing sticky session, honoured if still eligible. */
  readonly preferBackendId?: string | undefined;
  /** Backend ids already tried for this request, excluded from retry attempts. */
  readonly exclude?: ReadonlySet<string> | undefined;
}

/** A selection strategy over a candidate set. Implementations may hold mutable state. */
export interface Algorithm<TBackend extends AlgorithmBackendView = AlgorithmBackendView> {
  readonly name: string;
  /**
   * Choose one backend, or null when no candidate is acceptable.
   * `candidates` is already filtered to eligible backends by the pool.
   */
  pick(candidates: readonly TBackend[], ctx: PickContext): TBackend | null;
  /** Drop cached per-backend state. Called when the pool's membership changes. */
  reset?(): void;
}

/** The slice of a backend that algorithms are permitted to read. */
export interface AlgorithmBackendView {
  readonly id: string;
  readonly weight: number;
  /** Requests currently dispatched and not yet released. */
  readonly inFlight: number;
  /** Latency estimate in ms as of the last sample, or null before the first one. */
  readonly latencyEstimateMs: number | null;
  /**
   * Latency estimate decayed forward to `now`.
   *
   * Latency-aware algorithms must use this rather than the raw field: a backend
   * that stops receiving traffic because it looked slow would otherwise keep
   * that estimate forever and never recover.
   */
  decayedLatencyMs(now: number): number | null;
}

/** Immutable identity of a backend, derived from config. */
export interface BackendSpec {
  readonly id: string;
  readonly host: string;
  readonly port: number;
  /** Relative share of traffic. Must be > 0. */
  readonly weight: number;
  /** Connect to this backend over TLS (L7 only). */
  readonly tls: boolean;
  /** Arbitrary key/values for routing predicates and observability. */
  readonly metadata: Readonly<Record<string, string>>;
}
