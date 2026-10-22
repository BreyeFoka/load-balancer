import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

/**
 * Smooth weighted round robin (the nginx algorithm).
 *
 * Naive WRR emits runs — `aaabc` for weights 3/1/1 — which bursts load onto one
 * backend and wrecks tail latency. This variant interleaves to `abaca`: each
 * pick adds every backend's weight to its running counter, selects the highest,
 * then subtracts the total weight from the winner.
 */
export class WeightedRoundRobin implements Algorithm {
  readonly name = 'weighted-round-robin';
  /** Per-backend running counter, keyed by backend id. */
  readonly #current = new Map<string, number>();

  pick(candidates: readonly AlgorithmBackendView[], _ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0] ?? null;

    let total = 0;
    let best: AlgorithmBackendView | null = null;
    let bestScore = -Infinity;

    for (const candidate of candidates) {
      const weight = candidate.weight > 0 ? candidate.weight : 1;
      const next = (this.#current.get(candidate.id) ?? 0) + weight;
      this.#current.set(candidate.id, next);
      total += weight;

      if (next > bestScore) {
        bestScore = next;
        best = candidate;
      }
    }

    if (best === null) return null;
    this.#current.set(best.id, bestScore - total);

    // Backends that vanished from the candidate set (unhealthy, or removed by a
    // config reload) would otherwise leak counters forever.
    if (this.#current.size > candidates.length * 4) {
      const live = new Set(candidates.map((c) => c.id));
      for (const id of this.#current.keys()) {
        if (!live.has(id)) this.#current.delete(id);
      }
    }

    return best;
  }

  reset(): void {
    this.#current.clear();
  }
}
