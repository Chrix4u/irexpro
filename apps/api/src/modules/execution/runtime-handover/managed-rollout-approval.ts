import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { validateRolloutPlan, type RolloutPlan } from './managed-rollout-batch';
import { verifyManagedWorkerLaunch } from './managed-worker-launch';

/** Root-owned approval record created only after the existing protected
 * workflow, authenticated release staging, fresh restore and config review.
 * This is an operator trust boundary, not independent GitHub attestation:
 * the CLI never treats a caller-supplied approval boolean as authorization. */
export interface ManagedRolloutApproval {
  status: 'PROTECTED_MANAGED_ROLLOUT_APPROVED';
  plan: RolloutPlan;
  predecessorRelease: string;
  candidateRelease: string;
  databaseName: string;
  hostedRunId: string;
  approvalRunId: string;
  approvedAt: string;
  expiresAt: string;
  backupVerifiedAt: string;
  backupSha256: string;
  migrationLedgerSha256: string;
  settingsSha256: string;
  maintenanceRevision: number;
  paperStreamConnectionId: string | null;
}
const HEX64 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const RUN = /^[1-9][0-9]{0,18}$/;
const HOUR = 3600000;
function exact(v: unknown, keys: string[]): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(v, k))
  );
}
function timestamp(v: unknown) {
  if (typeof v !== 'string') throw Error('Rollout approval timestamp refused');
  const d = new Date(v);
  if (!Number.isFinite(d.getTime()) || d.toISOString() !== v)
    throw Error('Rollout approval timestamp refused');
  return d.getTime();
}
function text(v: unknown, pattern: RegExp): v is string {
  return typeof v === 'string' && pattern.test(v);
}
function canonicalPath(p: unknown): p is string {
  return (
    typeof p === 'string' &&
    isAbsolute(p) &&
    p.length < 4096 &&
    !p.includes('\0') &&
    !p.split('/').some((s) => s === '.' || s === '..')
  );
}
export function parseManagedRolloutApproval(
  value: unknown,
  now = new Date(),
): ManagedRolloutApproval {
  const keys = [
    'status',
    'plan',
    'predecessorRelease',
    'candidateRelease',
    'databaseName',
    'hostedRunId',
    'approvalRunId',
    'approvedAt',
    'expiresAt',
    'backupVerifiedAt',
    'backupSha256',
    'migrationLedgerSha256',
    'settingsSha256',
    'maintenanceRevision',
    'paperStreamConnectionId',
  ];
  if (
    !exact(value, keys) ||
    value.status !== 'PROTECTED_MANAGED_ROLLOUT_APPROVED' ||
    !canonicalPath(value.candidateRelease) ||
    !canonicalPath(value.predecessorRelease) ||
    value.candidateRelease === value.predecessorRelease ||
    !text(value.databaseName, /^[A-Za-z0-9_]{1,63}$/) ||
    !text(value.hostedRunId, RUN) ||
    !text(value.approvalRunId, RUN) ||
    !text(value.backupSha256, HEX64) ||
    !text(value.migrationLedgerSha256, HEX64) ||
    !text(value.settingsSha256, HEX64) ||
    !Number.isSafeInteger(value.maintenanceRevision) ||
    Number(value.maintenanceRevision) < 1 ||
    !(value.paperStreamConnectionId === null || text(value.paperStreamConnectionId, UUID))
  )
    throw Error('Rollout approval refused');
  if (
    !exact(value.plan, ['rolloutId', 'predecessor', 'candidate', 'accounts']) ||
    !exact(value.plan.predecessor, ['instanceId', 'sourceSha']) ||
    !exact(value.plan.candidate, ['instanceId', 'sourceSha']) ||
    !Array.isArray(value.plan.accounts) ||
    !value.plan.accounts.every((a) =>
      exact(a, ['connectionId', 'userId', 'generation', 'paperStream']),
    )
  )
    throw Error('Rollout approval plan refused');
  const plan = value.plan as unknown as RolloutPlan;
  validateRolloutPlan(plan);
  if (
    plan.predecessor.sourceSha === plan.candidate.sourceSha ||
    plan.accounts.some((a) => a.paperStream !== (a.connectionId === value.paperStreamConnectionId))
  )
    throw Error('Rollout release/stream mismatch');
  const approved = timestamp(value.approvedAt),
    expires = timestamp(value.expiresAt),
    backup = timestamp(value.backupVerifiedAt),
    current = now.getTime();
  if (
    !Number.isFinite(current) ||
    approved > current ||
    expires <= current ||
    expires - approved > HOUR ||
    expires <= approved ||
    backup > approved ||
    current - backup > 4 * HOUR
  )
    throw Error('Rollout approval stale or invalid');
  return value as unknown as ManagedRolloutApproval;
}
export function verifyApprovedReleaseLocations(a: ManagedRolloutApproval) {
  for (const [root, id] of [
    [a.predecessorRelease, a.plan.predecessor],
    [a.candidateRelease, a.plan.candidate],
  ] as const) {
    const entry = join(root, 'api', 'dist', 'managed-worker.js');
    verifyManagedWorkerLaunch(['--managed-worker', id.sourceSha, id.instanceId], entry, true);
  }
}
/** No untrusted symlink or writable ancestor may substitute a root-approved
 * file. Owner root; group may read but never write. The trusted operator
 * must create the private parent outside the deployment directories. */
export function readRootApprovalJson(path: string): unknown {
  if (!canonicalPath(path) || realpathSync(path) !== path)
    throw Error('Root rollout approval path refused');
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = lstatSync(parent);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0)
      throw Error('Root rollout approval directory refused');
    if (dirname(parent) === parent) break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== 0 ||
      (st.mode & 0o337) !== 0 ||
      !(st.mode & 0o400) ||
      st.size < 1 ||
      st.size > 512 * 1024
    )
      throw Error('Root rollout approval file refused');
    return JSON.parse(readFileSync(fd, 'utf8')) as unknown;
  } finally {
    closeSync(fd);
  }
}
export function readRootManagedRolloutApproval(
  path: string,
  now = new Date(),
): ManagedRolloutApproval {
  return parseManagedRolloutApproval(readRootApprovalJson(path), now);
}
export function migrationLedgerDigest(rows: unknown): string {
  if (!Array.isArray(rows) || !rows.length || rows.length > 10000)
    throw Error('Migration ledger unavailable');
  const seen = new Set<string>();
  const checked = rows.map((row) => {
    if (
      !exact(row, ['timestamp', 'name']) ||
      !text(row.timestamp, /^[0-9]{13}$/) ||
      !text(row.name, /^[A-Za-z0-9_]+[0-9]{13}$/) ||
      !row.name.endsWith(row.timestamp) ||
      seen.has(row.name)
    )
      throw Error('Migration ledger refused');
    seen.add(row.name);
    return { timestamp: row.timestamp, name: row.name };
  });
  return createHash('sha256').update(JSON.stringify(checked)).digest('hex');
}
