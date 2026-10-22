import type { RouteConfig } from '@balancer/core';

export interface RouteRequest {
  readonly method: string;
  /** Path only, no query string. */
  readonly path: string;
  readonly host: string | undefined;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface MatchedRoute {
  readonly pool: string;
  /** Name of the matched route, or undefined when the listener's defaultPool caught it. */
  readonly routeName: string | undefined;
  /** Original path, rewritten to `route.rewritePrefix` if configured. */
  readonly forwardPath: string;
  readonly timeoutMs: number;
}

/** Applied when a request falls through to `defaultPool` with no matching route. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Routes ordered once at listener build time so matching is a linear scan, not
 * a re-sort per request. Route matching is the thing on the hot path for every
 * single HTTP request.
 */
export class RouteTable {
  readonly #ordered: readonly RouteConfig[];
  readonly #defaultPool: string | undefined;

  constructor(routes: readonly RouteConfig[], defaultPool: string | undefined) {
    // Higher priority first; ties broken by the more specific (longer) path
    // prefix, so `/v1/admin` beats `/v1` when both are unset priority 0.
    this.#ordered = [...routes].sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return specificity(b) - specificity(a);
    });
    this.#defaultPool = defaultPool;
  }

  match(request: RouteRequest): MatchedRoute | null {
    for (const route of this.#ordered) {
      if (matches(route, request)) {
        return {
          pool: route.pool,
          routeName: route.name,
          forwardPath: rewrite(route, request.path),
          timeoutMs: route.timeoutMs,
        };
      }
    }
    if (this.#defaultPool) {
      return {
        pool: this.#defaultPool,
        routeName: undefined,
        forwardPath: request.path,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      };
    }
    return null;
  }
}

function specificity(route: RouteConfig): number {
  if (route.match.pathRegex) return 1_000_000; // can't compare regexes cheaply; treat as most specific
  return route.match.pathPrefix?.length ?? 0;
}

function matches(route: RouteConfig, request: RouteRequest): boolean {
  const match = route.match;

  if (match.host && !hostMatches(match.host, request.host)) return false;
  if (match.pathPrefix && !request.path.startsWith(match.pathPrefix)) return false;
  if (match.pathRegex && !new RegExp(match.pathRegex).test(request.path)) return false;
  if (match.methods && !match.methods.includes(request.method.toUpperCase())) return false;

  if (match.headers) {
    for (const [name, expected] of Object.entries(match.headers)) {
      const actual = request.headers[name.toLowerCase()];
      const value = Array.isArray(actual) ? actual[0] : actual;
      if (value !== expected) return false;
    }
  }

  return true;
}

function hostMatches(configured: string, actual: string | undefined): boolean {
  if (!actual) return false;
  // Host headers can carry a port (`example.com:8080`); routing is by name only.
  const bareActual = actual.split(':')[0]?.toLowerCase();
  return bareActual === configured.toLowerCase();
}

function rewrite(route: RouteConfig, path: string): string {
  if (!route.rewritePrefix || !route.match.pathPrefix) return path;
  if (!path.startsWith(route.match.pathPrefix)) return path;
  const rewritten = route.rewritePrefix + path.slice(route.match.pathPrefix.length);
  return rewritten === '' ? '/' : rewritten;
}
