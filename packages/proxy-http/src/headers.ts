import type { IncomingHttpHeaders } from 'node:http';

/**
 * Headers meaningful only to the specific connection they arrived on.
 *
 * Forwarding these to the backend (or back to the client from the backend)
 * would describe a connection that doesn't exist on the other side — e.g.
 * passing through the client's `Connection: keep-alive` to the backend, or a
 * `Transfer-Encoding` that no longer matches how we're re-sending the body.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Copy headers, dropping hop-by-hop ones and any the caller names explicitly. */
export function stripHopByHop(
  headers: IncomingHttpHeaders,
  alsoDrop: readonly string[] = [],
): Record<string, string | string[]> {
  const drop = new Set(alsoDrop.map((name) => name.toLowerCase()));
  const result: Record<string, string | string[]> = {};

  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || drop.has(lower)) continue;
    result[key] = value;
  }

  return result;
}

/** Parse a `Cookie` header into a name -> value map. Best-effort, RFC 6265-ish. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (!name) continue;
    const value = part.slice(separator + 1).trim();
    cookies[name] = safeDecode(value);
  }

  return cookies;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface SetCookieOptions {
  readonly maxAgeMs: number;
  readonly path?: string;
  readonly httpOnly?: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
}

/** Build a `Set-Cookie` header value. Not general-purpose — just what affinity needs. */
export function serializeCookie(name: string, value: string, options: SetCookieOptions): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeMs / 1000))}`);
  parts.push(`Path=${options.path ?? '/'}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  return parts.join('; ');
}
