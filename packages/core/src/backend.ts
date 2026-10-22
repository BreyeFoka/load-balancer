import type {
  AlgorithmBackendView,
  BackendSpec,
  HealthState,
  RequestOutcome,
} from './types.ts';

/** Tuning for the decayed latency estimate used by peak-EWMA and P2C. */
export interface LatencyTrackingOptions {
  /**
   * Decay constant in ms. A sample's influence falls to ~37% after this long.
   * Short values react fast but chase noise; 10s is a reasonable default for
   * request rates above a few per second.
   */
  readonly halfLifeMs: number;
}

const DEFAULT_LATENCY_TRACKING: LatencyTrackingOptions = { halfLifeMs: 10_000 };

/**
 * Mutable runtime state for one backend.
 *
 * Owned by a Pool; algorithms only see it through {@link AlgorithmBackendView}.
 * Deliberately a class with plain fields — this is the hottest object in the
 * system and it is read once per pick, per backend.
 */
export class Backend implements AlgorithmBackendView {
  #spec: BackendSpec;

  #health: HealthState = 'unknown';
  #inFlight = 0;
  #ewmaMs: number | null = null;
  #ewmaUpdatedAt = 0;
  readonly #latency: LatencyTrackingOptions;

  /** Consecutive failed attempts, reset by any success. Drives outlier ejection. */
  consecutiveFailures = 0;
  /** Consecutive successful attempts, reset by any failure. Drives un-ejection. */
  consecutiveSuccesses = 0;
  /** Epoch ms when an outlier ejection expires and the backend may be probed again. */
  ejectedUntil = 0;
  /** How many times this backend has been ejected; used for exponential backoff. */
  ejectionCount = 0;

  totalRequests = 0;
  totalFailures = 0;

  constructor(spec: BackendSpec, latency: LatencyTrackingOptions = DEFAULT_LATENCY_TRACKING) {
    this.#spec = spec;
    this.#latency = latency;
  }

  get spec(): BackendSpec {
    return this.#spec;
  }

  get id(): string {
    return this.#spec.id;
  }

  get weight(): number {
    return this.#spec.weight;
  }

  /**
   * Adopt a new spec while keeping all runtime state.
   *
   * Used on config reload so that changing a backend's weight or metadata does
   * not discard its health, latency estimate, or ejection timer. Identity and
   * address must be unchanged — a backend that moved is a different backend.
   */
  updateSpec(next: BackendSpec): void {
    if (next.id !== this.#spec.id) {
      throw new Error(`cannot re-spec backend ${this.#spec.id} as ${next.id}`);
    }
    if (next.host !== this.#spec.host || next.port !== this.#spec.port) {
      throw new Error(`cannot move backend ${this.#spec.id} to ${next.host}:${next.port}`);
    }
    this.#spec = next;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get health(): HealthState {
    return this.#health;
  }

  get latencyEstimateMs(): number | null {
    return this.#ewmaMs;
  }

  /** Address in `host:port` form, for logs and hash ring keys. */
  get address(): string {
    return `${this.spec.host}:${this.spec.port}`;
  }

  setHealth(next: HealthState): void {
    this.#health = next;
  }

  /**
   * Eligible to receive a *new* request right now.
   *
   * `unknown` is accepted when `optimistic` is set, which is what makes cold
   * starts work: a freshly loaded config can serve traffic before the first
   * active health check completes.
   */
  isEligible(now: number, optimistic: boolean): boolean {
    if (this.ejectedUntil > now) return false;
    if (this.#health === 'healthy') return true;
    return optimistic && this.#health === 'unknown';
  }

  /** Called immediately before dispatching. Must be paired with {@link release}. */
  acquire(): void {
    this.#inFlight += 1;
    this.totalRequests += 1;
  }

  /** Called exactly once when the request finishes, succeeds or fails. */
  release(outcome: RequestOutcome, now: number): void {
    if (this.#inFlight > 0) this.#inFlight -= 1;
    this.#observeLatency(outcome.latencyMs, now);

    if (outcome.ok) {
      this.consecutiveSuccesses += 1;
      this.consecutiveFailures = 0;
    } else {
      this.totalFailures += 1;
      this.consecutiveFailures += 1;
      this.consecutiveSuccesses = 0;
    }
  }

  /**
   * Fold a latency sample into the EWMA, decaying the previous value by the
   * time elapsed since the last sample.
   *
   * Time-based decay (rather than a fixed alpha) matters because backends
   * receive traffic at wildly different rates: without it, a rarely-picked
   * backend would keep a stale estimate forever and never be retried.
   */
  #observeLatency(sampleMs: number, now: number): void {
    if (!Number.isFinite(sampleMs) || sampleMs < 0) return;

    if (this.#ewmaMs === null) {
      this.#ewmaMs = sampleMs;
      this.#ewmaUpdatedAt = now;
      return;
    }

    const elapsed = Math.max(0, now - this.#ewmaUpdatedAt);
    const decay = Math.exp(-elapsed / this.#latency.halfLifeMs);
    this.#ewmaMs = this.#ewmaMs * decay + sampleMs * (1 - decay);
    this.#ewmaUpdatedAt = now;
  }

  /**
   * Current latency estimate decayed to `now` without adding a sample.
   *
   * Used by peak-EWMA at pick time so that a backend which went silent (because
   * it looked slow) gradually becomes attractive again instead of being starved
   * permanently — the classic feedback trap in latency-aware balancing.
   */
  decayedLatencyMs(now: number): number | null {
    if (this.#ewmaMs === null) return null;
    const elapsed = Math.max(0, now - this.#ewmaUpdatedAt);
    return this.#ewmaMs * Math.exp(-elapsed / this.#latency.halfLifeMs);
  }

  /** Serialisable view for the control API and UI. */
  snapshot(now: number) {
    return {
      id: this.id,
      address: this.address,
      weight: this.weight,
      health: this.#health,
      inFlight: this.#inFlight,
      latencyEstimateMs: this.decayedLatencyMs(now),
      totalRequests: this.totalRequests,
      totalFailures: this.totalFailures,
      ejected: this.ejectedUntil > now,
      ejectedUntil: this.ejectedUntil > now ? this.ejectedUntil : null,
    };
  }
}
