import { createServer, type Server, type Socket } from 'node:net';

import { Balancer } from '@balancer/runtime';
import { parseConfig, type BalancerConfigInput } from '@balancer/core';

import { TcpListener, type TcpListenerConfig, type TcpListenerOptions } from '../src/server.ts';

export type EchoHandler = (socket: Socket) => void;

/** A disposable TCP server on an ephemeral port. */
export async function backend(handler: EchoHandler): Promise<{ port: number; url: string } & AsyncDisposable> {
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

/** Backend that echoes every byte it receives back to the client. */
export function echoHandler(): EchoHandler {
  return (socket) => socket.pipe(socket);
}

/** Backend that sends a fixed banner on connect and then echoes. */
export function bannerHandler(banner: string): EchoHandler {
  return (socket) => {
    socket.write(banner);
    socket.pipe(socket);
  };
}

export async function startTcpProxy(
  config: BalancerConfigInput,
  listenerName: string,
  options: TcpListenerOptions = {},
): Promise<{ balancer: Balancer; listener: TcpListener; port: number } & AsyncDisposable> {
  const parsed = parseConfig(config);
  const balancer = new Balancer(parsed);
  const listenerConfig = parsed.listeners.find((l) => l.name === listenerName) as
    | TcpListenerConfig
    | undefined;
  if (!listenerConfig) throw new Error(`no listener named ${listenerName} in test config`);

  const listener = new TcpListener(balancer, listenerConfig, options);
  await listener.listen();
  const address = listener.address();
  if (!address) throw new Error('listener did not bind');

  return {
    balancer,
    listener,
    port: address.port,
    async [Symbol.asyncDispose]() {
      await listener.close();
      balancer.stop();
    },
  };
}

/** Reserve then immediately release a port, for an address nothing listens on. */
export async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address && typeof address !== 'string' ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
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
