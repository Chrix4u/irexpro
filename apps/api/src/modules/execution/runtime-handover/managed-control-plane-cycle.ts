interface DedicatedPgSession {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
type ControlPlaneJob = 'broker-link-outbox' | 'execution-expiry';
const JOB_KEYS: Record<ControlPlaneJob, string> = Object.freeze({
  'broker-link-outbox': 'irexpro:managed-control-plane:broker-link-outbox:v1',
  'execution-expiry': 'irexpro:managed-control-plane:execution-expiry:v1',
});
function requireCondition(value: unknown): asserts value {
  if (!value) throw new Error('MANAGED_CONTROL_PLANE_CYCLE_REFUSED');
}
/** Independent non-trading maintenance scheduling. Dedicated PostgreSQL
 * session, never an account ownership lease. Only existing guarded DB-only
 * expiry/outbox jobs are eligible. It prevents overlapping healthy workers;
 * connection failure can release a lock before a callback finishes, so the
 * underlying jobs must retain their own CAS/at-least-once semantics. Never
 * use this as broker dispatch or ownership authority. */
export class ManagedControlPlaneCycle {
  constructor(private readonly newDedicatedSession: () => DedicatedPgSession) {}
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
