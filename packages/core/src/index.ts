/**
 * @balancer/core — protocol-agnostic balancing primitives.
 *
 * Consumed by the L4 and L7 data planes, the control plane, and the embedded
 * SDK. Contains no I/O, so it is also the layer a native engine would mirror.
 */

export { Backend, type LatencyTrackingOptions } from './backend.ts';
export { Pool, type PickResult, type PickFailureReason, type PoolOptions } from './pool.ts';
export { fnv1a32, boundedHash } from './hash.ts';

export {
  createAlgorithm,
  type AlgorithmFactoryOptions,
  ConsistentHash,
  LeastConnections,
  PeakEwma,
  PowerOfTwoChoices,
  WeightedRandom,
  RoundRobin,
  WeightedRoundRobin,
} from './algorithms/index.ts';

export type {
  Algorithm,
  AlgorithmBackendView,
  BackendSpec,
  HealthState,
  PickContext,
  RequestOutcome,
} from './types.ts';

export {
  configSchema,
  parseConfig,
  safeParseConfig,
  algorithmSchema,
  backendSchema,
  poolSchema,
  routeSchema,
  listenerSchema,
  hashKeySchema,
  activeHealthCheckSchema,
  outlierDetectionSchema,
  sessionAffinitySchema,
  retryPolicySchema,
  type BalancerConfig,
  type BalancerConfigInput,
  type AlgorithmConfig,
  type BackendConfig,
  type PoolConfig,
  type RouteConfig,
  type ListenerConfig,
  type HashKeyConfig,
  type ActiveHealthCheckConfig,
  type OutlierDetectionConfig,
  type SessionAffinityConfig,
  type RetryPolicyConfig,
} from './schema.ts';
