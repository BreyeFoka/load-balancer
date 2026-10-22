import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

/**
 * Plain round robin, ignoring weight and load.
 *
 * The cursor lives on the instance rather than being derived from a request
 * counter so that backends removed by health checks don't cause the rotation to
 * skip — we advance modulo the *current* candidate count.
 */
export class RoundRobin implements Algorithm {
  readonly name = 'round-robin';
  #cursor = 0;

  pick(candidates: readonly AlgorithmBackendView[], _ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;
    const index = this.#cursor % candidates.length;
    this.#cursor = (this.#cursor + 1) % candidates.length;
    return candidates[index] ?? null;
  }

  reset(): void {
    this.#cursor = 0;
  }
}
