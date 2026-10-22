import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseConfig, safeParseConfig } from '../src/schema.ts';

const minimal = {
  version: 1 as const,
  pools: { api: { backends: ['10.0.0.1:8080'] } },
  listeners: [
    { name: 'web', protocol: 'http' as const, bind: { port: 8080 }, defaultPool: 'api' },
  ],
};

/** Collect issue paths as dotted strings, so assertions read clearly. */
function issuePaths(input: unknown): string[] {
  const result = safeParseConfig(input);
  if (result.success) return [];
  return result.error.issues.map((issue) => issue.path.join('.'));
}

describe('config parsing', () => {
  it('applies defaults across the tree', () => {
    const config = parseConfig(minimal);

    assert.equal(config.pools['api']?.algorithm.type, 'round-robin');
    assert.equal(config.pools['api']?.backends[0]?.weight, 1);
    assert.equal(config.pools['api']?.outlierDetection.enabled, true);
    assert.equal(config.admin.bind.port, 8081);
    assert.equal(config.observability.accessLog, 'json');
  });

  it('expands host:port backend shorthand', () => {
    const config = parseConfig(minimal);
    const backend = config.pools['api']?.backends[0];

    assert.equal(backend?.host, '10.0.0.1');
    assert.equal(backend?.port, 8080);
    assert.equal(backend?.tls, false);
  });

  it('expands URL backend shorthand, inferring TLS and the default port', () => {
    const config = parseConfig({
      ...minimal,
      pools: { api: { backends: ['https://api.internal'] } },
    });
    const backend = config.pools['api']?.backends[0];

    assert.equal(backend?.host, 'api.internal');
    assert.equal(backend?.port, 443);
    assert.equal(backend?.tls, true);
  });

  it('expands the string algorithm shorthand', () => {
    const config = parseConfig({
      ...minimal,
      pools: { api: { algorithm: 'peak-ewma', backends: ['10.0.0.1:80'] } },
    });
    const algorithm = config.pools['api']?.algorithm;

    assert.equal(algorithm?.type, 'peak-ewma');
    assert.equal(algorithm?.type === 'peak-ewma' && algorithm.halfLifeMs, 10_000);
  });
});

describe('config validation', () => {
  it('rejects a listener pointing at an unknown pool', () => {
    const paths = issuePaths({
      ...minimal,
      listeners: [
        { name: 'web', protocol: 'http', bind: { port: 8080 }, defaultPool: 'missing' },
      ],
    });

    assert.deepEqual(paths, ['listeners.0.defaultPool']);
  });

  it('rejects a route pointing at an unknown pool, with the route path', () => {
    const paths = issuePaths({
      ...minimal,
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 8080 },
          routes: [{ match: { pathPrefix: '/v1' }, pool: 'nope' }],
        },
      ],
    });

    assert.deepEqual(paths, ['listeners.0.routes.0.pool']);
  });

  it('rejects two listeners binding the same address and port', () => {
    const paths = issuePaths({
      ...minimal,
      listeners: [
        { name: 'a', protocol: 'http', bind: { port: 8080 }, defaultPool: 'api' },
        { name: 'b', protocol: 'tcp', bind: { port: 8080 }, pool: 'api' },
      ],
    });

    assert.ok(paths.includes('listeners.1.bind'));
  });

  it('rejects an http listener with neither routes nor a default pool', () => {
    const paths = issuePaths({
      ...minimal,
      listeners: [{ name: 'web', protocol: 'http', bind: { port: 8080 } }],
    });

    assert.deepEqual(paths, ['listeners.0']);
  });

  it('rejects duplicate backends within a pool', () => {
    const paths = issuePaths({
      ...minimal,
      pools: { api: { backends: ['10.0.0.1:80', '10.0.0.1:80'] } },
    });

    assert.deepEqual(paths, ['pools.api.backends.1']);
  });

  it('rejects a non-IP hash key on a pool used by a tcp listener', () => {
    // The L4 plane has no headers to hash on; this must fail at load time
    // rather than silently degrading to least-loaded at runtime.
    const paths = issuePaths({
      version: 1,
      pools: {
        db: {
          algorithm: { type: 'consistent-hash', key: { source: 'header', name: 'x-tenant' } },
          backends: ['10.0.0.1:5432'],
        },
      },
      listeners: [{ name: 'pg', protocol: 'tcp', bind: { port: 5432 }, pool: 'db' }],
    });

    assert.deepEqual(paths, ['pools.db.algorithm.key']);
  });

  it('accepts that same hash key when only an http listener uses the pool', () => {
    const result = safeParseConfig({
      version: 1,
      pools: {
        api: {
          algorithm: { type: 'consistent-hash', key: { source: 'header', name: 'x-tenant' } },
          backends: ['10.0.0.1:8080'],
        },
      },
      listeners: [
        { name: 'web', protocol: 'http', bind: { port: 8080 }, defaultPool: 'api' },
      ],
    });

    assert.equal(result.success, true);
  });

  it('rejects a pool with no backends', () => {
    const paths = issuePaths({ ...minimal, pools: { api: { backends: [] } } });
    assert.deepEqual(paths, ['pools.api.backends']);
  });

  it('rejects an out-of-range port', () => {
    const paths = issuePaths({
      ...minimal,
      listeners: [
        { name: 'web', protocol: 'http', bind: { port: 70_000 }, defaultPool: 'api' },
      ],
    });

    assert.deepEqual(paths, ['listeners.0.bind.port']);
  });
});
