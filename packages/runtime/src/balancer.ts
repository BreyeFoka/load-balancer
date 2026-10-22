import { Pool, type BalancerConfig, type ListenerConfig } from '@balancer/core';

import { diffConfig, type ConfigDiff } from './diff.ts';
import { HealthChecker, type HealthCheckerOptions, type HealthTransition } from './health/checker.ts';

export interface BalancerOptions {
  readonly now?: () => number;
  readonly rng?: () => number;
  /** Replaceable probe implementation, forwarded to every health checker. */
  readonly probe?: HealthCheckerOptions['probe'];
  readonly onHealthTransition?: (transition: HealthTransition) => void;
  /** Called after each successful reconciliation, with what actually changed. */
  readonly onConfigApplied?: (diff: ConfigDiff, config: BalancerConfig) => void;
}

/**
 * The control-plane object: owns the pools and their health checking, and
 * reconciles the running state against new configs.
 *
 * Deliberately knows nothing about sockets. The L4 and L7 data planes are
 * consumers of this — they ask it for a pool and call `pick()`. That boundary is
 * what lets the same object back the standalone proxy and the embedded SDK,
 * where there are no listeners at all.
 */
export class Balancer {
  #config: BalancerConfig;
  readonly #options: BalancerOptions;
  readonly #pools = new Map<string, Pool>();
  readonly #checkers = new Map<string, HealthChecker>();
  #started = false;

  constructor(config: BalancerConfig, options: BalancerOptions = {}) {
    this.#config = config;
    this.#options = options;

    for (const [name, poolConfig] of Object.entries(config.pools)) {
      this.#pools.set(name, this.#createPool(name, poolConfig));
    }
  }

  get config(): BalancerConfig {
    return this.#config;
  }

  get started(): boolean {
    return this.#started;
  }

  get pools(): ReadonlyMap<string, Pool> {
    return this.#pools;
  }

  /** Listener configs, for the data planes to bind. */
  get listeners(): readonly ListenerConfig[] {
    return this.#config.listeners;
  }

  getPool(name: string): Pool | undefined {
    return this.#pools.get(name);
  }

  /** Begin active health checking. Idempotent. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    for (const checker of this.#checkers.values()) checker.start();
  }

  stop(): void {
    this.#started = false;
    for (const checker of this.#checkers.values()) checker.stop();
  }

  /**
   * Reconcile against a new config and report what changed.
   *
   * Ordering matters: pools are created before listeners would reference them
   * and removed last, so no data-plane lookup can transiently miss a pool during
   * a reload. Unchanged pools are left strictly alone.
   */
  apply(next: BalancerConfig): ConfigDiff {
    const diff = diffConfig(this.#config, next);
    if (diff.isEmpty) {
      this.#config = next;
      return diff;
    }

    for (const name of diff.poolsAdded) {
      const poolConfig = next.pools[name];
      if (!poolConfig) continue;
      const pool = this.#createPool(name, poolConfig);
      this.#pools.set(name, pool);
      if (this.#started) this.#checkers.get(name)?.start();
    }

    for (const change of diff.poolsChanged) {
      const pool = this.#pools.get(change.name);
      const poolConfig = next.pools[change.name];
      if (!pool || !poolConfig) continue;

      pool.applyConfig(poolConfig);
      this.#reconcileChecker(pool, poolConfig, change.healthCheck, change.backends);
    }

    for (const name of diff.poolsRemoved) {
      this.#checkers.get(name)?.stop();
      this.#checkers.delete(name);
      this.#pools.delete(name);
    }

    this.#config = next;
    this.#options.onConfigApplied?.(diff, next);
    return diff;
  }

  /** Serialisable state for the control API, admin UI, and metrics. */
  snapshot() {
    return {
      pools: [...this.#pools.values()].map((pool) => pool.snapshot()),
      listeners: this.#config.listeners.map((listener) => ({
        name: listener.name,
        protocol: listener.protocol,
        bind: `${listener.bind.address}:${listener.bind.port}`,
      })),
      started: this.#started,
    };
  }

  #createPool(name: string, config: Parameters<Pool['applyConfig']>[0]): Pool {
    const pool = new Pool(name, config, {
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(this.#options.rng ? { rng: this.#options.rng } : {}),
    });

    if (config.healthCheck) {
      this.#checkers.set(name, this.#createChecker(pool, config.healthCheck));
    }
    return pool;
  }

  #createChecker(pool: Pool, config: NonNullable<Parameters<Pool['applyConfig']>[0]['healthCheck']>) {
    return new HealthChecker(pool, config, {
      ...(this.#options.probe ? { probe: this.#options.probe } : {}),
      ...(this.#options.onHealthTransition
        ? { onTransition: this.#options.onHealthTransition }
        : {}),
      ...(this.#options.rng ? { rng: this.#options.rng } : {}),
    });
  }

  /**
   * Bring a pool's health checker in line with its new config.
   *
   * A backends-only change just re-syncs schedules; the checker keeps running
   * and every surviving backend keeps its health. Only an actual change to the
   * check definition rebuilds it.
   */
  #reconcileChecker(
    pool: Pool,
    config: Parameters<Pool['applyConfig']>[0],
    healthCheckChanged: boolean,
    backendsChanged: boolean,
  ): void {
    const existing = this.#checkers.get(pool.name);

    if (!config.healthCheck) {
      if (existing) {
        existing.stop();
        this.#checkers.delete(pool.name);
      }
      return;
    }

    if (!existing) {
      const checker = this.#createChecker(pool, config.healthCheck);
      this.#checkers.set(pool.name, checker);
      if (this.#started) checker.start();
      return;
    }

    if (healthCheckChanged) existing.updateConfig(config.healthCheck);
    else if (backendsChanged) existing.sync();
  }
}
