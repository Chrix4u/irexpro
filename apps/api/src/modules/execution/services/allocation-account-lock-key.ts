import { createHash } from 'node:crypto';

/** The allocator and all account-level mutators must serialize on the same key. */
export function allocationAccountLockKey(userId: string, logicalAccountKey: string): number {
  return (
    createHash('sha256')
      .update(userId + ':' + logicalAccountKey)
      .digest()
      .readUInt32BE(0) & 0x7fffffff
  );
}
