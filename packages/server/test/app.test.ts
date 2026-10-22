import assert from 'node:assert/strict';
import { connect, createServer as createTcpServer } from 'node:net';
import { describe, it } from 'node:test';

import { startServer } from '../src/app.ts';
import { backend, jsonHandler, tempConfigDir, waitFor, writeConfig } from './helpers.ts';

describe('startServer', () => {
  it('binds an http listener and proxies real traffic through it', async () => {
    await using target = await backend(jsonHandler('a'));
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  api:
    backends:
      - ${target.url}
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: false
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: false });
    try {
      const address = server.listenerAddress('web')!;
      const response = await fetch(`http://127.0.0.1:${address.port}/x`);
      assert.deepEqual(await response.json(), { id: 'a' });
    } finally {
      await server.close();
    }
  });

  it('binds a tcp listener alongside an http one from the same config', async () => {
    await using httpTarget = await backend(jsonHandler('http-backend'));
    let tcpConnected = false;
    await using tcpTarget = await tcpEcho(() => {
      tcpConnected = true;
    });
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  web-pool:
    backends: [${httpTarget.url}]
  tcp-pool:
    backends: [${tcpTarget.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: web-pool
  - name: raw
    protocol: tcp
    bind: { address: 127.0.0.1, port: 0 }
    pool: tcp-pool
admin:
  enabled: false
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: false });
    try {
      const httpAddress = server.listenerAddress('web')!;
      const tcpAddress = server.listenerAddress('raw')!;

      const httpResponse = await fetch(`http://127.0.0.1:${httpAddress.port}/x`);
      assert.deepEqual(await httpResponse.json(), { id: 'http-backend' });

      const socket = connect(tcpAddress.port, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.end();
      await waitFor(() => tcpConnected, 'tcp connection reached its backend');
    } finally {
      await server.close();
    }
  });

  it('exposes the control API and UI on the admin listener', async () => {
    await using target = await backend(jsonHandler('a'));
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  api:
    backends: [${target.url}]
listeners: []
admin:
  enabled: true
  bind: { address: 127.0.0.1, port: 0 }
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: false });
    try {
      const admin = server.adminAddress()!;
      const snapshot = (await (await fetch(`http://127.0.0.1:${admin.port}/api/snapshot`)).json()) as any;
      assert.equal(snapshot.pools[0].name, 'api');
    } finally {
      await server.close();
    }
  });

  it('reports a bad config file as a rejected promise, not a crash', async () => {
    await using dir = await tempConfigDir();
    await writeConfig(dir.configPath, 'version: 1\npools:\n  api:\n    backends: []\nlisteners: []\n');

    await assert.rejects(() => startServer({ configPath: dir.configPath, watch: false }));
  });
});

describe('startServer hot reload', () => {
  it('routes to a newly added backend after the config file changes', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  api:
    algorithm: round-robin
    backends: [${a.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: false
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: true });
    try {
      const address = server.listenerAddress('web')!;
      const before = await (await fetch(`http://127.0.0.1:${address.port}/x`)).json();
      assert.deepEqual(before, { id: 'a' });

      await writeConfig(
        dir.configPath,
        `version: 1
pools:
  api:
    algorithm: round-robin
    backends: [${a.url}, ${b.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: false
`,
      );

      await waitFor(() => server.balancer.getPool('api')!.backends.length === 2, 'reload picked up new backend');
      // Same socket the whole time — only the pool membership changed.
      assert.deepEqual(server.listenerAddress('web'), address);
    } finally {
      await server.close();
    }
  });

  it('binds a newly added listener from a config change without restarting', async () => {
    await using target = await backend(jsonHandler('a'));
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  api:
    backends: [${target.url}]
listeners: []
admin:
  enabled: false
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: true });
    try {
      assert.equal(server.listenerAddress('web'), null);

      await writeConfig(
        dir.configPath,
        `version: 1
pools:
  api:
    backends: [${target.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: false
`,
      );

      await waitFor(() => server.listenerAddress('web') !== null, 'new listener bound');
      const address = server.listenerAddress('web')!;
      const response = await fetch(`http://127.0.0.1:${address.port}/x`);
      assert.equal(response.status, 200);
    } finally {
      await server.close();
    }
  });

  it('applies a config change made through the control API to real traffic', async () => {
    await using a = await backend(jsonHandler('a'));
    await using b = await backend(jsonHandler('b'));
    await using dir = await tempConfigDir();
    await writeConfig(
      dir.configPath,
      `version: 1
pools:
  api:
    backends: [${a.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: true
  bind: { address: 127.0.0.1, port: 0 }
`,
    );

    const server = await startServer({ configPath: dir.configPath, watch: true });
    try {
      const admin = server.adminAddress()!;
      const web = server.listenerAddress('web')!;

      await fetch(`http://127.0.0.1:${admin.port}/api/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          raw: `version: 1
pools:
  api:
    algorithm: peak-ewma
    backends: [${a.url}, ${b.url}]
listeners:
  - name: web
    protocol: http
    bind: { port: 0 }
    defaultPool: api
admin:
  enabled: true
  bind: { address: 127.0.0.1, port: 0 }
`,
        }),
      });

      await waitFor(() => server.balancer.getPool('api')!.algorithmName === 'peak-ewma', 'algorithm applied');
      const response = await fetch(`http://127.0.0.1:${web.port}/x`);
      assert.equal(response.status, 200);
    } finally {
      await server.close();
    }
  });
});

/** Minimal TCP probe server for the mixed L4+L7 test. */
async function tcpEcho(onConnect: () => void): Promise<{ port: number; url: string } & AsyncDisposable> {
  const server = createTcpServer((socket) => {
    onConnect();
    socket.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port assigned');

  return {
    port: address.port,
    url: `127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
