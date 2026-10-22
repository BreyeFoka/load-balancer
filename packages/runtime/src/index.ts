/**
 * @balancer/runtime — the control plane that sits between config and sockets.
 *
 * Owns pools and health checking, and reconciles a running balancer against a
 * new config with minimal disruption. Contains no listeners: the L4 and L7 data
 * planes consume a {@link Balancer}, and the embedded SDK uses one with no
 * listeners at all.
 */

export { Balancer, type BalancerOptions } from './balancer.ts';
export { diffConfig, describeDiff, type ConfigDiff, type PoolChange } from './diff.ts';
export {
  HealthChecker,
  type HealthCheckerOptions,
  type HealthTransition,
} from './health/checker.ts';
export { tcpProbe, httpProbe, type ProbeResult } from './health/probe.ts';
export type { HttpProbeOptions, TcpProbeOptions } from './health/probe.ts';
export { classifyNetworkError, type NetworkFailureKind } from './net-error.ts';
export { SessionStore } from './session-store.ts';
export { RetryBudget } from './retry-budget.ts';
