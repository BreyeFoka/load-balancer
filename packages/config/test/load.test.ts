import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ConfigError } from '../src/errors.ts';
import { parseConfigText } from '../src/format.ts';
import { loadConfigFile, writeConfigFile } from '../src/load.ts';
import { MINIMAL_YAML, tempDir } from './helpers.ts';

describe('loadConfigFile', () => {
  it('loads and validates a YAML file, keeping the raw text', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);

    const loaded = await loadConfigFile(path);

    assert.equal(loaded.format, 'yaml');
    assert.equal(loaded.path, path);
    assert.equal(loaded.raw, MINIMAL_YAML);
    assert.equal(loaded.config.pools['api']?.backends.length, 1);
  });

  it('reports a missing file as a ConfigError', async () => {
    await using dir = await tempDir();

    await assert.rejects(
      () => loadConfigFile(join(dir.path, 'nope.yaml')),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.issues[0]?.message, 'file not found');
        return true;
      },
    );
  });
});

describe('writeConfigFile', () => {
  it('writes a config that loads back identically', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    const config = parseConfigText(MINIMAL_YAML, 'yaml');

    await writeConfigFile(path, config);
    const loaded = await loadConfigFile(path);

    assert.deepEqual(loaded.config, config);
  });

  it('writes JSON when the path says JSON', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.json');
    const config = parseConfigText(MINIMAL_YAML, 'yaml');

    await writeConfigFile(path, config);

    const raw = await readFile(path, 'utf8');
    assert.doesNotThrow(() => JSON.parse(raw));
  });

  it('leaves no temp files behind', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    const config = parseConfigText(MINIMAL_YAML, 'yaml');

    await writeConfigFile(path, config);
    await writeConfigFile(path, config);

    assert.deepEqual(await readdir(dir.path), ['lb.yaml']);
  });

  it('replaces the file atomically rather than truncating in place', async () => {
    await using dir = await tempDir();
    const path = join(dir.path, 'lb.yaml');
    await writeFile(path, MINIMAL_YAML);
    const config = parseConfigText(MINIMAL_YAML, 'yaml');

    // Read continuously while writing; every observed state must be a complete,
    // parseable document. A truncate-then-write would expose an empty file.
    let observations = 0;
    const reader = (async () => {
      const deadline = Date.now() + 150;
      while (Date.now() < deadline) {
        const raw = await readFile(path, 'utf8');
        assert.notEqual(raw.trim(), '', 'observed a truncated config file');
        observations += 1;
      }
    })();

    for (let i = 0; i < 20; i++) await writeConfigFile(path, config);
    await reader;

    assert.ok(observations > 0, 'reader never sampled the file');
  });
});
