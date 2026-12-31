import { createHash } from 'node:crypto';

/**
 * Engine-concurrency reservations serialize on the SAME account lock as the
 * capital allocator: the engine slot check + the capital allocation must be
 * one atomic reservation domain, so a concurrent batch cannot slip between
 * the two layers. Separate key would allow interleaving; same key forbids it.
 */
export function engineConcurrencyLockKey(userId: string, logicalAccountKey: string): number {
  // Intentionally identical derivation to allocationAccountLockKey.
  return (
    createHash('sha256')
      .update(userId + ':' + logicalAccountKey)
      .digest()
      .readUInt32BE(0) & 0x7fffffff
  );
}
