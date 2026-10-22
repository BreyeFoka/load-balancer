/**
 * Small, dependency-free string hashing used by the hash ring and affinity keys.
 *
 * These must stay byte-for-byte stable across releases: changing them reshuffles
 * every consistent-hash ring and invalidates every sticky session in the field.
 */

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;

/** FNV-1a, 32-bit. Fast and well-distributed enough for ring placement. */
export function fnv1a32(input: string): number {
  let hash = FNV_OFFSET_BASIS_32;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, FNV_PRIME_32);
    // Second pass over the high byte so non-ASCII keys still mix.
    const high = input.charCodeAt(i) >>> 8;
    if (high !== 0) {
      hash ^= high;
      hash = Math.imul(hash, FNV_PRIME_32);
    }
  }
  return hash >>> 0;
}

/**
 * Fold a hash into `[0, max)` without modulo bias for the sizes we deal with.
 * `max` is expected to be far below 2^32.
 */
export function boundedHash(input: string, max: number): number {
  if (max <= 0) return 0;
  return fnv1a32(input) % max;
}
