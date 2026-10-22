import { parseConfig, type BalancerConfig, type BalancerConfigInput } from '@balancer/core';
import { Balancer, type BalancerOptions } from '@balancer/runtime';

import { PoolHandle } from './pool-handle.ts';

/**
 * What an embedding app writes: the full config minus the `version` field.
 * `version: 1` still exists in the underlying schema (it's the compatibility
 * anchor for the file/UI/control-API contract), but forcing every SDK user to
 * type it is boilerplate specific to that contract, not to them — so the SDK
 * fills it in.
 */
export type SdkConfigInput = Omit<BalancerConfigInput, 'version'> & { version?: 1 };

function withVersion(config: SdkConfigInput): BalancerConfigInput {
  return { ...config, version: 1 };
}

export interface CreateBalancerOptions extends BalancerOptions {
  /** Begin active health checking immediately. Defaults to true. */
  readonly autoStart?: boolean;
}

/**
 * An embedded balancer: pools you can pick from or route calls through, with
 * no listener bound and no process to run — this lives inside the caller's
 * own app.
 */
export class SdkBalancer {
  readonly #balancer: Balancer;
  readonly #handles = new Map<string, PoolHandle>();

  constructor(config: BalancerConfig, options: CreateBalancerOptions = {}) {
    this.#balancer = new Balancer(config, options);
    this.#rebuildHandles();
    if (options.autoStart !== false) this.#balancer.start();
  }

  /**
   * The named pool from your config. Throws immediately (rather than
   * returning undefined) because an unknown pool name here is almost always a
   * typo or a stale reference, and failing fast at the call site beats a
   * confusing null-pointer three layers into `run()`.
   */
  pool(name: string): PoolHandle {
    const handle = this.#handles.get(name);
    if (!handle) {
      const known = [...this.#handles.keys()].join(', ') || '(none configured)';
      throw new Error(`no pool named "${name}" — configured pools: ${known}`);
    }
    return handle;
  }

  /** Every configured pool name, e.g. for building a health dashboard. */
  poolNames(): readonly string[] {
    return [...this.#handles.keys()];
  }

  /** Re-validate and apply a new config — same hot-reload path the standalone proxy uses. */
  applyConfig(next: SdkConfigInput) {
    const diff = this.#balancer.apply(parseConfig(withVersion(next)));
    this.#rebuildHandles();
    return diff;
  }

  start(): void {
    this.#balancer.start();
  }

  /** Stop health checking and release per-pool resources (session TTL timers). Call on shutdown. */
  close(): void {
    this.#balancer.stop();
    for (const handle of this.#handles.values()) handle.close();
  }

  snapshot() {
    return this.#balancer.snapshot();
  }

  #rebuildHandles(): void {
    const live = new Set<string>();
    for (const [name, pool] of this.#balancer.pools) {
      live.add(name);
      if (!this.#handles.has(name)) this.#handles.set(name, new PoolHandle(pool));
    }
    for (const [name, handle] of this.#handles) {
      if (!live.has(name)) {
        handle.close();
        this.#handles.delete(name);
      }
    }
  }
}

/**
 * Create an embedded balancer from a config object — the same schema the
 * standalone proxy and the UI use, minus any need for `listeners`.
 *
 * @example
 * ```ts
 * const balancer = createBalancer({
 *   pools: {
 *     api: {
 *       algorithm: 'peak-ewma',
 *       backends: ['https://api-1.internal', 'https://api-2.internal'],
 *       healthCheck: { type: 'http', path: '/healthz' },
 *     },
 *   },
 * });
 *
 * const response = await balancer.pool('api').fetch('/v1/widgets');
 * ```
 */
export function createBalancer(config: SdkConfigInput, options: CreateBalancerOptions = {}): SdkBalancer {
  return new SdkBalancer(parseConfig(withVersion(config)), options);
}

/** Identity function that gives editors config-schema autocomplete — no runtime effect. */
export function defineConfig(config: SdkConfigInput): SdkConfigInput {
  return config;
}
