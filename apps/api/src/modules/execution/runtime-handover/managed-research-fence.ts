import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSource } from 'typeorm';
import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';

/** Research only; these jobs have no broker dispatch or model-promotion authority. */
export const RESEARCH_CADENCES = Object.freeze({
  'ensemble-post-entry-protection-shadow': 60000,
  'm1-delayed-entry-parity': 120000,
  'm1-probation-causal-cost-stress': 120000,
  'm1-probation-missed-opportunity-shadow': 120000,
  'm1-reversal-timing-fusion-shadow': 120000,
  'post-close-path-forensics': 90000,
  'post-entry-minute1-telemetry': 60000,
  'post-entry-protection-shadow': 60000,
  'profit-exit-alternatives': 60000,
  'profit-protection-counterfactual': 60000,
  'trade-entry-path-forensics': 90000,
} as const);
export type ResearchJob = keyof typeof RESEARCH_CADENCES;
export const RESEARCH_START_DELAYS: Readonly<Record<ResearchJob, number>> = Object.freeze({
  'ensemble-post-entry-protection-shadow': 12000,
  'm1-delayed-entry-parity': 61000,
  'm1-probation-causal-cost-stress': 42000,
  'm1-probation-missed-opportunity-shadow': 50000,
  'm1-reversal-timing-fusion-shadow': 45000,
  'post-close-path-forensics': 42000,
  'post-entry-minute1-telemetry': 12000,
  'post-entry-protection-shadow': 10000,
  'profit-exit-alternatives': 25000,
  'profit-protection-counterfactual': 20000,
  'trade-entry-path-forensics': 54000,
});
type Scope = { job: ResearchJob; generation: number; active: boolean };

/** Advisory job lock prevents normal overlap; an unreliable connection may
 * drop that lock prematurely. Every managed evidence write also checks the
 * exact global owner/generation while holding a row share-lock in its own
 * transaction, so stale processes cannot overwrite current research evidence. */
export class ManagedResearchFence {
  private readonly scopes = new AsyncLocalStorage<Scope>();
  private readonly identity: Readonly<RuntimeWorkerIdentity>;
  constructor(identity: RuntimeWorkerIdentity) {
    this.identity = Object.freeze({ ...identity });
  }

  generation(job: ResearchJob): number | undefined {
    const scope = this.scopes.getStore();
    return scope?.active && scope.job === job ? scope.generation : undefined;
  }

  async run<T>(job: ResearchJob, generation: number, callback: () => Promise<T>): Promise<T> {
    if (
      !Object.prototype.hasOwnProperty.call(RESEARCH_CADENCES, job) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      this.scopes.getStore()?.active
    )
      throw new Error('Managed research scope refused');
    const scope: Scope = { job, generation, active: true };
    return this.scopes.run(scope, async () => {
      try {
        return await callback();
      } finally {
        scope.active = false;
      }
    });
  }

  async write(db: DataSource, job: ResearchJob, sql: string, params: unknown[]): Promise<unknown> {
    const generation = this.generation(job);
    if (generation === undefined) throw new Error('Managed research write refused');
    return db.transaction(async (manager) => {
      const rows = await manager.query(
        `SELECT 1 AS ready FROM trading.account_runtime_control_plane c
         JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
         WHERE c.id=1 AND c.owner_instance=$1 AND c.owner_source_sha=$2 AND c.generation=$3 AND w.state='READ_READY'
           AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE OF c`,
        [this.identity.instanceId, this.identity.sourceSha, generation],
      );
      if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        rows[0].ready !== 1 ||
        this.generation(job) !== generation
      )
        throw new Error('Managed research owner changed');
      return manager.query(sql, params);
    });
  }
}
