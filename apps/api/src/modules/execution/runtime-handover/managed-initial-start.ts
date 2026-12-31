import type { InitialCommissioningPlan } from './managed-initial-commissioning';
import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';
import type { BrokerBoundExposureProof } from './native-exposure-proof';
interface DbSession {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
interface Worker {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  readOwnedExposure(
    connectionId: string,
    userId: string,
    generation: number,
  ): Promise<BrokerBoundExposureProof>;
  startGlobal(): Promise<unknown>;
  startPaper(connectionId: string, generation: number): Promise<unknown>;
  openIngress(port: number): Promise<{ host: '127.0.0.1'; port: number }>;
}
function check(v: unknown): asserts v {
  if (!v) throw Error('Initial runtime startup refused');
}
/** Only after the atomic initial commissioning commit and while the exact
 * fence is still held. Start existing roles, not trading sessions. A lost
 * receipt holds deployment; never retry a command or release the fence. */
export async function startCommissionedManagedRuntime(
  plan: InitialCommissioningPlan,
  port: number,
  paperStreamConnectionId: string | null,
  db: DbSession,
  worker: Worker,
): Promise<
  | { status: 'STARTED_FENCE_RETAINED'; host: '127.0.0.1'; port: number; accounts: number }
  | { status: 'HELD'; reason: string }
> {
  try {
    check(
      worker.identity.instanceId === plan.identity.instanceId &&
        worker.identity.sourceSha === plan.identity.sourceSha &&
        Number.isSafeInteger(port) &&
        port >= 1024 &&
        port <= 65535 &&
        (paperStreamConnectionId === null ||
          plan.accounts.some((a) => a.connectionId === paperStreamConnectionId)),
    );
    async function fence() {
      const rows = (
        await db.query(
          `SELECT EXISTS(
        SELECT 1 FROM trading.maintenance_admission m JOIN trading.account_runtime_control_plane c ON c.id=m.id
        JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
        WHERE m.id=1 AND m.revision=$1 AND m.operator_token=$2
        AND c.owner_instance=$3 AND c.owner_source_sha=$4 AND c.generation=1 AND c.initial_fence_revision=$1
        AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()
        AND (SELECT count(*) FROM broker.broker_connections WHERE deleted_at IS NULL)=$5
        AND (SELECT count(*) FROM broker.broker_connections b JOIN trading.account_runtime_ownership o ON o.broker_connection_id=b.id
          JOIN trading.account_runtime_bootstrap_receipts r ON r.broker_connection_id=b.id
          WHERE b.deleted_at IS NULL AND o.owner_instance=$3 AND o.owner_source_sha=$4 AND o.generation=1 AND o.phase='ACTIVE'
          AND r.initial_worker=$3 AND r.initial_source_sha=$4 AND r.fence_revision=$1)=$5
        AND ($6::uuid IS NULL OR EXISTS(SELECT 1 FROM trading.account_runtime_ownership o
          WHERE o.broker_connection_id=$6 AND o.owner_instance=$3 AND o.generation=1 AND o.provider_kind='PAPER'))
      ) AS result`,
          [
            plan.fence.revision,
            plan.fence.token,
            plan.identity.instanceId,
            plan.identity.sourceSha,
            plan.accounts.length,
            paperStreamConnectionId,
          ],
        )
      ).rows;
      check(rows.length === 1 && rows[0].result === true);
    }
    await fence();
    for (const a of plan.accounts) {
      const proof = await worker.readOwnedExposure(a.connectionId, a.userId, 1);
      const age = Date.now() - proof?.observedAt?.getTime();
      check(
        proof?.positionCount === 0 &&
          /^[a-f0-9]{64}$/.test(proof.digest) &&
          Number.isSafeInteger(proof.credentialGeneration) &&
          proof.credentialGeneration >= 0 &&
          Number.isFinite(age) &&
          age >= 0 &&
          age <= 15000,
      );
    }
    await fence();
    await worker.startGlobal();
    if (paperStreamConnectionId !== null) {
      await fence();
      await worker.startPaper(paperStreamConnectionId, 1);
    }
    await fence();
    const ingress = await worker.openIngress(port);
    check(ingress.host === '127.0.0.1' && ingress.port === port);
    await fence();
    return {
      status: 'STARTED_FENCE_RETAINED',
      host: ingress.host,
      port: ingress.port,
      accounts: plan.accounts.length,
    };
  } catch {
    return { status: 'HELD', reason: 'INITIAL_START_UNCONFIRMED_FENCE_RETAINED' };
  }
}
