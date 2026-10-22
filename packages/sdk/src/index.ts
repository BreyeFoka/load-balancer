/**
 * @balancer/sdk — install this in your own app to load-balance in-process.
 *
 * No listener, no port, no container: `createBalancer()` gives you pools
 * backed by the same algorithms, health model, and retry policy as the
 * standalone proxy — you just call `pool.fetch()`/`pool.run()`/`pool.pick()`
 * instead of a proxy forwarding a request for you.
 */

export { createBalancer, defineConfig, SdkBalancer, type CreateBalancerOptions, type SdkConfigInput } from './balancer.ts';
export { PoolHandle, type RunOptions, type FetchOptions } from './pool-handle.ts';
export {
  NoBackendAvailableError,
  type BackendHandle,
  type PickOptions,
  type PickResult,
  type ReleaseOutcome,
} from './types.ts';

// Re-exported so an SDK user never needs a separate `@balancer/core`
// dependency just to read config schema types or use an algorithm directly.
export type {
  BalancerConfig,
  BalancerConfigInput,
  AlgorithmConfig,
  BackendConfig,
  PoolConfig,
} from '@balancer/core';
