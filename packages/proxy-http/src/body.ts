import type { IncomingMessage } from 'node:http';

export interface BodyPlan {
  /** Buffered body, a live stream to pipe through, or null for a bodyless request. */
  readonly body: Buffer | IncomingMessage | null;
  /** False when retries must be disabled because the body could not be buffered. */
  readonly retryable: boolean;
}

const METHODS_WITHOUT_BODY = new Set(['GET', 'HEAD']);

/**
 * Decide how to carry the request body forward, without ever risking dropped
 * bytes, and buffer it if that decision calls for it.
 *
 * The only way to retry a failed attempt is to resend the exact body, which
 * means it must already be in memory. We only buffer when `Content-Length` is
 * present and within `maxBufferBytes` — an exact, reliable signal. Anything
 * else (chunked transfer, or a size over the cap) is streamed straight through
 * unbuffered instead of partially read and reassembled: switching a live
 * stream from "collecting" to "passing through" mid-flight is exactly the kind
 * of code that quietly drops or duplicates a chunk, so we don't attempt it.
 * The cost is that large or chunked request bodies simply don't get retries,
 * which is stated plainly rather than silently risking corruption.
 */
export async function prepareBody(
  request: IncomingMessage,
  maxBufferBytes: number,
): Promise<BodyPlan> {
  const method = (request.method ?? 'GET').toUpperCase();
  if (METHODS_WITHOUT_BODY.has(method)) return { body: null, retryable: true };

  const contentLength = request.headers['content-length'];
  const length = contentLength ? Number(contentLength) : NaN;

  if (Number.isFinite(length) && length === 0) return { body: null, retryable: true };
  if (!Number.isFinite(length) || length > maxBufferBytes) {
    return { body: request, retryable: false };
  }

  const buffered = await readBody(request);
  return { body: buffered, retryable: true };
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}
