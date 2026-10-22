import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startControlApi } from './helpers.ts';

describe('bearer token auth', () => {
  it('allows every /api/* route when no token is configured', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/snapshot`);
    assert.equal(response.status, 200);
  });

  it('rejects requests without a token when one is configured', async () => {
    await using ctx = await startControlApi({ token: 'secret-123456789' });

    const response = await fetch(`${ctx.url}/api/snapshot`);
    assert.equal(response.status, 401);
  });

  it('rejects the wrong token', async () => {
    await using ctx = await startControlApi({ token: 'secret-123456789' });

    const response = await fetch(`${ctx.url}/api/snapshot`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(response.status, 401);
  });

  it('accepts the right token', async () => {
    await using ctx = await startControlApi({ token: 'secret-123456789' });

    const response = await fetch(`${ctx.url}/api/snapshot`, {
      headers: { authorization: 'Bearer secret-123456789' },
    });
    assert.equal(response.status, 200);
  });

  it('never requires a token for the liveness route', async () => {
    await using ctx = await startControlApi({ token: 'secret-123456789' });

    const response = await fetch(`${ctx.url}/api/health`);
    assert.equal(response.status, 200);
  });

  it('rejects a token of the wrong length without throwing', async () => {
    await using ctx = await startControlApi({ token: 'secret-123456789' });

    const response = await fetch(`${ctx.url}/api/snapshot`, {
      headers: { authorization: 'Bearer short' },
    });
    assert.equal(response.status, 401);
  });
});
