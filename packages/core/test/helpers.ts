import type { AlgorithmBackendView } from '../src/types.ts';

/** Minimal stand-in for a Backend, so algorithm tests need no pool or clock. */
export class FakeBackend implements AlgorithmBackendView {
  // Written as plain fields rather than constructor parameter properties: those
  // are not erasable syntax, so Node's type stripping rejects them outright.
  readonly id: string;
  weight: number;
  inFlight: number;
  latencyEstimateMs: number | null;

  constructor(id: string, weight = 1, inFlight = 0, latencyMs: number | null = null) {
    this.id = id;
    this.weight = weight;
    this.inFlight = inFlight;
    this.latencyEstimateMs = latencyMs;
  }

  decayedLatencyMs(_now: number): number | null {
    return this.latencyEstimateMs;
  }
}

/** Deterministic replacement for Math.random, cycling a fixed sequence. */
export function seededRng(sequence: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = sequence[index % sequence.length] ?? 0;
    index += 1;
    return value;
  };
}

/** Count how many times each backend id was returned. */
export function tally(ids: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
  return counts;
}
