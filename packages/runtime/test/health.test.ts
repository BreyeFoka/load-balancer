import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Pool, poolSchema } from '@balancer/core';

import { HealthChecker, type HealthTransition } from '../src/health/checker.ts';
import { ScriptedProbe, waitFor } from './helpers.ts';

function makePool(backends = ['10.0.0.1:80', '10.0.0.2:80']) {
  const config = poolSchema.parse({
    backends,
    healthCheck: {
      type: 'tcp',
      intervalMs: 10,
      timeoutMs: 50,
      healthyThreshold: 2,
      unhealthyThreshold: 2,
    },
  });
  return { pool: new Pool('api', config), config };
}

/** Deterministic: no start-up jitter, so the first probe fires immediately. */
const NO_JITTER = () => 0;

describe('HealthChecker', () => {
  it('marks a backend healthy only after healthyThreshold successes', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });
    const backend = pool.backends[0]!;

    await checker.checkAll();
    assert.equal(backend.health, 'unknown', 'one success is not enough');

    await checker.checkAll();
    assert.equal(backend.health, 'healthy');

    checker.stop();
  });

  it('marks a backend unhealthy only after unhealthyThreshold failures', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    probe.setDefault(false);
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });
    const backend = pool.backends[0]!;

    await checker.checkAll();
    assert.equal(backend.health, 'unknown');

    await checker.checkAll();
    assert.equal(backend.health, 'unhealthy');

    checker.stop();
  });

  it('resets the counter on any opposite result, so flapping does not accumulate', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });
    const backend = pool.backends[0]!;

    probe.setDefault(false);
    await checker.checkAll();
    probe.setDefault(true);
    await checker.checkAll();
    probe.setDefault(false);
    await checker.checkAll();

    // fail, ok, fail — never two of the same in a row, so no transition.
    assert.equal(backend.health, 'unknown');

    checker.stop();
  });

  it('emits a transition with both states and the failure detail', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    probe.setDefault(false);
    const transitions: HealthTransition[] = [];
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
      onTransition: (transition) => void transitions.push(transition),
    });

    await checker.checkAll();
    await checker.checkAll();

    assert.equal(transitions.length, 1);
    assert.deepEqual(
      { from: transitions[0]?.from, to: transitions[0]?.to, pool: transitions[0]?.pool },
      { from: 'unknown', to: 'unhealthy', pool: 'api' },
    );
    assert.equal(transitions[0]?.detail, 'scripted');

    checker.stop();
  });

  it('clears an outlier ejection when a backend passes checks again', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });
    const backend = pool.backends[0]!;

    // Simulate live traffic having ejected it with a long backoff.
    backend.ejectedUntil = Date.now() + 300_000;
    backend.consecutiveFailures = 9;

    await checker.checkAll();
    await checker.checkAll();

    assert.equal(backend.health, 'healthy');
    assert.equal(backend.ejectedUntil, 0, 'a proven-healthy backend must not stay dark');
    assert.equal(backend.consecutiveFailures, 0);

    checker.stop();
  });

  it('never drags a draining backend back into rotation', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });
    const backend = pool.backends[0]!;
    backend.setHealth('draining');

    await checker.checkAll();
    await checker.checkAll();
    await checker.checkAll();

    assert.equal(backend.health, 'draining');

    checker.stop();
  });

  it('probes on an interval once started', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });

    checker.start();
    try {
      await waitFor(() => probe.calls.length >= 3, 'repeated probes');
      await waitFor(() => pool.backends[0]!.health === 'healthy', 'became healthy');
    } finally {
      checker.stop();
    }
  });

  it('stops probing after stop', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });

    checker.start();
    await waitFor(() => probe.calls.length >= 2, 'probes started');
    checker.stop();

    const countAtStop = probe.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.ok(
      probe.calls.length <= countAtStop + 1,
      `expected probing to stop, saw ${probe.calls.length - countAtStop} more`,
    );
  });

  it('starts checking a backend added by a config reload', async () => {
    const { pool, config } = makePool(['10.0.0.1:80']);
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });

    checker.start();
    try {
      await waitFor(() => probe.calls.length >= 1, 'first backend probed');

      pool.updateBackends([
        ...pool.backends.map((backend) => backend.spec),
        { id: '10.0.0.5:80', host: '10.0.0.5', port: 80, weight: 1, tls: false, metadata: {} },
      ]);
      checker.sync();

      await waitFor(
        () => probe.calls.includes('10.0.0.5:80'),
        'newly added backend gets probed',
      );
    } finally {
      checker.stop();
    }
  });

  it('stops checking a backend removed by a config reload', async () => {
    const { pool, config } = makePool();
    const probe = new ScriptedProbe();
    const checker = new HealthChecker(pool, config.healthCheck!, {
      probe: probe.probe,
      rng: NO_JITTER,
    });

    checker.start();
    try {
      await waitFor(() => probe.calls.includes('10.0.0.2:80'), 'both backends probed');

      pool.updateBackends([pool.backends[0]!.spec]);
      checker.sync();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const countAfterSync = probe.calls.filter((id) => id === '10.0.0.2:80').length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      const countNow = probe.calls.filter((id) => id === '10.0.0.2:80').length;

      assert.equal(countNow, countAfterSync, 'removed backend is no longer probed');
    } finally {
      checker.stop();
    }
  });
});
