import type { AlgorithmConfig } from '../schema.ts';
import type { Algorithm } from '../types.ts';
import { ConsistentHash } from './consistent-hash.ts';
import { LeastConnections } from './least-connections.ts';
import { PeakEwma } from './peak-ewma.ts';
import { PowerOfTwoChoices } from './power-of-two-choices.ts';
import { WeightedRandom } from './random.ts';
import { RoundRobin } from './round-robin.ts';
import { WeightedRoundRobin } from './weighted-round-robin.ts';

export { ConsistentHash, LeastConnections, PeakEwma, PowerOfTwoChoices };
export { WeightedRandom, RoundRobin, WeightedRoundRobin };

export interface AlgorithmFactoryOptions {
  /** Injectable randomness, so a whole balancer can be made deterministic in tests. */
  readonly rng?: () => number;
}

/**
 * Build the algorithm described by a validated pool config.
 *
 * The switch is exhaustive against {@link AlgorithmConfig}; adding a variant to
 * the schema without handling it here is a compile error, which is exactly the
 * coupling we want between the config contract and the implementations.
 */
export function createAlgorithm(
  config: AlgorithmConfig,
  options: AlgorithmFactoryOptions = {},
): Algorithm {
  switch (config.type) {
    case 'round-robin':
      return new RoundRobin();
    case 'weighted-round-robin':
      return new WeightedRoundRobin();
    case 'least-connections':
      return new LeastConnections();
    case 'random':
      return new WeightedRandom(options.rng ? { rng: options.rng } : {});
    case 'peak-ewma':
      return new PeakEwma({ defaultLatencyMs: config.defaultLatencyMs });
    case 'p2c':
      return new PowerOfTwoChoices({
        defaultLatencyMs: config.defaultLatencyMs,
        ...(options.rng ? { rng: options.rng } : {}),
      });
    case 'consistent-hash':
      return new ConsistentHash({
        virtualNodes: config.virtualNodes,
        boundedLoadFactor: config.boundedLoadFactor,
      });
    default: {
      const exhaustive: never = config;
      throw new Error(`unhandled algorithm: ${JSON.stringify(exhaustive)}`);
    }
  }
}
