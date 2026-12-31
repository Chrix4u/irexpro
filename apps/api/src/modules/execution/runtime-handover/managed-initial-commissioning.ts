import {
  AccountRuntimeWorkerDirectory,
  type RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

export interface InitialCommissioningPlan {
  identity: RuntimeWorkerIdentity;
  fence: { revision: number; token: string };
  accounts: { connectionId: string; userId: string }[];
}
interface DbSession {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
interface Worker {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  waitReadReady(): Promise<void>;
  readExposure(connectionId: string, userId: string): Promise<BrokerBoundExposureProof>;
  readOwnedExposure(
    connectionId: string,
    userId: string,
    generation: number,
  ): Promise<BrokerBoundExposureProof>;
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
function check(v: unknown): asserts v {
  if (!v) throw Error('Initial commissioning evidence refused');
}
function trueResult(rows: Record<string, unknown>[]): boolean {
  return rows.length === 1 && rows[0].result === true;
}
function flat(proof: BrokerBoundExposureProof) {
  const age = Date.now() - proof?.observedAt?.getTime();
  return (
    proof?.positionCount === 0 &&
    /^[a-f0-9]{64}$/.test(proof.digest) &&
    Number.isSafeInteger(proof.credentialGeneration) &&
    proof.credentialGeneration >= 0 &&
    Number.isFinite(age) &&
    age >= 0 &&
    age <= 15000
  );
}
function same(a: BrokerBoundExposureProof, b: BrokerBoundExposureProof) {
  return (
    flat(a) && flat(b) && a.digest === b.digest && a.credentialGeneration === b.credentialGeneration
  );
}
/** Initial commissioning is distinct from a rolling update: the protected
 * operator independently proves the old process, ingress and queue drain
 * and verifies a fresh restored backup, exact migration and settings.
 * Under the exact held legacy fence, prove *all* accounts flat before any
 * mutation. All ownership and global-role rows commit in one transaction.
 * Never release the fence, start trading, change session state, retry an
 * unknown commit or restart a legacy process after managed admission. */
export async function commissionManagedRuntime(
  plan: InitialCommissioningPlan,
  db: DbSession,
  worker: Worker,
  verifyProtectedLegacyDrain: () => Promise<void>,
): Promise<
  { status: 'COMMISSIONED_FENCE_RETAINED'; accounts: number } | { status: 'HELD'; reason: string }
> {
  let transaction = false,
    commitAttempt = false;
  try {
    check(
      plan &&
        UUID.test(plan.identity.instanceId) &&
        SHA.test(plan.identity.sourceSha) &&
        worker.identity.instanceId === plan.identity.instanceId &&
        worker.identity.sourceSha === plan.identity.sourceSha &&
        Number.isSafeInteger(plan.fence.revision) &&
        plan.fence.revision >= 1 &&
        UUID.test(plan.fence.token) &&
        Array.isArray(plan.accounts) &&
        plan.accounts.length >= 1 &&
        plan.accounts.length <= 1000 &&
        new Set(plan.accounts.map((a) => a.connectionId)).size === plan.accounts.length &&
        plan.accounts.every((a) => UUID.test(a.connectionId) && UUID.test(a.userId)),
    );
    await verifyProtectedLegacyDrain();
    await worker.waitReadReady();
    const first = new Map<string, BrokerBoundExposureProof>();
    for (const a of plan.accounts) {
      const proof = await worker.readExposure(a.connectionId, a.userId);
      check(flat(proof));
      first.set(a.connectionId, proof);
    }
    await db.query('BEGIN');
    transaction = true;
    await db.query("SET LOCAL statement_timeout='5000ms'");
    await db.query("SET LOCAL lock_timeout='1000ms'");
    const lock = (
      await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-runtime-rollout:v1',0)) AS acquired",
      )
    ).rows;
    check(lock.length === 1 && lock[0].acquired === true);
    // Hold exact legacy fence and prevent its release until entire transaction is complete.
    check(
      trueResult(
        (
          await db.query(
            `SELECT true AS result FROM trading.maintenance_admission
      WHERE id=1 AND revision=$1 AND operator_token=$2 FOR SHARE`,
            [plan.fence.revision, plan.fence.token],
          )
        ).rows,
      ),
    );
    check(
      trueResult(
        (
          await db.query(
            `SELECT true AS result FROM trading.account_runtime_workers
      WHERE instance_id=$1 AND source_sha=$2 AND state='READ_READY'
      AND heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE`,
            [plan.identity.instanceId, plan.identity.sourceSha],
          )
        ).rows,
      ),
    );
    const existing = (
      await db.query('SELECT count(*)::int n FROM trading.account_runtime_ownership')
    ).rows;
    const global = (
      await db.query('SELECT count(*)::int n FROM trading.account_runtime_control_plane')
    ).rows;
    check(existing.length === 1 && existing[0].n === 0 && global.length === 1 && global[0].n === 0);
    const rows = (
      await db.query(`SELECT id AS connection_id,user_id,broker_id FROM broker.broker_connections
      WHERE deleted_at IS NULL ORDER BY id FOR SHARE`)
    ).rows;
    check(
      rows.length === plan.accounts.length &&
        rows.every(
          (r) =>
            ['paper-broker', 'ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader'].includes(
              String(r.broker_id),
            ) &&
            plan.accounts.some((a) => a.connectionId === r.connection_id && a.userId === r.user_id),
        ),
    );
    await verifyProtectedLegacyDrain();
    const directory = new AccountRuntimeWorkerDirectory(
      { query: async (sql, params) => (await db.query(sql, params)).rows },
      plan.identity,
    );
    // A fresh independent native read for each exact DB claim; compare
    // credential generation and canonical digest to the initial all-flat scan.
    for (const a of plan.accounts) {
      await directory.bootstrapFlatAccount(a.connectionId, plan.fence, async () => {
        const proof = await worker.readExposure(a.connectionId, a.userId);
        check(same(first.get(a.connectionId)!, proof));
        return proof;
      });
    }
    check(
      trueResult(
        (
          await db.query('SELECT trading.enable_managed_control_plane($1,$2,$3,$4) AS result', [
            plan.identity.instanceId,
            plan.identity.sourceSha,
            plan.fence.revision,
            plan.fence.token,
          ])
        ).rows,
      ),
    );
    commitAttempt = true;
    await db.query('COMMIT');
    transaction = false;
    for (const a of plan.accounts) {
      const proof = await worker.readOwnedExposure(a.connectionId, a.userId, 1);
      check(
        flat(proof) &&
          proof.digest === first.get(a.connectionId)!.digest &&
          proof.credentialGeneration === first.get(a.connectionId)!.credentialGeneration,
      );
    }
    check(
      trueResult(
        (
          await db.query(
            `SELECT true AS result FROM trading.account_runtime_control_plane c
       JOIN trading.maintenance_admission m ON m.id=1
       WHERE c.id=1 AND c.owner_instance=$1 AND c.owner_source_sha=$2 AND c.generation=1
       AND m.revision=$3 AND m.operator_token=$4`,
            [
              plan.identity.instanceId,
              plan.identity.sourceSha,
              plan.fence.revision,
              plan.fence.token,
            ],
          )
        ).rows,
      ),
    );
    return { status: 'COMMISSIONED_FENCE_RETAINED', accounts: plan.accounts.length };
  } catch {
    if (transaction && !commitAttempt)
      try {
        await db.query('ROLLBACK');
      } catch {
        /* exact fence still holds; do not retry */
      }
    return {
      status: 'HELD',
      reason: commitAttempt
        ? 'COMMISSIONING_COMMIT_OR_VERIFICATION_UNKNOWN'
        : 'COMMISSIONING_REFUSED_FENCE_RETAINED',
    };
  }
}
