import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import type { HashKeyConfig } from '@balancer/core';

import { parseCookies } from './headers.ts';

export interface AffinityRequest {
  readonly headers: IncomingHttpHeaders;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly clientIp: string | undefined;
}

/** Read the value a hash-key or session-affinity config points at. */
export function resolveKey(config: HashKeyConfig, request: AffinityRequest): string | undefined {
  switch (config.source) {
    case 'ip':
      return request.clientIp;
    case 'header': {
      const value = request.headers[config.name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    }
    case 'cookie':
      return parseCookies(asString(request.headers.cookie))[config.name];
    case 'query':
      return request.query.get(config.name) ?? undefined;
    case 'path':
      return request.path;
    default: {
      const exhaustive: never = config;
      throw new Error(`unhandled hash key source: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function asString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Generate a fresh session identifier for a cookie source with nothing present yet. */
export function generateSessionKey(): string {
  return randomUUID();
}
