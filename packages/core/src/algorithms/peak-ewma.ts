import type { Algorithm, AlgorithmBackendView, PickContext } from '../types.ts';

export interface PeakEwmaOptions {
  /**
   * Latency in ms assumed for a backend with no samples yet.
   *
   * Set this *low* to make new backends attractive (fast ramp-in, risky), or
   * high to make them cautious. The default is deliberately optimistic so a
   * freshly added backend actually receives the traffic it needs to be measured.
   */
  readonly defaultLatencyMs?: number;
}

/**
 * Peak EWMA — cost is `decayedLatency * (inFlight + 1)`, lowest wins.
 *
 * This is the strongest general-purpose choice when backends are heterogeneous
 * (different hardware, noisy neighbours, JIT warmup). Least-connections alone
 * can't tell a backend that is slow from one that is merely busy; multiplying
 * the latency estimate by projected concurrency captures both, and the `+1`
 * accounts for the request being placed.
 */
export class PeakEwma implements Algorithm {
  readonly name = 'peak-ewma';
  readonly #defaultLatencyMs: number;
  #tieBreaker = 0;

  constructor(options: PeakEwmaOptions = {}) {
    this.#defaultLatencyMs = options.defaultLatencyMs ?? 1;
  }

  pick(candidates: readonly AlgorithmBackendView[], ctx: PickContext): AlgorithmBackendView | null {
    if (candidates.length === 0) return null;

    let best: AlgorithmBackendView | null = null;
    let bestCost = Infinity;
    let tiedCount = 0;

    for (const candidate of candidates) {
      const latency = candidate.decayedLatencyMs(ctx.now) ?? this.#defaultLatencyMs;
      const weight = candidate.weight > 0 ? candidate.weight : 1;
      const cost = (latency * (candidate.inFlight + 1)) / weight;

      if (cost < bestCost) {
        bestCost = cost;
        best = candidate;
        tiedCount = 1;
      } else if (cost === bestCost) {
        tiedCount += 1;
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
