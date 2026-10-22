import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { BalancerConfig } from '@balancer/core';

import { ConfigError } from './errors.ts';
import { formatFromPath, parseConfigText, serializeConfig, type ConfigFormat } from './format.ts';

export interface LoadedConfig {
  readonly config: BalancerConfig;
  /** Absolute path the document was read from. */
  readonly path: string;
  readonly format: ConfigFormat;
  /** Raw file contents, so the UI can show and diff exactly what is on disk. */
  readonly raw: string;
}

/** Read, parse, and validate a config file. Throws {@link ConfigError} on any failure. */
export async function loadConfigFile(path: string): Promise<LoadedConfig> {
  const absolute = resolve(path);
  const format = formatFromPath(absolute);

  let raw: string;
  try {
    raw = await readFile(absolute, 'utf8');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    const message = code === 'ENOENT' ? 'file not found' : String(cause);
    throw new ConfigError(`cannot read ${absolute}`, [{ path: '', message }], absolute);
  }

  return { config: parseConfigText(raw, format, absolute), path: absolute, format, raw };
}

/**
 * Write a config atomically: serialise to a temp file in the same directory,
 * then rename over the target.
 *
 * The rename is atomic on POSIX, so a watcher — including our own hot reload —
 * never observes a half-written document, and a crash mid-write cannot leave
 * the balancer with a corrupt config it will refuse to start from.
 */
export async function writeConfigFile(path: string, config: BalancerConfig): Promise<void> {
  const absolute = resolve(path);
  const format = formatFromPath(absolute);
  const text = serializeConfig(config, format);

  const temporary = join(dirname(absolute), `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, text, 'utf8');
    await rename(temporary, absolute);
  } catch (cause) {
    await unlink(temporary).catch(() => {});
    throw new ConfigError(
      `cannot write ${absolute}`,
      [{ path: '', message: String(cause) }],
      absolute,
    );
  }
}
