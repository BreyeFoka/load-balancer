import { fnv1a32 } from '../hash.ts';
import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

export interface ConsistentHashOptions {
  /**
   * Virtual nodes per unit of weight. Higher means smoother key distribution and
   * a bigger ring: 160 is the Ketama default and keeps imbalance under ~5%.
   */
  readonly virtualNodes?: number;
  /**
   * Bounded-load factor. When set, a backend is skipped once its in-flight count
   * exceeds `factor * averageLoad`, spilling to the next backend on the ring.
   *
   * Plain consistent hashing has no load feedback at all — one hot key pins a
   * backend and nothing can relieve it. A factor of 1.25 caps any backend at 25%
   * above the mean while still keeping the vast majority of keys on their home
   * backend. Set to `null` for strict hashing (required when affinity is a
   * correctness constraint, e.g. a local cache that must not be duplicated).
   */
  readonly boundedLoadFactor?: number | null;
}

interface RingEntry {
  readonly hash: number;
  readonly backendId: string;
}

/**
 * Consistent hashing with bounded loads.
 *
 * Key property: adding or removing one backend remaps only ~1/N of keys instead
 * of nearly all of them, which is what makes it safe for cache affinity and
 * sticky sessions across scaling events.
 */
export class ConsistentHash implements Algorithm {
  readonly name = 'consistent-hash';
  readonly #virtualNodes: number;
  readonly #boundedLoadFactor: number | null;

  #ring: RingEntry[] = [];
  #ringSignature = '';

  constructor(options: ConsistentHashOptions = {}) {
    this.#virtualNodes = options.virtualNodes ?? 160;
    this.#boundedLoadFactor =
      options.boundedLoadFactor === undefined ? 1.25 : options.boundedLoadFactor;
  }

  pick(candidates: readonly AlgorithmBackendView[], ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0] ?? null;

    // With no affinity key there is nothing to hash; fall back to least-loaded
    // so we degrade to something sane rather than always picking ring slot 0.
    const key = ctx.hashKey ?? ctx.clientIp;
    if (!key) return leastLoaded(candidates);

    this.#rebuildIfNeeded(candidates);
    if (this.#ring.length === 0) return null;

    const byId = new Map(candidates.map((c) => [c.id, c] as const));
    const start = this.#searchRing(fnv1a32(key));
    const limit = this.#loadLimit(candidates);

    for (let step = 0; step < this.#ring.length; step++) {
      const entry = this.#ring[(start + step) % this.#ring.length];
      if (!entry) continue;
      const backend = byId.get(entry.backendId);
      if (!backend) continue;
      if (limit === null || backend.inFlight < limit) return backend;
    }

    // Every backend is over the limit — the pool is uniformly saturated, so
    // honour the hash rather than dropping the request.
    const home = this.#ring[start];
    return (home ? byId.get(home.backendId) : null) ?? leastLoaded(candidates);
  }

  /** Per-backend in-flight ceiling, or null when bounded load is disabled. */
  #loadLimit(candidates: readonly AlgorithmBackendView[]): number | null {
    if (this.#boundedLoadFactor === null) return null;
    let total = 0;
    for (const candidate of candidates) total += candidate.inFlight;
    // `+1` accounts for the request about to be placed, so a fully idle pool
    // still yields a limit of at least 1 rather than 0.
    return Math.ceil(((total + 1) / candidates.length) * this.#boundedLoadFactor);
  }

  /** Index of the first ring entry at or after `hash`, wrapping to 0. */
  #searchRing(hash: number): number {
    let low = 0;
    let high = this.#ring.length - 1;
    let result = 0;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const entry = this.#ring[mid];
      if (!entry) break;
      if (entry.hash >= hash) {
        result = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return result;
  }

  /**
   * Rebuild the ring only when membership changes.
   *
   * The signature includes weights because a weight change alters replica counts.
   * Rebuilding is O(n log n) and would otherwise run on every single request.
   */
  #rebuildIfNeeded(candidates: readonly AlgorithmBackendView[]): void {
    const signature = candidates
      .map((c) => `${c.id}:${c.weight}`)
      .sort()
      .join('|');
    if (signature === this.#ringSignature) return;

    const ring: RingEntry[] = [];
    for (const candidate of candidates) {
      const weight = candidate.weight > 0 ? candidate.weight : 1;
      const replicas = Math.max(1, Math.round(this.#virtualNodes * weight));
      for (let i = 0; i < replicas; i++) {
        ring.push({ hash: fnv1a32(`${candidate.id}#${i}`), backendId: candidate.id });
      }
    }
    ring.sort((a, b) => a.hash - b.hash);

    this.#ring = ring;
    this.#ringSignature = signature;
  }

  reset(): void {
    this.#ring = [];
    this.#ringSignature = '';
  }
}

function leastLoaded(candidates: readonly AlgorithmBackendView[]): AlgorithmBackendView | null {
  let best: AlgorithmBackendView | null = null;
  let bestLoad = Infinity;
  for (const candidate of candidates) {
    if (candidate.inFlight < bestLoad) {
      bestLoad = candidate.inFlight;
      best = candidate;
    }
  }
  return best;
}
