import { createHash } from 'node:crypto';

/** Shared with the existing allocation transaction. Do not change the key format. */
export function accountAllocationLockKey(userId: string, logicalAccountKey: string): number {
  const digest = createHash('sha256').update(`${userId}:${logicalAccountKey}`).digest();
  return digest.readUInt32BE(0) & 0x7fffffff;
}
