import type {
  HandoverRequest,
  HandoverStore,
  LockedHandoverStore,
  RuntimeOwnership,
} from './account-handover-coordinator';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

interface DedicatedPgSession {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function requireCondition(value: unknown): asserts value {
  if (!value) throw new Error('RUNTIME_HANDOVER_STORE_REFUSED');
}
const lockKey = (connectionId: string) => 'irexpro:account-runtime-handover:v1:' + connectionId;

/** True dedicated connection, never a pooled or transaction-pooling session.
 * The same session holds the supervisor advisory lock and executes every
 * ownership transition. A crashed/terminated session releases the advisory
 * lock but NOT persisted ownership, generation or operation evidence. */
export class PostgresHandoverStore implements HandoverStore {
  constructor(private readonly newDedicatedSession: () => DedicatedPgSession) {}
  async withExclusiveHandover<T>(
    connectionId: string,
    run: (store: LockedHandoverStore) => Promise<T>,
  ): Promise<T | null> {
    requireCondition(UUID.test(connectionId));
    const client = this.newDedicatedSession();
    let connected = false;
    let locked = false;
    try {
      await client.connect();
      connected = true;
      await client.query("SET statement_timeout='3000ms'");
      await client.query("SET lock_timeout='1000ms'");
      const l = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',
        [lockKey(connectionId)],
      );
      requireCondition(l.rows.length === 1 && typeof l.rows[0].acquired === 'boolean');
      if (l.rows[0].acquired !== true) return null;
      locked = true;
      const scoped = new SessionHandoverStore(client, connectionId);
      try {
        return await run(scoped);
      } finally {
        scoped.invalidate();
      }
    } finally {
      try {
        if (locked) {
          const unlock = await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released',
            [lockKey(connectionId)],
          );
          requireCondition(unlock.rows.length === 1 && unlock.rows[0].released === true);
        }
      } finally {
        if (connected) await client.end();
      }
    }
  }
}

class SessionHandoverStore implements LockedHandoverStore {
  private active = true;
  constructor(
    private readonly client: DedicatedPgSession,
    private readonly connectionId: string,
  ) {}
  invalidate(): void {
    this.active = false;
  }
  private check(connectionId: string): void {
    requireCondition(this.active && connectionId === this.connectionId);
  }
  private params(r: HandoverRequest): unknown[] {
    this.check(r.connectionId);
    return [r.connectionId, r.predecessor, r.generation, r.candidate];
  }
  private async command(
    fn: string,
    params: unknown[],
    expected: true | string = true,
  ): Promise<void> {
    // fn is a fixed internal constant, never caller-provided SQL.
    const { rows } = await this.client.query(
      'SELECT trading.' + fn + '(' + params.map((_, i) => '$' + (i + 1)).join(',') + ') AS result',
      params,
    );
    requireCondition(this.active && rows.length === 1 && rows[0].result === expected);
  }
  async read(connectionId: string): Promise<RuntimeOwnership | null> {
    this.check(connectionId);
    const { rows } = await this.client.query(
      `SELECT broker_connection_id,owner_instance,generation::text AS generation,phase,candidate_instance,(trading.has_unresolved_runtime_demo_stop(broker_connection_id) OR EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=account_runtime_ownership.broker_connection_id AND (b.credential_refresh_lease_owner IS NOT NULL OR b.credential_refresh_lease_expires_at IS NOT NULL)) OR lifecycle_work_id IS NOT NULL OR active_work_count>0 OR EXISTS (SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account_runtime_ownership.broker_connection_id AND w.status='OPEN') OR EXISTS (SELECT 1 FROM trading.account_runtime_emergency_targets e WHERE e.broker_connection_id=account_runtime_ownership.broker_connection_id AND e.status<>'SETTLED') OR operation_id IS NOT NULL OR EXISTS (SELECT 1 FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account_runtime_ownership.broker_connection_id AND r.status<>'SETTLED')) AS operation_in_flight FROM trading.account_runtime_ownership WHERE broker_connection_id=$1`,
      [connectionId],
    );
    this.check(connectionId);
    if (!rows.length) return null;
    requireCondition(rows.length === 1);
    const r = rows[0];
    const generation = Number(r.generation);
    requireCondition(
      r.broker_connection_id === connectionId &&
        typeof r.owner_instance === 'string' &&
        UUID.test(r.owner_instance) &&
        Number.isSafeInteger(generation) &&
        generation >= 1 &&
        typeof r.operation_in_flight === 'boolean' &&
        (r.phase === 'ACTIVE' || r.phase === 'PREPARED' || r.phase === 'DRAINING') &&
        (r.candidate_instance === null ||
          (typeof r.candidate_instance === 'string' && UUID.test(r.candidate_instance))),
    );
    return {
      connectionId,
      ownerInstance: r.owner_instance,
      generation,
      phase: r.phase,
      candidateInstance: r.candidate_instance,
      operationInFlight: r.operation_in_flight,
    };
  }
  async prepare(r: HandoverRequest, p: BrokerBoundExposureProof): Promise<void> {
    await this.command('prepare_account_runtime_handover', [
      ...this.params(r),
      r.candidateSourceSha,
      p.digest,
      p.observedAt,
      p.credentialGeneration,
    ]);
  }
  async drain(r: HandoverRequest): Promise<void> {
    await this.command('drain_account_runtime_handover', this.params(r));
  }
  async transfer(r: HandoverRequest, p: BrokerBoundExposureProof): Promise<void> {
    await this.command(
      'transfer_account_runtime_handover',
      [...this.params(r), p.digest, p.observedAt, p.credentialGeneration],
      String(r.generation + 1),
    );
  }
  async abort(r: HandoverRequest): Promise<void> {
    await this.command('abort_account_runtime_handover', this.params(r));
  }
}
