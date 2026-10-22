import type { ListenerConfig } from '@balancer/core';
import { loadConfigFile, watchConfigFile, type ConfigWatcher } from '@balancer/config';
import { Balancer, diffConfig, type ConfigDiff } from '@balancer/runtime';
import { HttpListener } from '@balancer/proxy-http';
import { TcpListener } from '@balancer/proxy-tcp';
import { ControlApi, EventLog } from '@balancer/control-api';

export interface ServerOptions {
  readonly configPath: string;
  /** Directory of built UI assets to serve on the admin listener. Omit for API-only. */
  readonly uiDir?: string;
  /** Watch the config file for hot reload. Defaults to true; tests may disable it. */
  readonly watch?: boolean;
  readonly now?: () => number;
}

export interface RunningServer {
  readonly balancer: Balancer;
  readonly eventLog: EventLog;
  readonly controlApi: ControlApi | undefined;
  adminAddress(): { address: string; port: number } | null;
  listenerAddress(name: string): { address: string; port: number } | null;
  close(): Promise<void>;
}

/**
 * Compose every layer built so far into one running process: load the config,
 * bind every listener it declares, start health checking, expose the control
 * API (+ UI) on the admin listener, and hot-reload all of it on file change.
 *
 * This is deliberately the *only* place that owns socket lifecycles across
 * data planes — `HttpListener`/`TcpListener`/`ControlApi` each know how to
 * bind and rebind themselves, but only this function knows how to reconcile
 * "the config changed" into "which sockets does that actually touch".
 */
export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const loaded = await loadConfigFile(options.configPath);
  const eventLog = new EventLog();
  const now = options.now ?? Date.now;

  const balancer = new Balancer(loaded.config, {
    now,
    onHealthTransition: (transition) => eventLog.push('health-transition', { ...transition }, now()),
  });

  const httpListeners = new Map<string, HttpListener>();
  const tcpListeners = new Map<string, TcpListener>();

  for (const listener of loaded.config.listeners) await bind(listener);

  let controlApi: ControlApi | undefined;
  if (loaded.config.admin.enabled) {
    controlApi = new ControlApi({
      balancer,
      configPath: loaded.path,
      eventLog,
      now,
      ...(options.uiDir ? { staticDir: options.uiDir } : {}),
      ...(loaded.config.admin.token ? { token: loaded.config.admin.token } : {}),
    });
    await controlApi.listen(loaded.config.admin.bind.port, loaded.config.admin.bind.address);
  }

  let watcher: ConfigWatcher | undefined;
  if (options.watch !== false) {
    watcher = watchConfigFile(
      options.configPath,
      {
        onChange: async (next) => {
          const diff = balancer.apply(next.config);
          eventLog.push(
            'config-reloaded',
            { pools: diff.poolsAdded.length + diff.poolsChanged.length + diff.poolsRemoved.length },
            now(),
          );
          await reconcileListeners(diff);
        },
        onError: (error) => eventLog.push('config-reload-error', { message: error.message }, now()),
      },
      { loadImmediately: false }, // already loaded above; avoid a redundant first reload
    );
  }

  balancer.start();

  async function bind(listener: ListenerConfig): Promise<void> {
    if (listener.protocol === 'http') {
      const instance = new HttpListener(balancer, listener, { now });
      await instance.listen();
      httpListeners.set(listener.name, instance);
    } else {
      const instance = new TcpListener(balancer, listener, { now });
      await instance.listen();
      tcpListeners.set(listener.name, instance);
    }
  }

  async function unbind(name: string): Promise<void> {
    const http = httpListeners.get(name);
    if (http) {
      await http.close();
      httpListeners.delete(name);
    }
    const tcp = tcpListeners.get(name);
    if (tcp) {
      await tcp.close();
      tcpListeners.delete(name);
    }
  }

  /**
   * Apply a config diff's listener-level changes to real sockets.
   *
   * Order matters: unbind removed listeners first so a rebind that reuses a
   * freed port doesn't race the old socket's close, then rebind changed ones,
   * then bind new ones.
   */
  async function reconcileListeners(diff: ConfigDiff): Promise<void> {
    for (const name of diff.listenersRemoved) await unbind(name);

    for (const name of diff.listenersRebound) {
      await unbind(name);
      const listener = balancer.listeners.find((l) => l.name === name);
      if (listener) await bind(listener);
    }

    for (const name of diff.listenersChanged) {
      const listener = balancer.listeners.find((l) => l.name === name);
      if (!listener) continue;
      const http = httpListeners.get(name);
      const tcp = tcpListeners.get(name);
      if (http && listener.protocol === 'http') http.applyConfig(listener);
      else if (tcp && listener.protocol === 'tcp') tcp.applyConfig(listener);
    }

    for (const name of diff.listenersAdded) {
      const listener = balancer.listeners.find((l) => l.name === name);
      if (listener) await bind(listener);
    }
  }

  return {
    balancer,
    eventLog,
    controlApi,
    adminAddress: () => controlApi?.address() ?? null,
    listenerAddress: (name) => httpListeners.get(name)?.address() ?? tcpListeners.get(name)?.address() ?? null,
    async close() {
      watcher?.close();
      balancer.stop();
      await controlApi?.close();
      await Promise.all([...httpListeners.values()].map((l) => l.close()));
      await Promise.all([...tcpListeners.values()].map((l) => l.close()));
    },
  };
}
