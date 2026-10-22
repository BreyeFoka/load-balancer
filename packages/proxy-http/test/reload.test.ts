import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseConfig } from '@balancer/core';

import { backend, jsonHandler, startProxy } from './helpers.ts';

describe('hot reload', () => {
  it('picks up route changes without rebinding the socket', async () => {
    await using original = await backend(jsonHandler('original'));
    await using replacement = await backend(jsonHandler('replacement'));

    const initial = {
      version: 1 as const,
      pools: {
        original: { backends: [original.url] },
        replacement: { backends: [replacement.url] },
      },
      listeners: [
        { name: 'web' as const, protocol: 'http' as const, bind: { port: 0 }, defaultPool: 'original' },
      ],
    };

    await using proxy = await startProxy(initial);
    const before = (await (await fetch(`${proxy.url}/x`)).json()) as { id: string };
    assert.equal(before.id, 'original');

    const addressBefore = proxy.listener.address();

    proxy.balancer.apply(parseConfig({ ...initial, listeners: [
      { name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'replacement' },
    ] }));
    // The listener's own route table only updates when told to — this is what
    // a config-reload driver (the CLI/container entrypoint) is responsible for.
    proxy.listener.applyConfig(
      parseConfig({ ...initial, listeners: [
        { name: 'web', protocol: 'http', bind: { port: 0 }, defaultPool: 'replacement' },
      ] }).listeners[0] as never,
    );

    const after = (await (await fetch(`${proxy.url}/x`)).json()) as { id: string };
    assert.equal(after.id, 'replacement');
    assert.deepEqual(proxy.listener.address(), addressBefore, 'same socket throughout');
  });
});
