import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';
import type { VerifiedTransfer } from './managed-rolling-account-handover';

export interface RolloutAccount {
  connectionId: string;
  userId: string;
  generation: number;
  paperStream: boolean;
}
export interface RolloutPlan {
  rolloutId: string;
  predecessor: RuntimeWorkerIdentity;
  candidate: RuntimeWorkerIdentity;
  accounts: RolloutAccount[];
}
interface RolloutLock {
  withLock<T>(run: () => Promise<T>): Promise<T | null>;
}
export interface RolloutJournal {
  begin(plan: RolloutPlan, account: RolloutAccount): Promise<void>;
  finish(plan: RolloutPlan, account: RolloutAccount, result: VerifiedTransfer): Promise<void>;
}
export type RolloutResult = {
  status: 'TRANSFERRED' | 'PARTIAL' | 'HELD';
  verified: number;
  deferred: number;
  reason?: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{40}$/;
const MAX_BATCH = 1000;
export function validateRolloutPlan(plan: RolloutPlan) {
  const validWorker = (w: RuntimeWorkerIdentity) =>
    !!w && uuid.test(w.instanceId) && sha.test(w.sourceSha);
  if (
    !plan ||
    !uuid.test(plan.rolloutId) ||
    !validWorker(plan.predecessor) ||
    !validWorker(plan.candidate) ||
    plan.predecessor.instanceId === plan.candidate.instanceId ||
    !Array.isArray(plan.accounts) ||
    plan.accounts.length < 1 ||
    plan.accounts.length > MAX_BATCH
  )
    throw Error('Rollout plan refused');
  const distinct = new Set<string>();
  for (const account of plan.accounts) {
    if (
      !account ||
      !uuid.test(account.connectionId) ||
      !uuid.test(account.userId) ||
      !Number.isSafeInteger(account.generation) ||
      account.generation < 1 ||
      typeof account.paperStream !== 'boolean' ||
      distinct.has(account.connectionId)
    )
      throw Error('Rollout account plan refused');
    distinct.add(account.connectionId);
  }
}
/** Bounded batch of explicit account transfers. One lock for the whole
 * rollout, durable journal BEFORE sending a command, no retries/retirement
 * or auto-reversal. The caller supplies independently verified release,
 * configuration, backup/restore, topology and maintenance admission gates.
 * A definite per-account deferral may leave that account on its existing
 * owner; a lost receipt stops further mutation pending inspection. */
export class ManagedRolloutBatch {
  constructor(
    private readonly lock: RolloutLock,
    private readonly journal: RolloutJournal,
    private readonly gate: (plan: RolloutPlan) => Promise<void>,
    private readonly transfer: (
      plan: RolloutPlan,
      account: RolloutAccount,
    ) => Promise<VerifiedTransfer>,
  ) {}
  async run(plan: RolloutPlan): Promise<RolloutResult> {
    let verified = 0,
      deferred = 0;
    const hold = (reason: string): RolloutResult => ({
      status: 'HELD',
      verified,
      deferred,
      reason,
    });
    try {
      validateRolloutPlan(plan);
      const bound = Object.freeze({
        ...plan,
        predecessor: Object.freeze({ ...plan.predecessor }),
        candidate: Object.freeze({ ...plan.candidate }),
        accounts: plan.accounts.map((a) => Object.freeze({ ...a })),
      });
      return (
        (await this.lock.withLock(async () => {
          for (const account of bound.accounts) {
            await this.gate(bound);
            await this.journal.begin(bound, account);
            const result = await this.transfer(bound, account);
            if (result.status === 'OWNERSHIP_TRANSFERRED') {
              if (
                result.generation !== account.generation + 1 ||
                !/^[0-9a-f]{64}$/.test(result.proof?.digest ?? '') ||
                !Number.isSafeInteger(result.proof?.positionCount) ||
                result.proof.positionCount < 0 ||
                !Number.isSafeInteger(result.proof?.credentialGeneration) ||
                result.proof.credentialGeneration < 0 ||
                !(result.proof?.observedAt instanceof Date) ||
                Date.now() - result.proof.observedAt.getTime() < 0 ||
                Date.now() - result.proof.observedAt.getTime() > 15000
              )
                return hold('TRANSFER_RECEIPT_UNVERIFIED');
              await this.journal.finish(bound, account, result);
              verified++;
            } else if (result.status === 'DEFERRED') {
              await this.journal.finish(bound, account, result);
              deferred++;
            } else {
              await this.journal.finish(bound, account, result);
              return hold('TRANSFER_RECONCILIATION_REQUIRED');
            }
          }
          return { status: deferred > 0 ? 'PARTIAL' : 'TRANSFERRED', verified, deferred };
        })) ?? hold('ROLLOUT_LOCK_BUSY')
      );
    } catch {
      return hold('ROLLOUT_EVIDENCE_UNAVAILABLE');
    }
  }
}
