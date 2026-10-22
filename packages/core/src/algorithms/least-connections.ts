import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

/**
 * Weighted least connections: minimise `inFlight / weight`.
 *
 * Ties are broken by a rotating cursor rather than by array order, otherwise an
 * idle pool sends every request to the first backend.
 */
export class LeastConnections implements Algorithm {
  readonly name = 'least-connections';
  #tieBreaker = 0;

  pick(candidates: readonly AlgorithmBackendView[], _ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;

    let best: AlgorithmBackendView | null = null;
    let bestScore = Infinity;
    let tiedCount = 0;

    for (const candidate of candidates) {
      const weight = candidate.weight > 0 ? candidate.weight : 1;
      const score = candidate.inFlight / weight;

      if (score < bestScore) {
        bestScore = score;
        best = candidate;
        tiedCount = 1;
      } else if (score === bestScore) {
        tiedCount += 1;
        // Reservoir-style tie break so the winner rotates across calls.
        if (this.#tieBreaker % tiedCount === 0) best = candidate;
      }
    }

    this.#tieBreaker += 1;
    return best;
  }

  reset(): void {
    this.#tieBreaker = 0;
  }
}
