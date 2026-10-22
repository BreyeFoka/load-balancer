import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/**
 * Serve one static file under `root`, with SPA fallback to `index.html` for
 * routes that don't map to a real file (so client-side tab state survives a
 * page refresh) and hardening against `../` escaping `root`.
 */
export async function serveStatic(root: string, urlPath: string, res: ServerResponse): Promise<void> {
  const requested = normalize(join(root, decodeURIComponent(urlPath)));
  // `normalize` collapses `..` segments, but a path that still doesn't start
  // with `root` (e.g. an absolute path smuggled through) must be rejected —
  // this is the one thing that turns a static file server into a disclosure bug.
  const safe = requested.startsWith(resolve(root) + sep) || requested === resolve(root);

  const candidate = safe && (await isFile(requested)) ? requested : join(root, 'index.html');

  if (!(await isFile(candidate))) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }

  const type = CONTENT_TYPES[extname(candidate)] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type });
  createReadStream(candidate).pipe(res);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
