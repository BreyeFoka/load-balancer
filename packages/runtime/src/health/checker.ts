import type { ActiveHealthCheckConfig, Backend, HealthState, Pool } from '@balancer/core';

import { httpProbe, tcpProbe, type ProbeResult } from './probe.ts';

/** A backend crossing a health threshold. Emitted for logs, metrics, and the UI. */
export interface HealthTransition {
  readonly pool: string;
  readonly backendId: string;
  readonly address: string;
  readonly from: HealthState;
  readonly to: HealthState;
  readonly detail: string | undefined;
}

export interface HealthCheckerOptions {
  /** Replaceable probe, so tests need no sockets and can simulate flapping. */
  readonly probe?: (backend: Backend, config: ActiveHealthCheckConfig) => Promise<ProbeResult>;
  readonly onTransition?: (transition: HealthTransition) => void;
  /** Injectable randomness for start-up jitter. */
  readonly rng?: () => number;
}

interface BackendCheckState {
  timer: NodeJS.Timeout | undefined;
  consecutiveOk: number;
  consecutiveFail: number;
  /** Guards against overlapping probes when a probe outlives its interval. */
  inFlight: boolean;
}

/**
 * Runs active health probes for one pool and drives backend health state.
 *
 * Deliberately separate from the outlier detection in `Pool`: active checks ask
 * "is this backend reachable?" on a fixed cadence, while outlier detection
 * watches real traffic. They keep independent counters, so a probe succeeding
 * cannot mask real requests failing, and vice versa.
 */
export class HealthChecker {
  readonly pool: Pool;

  #config: ActiveHealthCheckConfig;
  readonly #options: HealthCheckerOptions;
  readonly #rng: () => number;
  readonly #states = new Map<string, BackendCheckState>();
  #running = false;

  constructor(pool: Pool, config: ActiveHealthCheckConfig, options: HealthCheckerOptions = {}) {
    this.pool = pool;
    this.#config = config;
    this.#options = options;
    this.#rng = options.rng ?? Math.random;
  }

  get running(): boolean {
    return this.#running;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.sync();
  }

  stop(): void {
    this.#running = false;
    for (const state of this.#states.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.#states.clear();
  }

  /** Adopt a new check config; existing counters and schedules are rebuilt. */
  updateConfig(config: ActiveHealthCheckConfig): void {
    this.#config = config;
    if (!this.#running) return;
    for (const state of this.#states.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.#states.clear();
    this.sync();
  }

  /**
   * Reconcile schedules against the pool's current backends.
   *
   * Called after a config reload adds or removes backends. New backends are
   * probed almost immediately (small jitter only) so a scale-up is not stuck at
   * `unknown` for a full interval.
   */
  sync(): void {
    if (!this.#running) return;

    const live = new Set<string>();
    for (const backend of this.pool.backends) {
      live.add(backend.id);
      const state = this.#stateFor(backend.id);
      if (state.timer) continue;

      // Spread the first probe across a slice of the interval: without jitter
      // every backend is probed on the same tick, which bursts load on a shared
      // dependency and makes probe latency measure our own stampede.
      this.#schedule(backend, state, this.#rng() * Math.min(this.#config.intervalMs, 1_000));
    }

    for (const [id, state] of this.#states) {
      if (live.has(id)) continue;
      if (state.timer) clearTimeout(state.timer);
      this.#states.delete(id);
    }
  }

  /**
   * Probe every backend once, right now. Used on startup, by the control API,
   * and by tests.
   *
   * Shares threshold counters with the scheduled probes, so calling this does
   * not reset progress toward a transition — and repeated calls on a stopped
   * checker still accumulate toward one.
   */
  async checkAll(): Promise<void> {
    await Promise.all(this.pool.backends.map((backend) => this.#probeOnce(backend)));
  }

  /** Get or lazily create the counter state for a backend. Never attaches a timer. */
  #stateFor(backendId: string): BackendCheckState {
    let state = this.#states.get(backendId);
    if (!state) {
      state = { timer: undefined, consecutiveOk: 0, consecutiveFail: 0, inFlight: false };
      this.#states.set(backendId, state);
    }
    return state;
  }

  #schedule(backend: Backend, state: BackendCheckState, delayMs: number): void {
    if (!this.#running) return;
    state.timer = setTimeout(() => {
      // Clear first, so `sync()` running mid-tick sees no pending timer and does
      // not conclude this backend is already scheduled when it is not.
      state.timer = undefined;
      void this.#tick(backend, state);
    }, delayMs);
    // Health checks alone should never keep a process alive.
    state.timer.unref?.();
  }

  async #tick(backend: Backend, state: BackendCheckState): Promise<void> {
    if (!this.#running) return;
    if (!state.inFlight) await this.#probeOnce(backend, state);
    // Reschedule from completion rather than on a fixed wall clock, so a slow
    // backend cannot accumulate a backlog of queued probes.
    if (this.#running && this.#states.get(backend.id) === state && !state.timer) {
      this.#schedule(backend, state, this.#config.intervalMs);
    }
  }

  async #probeOnce(backend: Backend, existing?: BackendCheckState): Promise<void> {
    const state = existing ?? this.#stateFor(backend.id);
    state.inFlight = true;

    let result: ProbeResult;
    try {
      result = await (this.#options.probe ?? defaultProbe)(backend, this.#config);
    } catch (cause) {
      result = { ok: false, latencyMs: 0, detail: String(cause) };
    } finally {
      state.inFlight = false;
    }

    this.#record(backend, result, state);
  }

  #record(backend: Backend, result: ProbeResult, counters: BackendCheckState): void {
    if (result.ok) {
      counters.consecutiveOk += 1;
      counters.consecutiveFail = 0;
    } else {
      counters.consecutiveFail += 1;
      counters.consecutiveOk = 0;
    }

    // A draining backend is administratively out of rotation; health checks
    // must not drag it back in behind the operator's back.
    if (backend.health === 'draining') return;

    const from = backend.health;
    let to: HealthState | undefined;

    if (result.ok && counters.consecutiveOk >= this.#config.healthyThreshold) {
      to = 'healthy';
    } else if (!result.ok && counters.consecutiveFail >= this.#config.unhealthyThreshold) {
      to = 'unhealthy';
    }

    if (to === undefined || to === from) return;

    backend.setHealth(to);
    // Returning to healthy clears an outlier ejection: the backend has now
    // proven itself on the check path, and holding the ejection would keep it
    // dark for the rest of a long backoff.
    if (to === 'healthy') {
      backend.ejectedUntil = 0;
      backend.consecutiveFailures = 0;
    }

    this.#options.onTransition?.({
      pool: this.pool.name,
      backendId: backend.id,
      address: backend.address,
      from,
      to,
      detail: result.detail,
    });
  }
}

/** Dispatch to the probe implementation named by the check config. */
function defaultProbe(backend: Backend, config: ActiveHealthCheckConfig): Promise<ProbeResult> {
  if (config.type === 'tcp') {
    return tcpProbe({
      host: backend.spec.host,
      port: backend.spec.port,
      timeoutMs: config.timeoutMs,
    });
  }

  return httpProbe({
    host: backend.spec.host,
    port: backend.spec.port,
    path: config.path,
    method: config.method,
    expectStatus: config.expectStatus,
    timeoutMs: config.timeoutMs,
    tls: backend.spec.tls,
    hostHeader: config.host,
    headers: config.headers,
  });
}
