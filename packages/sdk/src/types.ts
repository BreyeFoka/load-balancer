/** The subset of a backend an embedding app is allowed to see and use to connect. */
export interface BackendHandle {
  readonly id: string;
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly weight: number;
  readonly metadata: Readonly<Record<string, string>>;
}

/** What happened when a pinned backend was used, fed back for health/outlier accounting. */
export interface ReleaseOutcome {
  readonly ok: boolean;
  /** Protocol status if applicable (HTTP code, etc.) — purely informational, not required. */
  readonly status?: number;
  /** Wall time for the operation. Auto-computed from pick-to-release if omitted. */
  readonly latencyMs?: number;
}

/** Options shared by every way of asking a pool for a backend. */
export interface PickOptions {
  /**
   * Stick repeated calls with the same key to the same backend, using the
   * pool's `session` config for TTL — and feed a consistent-hash algorithm's
   * hash key, if the pool uses one. One concept covers both here: unlike the
   * L7 proxy, there's no header/cookie to resolve it from, so the caller just
   * supplies it directly (e.g. a tenant id, a user id).
   */
  readonly affinityKey?: string;
  /** Backend ids to skip — used internally for retries, exposed for manual control. */
  readonly exclude?: ReadonlySet<string>;
  readonly now?: number;
}

export type PickResult =
  | { readonly ok: true; readonly backend: BackendHandle; readonly release: (outcome?: ReleaseOutcome) => void }
  | { readonly ok: false; readonly reason: string };

/** Thrown by `run()`/`fetch()` when no backend was ever available to try. */
export class NoBackendAvailableError extends Error {
  override readonly name = 'NoBackendAvailableError';
  constructor(reason: string) {
    super(`no backend available: ${reason}`);
  }
}
