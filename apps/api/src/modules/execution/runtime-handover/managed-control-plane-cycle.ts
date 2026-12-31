import { RESEARCH_CADENCES, type ResearchJob } from './managed-research-fence';
interface DedicatedPgSession {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
export type ControlPlaneJob =
  | 'broker-link-outbox'
  | 'execution-expiry'
  | 'new-account-admission'
  | ResearchJob;
const JOB_KEYS: Record<ControlPlaneJob, string> = Object.freeze({
  'broker-link-outbox': 'irexpro:managed-control-plane:broker-link-outbox:v1',
  'execution-expiry': 'irexpro:managed-control-plane:execution-expiry:v1',
  'new-account-admission': 'irexpro:managed-control-plane:new-account-admission:v1',
  ...(Object.fromEntries(
    Object.keys(RESEARCH_CADENCES).map((job) => [
      job,
      'irexpro:managed-control-plane:' + job + ':v1',
    ]),
  ) as Record<ResearchJob, string>),
});
function requireCondition(value: unknown): asserts value {
  if (!value) throw new Error('MANAGED_CONTROL_PLANE_CYCLE_REFUSED');
}
/** Independent non-trading maintenance scheduling. Dedicated PostgreSQL
 * session, never an account ownership lease. Only guarded expiry, outbox, research and new-account proof jobs are eligible. It prevents overlapping healthy workers;
 * connection failure can release a lock before a callback finishes, so the
 * underlying jobs must retain their own CAS/at-least-once semantics. Never
 * use this as broker dispatch or ownership authority. */
export interface ManagedControlPlaneAuthority {
  instanceId: string;
  sourceSha: string;
  generation: number;
}
export class ManagedControlPlaneCycle {
  private readonly authority?: Readonly<ManagedControlPlaneAuthority>;
  constructor(
    private readonly newDedicatedSession: () => DedicatedPgSession,
    authority?: ManagedControlPlaneAuthority,
  ) {
    if (authority) {
      requireCondition(
        /^[a-f0-9-]{36}$/.test(authority.instanceId) &&
          /^[a-f0-9]{40}$/.test(authority.sourceSha) &&
          Number.isSafeInteger(authority.generation) &&
          authority.generation > 0,
      );
      this.authority = Object.freeze({ ...authority });
    }
  }
  async tryRun(job: ControlPlaneJob, run: () => Promise<unknown>): Promise<boolean> {
    requireCondition(Object.prototype.hasOwnProperty.call(JOB_KEYS, job));
    const key = JOB_KEYS[job];
    const client = this.newDedicatedSession();
    let connected = false,
      locked = false;
    try {
      await client.connect();
      connected = true;
      await client.query("SET statement_timeout='3000ms'; SET lock_timeout='1000ms'");
      const { rows } = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',
        [key],
      );
      requireCondition(rows.length === 1 && typeof rows[0].acquired === 'boolean');
      if (rows[0].acquired !== true) return false;
      locked = true;
      if (this.authority) {
        const a = this.authority;
        const current = await client.query(
          `SELECT 1 AS ready FROM trading.account_runtime_control_plane c
          JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
          WHERE c.id=1 AND c.owner_instance=$1 AND c.owner_source_sha=$2 AND c.generation=$3 AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()`,
          [a.instanceId, a.sourceSha, a.generation],
        );
        if (current.rows.length !== 1 || current.rows[0]?.ready !== 1) return false;
      }
      await run();
      return true;
    } finally {
      try {
        if (locked) {
          const { rows } = await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released',
            [key],
          );
          requireCondition(rows.length === 1 && rows[0].released === true);
        }
      } finally {
        if (connected) await client.end();
      }
    }
  }
}
