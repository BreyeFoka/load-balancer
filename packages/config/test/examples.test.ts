import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { loadConfigFile } from '../src/load.ts';

const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../examples');

/**
 * Every shipped example must actually be loadable.
 *
 * Documentation that no longer validates is worse than none: it is the first
 * thing a user copies, and the schema will keep evolving.
 */
describe('shipped examples', async () => {
  const files = (await readdir(examplesDir)).filter(
    (file) => file.endsWith('.yaml') || file.endsWith('.yml') || file.endsWith('.json'),
  );

  it('finds at least one example to check', () => {
    assert.ok(files.length > 0);
  });

  for (const file of files) {
    it(`loads ${file}`, async () => {
      const loaded = await loadConfigFile(join(examplesDir, file));
      assert.equal(loaded.config.version, 1);
    });
  }
});
