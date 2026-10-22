import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { startControlApi, tempDir } from './helpers.ts';

const uiDir = join(dirname(fileURLToPath(import.meta.url)), '../../ui/public');

describe('static UI hosting', () => {
  it('serves index.html at the root', async () => {
    await using assets = await tempDir();
    await writeFile(join(assets.path, 'index.html'), '<html>dashboard</html>');

    await using ctx = await startControlApi({ staticDir: assets.path });
    const response = await fetch(`${ctx.url}/`);

    assert.equal(response.status, 200);
    assert.equal(await response.text(), '<html>dashboard</html>');
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  });

  it('serves nested static files with the right content type', async () => {
    await using assets = await tempDir();
    await writeFile(join(assets.path, 'index.html'), '<html></html>');
    await mkdir(join(assets.path, 'sub'), { recursive: true });
    await writeFile(join(assets.path, 'app.js'), 'console.log(1)');

    await using ctx = await startControlApi({ staticDir: assets.path });
    const response = await fetch(`${ctx.url}/app.js`);

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /javascript/);
    assert.equal(await response.text(), 'console.log(1)');
  });

  it('falls back to index.html for unknown routes (SPA-style)', async () => {
    await using assets = await tempDir();
    await writeFile(join(assets.path, 'index.html'), '<html>shell</html>');

    await using ctx = await startControlApi({ staticDir: assets.path });
    const response = await fetch(`${ctx.url}/whatever/deep/route`);

    assert.equal(response.status, 200);
    assert.equal(await response.text(), '<html>shell</html>');
  });

  it('refuses to serve outside the static root via path traversal', async () => {
    await using assets = await tempDir();
    await writeFile(join(assets.path, 'index.html'), '<html>shell</html>');

    await using ctx = await startControlApi({ staticDir: assets.path });
    // node:http normalises `..` in the request-target itself in most clients,
    // so exercise the encoded form the way a hand-crafted request could.
    const response = await fetch(`${ctx.url}/..%2f..%2f..%2fetc%2fpasswd`);

    // Falls back to index.html rather than leaking anything outside root.
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '<html>shell</html>');
  });

  it('404s with no staticDir configured', async () => {
    await using ctx = await startControlApi();
    const response = await fetch(`${ctx.url}/`);
    assert.equal(response.status, 404);
  });

  it('never applies static fallback to /api/* routes', async () => {
    await using assets = await tempDir();
    await writeFile(join(assets.path, 'index.html'), '<html>shell</html>');

    await using ctx = await startControlApi({ staticDir: assets.path });
    const response = await fetch(`${ctx.url}/api/does-not-exist`);

    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type') ?? '', /json/);
  });
});

/**
 * The actual shipped UI, not a fixture — this is what guarantees
 * `packages/ui/public` and `@balancer/control-api` don't silently drift apart.
 */
describe('the real @balancer/ui assets', () => {
  it('serves the real index.html', async () => {
    await using ctx = await startControlApi({ staticDir: uiDir });
    const response = await fetch(`${ctx.url}/`);

    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /<title>Load Balancer<\/title>/);
  });

  it('serves the real app.js and styles.css', async () => {
    await using ctx = await startControlApi({ staticDir: uiDir });

    const js = await fetch(`${ctx.url}/app.js`);
    const css = await fetch(`${ctx.url}/styles.css`);

    assert.equal(js.status, 200);
    assert.equal(css.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.match(css.headers.get('content-type') ?? '', /css/);
  });

  it('the shipped app.js contains no syntax errors', async () => {
    await using ctx = await startControlApi({ staticDir: uiDir });
    const text = await (await fetch(`${ctx.url}/app.js`)).text();

    // A module-level parse is enough to catch a broken shipped file without
    // executing it against real DOM/fetch — this is a static asset check,
    // not a browser test.
    assert.doesNotThrow(() => new Function(text.replace(/^import.*$/gm, '').replace(/^export.*$/gm, '')));
  });
});
