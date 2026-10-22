import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Balancer } from '@balancer/runtime';
import { loadConfigFile } from '@balancer/config';

import { ControlApi, type ControlApiOptions } from '../src/server.ts';

export const MINIMAL_CONFIG = `version: 1
pools:
  api:
    algorithm: round-robin
    backends:
      - 10.0.0.1:8080
listeners: []
`;

export async function tempDir(): Promise<{ path: string } & AsyncDisposable> {
  const path = await mkdtemp(join(tmpdir(), 'control-api-test-'));
  return {
    path,
    async [Symbol.asyncDispose]() {
      await rm(path, { recursive: true, force: true });
    },
  };
}

export async function startControlApi(
  overrides: Partial<Omit<ControlApiOptions, 'balancer' | 'configPath'>> = {},
  rawConfig: string = MINIMAL_CONFIG,
): Promise<
  { api: ControlApi; balancer: Balancer; configPath: string; url: string } & AsyncDisposable
> {
  const dir = await tempDir();
  const configPath = join(dir.path, 'lb.yaml');
  await writeFile(configPath, rawConfig);

  const loaded = await loadConfigFile(configPath);
  const balancer = new Balancer(loaded.config);

  const api = new ControlApi({ balancer, configPath, ...overrides });
  await api.listen(0, '127.0.0.1');
  const address = api.address();
  if (!address) throw new Error('control api did not bind');

  return {
    api,
    balancer,
    configPath,
    url: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      await api.close();
      await dir[Symbol.asyncDispose]();
    },
  };
}
