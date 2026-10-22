import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { BalancerConfig } from '@balancer/core';

import type { ConfigError } from '../src/errors.ts';
import { parseConfigText } from '../src/format.ts';
import { writeConfigFile } from '../src/load.ts';
import { watchConfigFile } from '../src/watch.ts';
import { MINIMAL_YAML, tempDir, waitFor } from './helpers.ts';

/** Same config with a second backend, to produce a distinct document. */
const TWO_BACKENDS = MINIMAL_YAML.replace(
  '      - 10.0.0.1:8080',
  '      - 10.0.0.1:8080\n      - 10.0.0.2:8080',
);

describe('watchConfigFile', () => {
  it('emits the current config on start', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');
      assert.equal(seen[0]?.pools['api']?.backends.length, 1);
    } finally {
      watcher.close();
    }
  });

  it('reloads when the file changes', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');
      await writeFile(path, TWO_BACKENDS);

      await waitFor(() => seen.length === 2, 'reload after change');
      assert.equal(seen[1]?.pools['api']?.backends.length, 2);
    } finally {
      watcher.close();
    }
  });

  it('survives an atomic replace, which is how editors and the UI both save', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');

      // Two consecutive rename-based writes. Watching the file's inode instead
      // of its directory would go permanently silent after the first one.
      await writeConfigFile(path, parseConfigText(TWO_BACKENDS, 'yaml'));
      await waitFor(() => seen.length === 2, 'reload after first atomic write');

      await writeConfigFile(path, parseConfigText(MINIMAL_YAML, 'yaml'));
      await waitFor(() => seen.length === 3, 'reload after second atomic write');

      assert.equal(seen[2]?.pools['api']?.backends.length, 1);
    } finally {
      watcher.close();
    }
  });

  it('keeps the previous config live when the new one is invalid', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const errors: ConfigError[] = [];
    const watcher = watchConfigFile(
      path,
      {
        onChange: (l) => void seen.push(l.config),
        onError: (error) => void errors.push(error),
      },
      { debounceMs: 10 },
    );

    try {
      await waitFor(() => seen.length === 1, 'initial load');

      await writeFile(path, 'version: 1\npools: {}\nlisteners:\n  - nonsense\n');
      await waitFor(() => errors.length === 1, 'error for invalid config');

      // The critical property: a typo mid-edit must not take traffic down.
      assert.equal(seen.length, 1, 'no config was applied from the invalid file');
      assert.ok(errors[0]!.issues.length > 0);

      // ...and recovery works once the file is valid again.
      await writeFile(path, TWO_BACKENDS);
      await waitFor(() => seen.length === 2, 'recovery after fixing the file');
    } finally {
      watcher.close();
    }
  });

  it('ignores a rewrite that does not change the content', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');

      // Format-on-save and `touch` both do this; reapplying would churn health
      // checkers and reset algorithm state for nothing.
      await writeFile(path, MINIMAL_YAML);
      await new Promise((resolve) => setTimeout(resolve, 120));

      assert.equal(seen.length, 1);
    } finally {
      watcher.close();
    }
  });

  it('coalesces a burst of writes into a single reload', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 50,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');

      for (let i = 0; i < 5; i++) {
        await writeFile(path, TWO_BACKENDS.replace('10.0.0.2', `10.0.0.${i + 2}`));
      }

      await waitFor(() => seen.length === 2, 'one coalesced reload');
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(seen.length, 2, 'burst produced exactly one reload');
    } finally {
      watcher.close();
    }
  });

  it('stops emitting after close', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    await waitFor(() => seen.length === 1, 'initial load');
    watcher.close();

    await writeFile(path, TWO_BACKENDS);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(seen.length, 1);
  });

  it('re-applies on an explicit reload even without a file change', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const seen: BalancerConfig[] = [];
    const watcher = watchConfigFile(path, { onChange: (l) => void seen.push(l.config) }, {
      debounceMs: 10,
    });

    try {
      await waitFor(() => seen.length === 1, 'initial load');
      await watcher.reload();
      assert.equal(seen.length, 2);
    } finally {
      watcher.close();
    }
  });
});
