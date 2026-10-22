import { z } from 'zod';

/**
 * The configuration contract.
 *
 * This is the single source of truth shared by the config file, the control API,
 * the UI forms, and the embedded SDK — every one of them validates against these
 * schemas, so a rule that is expressible in the UI is expressible in YAML and in
 * `defineConfig()`, by construction.
 *
 * Compatibility rule: fields may be added with a default, and may be deprecated,
 * but an existing field's meaning must never change under the same `version`.
 */

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, 'must be alphanumeric with - or _');

const port = z.number().int().min(1).max(65535);
/** Listener bind ports additionally allow 0, meaning "let the OS choose" — used by tests and dynamic port allocation. A backend can never be at port 0, so `port` above stays stricter. */
const bindPort = z.number().int().min(0).max(65535);

const duration = z.number().int().positive();

/** Where a hashing algorithm or sticky session derives its affinity key. */
export const hashKeySchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('ip') }),
  z.object({ source: z.literal('header'), name: z.string().min(1) }),
  z.object({ source: z.literal('cookie'), name: z.string().min(1) }),
  z.object({ source: z.literal('query'), name: z.string().min(1) }),
  z.object({ source: z.literal('path') }),
]);

export const algorithmSchema = z.union([
  z.object({ type: z.literal('round-robin') }),
  z.object({ type: z.literal('weighted-round-robin') }),
  z.object({ type: z.literal('least-connections') }),
  z.object({ type: z.literal('random') }),
  z.object({
    type: z.literal('peak-ewma'),
    /** Latency assumed for a backend with no samples yet. Low = fast ramp-in. */
    defaultLatencyMs: z.number().positive().default(1),
    /** Decay constant for the latency estimate. */
    halfLifeMs: duration.default(10_000),
  }),
  z.object({
    type: z.literal('p2c'),
    defaultLatencyMs: z.number().positive().default(1),
    halfLifeMs: duration.default(10_000),
  }),
  z.object({
    type: z.literal('consistent-hash'),
    virtualNodes: z.number().int().min(1).max(4096).default(160),
    /** null disables spillover and makes affinity strict. */
    boundedLoadFactor: z.number().min(1).max(10).nullable().default(1.25),
    key: hashKeySchema.default({ source: 'ip' }),
  }),
]);

/**
 * Accepts either the shorthand `algorithm: peak-ewma` or the full object form,
 * so hand-written config stays terse while the UI can emit every knob.
 */
export const algorithmInputSchema = z.preprocess(
  (value) => (typeof value === 'string' ? { type: value } : value),
  algorithmSchema,
);

export const backendSchema = z.object({
  /** Stable identity. Defaults to `host:port`; set it explicitly if hosts move. */
  id: identifier.optional(),
  host: z.string().min(1),
  port,
  weight: z.number().positive().default(1),
  tls: z.boolean().default(false),
  metadata: z.record(z.string(), z.string()).default({}),
});

/**
 * Accepts `"10.0.0.1:8080"`, `"https://api.internal:443"`, or the object form.
 * Shorthand is what makes the SDK pleasant to use inline.
 */
export const backendInputSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value;

  if (value.includes('://')) {
    const url = new URL(value);
    const tls = url.protocol === 'https:';
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : tls ? 443 : 80,
      tls,
    };
  }

  const separator = value.lastIndexOf(':');
  if (separator === -1) return { host: value, port: 80 };
  return {
    host: value.slice(0, separator),
    port: Number(value.slice(separator + 1)),
  };
}, backendSchema);

export const activeHealthCheckSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tcp'),
    intervalMs: duration.default(5_000),
    timeoutMs: duration.default(2_000),
    healthyThreshold: z.number().int().min(1).default(2),
    unhealthyThreshold: z.number().int().min(1).default(3),
  }),
  z.object({
    type: z.literal('http'),
    path: z.string().startsWith('/').default('/health'),
    method: z.enum(['GET', 'HEAD']).default('GET'),
    expectStatus: z.array(z.number().int().min(100).max(599)).nonempty().default([200]),
    host: z.string().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    intervalMs: duration.default(5_000),
    timeoutMs: duration.default(2_000),
    healthyThreshold: z.number().int().min(1).default(2),
    unhealthyThreshold: z.number().int().min(1).default(3),
  }),
]);

/**
 * Passive health: eject backends that fail live traffic, without waiting for the
 * next active probe. Active checks tell you a backend is *reachable*; only real
 * traffic tells you it is *working*.
 */
export const outlierDetectionSchema = z.object({
  enabled: z.boolean().default(true),
  /** Failures in a row before ejection. */
  consecutiveFailures: z.number().int().min(1).default(5),
  /** First ejection duration; doubles per consecutive ejection up to the max. */
  baseEjectionMs: duration.default(30_000),
  maxEjectionMs: duration.default(300_000),
  /**
   * Never eject more than this share of the pool. The guard that stops a
   * correlated failure (a bad deploy, a shared dependency) from ejecting every
   * backend and turning degradation into a full outage.
   */
  maxEjectionPercent: z.number().min(0).max(100).default(50),
});

export const sessionAffinitySchema = z.object({
  enabled: z.boolean().default(false),
  key: hashKeySchema.default({ source: 'cookie', name: 'lb_affinity' }),
  /** Issue an affinity cookie when the key source is `cookie` and none is present. */
  setCookie: z.boolean().default(true),
  ttlMs: duration.default(3_600_000),
  /**
   * When the pinned backend is unavailable, fall back to the algorithm instead
   * of failing. Turn off only when a session genuinely cannot be served
   * elsewhere (in-memory session state with no shared store).
   */
  failoverOnUnavailable: z.boolean().default(true),
});

export const retryPolicySchema = z.object({
  enabled: z.boolean().default(true),
  maxAttempts: z.number().int().min(1).max(10).default(2),
  /** Only retry these conditions; `5xx` excludes anything the app returned deliberately. */
  on: z
    .array(z.enum(['connect-failure', 'timeout', '5xx', 'reset']))
    .default(['connect-failure', 'reset']),
  /**
   * Retries multiply load exactly when a service is already struggling. This
   * caps concurrent retries at a fraction of active requests.
   */
  budgetRatio: z.number().min(0).max(1).default(0.2),
});

export const poolSchema = z.object({
  algorithm: algorithmInputSchema.default({ type: 'round-robin' }),
  backends: z.array(backendInputSchema).min(1),
  healthCheck: activeHealthCheckSchema.optional(),
  outlierDetection: outlierDetectionSchema.prefault({}),
  session: sessionAffinitySchema.prefault({}),
  retry: retryPolicySchema.prefault({}),
  /**
   * Serve traffic to backends whose first health check has not completed.
   * Without this a cold start has zero eligible backends and rejects everything.
   */
  optimisticStart: z.boolean().default(true),
  /** Cap on concurrent requests per backend; further picks skip it. 0 = unlimited. */
  maxConcurrentPerBackend: z.number().int().min(0).default(0),
});

export const routeMatchSchema = z.object({
  host: z.string().optional(),
  pathPrefix: z.string().startsWith('/').optional(),
  pathRegex: z.string().optional(),
  methods: z.array(z.string().min(1)).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const routeSchema = z.object({
  name: identifier.optional(),
  match: routeMatchSchema.prefault({}),
  pool: identifier,
  /** Higher wins. Equal priorities fall back to most-specific-path-first. */
  priority: z.number().int().default(0),
  /** Replace the matched `pathPrefix` with this value before proxying. */
  rewritePrefix: z.string().startsWith('/').optional(),
  timeoutMs: duration.default(30_000),
});

const bind = z.object({
  address: z.string().default('0.0.0.0'),
  port: bindPort,
});

export const listenerSchema = z.discriminatedUnion('protocol', [
  z.object({
    name: identifier,
    protocol: z.literal('tcp'),
    bind,
    pool: identifier,
    /** Idle time before an established connection is closed. */
    idleTimeoutMs: duration.default(600_000),
    connectTimeoutMs: duration.default(5_000),
    maxConnections: z.number().int().min(0).default(0),
    /** Emit a PROXY protocol v1 header so the backend sees the real client IP. */
    proxyProtocol: z.boolean().default(false),
  }),
  z.object({
    name: identifier,
    protocol: z.literal('http'),
    bind,
    routes: z.array(routeSchema).default([]),
    /** Pool used when no route matches. Without it, unmatched requests get 404. */
    defaultPool: identifier.optional(),
    connectTimeoutMs: duration.default(5_000),
    idleTimeoutMs: duration.default(75_000),
    /** Append this hop to `X-Forwarded-For` / set `X-Forwarded-Proto`. */
    forwardedHeaders: z.boolean().default(true),
    /** Terminate TLS at the balancer. Paths are read at load time. */
    tls: z
      .object({
        certFile: z.string().min(1),
        keyFile: z.string().min(1),
      })
      .optional(),
  }),
]);

export const observabilitySchema = z.object({
  /** Prometheus-format metrics endpoint on the admin listener. */
  metrics: z.boolean().default(true),
  accessLog: z.enum(['off', 'json', 'text']).default('json'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export const adminSchema = z.object({
  enabled: z.boolean().default(true),
  bind: bind.prefault({ address: '127.0.0.1', port: 8081 }),
  /**
   * Bearer token for the control API and UI. Bind to loopback or set this —
   * the admin API can repoint traffic, so it is a privileged surface.
   */
  token: z.string().min(16).optional(),
});

export const configSchema = z
  .object({
    version: z.literal(1),
    listeners: z.array(listenerSchema).default([]),
    pools: z.record(identifier, poolSchema),
    admin: adminSchema.prefault({}),
    observability: observabilitySchema.prefault({}),
  })
  .superRefine((config, ctx) => {
    // Referential integrity is checked here rather than at startup so the UI and
    // the CLI report the same errors, against the same paths.
    const poolNames = new Set(Object.keys(config.pools));
    const seenListeners = new Set<string>();
    const seenBinds = new Set<string>();

    config.listeners.forEach((listener, index) => {
      if (seenListeners.has(listener.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['listeners', index, 'name'],
          message: `duplicate listener name "${listener.name}"`,
        });
      }
      seenListeners.add(listener.name);

      const bindKey = `${listener.bind.address}:${listener.bind.port}`;
      if (seenBinds.has(bindKey)) {
        ctx.addIssue({
          code: 'custom',
          path: ['listeners', index, 'bind'],
          message: `two listeners bind ${bindKey}`,
        });
      }
      seenBinds.add(bindKey);

      const referenced: Array<{ pool: string; path: (string | number)[] }> = [];
      if (listener.protocol === 'tcp') {
        referenced.push({ pool: listener.pool, path: ['listeners', index, 'pool'] });
      } else {
        if (listener.defaultPool) {
          referenced.push({
            pool: listener.defaultPool,
            path: ['listeners', index, 'defaultPool'],
          });
        }
        listener.routes.forEach((route, routeIndex) => {
          referenced.push({
            pool: route.pool,
            path: ['listeners', index, 'routes', routeIndex, 'pool'],
          });
        });
        if (!listener.defaultPool && listener.routes.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['listeners', index],
            message: `http listener "${listener.name}" has no routes and no defaultPool`,
          });
        }
      }

      for (const reference of referenced) {
        if (!poolNames.has(reference.pool)) {
          ctx.addIssue({
            code: 'custom',
            path: reference.path,
            message: `unknown pool "${reference.pool}"`,
          });
        }
      }
    });

    for (const [poolName, pool] of Object.entries(config.pools)) {
      const ids = new Set<string>();
      pool.backends.forEach((backend, backendIndex) => {
        const id = backend.id ?? `${backend.host}:${backend.port}`;
        if (ids.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['pools', poolName, 'backends', backendIndex],
            message: `duplicate backend "${id}" in pool "${poolName}"`,
          });
        }
        ids.add(id);
      });

      // A hash algorithm keyed on something the L4 plane cannot see would
      // silently degrade to least-loaded at runtime; catch it at load time.
      if (pool.algorithm.type === 'consistent-hash' && pool.algorithm.key.source !== 'ip') {
        const usedByTcp = config.listeners.some(
          (listener) => listener.protocol === 'tcp' && listener.pool === poolName,
        );
        if (usedByTcp) {
          ctx.addIssue({
            code: 'custom',
            path: ['pools', poolName, 'algorithm', 'key'],
            message: `pool "${poolName}" is used by a tcp listener, which can only hash on "ip"`,
          });
        }
      }
    }
  });

export type HashKeyConfig = z.infer<typeof hashKeySchema>;
export type AlgorithmConfig = z.infer<typeof algorithmSchema>;
export type BackendConfig = z.infer<typeof backendSchema>;
export type PoolConfig = z.infer<typeof poolSchema>;
export type RouteConfig = z.infer<typeof routeSchema>;
export type ListenerConfig = z.infer<typeof listenerSchema>;
export type ActiveHealthCheckConfig = z.infer<typeof activeHealthCheckSchema>;
export type OutlierDetectionConfig = z.infer<typeof outlierDetectionSchema>;
export type SessionAffinityConfig = z.infer<typeof sessionAffinitySchema>;
export type RetryPolicyConfig = z.infer<typeof retryPolicySchema>;
export type BalancerConfig = z.infer<typeof configSchema>;
/** The shape a user writes, before defaults are applied. */
export type BalancerConfigInput = z.input<typeof configSchema>;

/** Parse and validate, throwing a `ZodError` with precise paths on failure. */
export function parseConfig(input: unknown): BalancerConfig {
  return configSchema.parse(input);
}

/** Non-throwing variant, for the control API and UI live validation. */
export function safeParseConfig(input: unknown) {
  return configSchema.safeParse(input);
}
