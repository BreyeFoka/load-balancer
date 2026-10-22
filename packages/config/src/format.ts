import { safeParseConfig, type BalancerConfig } from '@balancer/core';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { ConfigError } from './errors.ts';

export type ConfigFormat = 'yaml' | 'json';

/** Infer the format from a file extension, defaulting to YAML. */
export function formatFromPath(path: string): ConfigFormat {
  return path.toLowerCase().endsWith('.json') ? 'json' : 'yaml';
}

/**
 * Parse and validate config text.
 *
 * Syntax errors and schema errors both surface as {@link ConfigError} so callers
 * have exactly one failure type to handle — the UI shows a syntax problem the
 * same way it shows an unknown-pool reference.
 */
export function parseConfigText(
  text: string,
  format: ConfigFormat,
  source?: string,
): BalancerConfig {
  let document: unknown;
  try {
    document = format === 'json' ? JSON.parse(text) : parseYaml(text);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(
      source ? `${source} is not valid ${format.toUpperCase()}` : `invalid ${format}`,
      [{ path: '', message }],
      source,
    );
  }

  // An empty file parses to null/undefined, which would otherwise produce a
  // confusing "expected object, received null" at the document root.
  if (document === null || document === undefined) {
    throw new ConfigError(
      source ? `${source} is empty` : 'config is empty',
      [{ path: '', message: 'expected a config document with at least `version` and `pools`' }],
      source,
    );
  }

  const result = safeParseConfig(document);
  if (!result.success) throw ConfigError.fromZod(result.error, source);
  return result.data;
}

/**
 * Render a config back to text.
 *
 * Used when the UI saves: the file stays the source of truth, so every edit
 * round-trips through the schema and back to disk in canonical form.
 */
export function serializeConfig(config: BalancerConfig, format: ConfigFormat): string {
  if (format === 'json') return `${JSON.stringify(config, null, 2)}\n`;
  return stringifyYaml(config, { indent: 2, lineWidth: 100 });
}
