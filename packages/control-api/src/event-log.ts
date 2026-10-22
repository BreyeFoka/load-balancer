/**
 * A bounded, append-only log of operational events, exposed via `/api/events`.
 *
 * Deliberately generic rather than typed to `HealthTransition` specifically:
 * request/connection summaries from the data planes go through the same log,
 * so the UI has one timeline instead of three.
 */
export interface LoggedEvent {
  readonly at: number;
  readonly kind: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export class EventLog {
  readonly #capacity: number;
  #entries: LoggedEvent[] = [];

  constructor(capacity = 200) {
    this.#capacity = capacity;
  }

  push(kind: string, detail: Readonly<Record<string, unknown>>, at: number = Date.now()): void {
    this.#entries.push({ at, kind, detail });
    // A ring buffer would avoid the splice, but this log is written at most a
    // few times a second (health transitions, not per-request) — not worth it.
    if (this.#entries.length > this.#capacity) this.#entries.splice(0, this.#entries.length - this.#capacity);
  }

  /** Most recent first. */
  recent(limit = this.#capacity): readonly LoggedEvent[] {
    return this.#entries.slice(-limit).reverse();
  }
}
