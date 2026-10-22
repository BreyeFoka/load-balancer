import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Balancer } from '../src/balancer.ts';
import { makeConfig, ScriptedProbe, waitFor } from './helpers.ts';

describe('Balancer construction', () => {
  it('creates a pool per config entry', () => {
    const balancer = new Balancer(
      makeConfig({
        pools: { api: { backends: ['10.0.0.1:80'] }, jobs: { backends: ['10.0.0.9:90'] } },
      }),
    );

    assert.deepEqual([...balancer.pools.keys()].sort(), ['api', 'jobs']);
    assert.equal(balancer.getPool('api')?.backends.length, 1);
  });

  it('can pick through a pool without any listeners, as the SDK does', () => {
    const balancer = new Balancer(
      makeConfig({ pools: { api: { backends: ['10.0.0.1:80'] } }, listeners: [] }),
    );

    const result = balancer.getPool('api')!.pick({ now: Date.now() });
    assert.equal(result.ok, true);
  });
});

describe('Balancer.apply', () => {
  it('is a no-op for an unchanged config', () => {
    const balancer = new Balancer(makeConfig());
    const poolBefore = balancer.getPool('api');

    const diff = balancer.apply(makeConfig());

    assert.equal(diff.isEmpty, true);
    assert.equal(balancer.getPool('api'), poolBefore, 'pool object was not recreated');
  });

  it('adds and removes pools', () => {
    const balancer = new Balancer(makeConfig());

    balancer.apply(
      makeConfig({
        pools: { api: { backends: ['10.0.0.1:8080'] }, jobs: { backends: ['10.0.0.9:9000'] } },
      }),
    );
    assert.ok(balancer.getPool('jobs'));

    balancer.apply(
      makeConfig({ pools: { jobs: { backends: ['10.0.0.9:9000'] } }, listeners: [] }),
    );
    assert.equal(balancer.getPool('api'), undefined);
    assert.ok(balancer.getPool('jobs'));
  });

  it('preserves health and latency for backends that survive a reload', () => {
    const balancer = new Balancer(makeConfig());
    const pool = balancer.getPool('api')!;
    const backend = pool.backends[0]!;

    backend.setHealth('healthy');
    backend.acquire();
    backend.release({ ok: true, latencyMs: 37 }, Date.now());

    // Add a second backend — the kind of edit made constantly in the UI.
    balancer.apply(
      makeConfig({ pools: { api: { backends: ['10.0.0.1:8080', '10.0.0.2:8080'] } } }),
    );

    const survivor = balancer.getPool('api')!.find('10.0.0.1:8080');
    assert.equal(survivor, backend, 'the same Backend instance is reused');
    assert.equal(survivor?.health, 'healthy');
    assert.equal(survivor?.latencyEstimateMs, 37);
    assert.equal(balancer.getPool('api')!.backends.length, 2);
  });

  it('applies a weight change to a surviving backend', () => {
    const balancer = new Balancer(makeConfig());

    balancer.apply(
      makeConfig({
        pools: { api: { backends: [{ host: '10.0.0.1', port: 8080, weight: 7 }] } },
      }),
    );

    assert.equal(balancer.getPool('api')!.backends[0]?.weight, 7);
  });

  it('swaps the algorithm in place', () => {
    const balancer = new Balancer(makeConfig());
    assert.equal(balancer.getPool('api')!.algorithmName, 'round-robin');

    balancer.apply(
      makeConfig({ pools: { api: { algorithm: 'peak-ewma', backends: ['10.0.0.1:8080'] } } }),
    );

    assert.equal(balancer.getPool('api')!.algorithmName, 'peak-ewma');
  });

  it('applies a policy change without disturbing backends', () => {
    const balancer = new Balancer(makeConfig());
    const backend = balancer.getPool('api')!.backends[0]!;
    backend.setHealth('healthy');

    balancer.apply(
      makeConfig({
        pools: {
          api: {
            backends: ['10.0.0.1:8080'],
            outlierDetection: { consecutiveFailures: 2 },
          },
        },
      }),
    );

    assert.equal(balancer.getPool('api')!.config.outlierDetection.consecutiveFailures, 2);
    assert.equal(balancer.getPool('api')!.backends[0], backend);
    assert.equal(backend.health, 'healthy');
  });

  it('reports what changed through onConfigApplied', () => {
    const applied: string[][] = [];
    const balancer = new Balancer(makeConfig(), {
      onConfigApplied: (diff) => void applied.push([...diff.poolsAdded]),
    });

    balancer.apply(
      makeConfig({
        pools: { api: { backends: ['10.0.0.1:8080'] }, jobs: { backends: ['10.0.0.9:9000'] } },
      }),
    );

    assert.deepEqual(applied, [['jobs']]);
  });

  it('exposes updated listeners for the data plane', () => {
    const balancer = new Balancer(makeConfig());

    balancer.apply(
      makeConfig({
        listeners: [
          { name: 'web', protocol: 'http', bind: { port: 8080 }, defaultPool: 'api' },
          { name: 'pg', protocol: 'tcp', bind: { port: 5432 }, pool: 'api' },
        ],
      }),
    );

    assert.deepEqual(
      balancer.listeners.map((listener) => listener.name),
      ['web', 'pg'],
    );
  });
});

describe('Balancer health lifecycle', () => {
  const withHealthCheck = (backends: string[]) =>
    makeConfig({
      pools: {
        api: {
          backends,
          healthCheck: { type: 'tcp', intervalMs: 10, healthyThreshold: 1 },
        },
      },
    });

  it('starts health checking only after start()', async () => {
    const probe = new ScriptedProbe();
    const balancer = new Balancer(withHealthCheck(['10.0.0.1:8080']), {
      probe: probe.probe,
      rng: () => 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(probe.calls.length, 0, 'no probes before start');

    balancer.start();
    try {
      await waitFor(() => probe.calls.length > 0, 'probes after start');
    } finally {
      balancer.stop();
    }
  });

  it('health checks a pool added by a reload', async () => {
    const probe = new ScriptedProbe();
    const balancer = new Balancer(withHealthCheck(['10.0.0.1:8080']), {
      probe: probe.probe,
      rng: () => 0,
    });
    balancer.start();

    try {
      await waitFor(() => probe.calls.length > 0, 'initial pool probed');

      balancer.apply(
        makeConfig({
          pools: {
            api: { backends: ['10.0.0.1:8080'], healthCheck: { type: 'tcp', intervalMs: 10 } },
            jobs: { backends: ['10.0.0.9:9000'], healthCheck: { type: 'tcp', intervalMs: 10 } },
          },
        }),
      );

      await waitFor(() => probe.calls.includes('10.0.0.9:9000'), 'new pool probed');
    } finally {
      balancer.stop();
    }
  });

  it('reports health transitions', async () => {
    const probe = new ScriptedProbe();
    const transitions: string[] = [];
    const balancer = new Balancer(withHealthCheck(['10.0.0.1:8080']), {
      probe: probe.probe,
      rng: () => 0,
      onHealthTransition: (transition) =>
        void transitions.push(`${transition.backendId}:${transition.to}`),
    });

    balancer.start();
    try {
      await waitFor(() => transitions.includes('10.0.0.1:8080:healthy'), 'healthy transition');
    } finally {
      balancer.stop();
    }
  });

  it('stops probing a pool removed by a reload', async () => {
    const probe = new ScriptedProbe();
    const balancer = new Balancer(
      makeConfig({
        pools: {
          api: { backends: ['10.0.0.1:8080'], healthCheck: { type: 'tcp', intervalMs: 10 } },
          jobs: { backends: ['10.0.0.9:9000'], healthCheck: { type: 'tcp', intervalMs: 10 } },
        },
      }),
      { probe: probe.probe, rng: () => 0 },
    );
    balancer.start();

    try {
      await waitFor(() => probe.calls.includes('10.0.0.9:9000'), 'both pools probed');

      balancer.apply(withHealthCheck(['10.0.0.1:8080']));
      await new Promise((resolve) => setTimeout(resolve, 20));

      const countAfter = probe.calls.filter((id) => id === '10.0.0.9:9000').length;
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(
        probe.calls.filter((id) => id === '10.0.0.9:9000').length,
        countAfter,
        'removed pool is no longer probed',
      );
    } finally {
      balancer.stop();
    }
  });

  it('snapshots pools and listeners for the control API', () => {
    const balancer = new Balancer(makeConfig());
    const snapshot = balancer.snapshot();

    assert.equal(snapshot.pools[0]?.name, 'api');
    assert.equal(snapshot.pools[0]?.algorithm, 'round-robin');
    assert.equal(snapshot.pools[0]?.backends[0]?.health, 'unknown');
    assert.equal(snapshot.listeners[0]?.bind, '0.0.0.0:8080');
    assert.equal(snapshot.started, false);
  });
});
