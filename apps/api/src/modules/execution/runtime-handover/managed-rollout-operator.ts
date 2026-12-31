import { Client, type ClientConfig } from 'pg';
import { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';
import { AccountHandoverCoordinator } from './account-handover-coordinator';
import { PostgresHandoverStore } from './postgres-handover-store';
import { ManagedRollingAccountHandover } from './managed-rolling-account-handover';
import { ManagedRolloutBatch, type RolloutResult } from './managed-rollout-batch';
import { PostgresManagedRolloutLock } from './managed-rollout-lock';
import { FileManagedRolloutJournal } from './managed-rollout-journal';
import {
  connectManagedWorkerSocket,
  validateManagedControlDirectory,
} from './managed-worker-socket';
import {
  migrationLedgerDigest,
  parseManagedRolloutApproval,
  verifyApprovedReleaseLocations,
  type ManagedRolloutApproval,
} from './managed-rollout-approval';

const refused = () => Error('MANAGED_ROLLOUT_PREFLIGHT_REFUSED');
function one(rows: Record<string, unknown>[]): Record<string, unknown> {
  if (rows.length !== 1) throw refused();
  return rows[0];
}
/** The genuine staged-runtime executable uses the already authenticated
 * local database credentials. No implicit development defaults, remote DB
 * discovery, password in arguments, or automatic credential refresh. */
export function rolloutDatabaseConfig(
  env: NodeJS.ProcessEnv,
  approval: Pick<ManagedRolloutApproval, 'databaseName'>,
): ClientConfig {
  if (
    !env.DB_HOST ||
    !['127.0.0.1', 'localhost', '::1'].includes(env.DB_HOST) ||
    env.DB_NAME !== approval.databaseName ||
    !env.DB_USER ||
    !env.DB_PASSWORD ||
    !env.DB_PORT ||
    !/^\d{1,5}$/.test(env.DB_PORT) ||
    Number(env.DB_PORT) < 1 ||
    Number(env.DB_PORT) > 65535 ||
    !['true', 'false'].includes(env.DB_SSL ?? '')
  )
    throw refused();
  return {
    host: env.DB_HOST,
    port: Number(env.DB_PORT),
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: env.DB_SSL === 'true' ? { rejectUnauthorized: true } : false,
    connectionTimeoutMillis: 5000,
    application_name: 'irexpro-managed-rollout',
  };
}
export async function preflightManagedRollout(
  db: Client,
  a: ManagedRolloutApproval,
  initial: boolean,
) {
  parseManagedRolloutApproval(a);
  const identity = one((await db.query('SELECT current_database() AS database')).rows);
  if (identity.database !== a.databaseName) throw refused();
  const ledger = (
    await db.query(
      'SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name',
    )
  ).rows;
  if (
    migrationLedgerDigest(ledger) !== a.migrationLedgerSha256 ||
    !ledger.some((r) => r.name === 'CreateAccountRuntimeHandover1798800000000')
  )
    throw refused();
  const admission = one(
    (
      await db.query(
        'SELECT revision::text,operator_token FROM trading.maintenance_admission WHERE id=1',
      )
    ).rows,
  );
  if (admission.operator_token !== null || admission.revision !== String(a.maintenanceRevision))
    throw refused();
  for (const worker of [a.plan.predecessor, a.plan.candidate]) {
    const row = one(
      (
        await db.query(
          `SELECT EXISTS(SELECT 1 FROM trading.account_runtime_workers
      WHERE instance_id=$1 AND source_sha=$2 AND state='READ_READY'
      AND heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()) AS ready`,
          [worker.instanceId, worker.sourceSha],
        )
      ).rows,
    );
    if (row.ready !== true) throw refused();
  }
  // Legacy/unassigned connected providers cannot be silently stranded by a
  // managed rollout. Their explicit compatibility/admission is a prerequisite.
  const unassigned = one(
    (
      await db.query(`SELECT count(*)::int AS n
    FROM broker.broker_connections b LEFT JOIN trading.account_runtime_ownership o ON o.broker_connection_id=b.id
    WHERE b.deleted_at IS NULL AND b.status::text='CONNECTED' AND (o.broker_connection_id IS NULL OR o.phase='RETIRED')`)
    ).rows,
  );
  if (unassigned.n !== 0) throw refused();
  if (initial) {
    for (const account of a.plan.accounts) {
      const row = one(
        (
          await db.query(
            `SELECT o.owner_instance,o.owner_source_sha,o.generation::text,o.provider_kind
        FROM trading.account_runtime_ownership o JOIN broker.broker_connections b ON b.id=o.broker_connection_id
        WHERE o.broker_connection_id=$1 AND b.user_id=$2 AND b.deleted_at IS NULL AND o.phase='ACTIVE'`,
            [account.connectionId, account.userId],
          )
        ).rows,
      );
      if (
        row.owner_instance !== a.plan.predecessor.instanceId ||
        row.owner_source_sha !== a.plan.predecessor.sourceSha ||
        row.generation !== String(account.generation) ||
        !['PAPER', 'CTRADER'].includes(String(row.provider_kind)) ||
        (account.paperStream && row.provider_kind !== 'PAPER')
      )
        throw refused();
    }
  }
}
/** Readiness check only unless explicitly invoked from the root-approved
 * operator command. The batch never reassigns accounts without independent
 * native proof, and does not change proxy, service settings, or broker state. */
export async function runManagedRolloutOperator(args: {
  approval: ManagedRolloutApproval;
  controlDirectory: string;
  journalDirectory: string;
  config: ClientConfig;
  execute: boolean;
}): Promise<RolloutResult | { status: 'CHECKED_NOT_EXECUTED'; accounts: number }> {
  const a = parseManagedRolloutApproval(args.approval);
  verifyApprovedReleaseLocations(a);
  validateManagedControlDirectory(args.controlDirectory);
  validateManagedControlDirectory(args.journalDirectory);
  const db = new Client(args.config);
  await db.connect();
  let predecessor: ReturnType<typeof connectManagedWorkerSocket> | undefined;
  let candidate: ReturnType<typeof connectManagedWorkerSocket> | undefined;
  try {
    await db.query("SET statement_timeout='3000ms'");
    await preflightManagedRollout(db, a, true);
    predecessor = connectManagedWorkerSocket(args.controlDirectory, a.plan.predecessor);
    candidate = connectManagedWorkerSocket(args.controlDirectory, a.plan.candidate);
    await Promise.all([predecessor.client.waitReadReady(), candidate.client.waitReadReady()]);
    if (!args.execute) return { status: 'CHECKED_NOT_EXECUTED', accounts: a.plan.accounts.length };
    const lock = new PostgresManagedRolloutLock(() => new Client(args.config));
    const directory = new AccountRuntimeWorkerDirectory(
      { query: async (sql, params) => (await db.query(sql, params)).rows },
      a.plan.predecessor,
    );
    const coordinator = new ManagedRollingAccountHandover(
      directory,
      new AccountHandoverCoordinator(new PostgresHandoverStore(() => new Client(args.config))),
    );
    const old = predecessor.client,
      next = candidate.client;
    return await new ManagedRolloutBatch(
      lock,
      new FileManagedRolloutJournal(args.journalDirectory),
      async () => {
        await lock.assertHeld();
        verifyApprovedReleaseLocations(a);
        await preflightManagedRollout(db, a, false);
      },
      async (_plan, account) =>
        account.paperStream
          ? coordinator.transferPaperStream(
              account.connectionId,
              account.userId,
              account.generation,
              old,
              next,
            )
          : coordinator.transfer(
              account.connectionId,
              account.userId,
              account.generation,
              old,
              next,
            ),
    ).run(a.plan);
  } finally {
    predecessor?.disconnect();
    candidate?.disconnect();
    await db.end();
  }
}
