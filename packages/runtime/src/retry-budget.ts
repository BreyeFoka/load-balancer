/**
 * Caps concurrent retries as a fraction of concurrent requests/connections for
 * one pool. Shared by both data planes — an L7 retry and an L4 pre-data
 * connect-retry are the same phenomenon from a capacity standpoint.
 *
 * Retries are exactly the thing that turns a struggling backend into a dead
 * one: each failure multiplies into another attempt at a moment when capacity
 * is already short. `budgetRatio` bounds that multiplication — e.g. 0.2 means
 * retries can add at most 20% extra load on top of first attempts.
 */
export class RetryBudget {
  #activeRequests = 0;
  #activeRetries = 0;

  /** Call once when a client request begins, regardless of how many attempts it takes. */
  begin(): void {
    this.#activeRequests += 1;
  }

  /** Call exactly once when a client request is fully resolved. */
  end(): void {
    this.#activeRequests = Math.max(0, this.#activeRequests - 1);
  }

  /**
   * Ask permission for one retry attempt (i.e. attempt 2+). Returns false when
   * the budget is exhausted, in which case the caller must give up rather than
   * retry. Every `true` must be paired with exactly one {@link endRetry}.
   */
  tryBeginRetry(budgetRatio: number): boolean {
    if (this.#activeRequests <= 0) return false;
    if (this.#activeRetries / this.#activeRequests >= budgetRatio) return false;
    this.#activeRetries += 1;
    return true;
  }

  endRetry(): void {
    this.#activeRetries = Math.max(0, this.#activeRetries - 1);
  }
}
