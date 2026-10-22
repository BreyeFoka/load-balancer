import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { describe, it } from 'node:test';

import { httpProbe, tcpProbe } from '../src/health/probe.ts';

/** Start a listener on an ephemeral port and return its port plus a disposer. */
async function listen<T extends Server | TcpServer>(server: T) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port assigned');

  return {
    port: address.port,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('tcpProbe', () => {
  it('succeeds against a listening port', async () => {
    await using server = await listen(createTcpServer());

    const result = await tcpProbe({ host: '127.0.0.1', port: server.port, timeoutMs: 1_000 });

    assert.equal(result.ok, true);
    assert.ok(result.latencyMs >= 0);
  });

  it('fails against a closed port', async () => {
    const server = createTcpServer();
    const handle = await listen(server);
    const port = handle.port;
    await handle[Symbol.asyncDispose]();

    const result = await tcpProbe({ host: '127.0.0.1', port, timeoutMs: 1_000 });

    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /ECONNREFUSED/);
  });

  it('fails with a timeout detail against an unroutable address', async () => {
    // 192.0.2.0/24 is TEST-NET-1: reserved and guaranteed not to route.
    const result = await tcpProbe({ host: '192.0.2.1', port: 80, timeoutMs: 100 });

    assert.equal(result.ok, false);
    assert.ok(result.detail);
  });
});

describe('httpProbe', () => {
  const baseOptions = {
    host: '127.0.0.1',
    path: '/health',
    method: 'GET' as const,
    expectStatus: [200],
    timeoutMs: 1_000,
    tls: false,
  };

  it('succeeds on an expected status', async () => {
    await using server = await listen(
      createHttpServer((_request, response) => {
        response.writeHead(200);
        response.end('ok');
      }),
    );

    const result = await httpProbe({ ...baseOptions, port: server.port });

    assert.equal(result.ok, true);
  });

  it('fails on an unexpected status, even though the port is open', async () => {
    // The case a TCP probe cannot catch: the process is up, the app is broken.
    await using server = await listen(
      createHttpServer((_request, response) => {
        response.writeHead(503);
        response.end('draining');
      }),
    );

    const result = await httpProbe({ ...baseOptions, port: server.port });

    assert.equal(result.ok, false);
    assert.equal(result.detail, 'unexpected status 503');
  });

  it('accepts any status listed in expectStatus', async () => {
    await using server = await listen(
      createHttpServer((_request, response) => {
        response.writeHead(204);
        response.end();
      }),
    );

    const result = await httpProbe({
      ...baseOptions,
      port: server.port,
      expectStatus: [200, 204],
    });

    assert.equal(result.ok, true);
  });

  it('sends the configured path, method, and headers', async () => {
    let observed: Record<string, string | undefined> = {};
    await using server = await listen(
      createHttpServer((request, response) => {
        observed = {
          url: request.url,
          method: request.method,
          tenant: request.headers['x-tenant'] as string | undefined,
        };
        response.writeHead(200);
        response.end();
      }),
    );

    await httpProbe({
      ...baseOptions,
      port: server.port,
      path: '/internal/ready',
      method: 'HEAD',
      headers: { 'x-tenant': 'acme' },
    });

    assert.deepEqual(observed, { url: '/internal/ready', method: 'HEAD', tenant: 'acme' });
  });

  it('times out on a server that never responds', async () => {
    await using server = await listen(createHttpServer(() => {
      // Deliberately never respond.
    }));

    const result = await httpProbe({ ...baseOptions, port: server.port, timeoutMs: 80 });

    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /timed out/);
  });

  it('fails when nothing is listening', async () => {
    const server = createHttpServer();
    const handle = await listen(server);
    const port = handle.port;
    await handle[Symbol.asyncDispose]();

    const result = await httpProbe({ ...baseOptions, port });

    assert.equal(result.ok, false);
  });
});
