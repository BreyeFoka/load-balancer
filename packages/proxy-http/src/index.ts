/**
 * @balancer/proxy-http — the L7 data plane.
 *
 * Binds `protocol: http` listeners from a `Balancer` and proxies requests
 * through them: route matching, backend selection, retries with a budget,
 * session affinity, and outcome reporting back into the pool's health model.
 */

export { HttpListener, type HttpListenerConfig, type HttpListenerOptions } from './server.ts';
export { RequestPipeline, type PipelineOptions, type RequestCompleteInfo } from './pipeline.ts';
export { RouteTable, type RouteRequest, type MatchedRoute } from './route.ts';
export { forwardAttempt, type AttemptResult, type AttemptFailureKind } from './forward.ts';
export { runAttempts, type AttemptsOutcome, type RunAttemptsOptions } from './attempts.ts';
export { prepareBody, type BodyPlan } from './body.ts';
export { resolveKey, generateSessionKey, type AffinityRequest } from './affinity.ts';
export { stripHopByHop, parseCookies, serializeCookie } from './headers.ts';
