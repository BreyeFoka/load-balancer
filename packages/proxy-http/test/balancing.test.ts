import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { backend, jsonHandler, startProxy } from './helpers.ts';

describe('load distribution and health feedback', () => {
  it('distributes requests round robin across backends', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { algorithm: 'round-robin', backends: [a.url, b.url] } },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const body = (await (await fetch(`${proxy.url}/x`)).json()) as { id: string };
      ids.push(body.id);
    }

    assert.deepEqual(ids, ['a', 'b', 'a', 'b']);
  });

  it('routes a failing backend fewer requests after real traffic ejects it', async () => {
    let failingCalls = 0;
    await using healthy = await backend(jsonHandler('healthy'));
    await using failing = await backend((_req, res) => {
      failingCalls += 1;
      res.writeHead(500);
      res.end('boom');
    });
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [healthy.url, failing.url],
          outlierDetection: { consecutiveFailures: 2, baseEjectionMs: 60_000 },
          retry: { enabled: false },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    // Two round-robin cycles hit `failing` twice, tripping the ejection.
    for (let i = 0; i < 4; i++) await fetch(`${proxy.url}/x`);
    const callsAtEjection = failingCalls;

    // Further requests should all land on `healthy` while the ejection holds.
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`${proxy.url}/x`)).status);

    assert.equal(failingCalls, callsAtEjection, 'ejected backend received no further requests');
    assert.ok(statuses.every((status) => status === 200));
  });

  it('pins a hashed key to the same backend', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using c = await backend(jsonHandler('c'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: { type: 'consistent-hash', key: { source: 'header', name: 'x-tenant' } },
          backends: [a.url, b.url, c.url],
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const first = ((await (
      await fetch(`${proxy.url}/x`, { headers: { 'x-tenant': 'tenant-42' } })
    ).json()) as { id: string }).id;

    for (let i = 0; i < 10; i++) {
      const body = (await (
        await fetch(`${proxy.url}/x`, { headers: { 'x-tenant': 'tenant-42' } })
      ).json()) as { id: string };
      assert.equal(body.id, first);
    }
  });
});
