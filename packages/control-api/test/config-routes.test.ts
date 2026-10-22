import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { MINIMAL_CONFIG, startControlApi } from './helpers.ts';

describe('GET /api/config', () => {
  it('returns the loaded config, raw text, and format', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config`);
    const body = (await response.json()) as any;

    assert.equal(response.status, 200);
    assert.equal(body.format, 'yaml');
    assert.equal(body.path, ctx.configPath);
    assert.equal(body.config.pools.api.backends[0].host, '10.0.0.1');
    assert.match(body.raw, /round-robin/);
  });
});

describe('POST /api/config/validate', () => {
  it('reports valid without writing the file or touching the balancer', async () => {
    await using ctx = await startControlApi();
    const before = await readFile(ctx.configPath, 'utf8');

    const response = await fetch(`${ctx.url}/api/config/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: MINIMAL_CONFIG.replace('10.0.0.1', '10.0.0.9') }),
    });
    const body = (await response.json()) as any;

    assert.equal(response.status, 200);
    assert.equal(body.valid, true);
    assert.equal(await readFile(ctx.configPath, 'utf8'), before, 'file must be untouched');
    assert.equal(ctx.balancer.getPool('api')?.backends[0]?.spec.host, '10.0.0.1', 'balancer must be untouched');
  });

  it('reports schema issues with their paths, changing nothing', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'version: 1\npools:\n  api:\n    backends: []\nlisteners: []\n' }),
    });
    const body = (await response.json()) as any;

    assert.equal(response.status, 400);
    assert.equal(body.issues[0].path, 'pools.api.backends');
  });

  it('reports a syntax error as a 400 with a message', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'pools: [unclosed' }),
    });

    assert.equal(response.status, 400);
    const body = (await response.json()) as any;
    assert.ok(body.issues.length > 0);
  });
});

describe('PUT /api/config', () => {
  it('writes the file and applies the change to the running balancer', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: MINIMAL_CONFIG.replace('10.0.0.1', '10.0.0.9') }),
    });

    assert.equal(response.status, 200);
    assert.equal(ctx.balancer.getPool('api')?.backends[0]?.spec.host, '10.0.0.9');
    const onDisk = await readFile(ctx.configPath, 'utf8');
    assert.match(onDisk, /10\.0\.0\.9/);
  });

  it('rejects an invalid config and leaves the running balancer untouched', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'version: 1\npools:\n  api:\n    backends: []\nlisteners: []\n' }),
    });

    assert.equal(response.status, 400);
    assert.equal(ctx.balancer.getPool('api')?.backends[0]?.spec.host, '10.0.0.1');
  });

  it('rejects a body missing raw', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    assert.equal(response.status, 400);
  });

  it('rejects invalid JSON in the request body', async () => {
    await using ctx = await startControlApi();

    const response = await fetch(`${ctx.url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });

    assert.equal(response.status, 400);
  });

  it('records a config-applied event', async () => {
    await using ctx = await startControlApi();

    await fetch(`${ctx.url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: MINIMAL_CONFIG.replace('10.0.0.1', '10.0.0.9') }),
    });

    const events = (await (await fetch(`${ctx.url}/api/events`)).json()) as any;
    assert.ok(events.events.some((event: { kind: string }) => event.kind === 'config-applied'));
  });
});
