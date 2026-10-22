import { createAlgorithm } from './algorithms/index.ts';
import { Backend } from './backend.ts';
import type { PoolConfig } from './schema.ts';
import type { Algorithm, BackendSpec, PickContext, RequestOutcome } from './types.ts';

export interface PoolOptions {
  readonly rng?: () => number;
  /** Injectable clock; the data planes pass `Date.now`. */
  readonly now?: () => number;
}

/** Why a pick failed, so callers can return the right status and log usefully. */
export type PickFailureReason = 'no-backends' | 'all-unhealthy' | 'all-at-capacity';

export type PickResult =
  | { readonly ok: true; readonly backend: Backend }
  | { readonly ok: false; readonly reason: PickFailureReason };

/**
 * A named set of backends plus the policy that governs them.
 *
 * The pool owns eligibility (health, ejection, capacity) and delegates only the
 * final choice to the algorithm. Keeping that split means every algorithm gets
 * outlier detection and capacity limits for free, and none of them can
 * accidentally hand back an ejected backend.
 */
export class Pool {
  readonly name: string;

  #config: PoolConfig;
  #backends: Backend[];
  #algorithm: Algorithm;
  readonly #now: () => number;
  readonly #options: PoolOptions;

  constructor(name: string, config: PoolConfig, options: PoolOptions = {}) {
    this.name = name;
    this.#config = config;
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#backends = config.backends.map((backend) => new Backend(toSpec(backend), {
      halfLifeMs: halfLifeOf(config),
    }));
    this.#algorithm = createAlgorithm(config.algorithm, options.rng ? { rng: options.rng } : {});
  }

  get config(): PoolConfig {
    return this.#config;
  }

  get backends(): readonly Backend[] {
    return this.#backends;
  }

  get algorithmName(): string {
    return this.#algorithm.name;
  }

  find(id: string): Backend | undefined {
    return this.#backends.find((backend) => backend.id === id);
  }

  /**
   * Select a backend, or explain why none is available.
   *
   * Does *not* call `acquire()` — the caller does that once it commits to
   * dispatching, because an L7 retry may pick several times per request.
   */
  pick(ctx: PickContext): PickResult {
    if (this.#backends.length === 0) return { ok: false, reason: 'no-backends' };

    const now = ctx.now;
    const optimistic = this.config.optimisticStart;
    const limit = this.config.maxConcurrentPerBackend;

    let sawEligible = false;
    const candidates: Backend[] = [];

    for (const backend of this.#backends) {
      if (ctx.exclude?.has(backend.id)) continue;
      if (!backend.isEligible(now, optimistic)) continue;
      sawEligible = true;
      if (limit > 0 && backend.inFlight >= limit) continue;
      candidates.push(backend);
    }

    if (candidates.length === 0) {
      return { ok: false, reason: sawEligible ? 'all-at-capacity' : 'all-unhealthy' };
    }

    // Session affinity is honoured before the algorithm runs, but only against
    // the already-filtered candidate list — a pinned backend that is ejected or
    // saturated must not be resurrected by stickiness.
    if (ctx.preferBackendId) {
      const pinned = candidates.find((backend) => backend.id === ctx.preferBackendId);
      if (pinned) return { ok: true, backend: pinned };
      if (!this.config.session.failoverOnUnavailable) {
        return { ok: false, reason: 'all-unhealthy' };
      }
    }

    const chosen = this.#algorithm.pick(candidates, ctx);
    if (!chosen) return { ok: false, reason: 'all-unhealthy' };
    return { ok: true, backend: chosen as Backend };
  }

  /** Record the result of a dispatched request and apply outlier detection. */
  release(backend: Backend, outcome: RequestOutcome): void {
    const now = this.#now();
    backend.release(outcome, now);

    const detection = this.config.outlierDetection;
    if (!detection.enabled) return;

    if (outcome.ok) {
      // A success while ejected means the probe that slipped through worked;
      // clear the ejection so the backend rejoins immediately.
      if (backend.ejectedUntil > now) backend.ejectedUntil = 0;
      if (backend.consecutiveSuccesses >= 1) backend.ejectionCount = 0;
      return;
    }

    if (backend.consecutiveFailures < detection.consecutiveFailures) return;
    if (backend.ejectedUntil > now) return;
    if (!this.#canEject()) return;

    backend.ejectionCount += 1;
    const backoff = detection.baseEjectionMs * 2 ** (backend.ejectionCount - 1);
    backend.ejectedUntil = now + Math.min(backoff, detection.maxEjectionMs);
  }

  /**
   * Guard against ejecting the whole pool during a correlated failure.
   *
   * If a shared dependency breaks, every backend fails at once; without this the
   * balancer would eject all of them and convert a partial outage into a total
   * one. Keeping a floor of backends in rotation means degraded beats dead.
   */
  #canEject(): boolean {
    const total = this.#backends.length;
    if (total === 0) return false;

    const now = this.#now();
    let ejected = 0;
    for (const backend of this.#backends) {
      if (backend.ejectedUntil > now) ejected += 1;
    }

    const allowed = Math.floor((total * this.config.outlierDetection.maxEjectionPercent) / 100);
    return ejected < allowed;
  }

  /**
   * Swap in a new backend list, preserving runtime state for backends that
   * survive the change.
   *
   * This is what makes config hot-reload non-disruptive: a reload that only adds
   * a backend must not reset everyone's latency estimates and health, or every
   * edit in the UI would cause a traffic wobble.
   */
  updateBackends(specs: readonly BackendSpec[]): void {
    const existing = new Map(this.#backends.map((backend) => [backend.id, backend] as const));
    const halfLifeMs = halfLifeOf(this.config);
    let membershipChanged = specs.length !== this.#backends.length;

    this.#backends = specs.map((spec) => {
      const previous = existing.get(spec.id);
      if (previous && previous.address === `${spec.host}:${spec.port}`) {
        // A weight change alters hash-ring replica counts, so it counts as a
        // membership change even though the object — and its state — is reused.
        if (previous.weight !== spec.weight) membershipChanged = true;
        previous.updateSpec(spec);
        return previous;
      }
      membershipChanged = true;
      return new Backend(spec, { halfLifeMs });
    });

    // Ring positions and round-robin cursors are only valid for the old
    // membership. Reset only when it actually changed: a reload that touches an
    // unrelated field must not perturb the rotation.
    if (membershipChanged) this.#algorithm.reset?.();
  }

  /** Replace the algorithm in place, e.g. when the UI changes the strategy. */
  setAlgorithm(config: PoolConfig['algorithm']): void {
    this.#algorithm = createAlgorithm(
      config,
      this.#options.rng ? { rng: this.#options.rng } : {},
    );
  }

  /**
   * Reconcile this pool against a new config, in place.
   *
   * This is the hot-reload path, and its contract is that *nothing changes that
   * did not have to*: the algorithm instance is only rebuilt when the algorithm
   * config actually differs, and surviving backends keep their health, latency
   * estimates, ejection timers, and in-flight counts. Recreating the Pool
   * instead would reset every backend to `unknown` health and briefly blackhole
   * traffic on every keystroke in the UI.
   */
  applyConfig(next: PoolConfig): void {
    const algorithmChanged =
      JSON.stringify(this.#config.algorithm) !== JSON.stringify(next.algorithm);

    this.#config = next;
    if (algorithmChanged) this.setAlgorithm(next.algorithm);
    this.updateBackends(next.backends.map(toSpec));
  }

  snapshot() {
    const now = this.#now();
    return {
      name: this.name,
      algorithm: this.#algorithm.name,
      backends: this.#backends.map((backend) => backend.snapshot(now)),
    };
  }
}

function halfLifeOf(config: PoolConfig): number {
  const algorithm = config.algorithm;
  return algorithm.type === 'peak-ewma' || algorithm.type === 'p2c'
    ? algorithm.halfLifeMs
    : 10_000;
}

function toSpec(backend: PoolConfig['backends'][number]): BackendSpec {
  return {
    id: backend.id ?? `${backend.host}:${backend.port}`,
    host: backend.host,
    port: backend.port,
    weight: backend.weight,
    tls: backend.tls,
    metadata: backend.metadata,
  };
}
