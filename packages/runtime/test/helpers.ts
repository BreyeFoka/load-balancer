import { parseConfig, type BalancerConfig, type BalancerConfigInput } from '@balancer/core';

import type { ProbeResult } from '../src/health/probe.ts';

/** Build a validated config from a partial document, filling in the boilerplate. */
export function makeConfig(overrides: Partial<BalancerConfigInput> = {}): BalancerConfig {
  return parseConfig({
    version: 1,
    pools: { api: { backends: ['10.0.0.1:8080'] } },
    listeners: [
      { name: 'web', protocol: 'http', bind: { port: 8080 }, defaultPool: 'api' },
    ],
    ...overrides,
  });
}

/**
 * A probe whose result is controlled per backend id, with a call counter.
 * Lets health-checker tests drive flapping and recovery without sockets.
 */
export class ScriptedProbe {
  readonly calls: string[] = [];
  #results = new Map<string, boolean>();
  #default = true;

  setDefault(ok: boolean): void {
    this.#default = ok;
  }

  set(backendId: string, ok: boolean): void {
    this.#results.set(backendId, ok);
  }

  get probe() {
    return async (backend: { id: string }): Promise<ProbeResult> => {
      this.calls.push(backend.id);
      const ok = this.#results.get(backend.id) ?? this.#default;
      return ok ? { ok: true, latencyMs: 1 } : { ok: false, latencyMs: 1, detail: 'scripted' };
    };
  }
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
