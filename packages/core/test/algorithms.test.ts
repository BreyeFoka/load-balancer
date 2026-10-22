import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ConsistentHash } from '../src/algorithms/consistent-hash.ts';
import { LeastConnections } from '../src/algorithms/least-connections.ts';
import { PeakEwma } from '../src/algorithms/peak-ewma.ts';
import { PowerOfTwoChoices } from '../src/algorithms/power-of-two-choices.ts';
import { RoundRobin } from '../src/algorithms/round-robin.ts';
import { WeightedRoundRobin } from '../src/algorithms/weighted-round-robin.ts';
import type { PickContext } from '../src/types.ts';
import { FakeBackend, seededRng, tally } from './helpers.ts';

const ctx: PickContext = { now: 1_000 };

describe('RoundRobin', () => {
  it('cycles every backend exactly once per lap', () => {
    const algorithm = new RoundRobin();
    const backends = [new FakeBackend('a'), new FakeBackend('b'), new FakeBackend('c')];

    const picks = Array.from({ length: 6 }, () => algorithm.pick(backends, ctx)?.id);
    assert.deepEqual(picks, ['a', 'b', 'c', 'a', 'b', 'c']);
  });

  it('returns null for an empty candidate set', () => {
    assert.equal(new RoundRobin().pick([], ctx), null);
  });
});

describe('WeightedRoundRobin', () => {
  it('honours weights over a full cycle', () => {
    const algorithm = new WeightedRoundRobin();
    const backends = [new FakeBackend('a', 3), new FakeBackend('b', 1), new FakeBackend('c', 1)];

    const picks = Array.from({ length: 50 }, () => algorithm.pick(backends, ctx)?.id ?? '');
    const counts = tally(picks);

    assert.equal(counts['a'], 30);
    assert.equal(counts['b'], 10);
    assert.equal(counts['c'], 10);
  });

  it('interleaves rather than emitting a run of the heaviest backend', () => {
    const algorithm = new WeightedRoundRobin();
    const backends = [new FakeBackend('a', 3), new FakeBackend('b', 1), new FakeBackend('c', 1)];

    const picks = Array.from({ length: 5 }, () => algorithm.pick(backends, ctx)?.id ?? '');

    // The naive implementation would produce a,a,a,b,c — a burst onto `a`.
    assert.notDeepEqual(picks.slice(0, 3), ['a', 'a', 'a']);
    assert.deepEqual(tally(picks), { a: 3, b: 1, c: 1 });
  });
});

describe('LeastConnections', () => {
  it('picks the least loaded backend', () => {
    const algorithm = new LeastConnections();
    const backends = [
      new FakeBackend('a', 1, 5),
      new FakeBackend('b', 1, 2),
      new FakeBackend('c', 1, 9),
    ];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'b');
  });

  it('normalises load by weight', () => {
    const algorithm = new LeastConnections();
    // `a` has more connections but four times the capacity: 8/4 < 3/1.
    const backends = [new FakeBackend('a', 4, 8), new FakeBackend('b', 1, 3)];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'a');
  });

  it('rotates between tied backends instead of pinning the first', () => {
    const algorithm = new LeastConnections();
    const backends = [new FakeBackend('a'), new FakeBackend('b'), new FakeBackend('c')];

    const picks = Array.from({ length: 3 }, () => algorithm.pick(backends, ctx)?.id ?? '');
    assert.equal(new Set(picks).size > 1, true, `expected rotation, got ${picks.join(',')}`);
  });
});

describe('PeakEwma', () => {
  it('prefers the faster backend when concurrency is equal', () => {
    const algorithm = new PeakEwma();
    const backends = [new FakeBackend('slow', 1, 1, 200), new FakeBackend('fast', 1, 1, 20)];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'fast');
  });

  it('avoids a fast backend that is already saturated', () => {
    const algorithm = new PeakEwma();
    // fast: 20 * (10+1) = 220. steady: 50 * (1+1) = 100.
    const backends = [new FakeBackend('fast', 1, 10, 20), new FakeBackend('steady', 1, 1, 50)];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'steady');
  });

  it('treats an unsampled backend optimistically so it can warm up', () => {
    const algorithm = new PeakEwma({ defaultLatencyMs: 1 });
    const backends = [new FakeBackend('known', 1, 0, 100), new FakeBackend('new', 1, 0, null)];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'new');
  });
});

describe('PowerOfTwoChoices', () => {
  it('always samples two distinct backends', () => {
    // An rng that returns 0 forever would collide on index 0 without the offset.
    const algorithm = new PowerOfTwoChoices({ rng: seededRng([0]) });
    const backends = [new FakeBackend('a', 1, 9, 10), new FakeBackend('b', 1, 0, 10)];

    assert.equal(algorithm.pick(backends, ctx)?.id, 'b');
  });

  it('keeps the cheaper of the two samples', () => {
    const algorithm = new PowerOfTwoChoices({ rng: seededRng([0, 0.99]) });
    const backends = [
      new FakeBackend('a', 1, 0, 100),
      new FakeBackend('b', 1, 0, 50),
      new FakeBackend('c', 1, 0, 10),
    ];

    // firstIndex = 0 (a), offset lands on c; c is cheapest of the pair.
    assert.equal(algorithm.pick(backends, ctx)?.id, 'c');
  });
});

describe('ConsistentHash', () => {
  const makePool = () => [new FakeBackend('a'), new FakeBackend('b'), new FakeBackend('c')];

  it('routes the same key to the same backend', () => {
    const algorithm = new ConsistentHash();
    const backends = makePool();

    const first = algorithm.pick(backends, { now: 0, hashKey: 'user-42' })?.id;
    for (let i = 0; i < 20; i++) {
      assert.equal(algorithm.pick(backends, { now: 0, hashKey: 'user-42' })?.id, first);
    }
  });

  it('remaps only a small fraction of keys when a backend is removed', () => {
    const algorithm = new ConsistentHash();
    const before = makePool();
    const keys = Array.from({ length: 1_000 }, (_, i) => `key-${i}`);

    const original = new Map(
      keys.map((key) => [key, algorithm.pick(before, { now: 0, hashKey: key })?.id] as const),
    );

    // Drop `c`; strict hashing (modulo N) would remap roughly two thirds.
    const after = before.filter((backend) => backend.id !== 'c');
    let moved = 0;
    for (const key of keys) {
      const next = algorithm.pick(after, { now: 0, hashKey: key })?.id;
      if (next !== original.get(key)) moved += 1;
    }

    assert.ok(moved < keys.length * 0.45, `remapped ${moved}/${keys.length} keys`);
  });

  it('distributes keys across the whole pool', () => {
    const algorithm = new ConsistentHash({ boundedLoadFactor: null });
    const backends = makePool();

    const picks = Array.from(
      { length: 3_000 },
      (_, i) => algorithm.pick(backends, { now: 0, hashKey: `k${i}` })?.id ?? '',
    );
    const counts = tally(picks);

    for (const backend of backends) {
      const share = (counts[backend.id] ?? 0) / picks.length;
      assert.ok(share > 0.2 && share < 0.47, `${backend.id} took ${(share * 100).toFixed(1)}%`);
    }
  });

  it('spills to the next backend once the home backend is over the load bound', () => {
    const algorithm = new ConsistentHash({ boundedLoadFactor: 1.25 });
    const backends = makePool();
    const key = 'hot-key';

    const picked = algorithm.pick(backends, { now: 0, hashKey: key });
    assert.ok(picked);
    // `pick` hands back the read-only algorithm view, so reach through to the
    // concrete fake to mutate load.
    const home = backends.find((backend) => backend.id === picked.id)!;

    // Pile load onto the home backend; bounded load must divert the next pick.
    home.inFlight = 50;
    const diverted = algorithm.pick(backends, { now: 0, hashKey: key });

    assert.notEqual(diverted?.id, home.id);
  });

  it('falls back to least-loaded when no key is available', () => {
    const algorithm = new ConsistentHash();
    const backends = [new FakeBackend('a', 1, 7), new FakeBackend('b', 1, 1)];

    assert.equal(algorithm.pick(backends, { now: 0 })?.id, 'b');
  });
});
