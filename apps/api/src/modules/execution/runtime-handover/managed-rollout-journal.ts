import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { validateManagedControlDirectory } from './managed-worker-socket';
import {
  validateRolloutPlan,
  type RolloutAccount,
  type RolloutPlan,
  type RolloutJournal,
} from './managed-rollout-batch';
import type { VerifiedTransfer } from './managed-rolling-account-handover';

function accountTerms(a: RolloutAccount) {
  return {
    connectionId: a.connectionId,
    userId: a.userId,
    generation: a.generation,
    paperStream: a.paperStream,
  };
}
function binding(plan: RolloutPlan, account: RolloutAccount) {
  validateRolloutPlan(plan);
  const expected = plan.accounts.find((a) => a.connectionId === account.connectionId);
  if (!expected || JSON.stringify(accountTerms(expected)) !== JSON.stringify(accountTerms(account)))
    throw Error('Rollout journal account mismatch');
  const planHash = createHash('sha256')
    .update(
      JSON.stringify({
        rolloutId: plan.rolloutId,
        predecessor: {
          instanceId: plan.predecessor.instanceId,
          sourceSha: plan.predecessor.sourceSha,
        },
        candidate: { instanceId: plan.candidate.instanceId, sourceSha: plan.candidate.sourceSha },
        accounts: plan.accounts.map(accountTerms),
      }),
    )
    .digest('hex');
  return {
    rolloutId: plan.rolloutId,
    connectionId: account.connectionId,
    generation: account.generation,
    planHash,
  };
}
function writeUnique(dir: string, file: string, value: object) {
  validateManagedControlDirectory(dir);
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n', { encoding: 'utf8' });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(dirfd);
  } finally {
    closeSync(dirfd);
  }
}
function readIntent(path: string) {
  const st = lstatSync(path);
  if (
    !st.isFile() ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o777) !== 0o600 ||
    st.size > 4096
  )
    throw Error('Rollout journal intent refused');
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}
function safeResult(result: VerifiedTransfer) {
  if (result.status === 'OWNERSHIP_TRANSFERRED')
    return {
      status: result.status,
      generation: result.generation,
      proof: {
        digest: result.proof.digest,
        positionCount: result.proof.positionCount,
        credentialGeneration: result.proof.credentialGeneration,
        observedAt: result.proof.observedAt.toISOString(),
      },
    };
  if (result.status === 'TRANSFERRED_VERIFICATION_HELD')
    return { status: result.status, generation: result.generation };
  if (!/^[A-Z0-9_]{1,80}$/.test(result.reason)) throw Error('Rollout journal result refused');
  return { status: result.status, reason: result.reason };
}
/** The trusted operator directory lives outside the release being replaced.
 * O_EXCL and fsync of file + parent are mandatory. A partial/unknown write
 * is a hold; no deletion/retry, no automatic resume across rollout attempts. */
export class FileManagedRolloutJournal implements RolloutJournal {
  constructor(private readonly directory: string) {
    validateManagedControlDirectory(directory);
  }
  async begin(plan: RolloutPlan, account: RolloutAccount): Promise<void> {
    const terms = binding(plan, account);
    const prefix = join(this.directory, terms.rolloutId + '-' + terms.connectionId);
    writeUnique(this.directory, prefix + '.intent.json', {
      ...terms,
      startedAt: new Date().toISOString(),
    });
  }
  async finish(
    plan: RolloutPlan,
    account: RolloutAccount,
    result: VerifiedTransfer,
  ): Promise<void> {
    const terms = binding(plan, account);
    validateManagedControlDirectory(this.directory);
    const prefix = join(this.directory, terms.rolloutId + '-' + terms.connectionId);
    const intent = readIntent(prefix + '.intent.json');
    if (Object.entries(terms).some(([k, v]) => intent[k] !== v))
      throw Error('Rollout journal intent mismatch');
    writeUnique(this.directory, prefix + '.outcome.json', {
      ...terms,
      completedAt: new Date().toISOString(),
      result: safeResult(result),
    });
  }
}
