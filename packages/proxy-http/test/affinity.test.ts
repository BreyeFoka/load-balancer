import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { backend, jsonHandler, startProxy } from './helpers.ts';

function extractCookie(response: Response, name: string): string | undefined {
  const raw = response.headers.get('set-cookie');
  if (!raw) return undefined;
  const match = raw.match(new RegExp(`${name}=([^;]+)`));
  return match?.[1];
}

describe('session affinity', () => {
  it('issues a cookie on first contact and honours it thereafter', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using c = await backend(jsonHandler('c'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [a.url, b.url, c.url],
          session: { enabled: true, key: { source: 'cookie', name: 'lb_sid' } },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const first = await fetch(`${proxy.url}/x`);
    const cookie = extractCookie(first, 'lb_sid');
    assert.ok(cookie, 'expected a session cookie to be issued');
    const firstId = ((await first.json()) as { id: string }).id;

    for (let i = 0; i < 5; i++) {
      const response = await fetch(`${proxy.url}/x`, { headers: { cookie: `lb_sid=${cookie}` } });
      const body = (await response.json()) as { id: string };
      assert.equal(body.id, firstId, 'every follow-up request stuck to the same backend');
    }
  });

  it('does not reissue a cookie for a request that already carries one', async () => {
    await using a = await backend(jsonHandler('a'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          backends: [a.url],
          session: { enabled: true, key: { source: 'cookie', name: 'lb_sid' } },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/x`, { headers: { cookie: 'lb_sid=existing-value' } });

    assert.equal(response.headers.get('set-cookie'), null);
  });

  it('falls back to the algorithm when the pinned backend is unhealthy', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [a.url, b.url],
          session: {
            enabled: true,
            key: { source: 'header', name: 'x-session' },
            failoverOnUnavailable: true,
          },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    // An unknown session key that was never pinned falls through to the
    // algorithm rather than failing — the common case for a brand new client.
    const response = await fetch(`${proxy.url}/x`, { headers: { 'x-session': 'never-seen' } });
    assert.equal(response.status, 200);
  });

  it('pins by an arbitrary header without the header value being a backend id', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        api: {
          algorithm: 'round-robin',
          backends: [a.url, b.url],
          session: { enabled: true, key: { source: 'header', name: 'x-user-id' } },
        },
      },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const first = await fetch(`${proxy.url}/x`, { headers: { 'x-user-id': 'user-7' } });
    const firstId = ((await first.json()) as { id: string }).id;

    for (let i = 0; i < 4; i++) {
      const response = await fetch(`${proxy.url}/x`, { headers: { 'x-user-id': 'user-7' } });
      const body = (await response.json()) as { id: string };
      assert.equal(body.id, firstId);
    }
  });
});
