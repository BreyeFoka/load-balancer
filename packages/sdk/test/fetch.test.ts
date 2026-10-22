import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createBalancer } from '../src/index.ts';
import { backend, jsonHandler, reservePort } from './helpers.ts';

describe('pool.fetch', () => {
  it('resolves a real Response from the picked backend', async () => {
    await using target = await backend(jsonHandler('a'));
    const lb = createBalancer({ pools: { api: { backends: [target.url] } } }, { autoStart: false });

    const response = await lb.pool('api').fetch('/widgets');
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { id: 'a' });
    lb.close();
  });

  it('sends request init through untouched (method, headers, body)', async () => {
    let observed: Record<string, string | undefined> = {};
    await using target = await backend((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk));
      req.on('end', () => {
        observed = { method: req.method, header: req.headers['x-test'] as string, body: raw };
        res.writeHead(200);
        res.end('ok');
      });
    });
    const lb = createBalancer({ pools: { api: { backends: [target.url] } } }, { autoStart: false });

    await lb.pool('api').fetch('/x', {
      method: 'POST',
      headers: { 'x-test': 'hi' },
      body: 'payload',
    });

    assert.deepEqual(observed, { method: 'POST', header: 'hi', body: 'payload' });
    lb.close();
  });

  it('retries a connect failure against the next backend', async () => {
    const deadPort = await reservePort();
    await using good = await backend(jsonHandler('good'));
    const lb = createBalancer(
      {
        pools: {
          api: {
            algorithm: 'round-robin',
            backends: [`127.0.0.1:${deadPort}`, good.url],
            retry: { maxAttempts: 2, on: ['connect-failure'] },
          },
        },
      },
      { autoStart: false },
    );

    const response = await lb.pool('api').fetch('/x');
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { id: 'good' });
    lb.close();
  });

  it('retries a 5xx when configured, and returns it as-is when not', async () => {
    let calls = 0;
    await using failing = await backend((_req, res) => {
      calls += 1;
      res.writeHead(503);
      res.end('unavailable');
    });
    await using good = await backend(jsonHandler('good'));

    const retrying = createBalancer(
      {
        pools: {
          api: {
            algorithm: 'round-robin',
            backends: [failing.url, good.url],
            retry: { maxAttempts: 2, on: ['5xx'] },
          },
        },
      },
      { autoStart: false },
    );
    const okResponse = await retrying.pool('api').fetch('/x');
    assert.equal(okResponse.status, 200);
    assert.equal(calls, 1);
    retrying.close();

    const nonRetrying = createBalancer(
      {
        pools: {
          api: {
            algorithm: 'round-robin',
            backends: [failing.url, good.url],
            retry: { maxAttempts: 2, on: ['connect-failure'] },
          },
        },
      },
      { autoStart: false },
    );
    // Round robin now starts on `failing` again (fresh algorithm instance).
    const failResponse = await nonRetrying.pool('api').fetch('/x');
    assert.equal(failResponse.status, 503);
    nonRetrying.close();
  });

  it('returns the last 5xx rather than throwing when retries run out of backends', async () => {
    // One backend, maxAttempts 2: attempt 1's 503 is "retried away" (excluded)
    // even though there is nowhere left to retry to. The caller should still
    // get that 503 back, not a generic "no backend available" throw.
    let calls = 0;
    await using onlyBackend = await backend((_req, res) => {
      calls += 1;
      res.writeHead(503);
      res.end('unavailable');
    });
    const lb = createBalancer(
      {
        pools: {
          api: { backends: [onlyBackend.url], retry: { maxAttempts: 2, on: ['5xx'] } },
        },
      },
      { autoStart: false },
    );

    const response = await lb.pool('api').fetch('/x');

    assert.equal(response.status, 503);
    assert.equal(calls, 1);
    lb.close();
  });

  it('throws once every backend and attempt is exhausted', async () => {
    const deadA = await reservePort();
    const deadB = await reservePort();
    const lb = createBalancer(
      {
        pools: {
          api: {
            backends: [`127.0.0.1:${deadA}`, `127.0.0.1:${deadB}`],
            retry: { maxAttempts: 2, on: ['connect-failure'] },
          },
        },
      },
      { autoStart: false },
    );

    await assert.rejects(lb.pool('api').fetch('/x'));
    lb.close();
  });
});

describe('session affinity via affinityKey', () => {
  it('sticks repeated calls with the same key to the same backend', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using c = await backend(jsonHandler('c'));
    const lb = createBalancer(
      {
        pools: {
          api: {
            algorithm: 'round-robin',
            backends: [a.url, b.url, c.url],
            session: { enabled: true },
          },
        },
      },
      { autoStart: false },
    );

    const first = await (await lb.pool('api').fetch('/x', {}, { affinityKey: 'tenant-1' })).json();
    for (let i = 0; i < 5; i++) {
      const body = await (await lb.pool('api').fetch('/x', {}, { affinityKey: 'tenant-1' })).json();
      assert.deepEqual(body, first);
    }
    lb.close();
  });

  it('different keys can land on different backends', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    const lb = createBalancer(
      {
        pools: {
          api: { algorithm: 'round-robin', backends: [a.url, b.url], session: { enabled: true } },
        },
      },
      { autoStart: false },
    );

    const first = await (await lb.pool('api').fetch('/x', {}, { affinityKey: 'k1' })).json();
    const second = await (await lb.pool('api').fetch('/x', {}, { affinityKey: 'k2' })).json();

    assert.notDeepEqual(first, second);
    lb.close();
  });
});

describe('hot reload via applyConfig', () => {
  it('picks up a new backend without losing existing pool state', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    const lb = createBalancer({ pools: { api: { backends: [a.url] } } }, { autoStart: false });

    const before = await (await lb.pool('api').fetch('/x')).json();
    assert.deepEqual(before, { id: 'a' });

    lb.applyConfig({ pools: { api: { backends: [a.url, b.url] } } });

    assert.equal(lb.pool('api').snapshot().backends.length, 2);
    lb.close();
  });

  it('reflects an algorithm change immediately', async () => {
    const lb = createBalancer({ pools: { api: { backends: ['10.0.0.1:80'] } } }, { autoStart: false });
    assert.equal(lb.pool('api').snapshot().algorithm, 'round-robin');

    lb.applyConfig({ pools: { api: { algorithm: 'peak-ewma', backends: ['10.0.0.1:80'] } } });

    assert.equal(lb.pool('api').snapshot().algorithm, 'peak-ewma');
    lb.close();
  });
});
