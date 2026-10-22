import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { backend, jsonHandler, startProxy } from './helpers.ts';

describe('routing and forwarding', () => {
  it('proxies a request through to the only backend', async () => {
    await using target = await backend(jsonHandler('a'));
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [
        { name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' },
      ],
    });

    const response = await fetch(`${proxy.url}/anything`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { id: 'a' });
  });

  it('matches routes by path prefix, most specific first', async () => {
    await using admin = await backend(jsonHandler('admin'));
    await using general = await backend(jsonHandler('general'));
    await using proxy = await startProxy({
      version: 1,
      pools: {
        admin: { backends: [admin.url] },
        general: { backends: [general.url] },
      },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          routes: [
            { match: { pathPrefix: '/v1/admin' }, pool: 'admin' },
            { match: { pathPrefix: '/v1' }, pool: 'general' },
          ],
        },
      ],
    });

    const adminBody = await (await fetch(`${proxy.url}/v1/admin/users`)).json();
    const generalBody = await (await fetch(`${proxy.url}/v1/users`)).json();

    assert.deepEqual(adminBody, { id: 'admin' });
    assert.deepEqual(generalBody, { id: 'general' });
  });

  it('rewrites the path prefix before forwarding', async () => {
    let observedPath: string | undefined;
    await using target = await backend((req, res) => {
      observedPath = req.url;
      res.writeHead(200);
      res.end('ok');
    });
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          routes: [
            { match: { pathPrefix: '/api' }, pool: 'api', rewritePrefix: '/internal' },
          ],
        },
      ],
    });

    await fetch(`${proxy.url}/api/widgets?x=1`);

    assert.equal(observedPath, '/internal/widgets?x=1');
  });

  it('respects route priority over declaration order', async () => {
    await using specific = await backend(jsonHandler('specific'));
    await using fallback = await backend(jsonHandler('fallback'));
    await using proxy = await startProxy({
      version: 1,
      pools: { specific: { backends: [specific.url] }, fallback: { backends: [fallback.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          routes: [
            { match: { pathPrefix: '/v1' }, pool: 'fallback', priority: 0 },
            { match: { pathPrefix: '/v1/special' }, pool: 'specific', priority: 10 },
          ],
        },
      ],
    });

    const body = await (await fetch(`${proxy.url}/v1/special/x`)).json();
    assert.deepEqual(body, { id: 'specific' });
  });

  it('matches on request method', async () => {
    await using writer = await backend(jsonHandler('writer'));
    await using reader = await backend(jsonHandler('reader'));
    await using proxy = await startProxy({
      version: 1,
      pools: { writer: { backends: [writer.url] }, reader: { backends: [reader.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          routes: [
            { match: { methods: ['POST', 'PUT'] }, pool: 'writer' },
            { match: {}, pool: 'reader' },
          ],
        },
      ],
    });

    const getBody = await (await fetch(`${proxy.url}/x`)).json();
    const postBody = await (await fetch(`${proxy.url}/x`, { method: 'POST' })).json();

    assert.deepEqual(getBody, { id: 'reader' });
    assert.deepEqual(postBody, { id: 'writer' });
  });

  it('returns 404 when no route matches and there is no defaultPool', async () => {
    await using target = await backend(jsonHandler('a'));
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          routes: [{ match: { pathPrefix: '/only' }, pool: 'api' }],
        },
      ],
    });

    const response = await fetch(`${proxy.url}/elsewhere`);
    assert.equal(response.status, 404);
  });

  it('forwards request method, headers, and body', async () => {
    let observed: Record<string, string | undefined> = {};
    await using target = await backend((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        observed = { method: req.method, header: req.headers['x-custom'] as string, body: raw };
        res.writeHead(200);
        res.end('ok');
      });
    });
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    await fetch(`${proxy.url}/submit`, {
      method: 'POST',
      headers: { 'x-custom': 'hello', 'content-type': 'text/plain' },
      body: 'payload-data',
    });

    assert.deepEqual(observed, { method: 'POST', header: 'hello', body: 'payload-data' });
  });

  it('streams a large response body without buffering it whole', async () => {
    const chunkCount = 200;
    await using target = await backend((_req, res) => {
      res.writeHead(200);
      for (let i = 0; i < chunkCount; i++) res.write('x'.repeat(1024));
      res.end();
    });
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'api' }],
    });

    const response = await fetch(`${proxy.url}/big`);
    const text = await response.text();

    assert.equal(text.length, chunkCount * 1024);
  });

  it('adds X-Forwarded-For and X-Forwarded-Proto when enabled', async () => {
    let headers: Record<string, string | string[] | undefined> = {};
    await using target = await backend((req, res) => {
      headers = req.headers;
      res.writeHead(200);
      res.end('ok');
    });
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          defaultPool: 'api',
          forwardedHeaders: true,
        },
      ],
    });

    await fetch(`${proxy.url}/x`);

    assert.equal(headers['x-forwarded-proto'], 'http');
    assert.match(String(headers['x-forwarded-for']), /127\.0\.0\.1/);
  });

  it('omits forwarded headers when disabled', async () => {
    let headers: Record<string, string | string[] | undefined> = {};
    await using target = await backend((req, res) => {
      headers = req.headers;
      res.writeHead(200);
      res.end('ok');
    });
    await using proxy = await startProxy({
      version: 1,
      pools: { api: { backends: [target.url] } },
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 0 },
          defaultPool: 'api',
          forwardedHeaders: false,
        },
      ],
    });

    await fetch(`${proxy.url}/x`);

    assert.equal(headers['x-forwarded-for'], undefined);
  });
});
