/**
 * Sticky-session mapping from an arbitrary affinity key to the backend id that
 * served it, with sliding TTL expiry.
 *
 * Protocol-agnostic and shared by both data planes: the L7 proxy resolves its
 * key from a cookie/header/query/path, the L4 proxy resolves it from the
 * client IP, but the pinning mechanism itself doesn't care which.
 *
 * Scope note: one store is created per (listener, pool) pair by each data
 * plane. Two listeners routing to the same pool keep independent stickiness
 * maps — an accepted v1 limitation. Worth revisiting if that setup turns out
 * to be common.
 */
export class SessionStore {
  readonly #ttlMs: number;
  readonly #entries = new Map<string, { backendId: string; expiresAt: number }>();
  #sweepTimer: NodeJS.Timeout | undefined;

  constructor(ttlMs: number) {
    this.#ttlMs = ttlMs;
    // Bound memory for keys that are never looked up again (e.g. a one-off
    // query-param key). Sweeping on a timer avoids letting the map grow
    // forever between lookups on a low-traffic pool.
    this.#sweepTimer = setInterval(() => this.#sweep(), Math.min(ttlMs, 60_000));
    this.#sweepTimer.unref?.();
  }

  /** Backend id previously pinned to `key`, or undefined if absent/expired. */
  get(key: string, now: number): string | undefined {
    const entry = this.#entries.get(key);
    if (!entry || entry.expiresAt <= now) return undefined;
    return entry.backendId;
  }

  /** Pin `key` to `backendId`, refreshing the TTL (sliding expiry). */
  set(key: string, backendId: string, now: number): void {
    this.#entries.set(key, { backendId, expiresAt: now + this.#ttlMs });
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  get size(): number {
    return this.#entries.size;
  }

  close(): void {
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
    this.#entries.clear();
  }

  #sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }
}
