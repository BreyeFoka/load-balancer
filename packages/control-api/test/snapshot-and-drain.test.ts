import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startControlApi } from './helpers.ts';

describe('GET /api/snapshot', () => {
  it('reflects live pool and backend state', async () => {
    await using ctx = await startControlApi();
    ctx.balancer.getPool('api')!.backends[0]!.setHealth('healthy');

    const snapshot = (await (await fetch(`${ctx.url}/api/snapshot`)).json()) as any;

    assert.equal(snapshot.pools[0].name, 'api');
    assert.equal(snapshot.pools[0].algorithm, 'round-robin');
    assert.equal(snapshot.pools[0].backends[0].health, 'healthy');
  });
});

describe('drain / undrain', () => {
  it('drains a backend, removing it from optimistic eligibility', async () => {
    await using ctx = await startControlApi();
    const backend = ctx.balancer.getPool('api')!.backends[0]!;

    const response = await fetch(`${ctx.url}/api/pools/api/backends/${encodeURIComponent(backend.id)}/drain`, {
      method: 'POST',
    });

    assert.equal(response.status, 200);
    assert.equal(backend.health, 'draining');
    assert.equal(ctx.balancer.getPool('api')!.pick({ now: Date.now() }).ok, false);
  });

  it('undrains back to unknown, not straight to healthy', async () => {
    await using ctx = await startControlApi();
    const backend = ctx.balancer.getPool('api')!.backends[0]!;
    backend.setHealth('draining');

    const response = await fetch(`${ctx.url}/api/pools/api/backends/${encodeURIComponent(backend.id)}/drain`, {
      method: 'DELETE',
    });

    assert.equal(response.status, 200);
    assert.equal(backend.health, 'unknown');
  });

  it('404s for an unknown pool or backend', async () => {
    await using ctx = await startControlApi();

    const badPool = await fetch(`${ctx.url}/api/pools/nope/backends/x/drain`, { method: 'POST' });
    const badBackend = await fetch(`${ctx.url}/api/pools/api/backends/nope/drain`, { method: 'POST' });

    assert.equal(badPool.status, 404);
    assert.equal(badBackend.status, 404);
  });

  it('records drain/undrain events', async () => {
    await using ctx = await startControlApi();
    const backend = ctx.balancer.getPool('api')!.backends[0]!;

    await fetch(`${ctx.url}/api/pools/api/backends/${encodeURIComponent(backend.id)}/drain`, { method: 'POST' });
    await fetch(`${ctx.url}/api/pools/api/backends/${encodeURIComponent(backend.id)}/drain`, { method: 'DELETE' });

    const events = ((await (await fetch(`${ctx.url}/api/events`)).json()) as any).events;
    const kinds = events.map((event: { kind: string }) => event.kind);
    assert.ok(kinds.includes('backend-drained'));
    assert.ok(kinds.includes('backend-undrained'));
  });
});
