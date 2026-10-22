import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A disposable directory, removed when the test's `using` scope exits. */
export async function tempDir(): Promise<{ path: string } & AsyncDisposable> {
  const path = await mkdtemp(join(tmpdir(), 'balancer-test-'));
  return {
    path,
    async [Symbol.asyncDispose]() {
      await rm(path, { recursive: true, force: true });
    },
  };
}

/** Poll until `predicate` holds, or fail the test with `label`. */
export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export const MINIMAL_YAML = `
version: 1
pools:
  api:
    algorithm: round-robin
    backends:
      - 10.0.0.1:8080
listeners:
  - name: web
    protocol: http
    bind:
      port: 8080
    defaultPool: api
`;
