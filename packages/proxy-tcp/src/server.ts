import { createServer, type Server, type Socket } from 'node:net';

import type { ListenerConfig } from '@balancer/core';
import { RetryBudget, type Balancer } from '@balancer/runtime';

import { handleConnection, type ConnectionCloseInfo } from './connection.ts';

export type TcpListenerConfig = Extract<ListenerConfig, { protocol: 'tcp' }>;

export interface TcpListenerOptions {
  readonly now?: () => number;
  readonly onConnectionClose?: (info: ConnectionCloseInfo) => void;
}

/**
 * Binds one `protocol: tcp` listener from the config to a real socket and
 * proxies each accepted connection through {@link handleConnection}.
 */
export class TcpListener {
  readonly name: string;
  readonly #server: Server;
  readonly #balancer: Balancer;
  readonly #budget = new RetryBudget();
  readonly #now: () => number;
  readonly #onConnectionClose: ((info: ConnectionCloseInfo) => void) | undefined;

  #config: TcpListenerConfig;
  #activeConnections = 0;
  readonly #sockets = new Set<Socket>();

  constructor(balancer: Balancer, config: TcpListenerConfig, options: TcpListenerOptions = {}) {
    this.name = config.name;
    this.#balancer = balancer;
    this.#config = config;
    this.#now = options.now ?? Date.now;
    this.#onConnectionClose = options.onConnectionClose;

    // allowHalfOpen matters here: without it, a client that finishes writing
    // but is still waiting to read (a very common pattern — think a request
    // followed by `socket.end()`) has its side of the proxy auto-closed the
    // instant its FIN arrives, before the backend's reply can be relayed back.
    this.#server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
  }

  get config(): TcpListenerConfig {
    return this.#config;
  }

  get activeConnections(): number {
    return this.#activeConnections;
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#config.bind.port, this.#config.bind.address, () => {
        this.#server.removeListener('error', reject);
        resolve();
      });
    });
  }

  /** Adopt config changes (timeouts, limits, target pool) without rebinding the socket. */
  applyConfig(config: TcpListenerConfig): void {
    this.#config = config;
  }

  address(): { address: string; port: number } | null {
    const address = this.#server.address();
    if (address === null || typeof address === 'string') return null;
    return { address: address.address, port: address.port };
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.#server.close(() => resolve());
      // `net.Server.close()` only stops accepting new connections; without
      // this, an open keep-alive-style connection (a DB pool, a websocket)
      // would hold the listener — and the test/process using it — open forever.
      for (const socket of this.#sockets) socket.destroy();
    });
  }

  #accept(socket: Socket): void {
    const config = this.#config;

    if (config.maxConnections > 0 && this.#activeConnections >= config.maxConnections) {
      socket.destroy();
      return;
    }

    const pool = this.#balancer.getPool(config.pool);
    if (!pool) {
      // Schema ties every tcp listener to a declared pool; only reachable if a
      // reload removed the pool in the instant between accept and dispatch.
      socket.destroy();
      return;
    }

    this.#activeConnections += 1;
    this.#sockets.add(socket);
    void handleConnection(socket, {
      pool,
      retry: pool.config.retry,
      budget: this.#budget,
      connectTimeoutMs: config.connectTimeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
      proxyProtocol: config.proxyProtocol,
      now: this.#now,
      ...(this.#onConnectionClose ? { onClose: this.#onConnectionClose } : {}),
    }).finally(() => {
      this.#activeConnections -= 1;
      this.#sockets.delete(socket);
    });
  }
}
