import { readFileSync, lstatSync, realpathSync, readdirSync, readlinkSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createConnection } from 'node:net';
import { Client } from 'pg';
import { verifyManagedWorkerLaunch } from './managed-worker-launch';
import { migrationLedgerDigest } from './managed-rollout-approval';
import { rolloutDatabaseConfig } from './managed-rollout-operator';
import { connectManagedWorkerSocket } from './managed-worker-socket';
import { startCommissionedManagedRuntime } from './managed-initial-start';
import {
  commissionManagedRuntime,
  type InitialCommissioningPlan,
} from './managed-initial-commissioning';

export interface InitialOperatorApproval {
  status: 'PROTECTED_INITIAL_MANAGED_COMMISSIONING_APPROVED';
  plan: InitialCommissioningPlan;
  predecessorSha: string;
  predecessorRelease: string;
  predecessorPort: number;
  candidateIngressPort: number;
  paperStreamConnectionId: string | null;
  candidateRelease: string;
  databaseName: string;
  approvalRunId: string;
  hostedRunId: string;
  approvedAt: string;
  expiresAt: string;
  backupVerifiedAt: string;
  backupSha256: string;
  settingsSha256: string;
  migrationLedgerSha256: string;
  legacyDrainEvidenceSha256: string;
}
const SHA = /^[a-f0-9]{40}$/,
  HEX = /^[a-f0-9]{64}$/,
  UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const positiveId = /^[1-9][0-9]{0,18}$/;
function exact(v: unknown, keys: string[]): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(v, k))
  );
}
function check(v: unknown): asserts v {
  if (!v) throw Error('Initial operator approval refused');
}
function str(v: unknown, p: RegExp): v is string {
  return typeof v === 'string' && p.test(v);
}
function path(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length < 4096 &&
    isAbsolute(v) &&
    !v.includes('\0') &&
    !v.split('/').some((s) => s === '.' || s === '..')
  );
}
function stamp(v: unknown) {
  check(typeof v === 'string');
  const d = new Date(v);
  check(Number.isFinite(d.getTime()) && d.toISOString() === v);
  return d.getTime();
}
export function parseInitialOperatorApproval(
  v: unknown,
  now = new Date(),
): InitialOperatorApproval {
  check(
    exact(v, [
      'status',
      'plan',
      'predecessorSha',
      'predecessorRelease',
      'predecessorPort',
      'candidateIngressPort',
      'paperStreamConnectionId',
      'candidateRelease',
      'databaseName',
      'approvalRunId',
      'hostedRunId',
      'approvedAt',
      'expiresAt',
      'backupVerifiedAt',
      'backupSha256',
      'settingsSha256',
      'migrationLedgerSha256',
      'legacyDrainEvidenceSha256',
    ]),
  );
  check(
    v.status === 'PROTECTED_INITIAL_MANAGED_COMMISSIONING_APPROVED' &&
      str(v.predecessorSha, SHA) &&
      path(v.predecessorRelease) &&
      path(v.candidateRelease) &&
      v.predecessorRelease !== v.candidateRelease &&
      Number.isSafeInteger(v.predecessorPort) &&
      Number(v.predecessorPort) >= 1024 &&
      Number(v.predecessorPort) <= 65535 &&
      Number.isSafeInteger(v.candidateIngressPort) &&
      Number(v.candidateIngressPort) >= 1024 &&
      Number(v.candidateIngressPort) <= 65535 &&
      (v.paperStreamConnectionId === null || str(v.paperStreamConnectionId, UUID)) &&
      str(v.databaseName, /^[A-Za-z0-9_]{1,63}$/) &&
      str(v.approvalRunId, positiveId) &&
      str(v.hostedRunId, positiveId) &&
      [
        v.backupSha256,
        v.settingsSha256,
        v.migrationLedgerSha256,
        v.legacyDrainEvidenceSha256,
      ].every((x) => str(x, HEX)),
  );
  check(
    exact(v.plan, ['identity', 'fence', 'accounts']) &&
      exact(v.plan.identity, ['instanceId', 'sourceSha']) &&
      exact(v.plan.fence, ['revision', 'token']) &&
      str(v.plan.identity.instanceId, UUID) &&
      str(v.plan.identity.sourceSha, SHA) &&
      v.plan.identity.sourceSha !== v.predecessorSha &&
      str(v.plan.fence.token, UUID) &&
      Number.isSafeInteger(v.plan.fence.revision) &&
      Number(v.plan.fence.revision) >= 1 &&
      Array.isArray(v.plan.accounts) &&
      v.plan.accounts.length >= 1 &&
      v.plan.accounts.length <= 1000 &&
      v.plan.accounts.every(
        (a) =>
          exact(a, ['connectionId', 'userId']) && str(a.connectionId, UUID) && str(a.userId, UUID),
      ) &&
      new Set(v.plan.accounts.map((a) => a.connectionId)).size === v.plan.accounts.length &&
      (v.paperStreamConnectionId === null ||
        v.plan.accounts.some((a) => a.connectionId === v.paperStreamConnectionId)),
  );
  const approval = stamp(v.approvedAt),
    expiry = stamp(v.expiresAt),
    backup = stamp(v.backupVerifiedAt),
    current = now.getTime();
  check(
    Number.isFinite(current) &&
      approval <= current &&
      expiry > current &&
      expiry > approval &&
      expiry - approval <= 3600000 &&
      backup <= approval &&
      current - backup <= 14400000,
  );
  return v as unknown as InitialOperatorApproval;
}
/** Root's independently verified drain receipt must also be consistent with
 * the VPS's live process table and old loopback API listener. Never stop
 * anything from this check. Root's operating workflow is still responsible
 * for disabling old supervision and verifying all producer/consumer drain. */
export async function verifyLegacyReleaseStopped(a: InitialOperatorApproval) {
  const root = a.predecessorRelease;
  check(realpathSync(root) === root && lstatSync(root).isDirectory());
  const marker = join(root, 'SOURCE_SHA');
  check(
    lstatSync(marker).isFile() &&
      !lstatSync(marker).isSymbolicLink() &&
      readFileSync(marker, 'utf8').trim() === a.predecessorSha,
  );
  for (const pid of readdirSync('/proc').filter((p) => /^[0-9]+$/.test(p))) {
    try {
      const cwd = readlinkSync('/proc/' + pid + '/cwd');
      check(cwd !== root && !cwd.startsWith(root + '/'));
    } catch (e) {
      if (
        (e as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (e as NodeJS.ErrnoException).code !== 'ESRCH'
      )
        throw e;
    }
  }
  await new Promise<void>((resolve, reject) => {
    const s = createConnection({ host: '127.0.0.1', port: a.predecessorPort });
    s.setTimeout(2000);
    s.once('connect', () => {
      s.destroy();
      reject(Error('Legacy listener remains open'));
    });
    s.once('timeout', () => {
      s.destroy();
      reject(Error('Legacy listener unverified'));
    });
    s.once('error', (error: NodeJS.ErrnoException) =>
      error.code === 'ECONNREFUSED' ? resolve() : reject(Error('Legacy listener unverified')),
    );
  });
}
export async function runInitialManagedOperator(
  input: InitialOperatorApproval,
  controlDirectory: string,
  env: NodeJS.ProcessEnv,
  start = false,
) {
  const a = parseInitialOperatorApproval(input);
  verifyManagedWorkerLaunch(
    ['--managed-worker', a.plan.identity.sourceSha, a.plan.identity.instanceId],
    join(a.candidateRelease, 'api', 'dist', 'managed-worker.js'),
    true,
  );
  const db = new Client(rolloutDatabaseConfig(env, a));
  await db.connect();
  let socket: ReturnType<typeof connectManagedWorkerSocket> | undefined;
  try {
    const target = (await db.query('SELECT current_database() AS database')).rows;
    check(target.length === 1 && target[0].database === a.databaseName);
    const ledger = (
      await db.query(
        'SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name',
      )
    ).rows;
    check(
      migrationLedgerDigest(ledger) === a.migrationLedgerSha256 &&
        ledger.some((r) => r.name === 'CreateAccountRuntimeHandover1798800000000'),
    );
    // The configuration is preserved. In particular a deleted/unassigned
    // historical scanner binding is never resurrected as an actual PAPER account.
    const configured = env.VPS_FOREX_SCANNER_BROKER_CONNECTION_ID?.trim();
    let stream: string | null = null;
    if (configured) {
      const rows = (
        await db.query(
          "SELECT id FROM broker.broker_connections WHERE id=$1 AND deleted_at IS NULL AND broker_id='paper-broker'",
          [configured],
        )
      ).rows;
      if (rows.length === 1) stream = String(rows[0].id);
    }
    check(stream === a.paperStreamConnectionId);
    socket = connectManagedWorkerSocket(controlDirectory, a.plan.identity);
    const commissioned = await commissionManagedRuntime(a.plan, db, socket.client, async () => {
      parseInitialOperatorApproval(a);
      await verifyLegacyReleaseStopped(a);
    });
    if (commissioned.status !== 'COMMISSIONED_FENCE_RETAINED' || !start) return commissioned;
    return await startCommissionedManagedRuntime(
      a.plan,
      a.candidateIngressPort,
      a.paperStreamConnectionId,
      db,
      socket.client,
    );
  } finally {
    socket?.disconnect();
    await db.end();
  }
}
