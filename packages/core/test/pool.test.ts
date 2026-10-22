import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Pool } from '../src/pool.ts';
import { poolSchema } from '../src/schema.ts';

/** Build a validated pool config so tests exercise the same defaults as runtime. */
function makePool(overrides: Record<string, unknown> = {}, now = () => 1_000) {
  const config = poolSchema.parse({
    algorithm: 'round-robin',
    backends: ['10.0.0.1:80', '10.0.0.2:80', '10.0.0.3:80'],
    ...overrides,
  });
  return new Pool('test', config, { now });
}

describe('Pool eligibility', () => {
  it('serves unknown-health backends when optimisticStart is on', () => {
    const pool = makePool();
    const result = pool.pick({ now: 1_000 });

    assert.equal(result.ok, true);
  });

  it('refuses to serve unknown-health backends when optimisticStart is off', () => {
    const pool = makePool({ optimisticStart: false });
    const result = pool.pick({ now: 1_000 });

    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, 'all-unhealthy');
  });

  it('skips backends at their concurrency limit', () => {
    const pool = makePool({ maxConcurrentPerBackend: 1 });
    for (const backend of pool.backends) backend.acquire();

    const result = pool.pick({ now: 1_000 });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, 'all-at-capacity');
  });

  it('never returns a backend the caller excluded', () => {
    const pool = makePool();
    const exclude = new Set([pool.backends[0]!.id, pool.backends[1]!.id]);

    for (let i = 0; i < 10; i++) {
      const result = pool.pick({ now: 1_000, exclude });
      assert.equal(result.ok && result.backend.id, pool.backends[2]!.id);
    }
  });

  it('reports no-backends distinctly from all-unhealthy', () => {
    const pool = makePool();
    pool.updateBackends([]);

    const result = pool.pick({ now: 1_000 });
    assert.equal(result.ok === false && result.reason, 'no-backends');
  });
});

describe('Pool session affinity', () => {
  it('honours the pinned backend when it is eligible', () => {
    const pool = makePool();
    const pinned = pool.backends[2]!;

    for (let i = 0; i < 5; i++) {
      const result = pool.pick({ now: 1_000, preferBackendId: pinned.id });
      assert.equal(result.ok && result.backend.id, pinned.id);
    }
  });

  it('fails over to the algorithm when the pinned backend is gone', () => {
    const pool = makePool();
    const result = pool.pick({ now: 1_000, preferBackendId: 'not-a-backend' });

    assert.equal(result.ok, true);
  });

  it('fails the request instead when failover is disabled', () => {
    const pool = makePool({ session: { enabled: true, failoverOnUnavailable: false } });
    const result = pool.pick({ now: 1_000, preferBackendId: 'not-a-backend' });

    assert.equal(result.ok, false);
  });
});

describe('Pool outlier detection', () => {
  const failure = { ok: false as const, latencyMs: 5 };
  const success = { ok: true as const, latencyMs: 5 };

  it('ejects a backend after consecutive failures', () => {
    let clock = 1_000;
    const pool = makePool(
      { outlierDetection: { consecutiveFailures: 3, maxEjectionPercent: 50 } },
      () => clock,
    );
    const backend = pool.backends[0]!;

    for (let i = 0; i < 3; i++) {
      backend.acquire();
      pool.release(backend, failure);
    }

    assert.ok(backend.ejectedUntil > clock);
    assert.equal(backend.isEligible(clock, true), false);
  });

  it('returns an ejected backend to rotation once the timer expires', () => {
    let clock = 1_000;
    const pool = makePool(
      { outlierDetection: { consecutiveFailures: 1, baseEjectionMs: 30_000 } },
      () => clock,
    );
    const backend = pool.backends[0]!;

    pool.release(backend, failure);
    assert.equal(backend.isEligible(clock, true), false);

    clock += 30_001;
    assert.equal(backend.isEligible(clock, true), true);
  });

  it('backs off exponentially for a repeatedly failing backend', () => {
    let clock = 1_000;
    const pool = makePool(
      { outlierDetection: { consecutiveFailures: 1, baseEjectionMs: 1_000, maxEjectionMs: 60_000 } },
      () => clock,
    );
    const backend = pool.backends[0]!;

    pool.release(backend, failure);
    const first = backend.ejectedUntil - clock;

    clock += first + 1;
    pool.release(backend, failure);
    const second = backend.ejectedUntil - clock;

    assert.equal(first, 1_000);
    assert.equal(second, 2_000);
  });

  it('caps the ejection backoff at maxEjectionMs', () => {
    let clock = 1_000;
    const pool = makePool(
      { outlierDetection: { consecutiveFailures: 1, baseEjectionMs: 1_000, maxEjectionMs: 4_000 } },
      () => clock,
    );
    const backend = pool.backends[0]!;

    for (let i = 0; i < 10; i++) {
      pool.release(backend, failure);
      clock = backend.ejectedUntil + 1;
    }

    pool.release(backend, failure);
    assert.equal(backend.ejectedUntil - clock, 4_000);
  });

  it('never ejects more than maxEjectionPercent of the pool', () => {
    const clock = 1_000;
    const pool = makePool(
      { outlierDetection: { consecutiveFailures: 1, maxEjectionPercent: 50 } },
      () => clock,
    );

    // Fail every backend, as a shared-dependency outage would.
    for (const backend of pool.backends) pool.release(backend, failure);

    const ejected = pool.backends.filter((backend) => backend.ejectedUntil > clock).length;
    assert.equal(ejected, 1, 'floor(3 * 50%) = 1 backend may be ejected');
    assert.equal(pool.pick({ now: clock }).ok, true, 'pool must still serve traffic');
  });

  it('clears the ejection when a probe succeeds', () => {
    const clock = 1_000;
    const pool = makePool({ outlierDetection: { consecutiveFailures: 1 } }, () => clock);
    const backend = pool.backends[0]!;

    pool.release(backend, failure);
    assert.ok(backend.ejectedUntil > clock);

    pool.release(backend, success);
    assert.equal(backend.ejectedUntil, 0);
  });
});

describe('Pool reconfiguration', () => {
  it('preserves runtime state for backends that survive a reload', () => {
    const pool = makePool();
    const survivor = pool.backends[0]!;
    survivor.acquire();
    survivor.release({ ok: true, latencyMs: 42 }, 1_000);
    survivor.setHealth('healthy');

    pool.updateBackends([
      { ...survivor.spec },
      {
        id: '10.0.0.9:80',
        host: '10.0.0.9',
        port: 80,
        weight: 1,
        tls: false,
        metadata: {},
      },
    ]);

    const kept = pool.find(survivor.id);
    assert.equal(kept, survivor, 'same object, so latency and health survive');
    assert.equal(kept?.health, 'healthy');
    assert.equal(kept?.latencyEstimateMs, 42);
    assert.equal(pool.backends.length, 2);
  });
});

describe('Backend latency tracking', () => {
  it('decays a stale estimate toward zero so quiet backends recover', () => {
    const pool = makePool({ algorithm: { type: 'peak-ewma', halfLifeMs: 1_000 } });
    const backend = pool.backends[0]!;

    backend.release({ ok: true, latencyMs: 500 }, 0);
    assert.equal(backend.decayedLatencyMs(0), 500);

    const later = backend.decayedLatencyMs(5_000)!;
    assert.ok(later < 10, `expected heavy decay after 5 half-lives, got ${later}`);
  });
});
