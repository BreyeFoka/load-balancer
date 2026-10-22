import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { describe, it } from 'node:test';

import { backend, bannerHandler, echoHandler, reservePort, startTcpProxy, waitFor } from './helpers.ts';

/** Connect a raw socket and collect everything it sends until it closes or times out. */
function readAll(port: number, onConnect?: (socket: import('node:net').Socket) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.once('connect', () => onConnect?.(socket));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('close', () => resolve(Buffer.concat(chunks).toString()));
    socket.once('error', reject);
  });
}

describe('TCP passthrough', () => {
  it('proxies bytes to the backend and back', async () => {
    await using target = await backend(echoHandler());
    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { backends: [target.url] } },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    const received = await readAll(proxy.port, (socket) => {
      socket.end('hello backend');
    });

    assert.equal(received, 'hello backend');
  });

  it('distributes connections round robin across backends', async () => {
    await using a = await backend(bannerHandler('A'));
    await using b = await backend(bannerHandler('B'));
    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { algorithm: 'round-robin', backends: [a.url, b.url] } },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    const results: string[] = [];
    for (let i = 0; i < 4; i++) {
      results.push(await readAll(proxy.port, (socket) => socket.end()));
    }

    assert.deepEqual(results, ['A', 'B', 'A', 'B']);
  });

  it('retries a connect failure against the next backend before any data flows', async () => {
    const deadPort = await reservePort();
    await using good = await backend(bannerHandler('GOOD'));

    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: {
          db: {
            algorithm: 'round-robin',
            backends: [`127.0.0.1:${deadPort}`, good.url],
            retry: { maxAttempts: 2, on: ['connect-failure'] },
          },
        },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    const received = await readAll(proxy.port, (socket) => socket.end());
    assert.equal(received, 'GOOD');
  });

  it('closes the client connection when every backend is unreachable', async () => {
    const deadA = await reservePort();
    const deadB = await reservePort();

    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: {
          db: {
            backends: [`127.0.0.1:${deadA}`, `127.0.0.1:${deadB}`],
            retry: { maxAttempts: 2, on: ['connect-failure'] },
          },
        },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    const received = await readAll(proxy.port);
    assert.equal(received, '');
  });

  it('sends a PROXY protocol v1 header before client bytes when enabled', async () => {
    let firstLine = '';
    await using target = await backend((socket) => {
      socket.once('data', (chunk: Buffer) => {
        firstLine = chunk.toString().split('\r\n')[0] ?? '';
      });
    });

    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { backends: [target.url] } },
        listeners: [
          { name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db', proxyProtocol: true },
        ],
      },
      'pg',
    );

    const socket = connect(proxy.port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.end();
    await waitFor(() => firstLine.startsWith('PROXY TCP4'), 'PROXY header observed');

    assert.match(firstLine, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+$/);
  });

  it('omits the PROXY header when disabled', async () => {
    let observed = '';
    await using target = await backend((socket) => {
      socket.once('data', (chunk: Buffer) => {
        observed = chunk.toString();
      });
      socket.pipe(socket);
    });

    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { backends: [target.url] } },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    await readAll(proxy.port, (socket) => socket.end('raw-bytes'));
    assert.equal(observed, 'raw-bytes');
  });

  it('closes both sides when the idle timeout elapses with no traffic', async () => {
    await using target = await backend(echoHandler());
    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { backends: [target.url] } },
        listeners: [
          { name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db', idleTimeoutMs: 60 },
        ],
      },
      'pg',
    );

    const socket = connect(proxy.port, '127.0.0.1');
    let closed = false;
    socket.once('close', () => {
      closed = true;
    });
    await new Promise<void>((resolve) => socket.once('connect', resolve));

    await waitFor(() => closed, 'idle connection closed');
  });

  it('rejects new connections once maxConnections is reached', async () => {
    await using target = await backend(() => {
      // Never respond; keeps the connection open so the limit is exercised.
    });
    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: { db: { backends: [target.url] } },
        listeners: [
          { name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db', maxConnections: 1 },
        ],
      },
      'pg',
    );

    const first = connect(proxy.port, '127.0.0.1');
    await new Promise<void>((resolve) => first.once('connect', resolve));
    await waitFor(() => proxy.listener.activeConnections === 1, 'first connection accepted');

    const second = connect(proxy.port, '127.0.0.1');
    const secondClosed = await new Promise<boolean>((resolve) => {
      second.once('close', () => resolve(true));
      second.once('connect', () => {
        // A TCP accept can succeed even though the proxy destroys it right
        // after; either signal proves the limit was enforced.
      });
    });

    assert.equal(secondClosed, true);
    first.destroy();
  });
});

describe('health feedback from real connections', () => {
  it('ejects a chronically unreachable backend after repeated connection failures', async () => {
    const deadPort = await reservePort();
    await using healthy = await backend(bannerHandler('OK'));

    // Retries disabled: each client connection makes exactly one attempt, so
    // outlier detection here is driven purely by separate connections' real
    // outcomes accumulating on the backend — not by in-request retry logic.
    await using proxy = await startTcpProxy(
      {
        version: 1,
        pools: {
          db: {
            algorithm: 'round-robin',
            backends: [`127.0.0.1:${deadPort}`, healthy.url],
            outlierDetection: { consecutiveFailures: 2, baseEjectionMs: 60_000 },
            retry: { enabled: false },
          },
        },
        listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 0 }, pool: 'db' }],
      },
      'pg',
    );

    // Round robin: dead(fail 1), healthy(OK), dead(fail 2 -> ejected), healthy(OK).
    const early: string[] = [];
    for (let i = 0; i < 4; i++) early.push(await readAll(proxy.port, (socket) => socket.end()));
    assert.deepEqual(early, ['', 'OK', '', 'OK']);

    // The dead backend is now ejected; every further connection must succeed.
    for (let i = 0; i < 4; i++) {
      const result = await readAll(proxy.port, (socket) => socket.end());
      assert.equal(result, 'OK', 'ejected backend must no longer be selected');
    }
  });
});
