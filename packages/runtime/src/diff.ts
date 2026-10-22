import type { BalancerConfig, ListenerConfig, PoolConfig } from '@balancer/core';

/** What changed about a single pool, so reconciliation can do the minimum work. */
export interface PoolChange {
  readonly name: string;
  /** Membership, weights, or addresses changed. */
  readonly backends: boolean;
  readonly algorithm: boolean;
  readonly healthCheck: boolean;
  /** Outlier detection, session affinity, retries, or concurrency limits. */
  readonly policy: boolean;
}

export interface ConfigDiff {
  readonly poolsAdded: readonly string[];
  readonly poolsRemoved: readonly string[];
  readonly poolsChanged: readonly PoolChange[];
  readonly listenersAdded: readonly string[];
  readonly listenersRemoved: readonly string[];
  /** Changed but hot-swappable — routes or timeouts, no rebind needed. */
  readonly listenersChanged: readonly string[];
  /**
   * Changed in a way that requires closing and reopening the socket: a new bind
   * address, port, protocol, or TLS material. These are the only changes that
   * can drop connections, so the UI should call them out before saving.
   */
  readonly listenersRebound: readonly string[];
  readonly adminChanged: boolean;
  readonly observabilityChanged: boolean;
  readonly isEmpty: boolean;
}

/**
 * Compare two validated configs.
 *
 * The point of this granularity is that hot reload should touch only what
 * actually changed. Adding one backend to one pool must not restart listeners,
 * reset health state elsewhere, or interrupt a single connection.
 */
export function diffConfig(previous: BalancerConfig, next: BalancerConfig): ConfigDiff {
  const previousPools = new Set(Object.keys(previous.pools));
  const nextPools = new Set(Object.keys(next.pools));

  const poolsAdded = [...nextPools].filter((name) => !previousPools.has(name));
  const poolsRemoved = [...previousPools].filter((name) => !nextPools.has(name));
  const poolsChanged: PoolChange[] = [];

  for (const name of nextPools) {
    if (!previousPools.has(name)) continue;
    const before = previous.pools[name];
    const after = next.pools[name];
    if (!before || !after) continue;

    const change = comparePool(name, before, after);
    if (change) poolsChanged.push(change);
  }

  const previousListeners = new Map(previous.listeners.map((l) => [l.name, l] as const));
  const nextListeners = new Map(next.listeners.map((l) => [l.name, l] as const));

  const listenersAdded = [...nextListeners.keys()].filter((name) => !previousListeners.has(name));
  const listenersRemoved = [...previousListeners.keys()].filter((name) => !nextListeners.has(name));
  const listenersChanged: string[] = [];
  const listenersRebound: string[] = [];

  for (const [name, after] of nextListeners) {
    const before = previousListeners.get(name);
    if (!before) continue;
    if (equal(before, after)) continue;

    if (requiresRebind(before, after)) listenersRebound.push(name);
    else listenersChanged.push(name);
  }

  const adminChanged = !equal(previous.admin, next.admin);
  const observabilityChanged = !equal(previous.observability, next.observability);

  return {
    poolsAdded,
    poolsRemoved,
    poolsChanged,
    listenersAdded,
    listenersRemoved,
    listenersChanged,
    listenersRebound,
    adminChanged,
    observabilityChanged,
    isEmpty:
      poolsAdded.length === 0 &&
      poolsRemoved.length === 0 &&
      poolsChanged.length === 0 &&
      listenersAdded.length === 0 &&
      listenersRemoved.length === 0 &&
      listenersChanged.length === 0 &&
      listenersRebound.length === 0 &&
      !adminChanged &&
      !observabilityChanged,
  };
}

function comparePool(name: string, before: PoolConfig, after: PoolConfig): PoolChange | null {
  const backends = !equal(before.backends, after.backends);
  const algorithm = !equal(before.algorithm, after.algorithm);
  const healthCheck = !equal(before.healthCheck, after.healthCheck);
  const policy =
    !equal(before.outlierDetection, after.outlierDetection) ||
    !equal(before.session, after.session) ||
    !equal(before.retry, after.retry) ||
    before.optimisticStart !== after.optimisticStart ||
    before.maxConcurrentPerBackend !== after.maxConcurrentPerBackend;

  if (!backends && !algorithm && !healthCheck && !policy) return null;
  return { name, backends, algorithm, healthCheck, policy };
}

/** Only socket-level identity forces a rebind; routes and timeouts are hot-swappable. */
function requiresRebind(before: ListenerConfig, after: ListenerConfig): boolean {
  if (before.protocol !== after.protocol) return true;
  if (!equal(before.bind, after.bind)) return true;
  if (before.protocol === 'http' && after.protocol === 'http') {
    return !equal(before.tls, after.tls);
  }
  return false;
}

/**
 * Structural equality for validated config values.
 *
 * These are plain JSON-shaped data produced by the schema, so a recursive walk
 * is exact — and unlike `JSON.stringify` comparison it is immune to key order.
 */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => equal(item, b[index]));
  }

  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;

  return aKeys.every(
    (key) => Object.hasOwn(bRecord, key) && equal(aRecord[key], bRecord[key]),
  );
}

/** Render a diff as human-readable lines for logs and the UI's save preview. */
export function describeDiff(diff: ConfigDiff): string[] {
  const lines: string[] = [];

  for (const name of diff.poolsAdded) lines.push(`+ pool ${name}`);
  for (const name of diff.poolsRemoved) lines.push(`- pool ${name}`);
  for (const change of diff.poolsChanged) {
    const parts = [
      change.backends && 'backends',
      change.algorithm && 'algorithm',
      change.healthCheck && 'health check',
      change.policy && 'policy',
    ].filter((part): part is string => typeof part === 'string');
    lines.push(`~ pool ${change.name} (${parts.join(', ')})`);
  }

  for (const name of diff.listenersAdded) lines.push(`+ listener ${name}`);
  for (const name of diff.listenersRemoved) lines.push(`- listener ${name}`);
  for (const name of diff.listenersChanged) lines.push(`~ listener ${name}`);
  for (const name of diff.listenersRebound) {
    lines.push(`~ listener ${name} (rebind — drops existing connections)`);
  }

  if (diff.adminChanged) lines.push('~ admin');
  if (diff.observabilityChanged) lines.push('~ observability');

  return lines;
}
