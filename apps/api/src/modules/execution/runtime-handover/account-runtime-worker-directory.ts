import type { BrokerBoundExposureProof } from './native-exposure-proof';

export interface RuntimeWorkerIdentity {
  instanceId: string;
  sourceSha: string;
}

export interface RuntimeAccountRoute extends RuntimeWorkerIdentity {
  generation: number;
}
interface RuntimeDirectoryDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
function refuse(): never {
  throw new Error('RUNTIME_WORKER_DIRECTORY_REFUSED');
}
function confirmed(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0]?.result === true;
}
/** The supervisor supplies a new process identity tied to its verified
 * immutable release. Read readiness is registration only, never trade
 * authority. A heartbeat cannot seize ownership, even on process crash.
 * No production Nest module automatically enables this directory yet. */
export class AccountRuntimeWorkerDirectory {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  constructor(
    private readonly db: RuntimeDirectoryDatabase,
    identity: RuntimeWorkerIdentity,
  ) {
    if (!UUID.test(identity.instanceId) || !SHA.test(identity.sourceSha)) refuse();
    this.identity = Object.freeze({ ...identity });
  }
  async registerReadReady(): Promise<void> {
    if (
      !confirmed(
        await this.db.query('SELECT trading.register_account_runtime_worker($1,$2) AS result', [
          this.identity.instanceId,
          this.identity.sourceSha,
        ]),
      )
    )
      refuse();
  }
  async heartbeat(): Promise<void> {
    if (
      !confirmed(
        await this.db.query('SELECT trading.heartbeat_account_runtime_worker($1,$2) AS result', [
          this.identity.instanceId,
          this.identity.sourceSha,
        ]),
      )
    )
      refuse();
  }
  async retire(): Promise<void> {
    if (
      !confirmed(
        await this.db.query('SELECT trading.retire_account_runtime_worker($1,$2) AS result', [
          this.identity.instanceId,
          this.identity.sourceSha,
        ]),
      )
    )
      refuse();
  }
  /** Lookup is account-user scoped; stale/missing/draining runtime routes
   * close admission to routed commands, not the existing broker protection.
   * Consumers must verify generation again at durable work admission. */
  async route(userId: string, connectionId: string): Promise<RuntimeAccountRoute | null> {
    if (!UUID.test(userId) || !UUID.test(connectionId)) return null;
    try {
      const rows = await this.db.query('SELECT * FROM trading.route_account_runtime_owner($1,$2)', [
        userId,
        connectionId,
      ]);
      if (!Array.isArray(rows) || rows.length !== 1) return null;
      const row = rows[0],
        generation = Number(row?.generation);
      if (
        !row ||
        !UUID.test(row.owner_instance) ||
        !SHA.test(row.owner_source_sha) ||
        !Number.isSafeInteger(generation) ||
        generation < 1
      )
        return null;
      return Object.freeze({
        instanceId: row.owner_instance,
        sourceSha: row.owner_source_sha,
        generation,
      });
    } catch {
      return null;
    }
  }
  /** Only the certified initial flat cutover supervisor calls this method,
   * with actual independent broker-native empty exposure proof after the
   * old process/ingress drain. DB additionally verifies exact held fence,
   * fresh canonical digest, supported identity and no unresolved internal
   * exposure. Never invokes broker mutations or changes sessions. */
  async bootstrapFlatAccount(
    connectionId: string,
    fence: { revision: number; token: string },
    readNative: () => Promise<BrokerBoundExposureProof>,
  ): Promise<void> {
    if (
      !UUID.test(connectionId) ||
      !UUID.test(fence.token) ||
      !Number.isSafeInteger(fence.revision) ||
      fence.revision < 1
    )
      refuse();
    const proof = await readNative();
    const age = Date.now() - proof?.observedAt?.getTime();
    if (
      !proof ||
      proof.positionCount !== 0 ||
      !Number.isSafeInteger(proof.credentialGeneration) ||
      proof.credentialGeneration < 0 ||
      !/^[0-9a-f]{64}$/.test(proof.digest) ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > 15000
    )
      refuse();
    // The supervisor reached a protected, independently drained flat
    // maintenance lane. Resolve only provable legacy obligations; the
    // bootstrap DB check will still refuse any remaining uncertainty.
    const obligations = await this.db.query(
      'SELECT ledger_id FROM trading.runtime_demo_stop_obligation_ids($1)',
      [connectionId],
    );
    if (!Array.isArray(obligations)) refuse();
    for (const row of obligations) {
      if (typeof row?.ledger_id !== 'string' || !UUID.test(row.ledger_id)) refuse();
      try {
        if (
          !confirmed(
            await this.db.query(
              'SELECT trading.reconcile_runtime_demo_stop_obligation($1,$2,$3,$4,$5,$6,$7,$8) AS result',
              [
                connectionId,
                this.identity.instanceId,
                this.identity.sourceSha,
                null,
                null,
                row.ledger_id,
                fence.revision,
                fence.token,
              ],
            ),
          )
        )
          refuse();
      } catch (error) {
        if ((error as { code?: string })?.code !== 'PHO01') throw error;
      }
    }
    if (
      !confirmed(
        await this.db.query(
          'SELECT trading.bootstrap_flat_account_runtime($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result',
          [
            connectionId,
            this.identity.instanceId,
            this.identity.sourceSha,
            fence.revision,
            fence.token,
            proof.digest,
            proof.observedAt,
            proof.positionCount,
            proof.credentialGeneration,
          ],
        ),
      )
    )
      refuse();
  }
}
