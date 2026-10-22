import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createBalancer, NoBackendAvailableError } from '../src/index.ts';
import { backend, jsonHandler } from './helpers.ts';

describe('pick', () => {
  it('returns a usable backend handle with host/port/tls', async () => {
    await using target = await backend(jsonHandler('a'));
    const lb = createBalancer({ pools: { api: { backends: [target.url] } } });

    const picked = lb.pool('api').pick();

    assert.equal(picked.ok, true);
    if (picked.ok) {
      assert.equal(picked.backend.host, '127.0.0.1');
      assert.equal(picked.backend.port, target.port);
      assert.equal(picked.backend.tls, false);
      picked.release({ ok: true });
    }
    lb.close();
  });

  it('reports failure with a reason when the pool has no eligible backend', async () => {
    const lb = createBalancer({
      pools: { api: { backends: ['10.0.0.1:80'], optimisticStart: false } },
    });

    const picked = lb.pool('api').pick();
    assert.equal(picked.ok, false);
    if (!picked.ok) assert.match(picked.reason, /unhealthy/);
    lb.close();
  });

  it('feeds outlier detection from manually reported outcomes', async () => {
    const lb = createBalancer({
      pools: {
        api: {
          backends: ['10.0.0.1:80', '10.0.0.2:80'],
          outlierDetection: { consecutiveFailures: 2, baseEjectionMs: 60_000 },
        },
      },
    });
    const pool = lb.pool('api');

    for (let i = 0; i < 2; i++) {
      const picked = pool.pick({ exclude: new Set(['10.0.0.2:80']) });
      if (picked.ok) picked.release({ ok: false });
    }

    const snapshot = pool.snapshot();
    const ejected = snapshot.backends.find((b) => b.id === '10.0.0.1:80');
    assert.equal(ejected?.ejected, true);
    lb.close();
  });

  it('throws immediately for an unknown pool name', () => {
    const lb = createBalancer({ pools: { api: { backends: ['10.0.0.1:80'] } } });
    assert.throws(() => lb.pool('nope'), /no pool named "nope"/);
    lb.close();
  });

  it('ignores a second release call rather than throwing', async () => {
    await using target = await backend(jsonHandler('a'));
    const lb = createBalancer({ pools: { api: { backends: [target.url] } } });

    const picked = lb.pool('api').pick();
    assert.equal(picked.ok, true);
    if (picked.ok) {
      picked.release({ ok: true });
      assert.doesNotThrow(() => picked.release({ ok: true }));
    }
    lb.close();
  });
});

describe('run', () => {
  it('returns the function result on success', async () => {
    const lb = createBalancer({ pools: { api: { backends: ['10.0.0.1:80'] } } });

    const result = await lb.pool('api').run((backendHandle) => `hit ${backendHandle.id}`);

    assert.equal(result, 'hit 10.0.0.1:80');
    lb.close();
  });

  it('retries against a different backend when fn throws', async () => {
    const lb = createBalancer({
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: ['10.0.0.1:80', '10.0.0.2:80'],
          retry: { maxAttempts: 2 },
        },
      },
    });

    const tried: string[] = [];
    const result = await lb.pool('api').run((backendHandle) => {
      tried.push(backendHandle.id);
      if (tried.length === 1) throw new Error('simulated failure');
      return 'ok';
    });

    assert.equal(result, 'ok');
    assert.deepEqual(tried, ['10.0.0.1:80', '10.0.0.2:80']);
    lb.close();
  });

  it('throws the last error once attempts are exhausted', async () => {
    const lb = createBalancer({
      pools: { api: { backends: ['10.0.0.1:80', '10.0.0.2:80'], retry: { maxAttempts: 2 } } },
    });

    await assert.rejects(
      lb.pool('api').run(() => {
        throw new Error('always fails');
      }),
      /always fails/,
    );
    lb.close();
  });

  it('surfaces the real failure, not a generic no-backend error, when a single backend runs out of retries', async () => {
    // One backend, maxAttempts 2: attempt 1's failure excludes the only
    // backend, so attempt 2's pick() has nothing left to try. The caller
    // should still see *why* it failed, not "no backend available".
    const lb = createBalancer({
      pools: { api: { backends: ['10.0.0.1:80'], retry: { maxAttempts: 2 } } },
    });

    await assert.rejects(
      lb.pool('api').run(() => {
        throw new Error('the real reason');
      }),
      /the real reason/,
    );
    lb.close();
  });

  it('throws NoBackendAvailableError when the pool starts empty', async () => {
    const lb = createBalancer({
      pools: { api: { backends: ['10.0.0.1:80'], optimisticStart: false } },
    });

    await assert.rejects(
      lb.pool('api').run(() => 'unreachable'),
      NoBackendAvailableError,
    );
    lb.close();
  });

  it('marks a failing backend unhealthy via outlier detection across calls', async () => {
    const lb = createBalancer({
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: ['10.0.0.1:80', '10.0.0.2:80'],
          outlierDetection: { consecutiveFailures: 1, baseEjectionMs: 60_000 },
          retry: { enabled: false },
        },
      },
    });
    const pool = lb.pool('api');
    const attempt = (backendHandle: { id: string }) => {
      if (backendHandle.id === '10.0.0.1:80') throw new Error('down');
      return 'ok';
    };

    // Round robin: call 1 lands on the failing backend and rejects (no
    // retries), call 2 lands on the healthy one and succeeds.
    await assert.rejects(pool.run(attempt), /down/);
    assert.equal(await pool.run(attempt), 'ok');

    const snapshot = pool.snapshot();
    assert.equal(snapshot.backends.find((b) => b.id === '10.0.0.1:80')?.ejected, true);
    lb.close();
  });
});
