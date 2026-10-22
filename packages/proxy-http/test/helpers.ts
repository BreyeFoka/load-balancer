import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { Balancer } from '@balancer/runtime';
import { parseConfig, type BalancerConfigInput } from '@balancer/core';

import { HttpListener, type HttpListenerConfig, type HttpListenerOptions } from '../src/server.ts';

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A disposable HTTP server on an ephemeral port, used as a fake backend. */
export async function backend(handler: Handler): Promise<{ port: number; url: string } & AsyncDisposable> {
  const server: Server = createServer(handler);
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

/** Respond with a fixed status and a JSON body identifying which server answered. */
export function jsonHandler(id: string, status = 200): Handler {
  return (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id }));
  };
}

export async function startProxy(
  config: BalancerConfigInput,
  listenerName = 'web',
  options: HttpListenerOptions = {},
): Promise<{ balancer: Balancer; listener: HttpListener; url: string } & AsyncDisposable> {
  const parsed = parseConfig(config);
  const balancer = new Balancer(parsed);
  const listenerConfig = parsed.listeners.find((l) => l.name === listenerName) as
    | HttpListenerConfig
    | undefined;
  if (!listenerConfig) throw new Error(`no listener named ${listenerName} in test config`);

  const listener = new HttpListener(balancer, listenerConfig, options);
  await listener.listen();
  const address = listener.address();
  if (!address) throw new Error('listener did not bind');

  return {
    balancer,
    listener,
    url: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      await listener.close();
      balancer.stop();
    },
  };
}

export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
}
