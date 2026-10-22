import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

export interface RandomOptions {
  /** Injectable randomness so tests are deterministic. Must return `[0, 1)`. */
  readonly rng?: () => number;
}

/**
 * Weighted random selection.
 *
 * Stateless, so it is the correct baseline for multi-process deployments where
 * a shared cursor would be meaningless — and a useful control when measuring
 * whether a smarter algorithm actually earns its complexity.
 */
export class WeightedRandom implements Algorithm {
  readonly name = 'random';
  readonly #rng: () => number;

  constructor(options: RandomOptions = {}) {
    this.#rng = options.rng ?? Math.random;
  }

  pick(candidates: readonly AlgorithmBackendView[], _ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;

    let total = 0;
    for (const candidate of candidates) total += candidate.weight > 0 ? candidate.weight : 1;

    let target = this.#rng() * total;
    for (const candidate of candidates) {
      target -= candidate.weight > 0 ? candidate.weight : 1;
      if (target < 0) return candidate;
    }
    return candidates[candidates.length - 1] ?? null;
  }
}
