import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import {
  AccountRuntimeWorkerDirectory,
  type RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import { ManagedControlPlaneCycle } from './managed-control-plane-cycle';
import { ManagedNewAccountAdmissionService } from './managed-new-account-admission.service';
import { ManagedControlPlaneComposition } from './managed-control-plane-composition';
import { BrokerLinkOutboxService } from '../../broker/services/broker-link-outbox.service';
import { ManagedResearchFence, type ResearchJob } from './managed-research-fence';
import { EnsemblePostEntryProtectionShadowService } from '../../ai/ensemble-post-entry-protection-shadow.service';
import { M1DelayedEntryParityService } from '../../ai/m1-delayed-entry-parity.service';
import { M1ProbationCausalCostStressService } from '../../ai/m1-probation-causal-cost-stress.service';
import { M1ProbationMissedOpportunityShadowService } from '../../ai/m1-probation-missed-opportunity-shadow.service';
import { M1ReversalTimingFusionShadowService } from '../../ai/m1-reversal-timing-fusion-shadow.service';
import { PostClosePathForensicsService } from '../../ai/post-close-path-forensics.service';
import { PostEntryMinute1TelemetryService } from '../../ai/post-entry-minute1-telemetry.service';
import { PostEntryProtectionShadowService } from '../../ai/post-entry-protection-shadow.service';
import { ProfitExitAlternativesService } from '../../ai/profit-exit-alternatives.service';
import { ProfitProtectionCounterfactualService } from '../../ai/profit-protection-counterfactual.service';
import { TradeEntryPathForensicsService } from '../../ai/trade-entry-path-forensics.service';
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
export class ManagedControlPlaneHost implements OnModuleDestroy {
  private readonly logger = new Logger(ManagedControlPlaneHost.name);
  private composition?: ManagedControlPlaneComposition;
  private generation?: number;
  private starting = false;
  constructor(
    private readonly db: DataSource,
    private readonly directory: AccountRuntimeWorkerDirectory,
    private readonly brokerLinkOutbox: BrokerLinkOutboxService,
    private readonly expiry: ExecutionExpiryCycle,
    private readonly researchFence: ManagedResearchFence,
    private readonly ensemblePostEntryProtectionShadow: EnsemblePostEntryProtectionShadowService,
    private readonly m1DelayedEntryParity: M1DelayedEntryParityService,
    private readonly m1ProbationCausalCostStress: M1ProbationCausalCostStressService,
    private readonly m1ProbationMissedOpportunityShadow: M1ProbationMissedOpportunityShadowService,
    private readonly m1ReversalTimingFusionShadow: M1ReversalTimingFusionShadowService,
    private readonly postClosePathForensics: PostClosePathForensicsService,
    private readonly postEntryMinute1Telemetry: PostEntryMinute1TelemetryService,
    private readonly postEntryProtectionShadow: PostEntryProtectionShadowService,
    private readonly profitExitAlternatives: ProfitExitAlternativesService,
    private readonly profitProtectionCounterfactual: ProfitProtectionCounterfactualService,
    private readonly tradeEntryPathForensics: TradeEntryPathForensicsService,
    private readonly enrollment: ManagedNewAccountAdmissionService,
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
    if (this.composition || this.starting)
      throw Error('Managed global maintenance already started');
    this.starting = true;
    try {
      await this.startOwnedInternal();
    } finally {
      this.starting = false;
    }
  }

  private async startOwnedInternal(expectedGeneration?: number): Promise<void> {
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
      generation < 1 ||
      (expectedGeneration !== undefined && generation !== expectedGeneration)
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
      {
        'ensemble-post-entry-protection-shadow': () =>
          this.runResearch('ensemble-post-entry-protection-shadow', generation, () =>
            this.ensemblePostEntryProtectionShadow.runOnce(),
          ),
        'm1-delayed-entry-parity': () =>
          this.runResearch('m1-delayed-entry-parity', generation, () =>
            this.m1DelayedEntryParity.runOnce(),
          ),
        'm1-probation-causal-cost-stress': () =>
          this.runResearch('m1-probation-causal-cost-stress', generation, () =>
            this.m1ProbationCausalCostStress.runOnce(),
          ),
        'm1-probation-missed-opportunity-shadow': () =>
          this.runResearch('m1-probation-missed-opportunity-shadow', generation, () =>
            this.m1ProbationMissedOpportunityShadow.runOnce(),
          ),
        'm1-reversal-timing-fusion-shadow': () =>
          this.runResearch('m1-reversal-timing-fusion-shadow', generation, () =>
            this.m1ReversalTimingFusionShadow.runOnce(),
          ),
        'post-close-path-forensics': () =>
          this.runResearch('post-close-path-forensics', generation, () =>
            this.postClosePathForensics.runOnce(),
          ),
        'post-entry-minute1-telemetry': () =>
          this.runResearch('post-entry-minute1-telemetry', generation, () =>
            this.postEntryMinute1Telemetry.runOnce(),
          ),
        'post-entry-protection-shadow': () =>
          this.runResearch('post-entry-protection-shadow', generation, () =>
            this.postEntryProtectionShadow.runOnce(),
          ),
        'profit-exit-alternatives': () =>
          this.runResearch('profit-exit-alternatives', generation, () =>
            this.profitExitAlternatives.runOnce(),
          ),
        'profit-protection-counterfactual': () =>
          this.runResearch('profit-protection-counterfactual', generation, () =>
            this.profitProtectionCounterfactual.runOnce(),
          ),
        'trade-entry-path-forensics': () =>
          this.runResearch('trade-entry-path-forensics', generation, () =>
            this.tradeEntryPathForensics.runOnce(),
          ),
      },
      () => this.enrollment.run(generation),
    );
    this.generation = generation;
    this.composition.startAfterLegacyDrain();
  }
  private runResearch(
    job: ResearchJob,
    generation: number,
    run: () => Promise<void>,
  ): Promise<void> {
    return this.researchFence.run(job, generation, run);
  }

  /** Gracefully stop scheduling and await the old callbacks before attempting
   * the exact DB CAS. Only an explicit PHO01 rollback and a fresh matching
   * generation read allow restarting the predecessor. An ambiguous response
   * is held without any attempt to elect another process. */
  async transferTo(candidate: RuntimeWorkerIdentity): Promise<number | null> {
    if (!this.composition || this.generation === undefined)
      throw Error('Managed global maintenance not started');
    const previous = this.generation;
    await this.composition.stop();
    this.composition = undefined;
    this.generation = undefined;
    let result: number;
    try {
      result = Number(
        oneResult(
          await this.db.query(
            'SELECT trading.transfer_managed_control_plane($1,$2,$3,$4) AS result',
            [
              this.directory.identity.instanceId,
              previous,
              candidate.instanceId,
              candidate.sourceSha,
            ],
          ),
        ),
      );
    } catch (error) {
      if ((error as { code?: string })?.code !== 'PHO01') throw error;
      await this.startOwnedInternal(previous);
      return null;
    }
    if (result !== previous + 1)
      throw Error('Managed global maintenance transfer outcome unavailable');
    return result;
  }

  // Actual managed worker only closes after persisted retirement, which
  // refuses a current global owner. Drain any already-fenced local callbacks.
  async onModuleDestroy(): Promise<void> {
    if (!this.composition) return;
    await this.composition.stop();
    this.composition = undefined;
    this.generation = undefined;
  }
}
