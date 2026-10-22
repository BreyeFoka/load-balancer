import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { backend, jsonHandler, startProxy, waitFor } from './helpers.ts';

describe('retries', () => {
  it('retries a connect failure against the next backend', async () => {
    await using good = await backend(jsonHandler('good'));
    // A port nothing is listening on: guaranteed ECONNREFUSED.
    const deadPort = await reservePort();

    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [`127.0.0.1:${deadPort}`, good.url],
          retry: { maxAttempts: 2, on: ['connect-failure'] },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/x`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { id: 'good' });
  });

  it('retries a 5xx when 5xx is in the retry-on list', async () => {
    let failingCalls = 0;
    await using failing = await backend((_req, res) => {
      failingCalls += 1;
      res.writeHead(503);
      res.end('unavailable');
    });
    await using good = await backend(jsonHandler('good'));

    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [failing.url, good.url],
          retry: { maxAttempts: 2, on: ['5xx'] },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/x`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { id: 'good' });
    assert.equal(failingCalls, 1);
  });

  it('does not retry a 5xx when 5xx is not in the retry-on list', async () => {
    await using failing = await backend((_req, res) => {
      res.writeHead(503);
      res.end('unavailable');
    });
    await using good = await backend(jsonHandler('good'));

    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [failing.url, good.url],
          retry: { maxAttempts: 3, on: ['connect-failure'] },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/x`);
    assert.equal(response.status, 503);
  });

  it('gives up after maxAttempts and returns a 502', async () => {
    const deadPortA = await reservePort();
    const deadPortB = await reservePort();

    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [`127.0.0.1:${deadPortA}`, `127.0.0.1:${deadPortB}`],
          retry: { maxAttempts: 2, on: ['connect-failure'] },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/x`);
    assert.equal(response.status, 502);
  });

  it('never retries a POST body larger than the buffer cap, but still forwards it whole', async () => {
    let observedLength = 0;
    let calls = 0;
    await using target = await backend((req, res) => {
      calls += 1;
      let length = 0;
      req.on('data', (chunk: Buffer) => (length += chunk.length));
      req.on('end', () => {
        observedLength = length;
        res.writeHead(503); // would normally trigger a retry
        res.end('unavailable');
      });
    });

    await using proxy = await startProxy(
      {
        version: 1,
        pools: {
          api: {
            backends: [target.url],
            retry: { maxAttempts: 3, on: ['5xx'] },
          },
        },
        listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
      },
      'web',
      { maxRetryBufferBytes: 16 },
    );

    const bigBody = 'x'.repeat(1024);
    const response = await fetch(`${proxy.url}/upload`, { method: 'POST', body: bigBody });

    assert.equal(response.status, 503);
    assert.equal(calls, 1, 'oversized body must not be retried');
    assert.equal(observedLength, bigBody.length, 'the full body still reached the backend');
  });

  it('respects the retry budget under concurrent failures', async () => {
    let calls = 0;
    await using failing = await backend((_req, res) => {
      calls += 1;
      res.writeHead(503);
      res.end('unavailable');
    });

    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          backends: [failing.url],
          retry: { maxAttempts: 5, on: ['5xx'], budgetRatio: 0.2 },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    // A single backend means every "retry" targets the same server, so total
    // calls is a direct measure of how many retries the budget allowed.
    const requestCount = 10;
    await Promise.all(Array.from({ length: requestCount }, () => fetch(`${proxy.url}/x`)));

    await waitFor(() => calls >= requestCount, 'all first attempts landed');
    // Budget caps retries to ~20% of concurrent first attempts; with only one
    // backend to retry against, that means well under 5x amplification.
    assert.ok(calls < requestCount * 3, `expected budget to limit amplification, got ${calls} calls`);
  });
});

/** Bind and immediately release a port, so we have an address nothing listens on. */
async function reservePort(): Promise<number> {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address && typeof address !== 'string' ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
