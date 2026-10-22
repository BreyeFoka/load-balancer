import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

export interface P2cOptions {
  /** Injectable randomness so tests are deterministic. Must return `[0, 1)`. */
  readonly rng?: () => number;
  /** Latency assumed for an unsampled backend, as in peak-EWMA. */
  readonly defaultLatencyMs?: number;
}

/**
 * Power of two choices: sample two backends at random, keep the cheaper one.
 *
 * Counter-intuitively this lands very close to true least-loaded while only
 * reading two entries, and it avoids the herding failure of global
 * least-connections in a multi-process deployment — where every replica has the
 * same stale view and stampedes the same "idle" backend simultaneously.
 *
 * This is the algorithm to prefer once the standalone proxy runs more than one
 * worker, since each worker's `inFlight` counter is only a local view.
 */
export class PowerOfTwoChoices implements Algorithm {
  readonly name = 'p2c';
  readonly #rng: () => number;
  readonly #defaultLatencyMs: number;

  constructor(options: P2cOptions = {}) {
    this.#rng = options.rng ?? Math.random;
    this.#defaultLatencyMs = options.defaultLatencyMs ?? 1;
  }

  pick(candidates: readonly AlgorithmBackendView[], ctx: PickContext): AlgorithmBackendView | null {
    const count = candidates.length;
    if (count === 0) return null;
    if (count === 1) return candidates[0] ?? null;

    const firstIndex = Math.floor(this.#rng() * count) % count;
    // Offset by 1..count-1 so the second draw is guaranteed distinct without a
    // retry loop that could spin on a pathological rng.
    const offset = 1 + (Math.floor(this.#rng() * (count - 1)) % (count - 1));
    const secondIndex = (firstIndex + offset) % count;

    const a = candidates[firstIndex];
    const b = candidates[secondIndex];
    if (!a) return b ?? null;
    if (!b) return a;

    return this.#cost(a, ctx.now) <= this.#cost(b, ctx.now) ? a : b;
  }

  #cost(backend: AlgorithmBackendView, now: number): number {
    const latency = backend.decayedLatencyMs(now) ?? this.#defaultLatencyMs;
    const weight = backend.weight > 0 ? backend.weight : 1;
    return (latency * (backend.inFlight + 1)) / weight;
  }
}
