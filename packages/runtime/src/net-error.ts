/**
 * How a socket-level failure maps onto the retry policy's vocabulary.
 *
 * Shared between the L7 and L4 data planes so "what counts as a
 * connect-failure" can't drift between them — both classify a Node network
 * error exactly the same way before consulting `retry.on`.
 */
export type NetworkFailureKind = 'connect-failure' | 'timeout' | 'reset' | 'other';

export function classifyNetworkError(error: NodeJS.ErrnoException): NetworkFailureKind {
  if (error.name === 'AbortError') return 'timeout';
  switch (error.code) {
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'connect-failure';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'reset';
    case 'ETIMEDOUT':
      return 'timeout';
    default:
      return 'other';
  }
}
