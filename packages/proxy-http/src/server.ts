import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

import type { Balancer } from '@balancer/runtime';
import type { ListenerConfig } from '@balancer/core';

import { RequestPipeline, type RequestCompleteInfo } from './pipeline.ts';
import { RouteTable } from './route.ts';

export type HttpListenerConfig = Extract<ListenerConfig, { protocol: 'http' }>;

export interface HttpListenerOptions {
  readonly maxRetryBufferBytes?: number;
  readonly now?: () => number;
  readonly onRequestComplete?: (info: RequestCompleteInfo) => void;
  /** TLS material, when the config's `tls` block names files already read into memory. */
  readonly tls?: { readonly cert: string | Buffer; readonly key: string | Buffer };
}

/**
 * Binds one `protocol: http` listener from the config to a real socket.
 *
 * Everything about *deciding* what to do with a request lives in
 * {@link RequestPipeline}; this class only owns the socket lifecycle, so the
 * pipeline stays testable without a network stack.
 */
export class HttpListener {
  readonly name: string;
  readonly #server: Server;
  readonly #pipeline: RequestPipeline;
  #routeTable: RouteTable;
  #config: HttpListenerConfig;

  constructor(balancer: Balancer, config: HttpListenerConfig, options: HttpListenerOptions = {}) {
    this.name = config.name;
    this.#config = config;
    this.#routeTable = new RouteTable(config.routes, config.defaultPool);

    this.#pipeline = new RequestPipeline({
      balancer,
      routeTable: this.#routeTable,
      forwardedHeaders: config.forwardedHeaders,
      ...(options.maxRetryBufferBytes !== undefined
        ? { maxRetryBufferBytes: options.maxRetryBufferBytes }
        : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.onRequestComplete ? { onRequestComplete: options.onRequestComplete } : {}),
    });

    const handler = (req: IncomingMessage, res: ServerResponse) => {
      void this.#pipeline.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(`internal proxy error: ${error instanceof Error ? error.message : String(error)}`);
      });
    };

    this.#server = config.tls && options.tls
      ? createTlsServer({ cert: options.tls.cert, key: options.tls.key }, handler)
      : createServer(handler);

    this.#server.keepAliveTimeout = config.idleTimeoutMs;
    this.#server.headersTimeout = config.connectTimeoutMs + config.idleTimeoutMs;
  }

  get config(): HttpListenerConfig {
    return this.#config;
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

  /** Adopt route/config changes from a hot reload without rebinding the socket. */
  applyConfig(config: HttpListenerConfig): void {
    this.#config = config;
    this.#routeTable = new RouteTable(config.routes, config.defaultPool);
    this.#pipeline.updateRoutes(this.#routeTable, config.forwardedHeaders);
  }

  address(): { address: string; port: number } | null {
    const address = this.#server.address();
    if (address === null || typeof address === 'string') return null;
    return { address: address.address, port: address.port };
  }

  close(): Promise<void> {
    this.#pipeline.close();
    return new Promise((resolve) => {
      this.#server.close(() => resolve());
      // Existing keep-alive sockets otherwise hold the server open indefinitely.
      this.#server.closeAllConnections?.();
    });
  }
}
