#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '@balancer/config';

import { startServer } from './app.ts';

const here = dirname(fileURLToPath(import.meta.url));

function resolveUiDir(): string | undefined {
  // Both the monorepo checkout and the container image (see Dockerfile) keep
  // packages/ui/public as a sibling of packages/server — so the same relative
  // path resolves it in dev and in production without separate handling.
  const candidate = join(here, '../../ui/public');
  return existsSync(candidate) ? candidate : undefined;
}

async function main(): Promise<void> {
  const configPath = resolve(process.env['BALANCER_CONFIG'] ?? process.argv[2] ?? 'lb.config.yaml');

  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    const uiDir = resolveUiDir();
    server = await startServer({ configPath, ...(uiDir ? { uiDir } : {}) });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.format());
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  console.log(`[balancer] config loaded from ${configPath}`);
  for (const listener of server.balancer.listeners) {
    console.log(`[balancer] listener "${listener.name}" (${listener.protocol}) -> ${listener.bind.address}:${listener.bind.port}`);
  }
  const admin = server.adminAddress();
  if (admin) console.log(`[balancer] admin/UI on http://${admin.address}:${admin.port}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[balancer] received ${signal}, draining…`);
    server
      .close()
      .then(() => {
        console.log('[balancer] shut down cleanly');
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error('[balancer] error during shutdown', error);
        process.exit(1);
      });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main();
