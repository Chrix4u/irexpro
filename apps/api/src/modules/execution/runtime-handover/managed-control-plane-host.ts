import { Injectable, Logger } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import {
  AccountRuntimeWorkerDirectory,
  type RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import { ManagedControlPlaneCycle } from './managed-control-plane-cycle';
import { ManagedControlPlaneComposition } from './managed-control-plane-composition';
import { BrokerLinkOutboxService } from '../../broker/services/broker-link-outbox.service';
import { ExecutionExpiryCycle } from '../jobs/execution-expiry.job';

/** Construct a true dedicated PostgreSQL session against the same configured
 * primary database and TLS policy as TypeORM. Never borrow pooled sessions or
 * expose connection options/credentials. Fail closed for unsupported topology.
 */
export function createDedicatedRuntimePgSession(db: DataSource): Client {
  const opts = db.options;
  if (
    opts.type !== 'postgres' ||
    opts.replication ||
    opts.url ||
    !opts.host ||
    !opts.database ||
    !opts.username ||
    typeof opts.password !== 'string' ||
    !Number.isInteger(opts.port) ||
    !opts.port ||
    (opts.ssl !== undefined &&
      opts.ssl !== false &&
      opts.ssl !== true &&
      (typeof opts.ssl !== 'object' ||
        opts.ssl === null ||
        opts.ssl.rejectUnauthorized !== true ||
        Object.keys(opts.ssl).some((k) => k !== 'rejectUnauthorized')))
  )
    throw Error('Dedicated runtime PostgreSQL configuration unavailable');
  const client = new Client({
    host: opts.host,
    port: opts.port,
    database: opts.database,
    user: opts.username,
    password: opts.password,
    ssl: opts.ssl ? { rejectUnauthorized: true } : false,
    connectionTimeoutMillis: 3000,
    keepAlive: true,
    application_name: 'irexpro-managed-control',
  });
  // A dropped dedicated session is reported by the cycle's failed lock
  // release; avoid an unhandled driver event terminating the account worker.
  client.on('error', () => {});
  return client;
}
function oneResult(value: unknown): unknown {
  if (!Array.isArray(value) || value.length !== 1)
    throw Error('Managed global maintenance response unavailable');
  return value[0]?.result;
}
@Injectable()
export class ManagedControlPlaneHost {
  private readonly logger = new Logger(ManagedControlPlaneHost.name);
  private composition?: ManagedControlPlaneComposition;
  private generation?: number;
  constructor(
    private readonly db: DataSource,
    private readonly directory: AccountRuntimeWorkerDirectory,
    private readonly brokerLinkOutbox: BrokerLinkOutboxService,
    private readonly expiry: ExecutionExpiryCycle,
  ) {}
  /** Explicit supervisor call, only after proving legacy producer/consumer drain
   * and held exact maintenance fence. This does not run the jobs yet.
   */
  async enableAfterLegacyDrain(fence: { revision: number; token: string }): Promise<void> {
    const local = this.directory.identity;
    if (
      oneResult(
        await this.db.query('SELECT trading.enable_managed_control_plane($1,$2,$3,$4) AS result', [
          local.instanceId,
          local.sourceSha,
          fence.revision,
          fence.token,
        ]),
      ) !== true
    )
      throw Error('Managed global maintenance activation unavailable');
  }
  /** Only the operator-designated current global owner starts these loops. */
  async startOwned(): Promise<void> {
    if (this.composition) throw Error('Managed global maintenance already started');
    const local = this.directory.identity;
    const rows = await this.db.query(
      `SELECT c.generation::text FROM trading.account_runtime_control_plane c
      JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
      WHERE c.id=1 AND c.owner_instance=$1 AND c.owner_source_sha=$2 AND w.state='READ_READY'
        AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()`,
      [local.instanceId, local.sourceSha],
    );
    const generation = Number(rows?.[0]?.generation);
    if (
      !Array.isArray(rows) ||
      rows.length !== 1 ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      throw Error('Managed global maintenance ownership unavailable');
    const gate = new ManagedControlPlaneCycle(() => createDedicatedRuntimePgSession(this.db), {
      ...local,
      generation,
    });
    this.composition = new ManagedControlPlaneComposition(
      gate,
      () => this.brokerLinkOutbox.sweep(),
      () => this.expiry.runManagedCycle(),
      (job) => this.logger.error('Managed global maintenance held: ' + job),
    );
    this.generation = generation;
    this.composition.startAfterLegacyDrain();
  }
  /** No implicit re-election; the DB CAS and both global job locks must agree.
   * A lost response does not authorize another attempt; inspect DB ownership.
   */
  async transferTo(candidate: RuntimeWorkerIdentity): Promise<number> {
    if (!this.composition || this.generation === undefined)
      throw Error('Managed global maintenance not started');
    const result = Number(
      oneResult(
        await this.db.query(
          'SELECT trading.transfer_managed_control_plane($1,$2,$3,$4) AS result',
          [
            this.directory.identity.instanceId,
            this.generation,
            candidate.instanceId,
            candidate.sourceSha,
          ],
        ),
      ),
    );
    if (result !== this.generation + 1)
      throw Error('Managed global maintenance transfer outcome unavailable');
    await this.composition.stop();
    this.composition = undefined;
    this.generation = undefined;
    return result;
  }
}
