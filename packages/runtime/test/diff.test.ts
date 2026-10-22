import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeDiff, diffConfig } from '../src/diff.ts';
import { makeConfig } from './helpers.ts';

describe('diffConfig', () => {
  it('reports no change for an identical config', () => {
    const diff = diffConfig(makeConfig(), makeConfig());

    assert.equal(diff.isEmpty, true);
  });

  it('detects added and removed pools', () => {
    const before = makeConfig();
    const after = makeConfig({
      pools: { api: { backends: ['10.0.0.1:8080'] }, jobs: { backends: ['10.0.0.9:9000'] } },
    });

    const forward = diffConfig(before, after);
    assert.deepEqual(forward.poolsAdded, ['jobs']);
    assert.deepEqual(forward.poolsRemoved, []);

    const backward = diffConfig(after, before);
    assert.deepEqual(backward.poolsRemoved, ['jobs']);
  });

  it('distinguishes which part of a pool changed', () => {
    const before = makeConfig();
    const after = makeConfig({
      pools: { api: { algorithm: 'peak-ewma', backends: ['10.0.0.1:8080'] } },
    });

    const change = diffConfig(before, after).poolsChanged[0];

    assert.equal(change?.name, 'api');
    assert.equal(change?.algorithm, true);
    assert.equal(change?.backends, false);
    assert.equal(change?.policy, false);
  });

  it('flags a backend list change without touching algorithm or policy', () => {
    const before = makeConfig();
    const after = makeConfig({
      pools: { api: { backends: ['10.0.0.1:8080', '10.0.0.2:8080'] } },
    });

    const change = diffConfig(before, after).poolsChanged[0];

    assert.equal(change?.backends, true);
    assert.equal(change?.algorithm, false);
  });

  it('treats a route change as hot-swappable but a bind change as a rebind', () => {
    const base = makeConfig({
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 8080 },
          routes: [{ match: { pathPrefix: '/v1' }, pool: 'api' }],
        },
      ],
    });

    const routeEdit = makeConfig({
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 8080 },
          routes: [{ match: { pathPrefix: '/v2' }, pool: 'api' }],
        },
      ],
    });
    const routeDiff = diffConfig(base, routeEdit);
    assert.deepEqual(routeDiff.listenersChanged, ['web']);
    assert.deepEqual(routeDiff.listenersRebound, []);

    const portEdit = makeConfig({
      listeners: [
        {
          name: 'web',
          protocol: 'http',
          bind: { port: 9090 },
          routes: [{ match: { pathPrefix: '/v1' }, pool: 'api' }],
        },
      ],
    });
    const portDiff = diffConfig(base, portEdit);
    assert.deepEqual(portDiff.listenersRebound, ['web']);
    assert.deepEqual(portDiff.listenersChanged, []);
  });

  it('is insensitive to key order', () => {
    const a = makeConfig({ pools: { api: { backends: [{ host: '10.0.0.1', port: 80, weight: 2 }] } } });
    const b = makeConfig({ pools: { api: { backends: [{ weight: 2, port: 80, host: '10.0.0.1' }] } } });

    assert.equal(diffConfig(a, b).isEmpty, true);
  });

  it('detects a weight-only change, since it alters hash ring placement', () => {
    const before = makeConfig({ pools: { api: { backends: ['10.0.0.1:8080'] } } });
    const after = makeConfig({
      pools: { api: { backends: [{ host: '10.0.0.1', port: 8080, weight: 5 }] } },
    });

    assert.equal(diffConfig(before, after).poolsChanged[0]?.backends, true);
  });
});

describe('describeDiff', () => {
  it('renders changes as readable lines and warns about connection drops', () => {
    const before = makeConfig();
    const after = makeConfig({
      pools: { jobs: { algorithm: 'p2c', backends: ['10.0.0.9:9000'] } },
      listeners: [
        { name: 'web', protocol: 'http', bind: { port: 9090 }, defaultPool: 'jobs' },
      ],
    });

    const lines = describeDiff(diffConfig(before, after));

    assert.ok(lines.includes('+ pool jobs'));
    assert.ok(lines.includes('- pool api'));
    assert.ok(lines.some((line) => line.includes('rebind — drops existing connections')));
  });
});
