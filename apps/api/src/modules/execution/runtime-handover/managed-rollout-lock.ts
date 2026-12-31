interface DedicatedSession {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
const KEY = 'irexpro:managed-runtime-rollout:v1';
/** One pinned physical DB session gates the whole batch. The maintenance row
 * share lock does not fence ordinary trading (ordinary admission also shares
 * this row); it prevents concurrent legacy global-fence acquisition. Never
 * use this in transaction-pooled mode. An independent operator filesystem
 * lock still covers staging, proxy and deployment-manager operations. */
export class PostgresManagedRolloutLock {
  private active?: DedicatedSession;
  private revision?: string;
  private pending = false;
  constructor(private readonly session: () => DedicatedSession) {}
  async assertHeld() {
    const session = this.active;
    if (!session || !this.revision) throw Error('Rollout lock unavailable');
    const rows = (
      await session.query(
        'SELECT revision::text,operator_token FROM trading.maintenance_admission WHERE id=1 FOR SHARE',
      )
    ).rows;
    if (
      this.active !== session ||
      rows.length !== 1 ||
      rows[0].operator_token !== null ||
      rows[0].revision !== this.revision
    )
      throw Error('Rollout maintenance admission changed');
  }
  async withLock<T>(run: () => Promise<T>): Promise<T | null> {
    if (this.pending) throw Error('Rollout lock already active');
    this.pending = true;
    const db = this.session();
    let connected = false,
      acquired = false,
      transaction = false;
    try {
      await db.connect();
      connected = true;
      const lock = (
        await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [KEY])
      ).rows;
      if (lock.length !== 1 || typeof lock[0].acquired !== 'boolean')
        throw Error('Rollout lock unavailable');
      if (!lock[0].acquired) return null;
      acquired = true;
      await db.query('BEGIN');
      transaction = true;
      await db.query("SET LOCAL statement_timeout='3000ms'");
      await db.query("SET LOCAL lock_timeout='1000ms'");
      const rows = (
        await db.query(
          'SELECT revision::text,operator_token FROM trading.maintenance_admission WHERE id=1 FOR SHARE',
        )
      ).rows;
      if (
        rows.length !== 1 ||
        rows[0].operator_token !== null ||
        typeof rows[0].revision !== 'string' ||
        !/^\d+$/.test(rows[0].revision)
      )
        throw Error('Legacy maintenance fence active or unavailable');
      this.revision = rows[0].revision;
      this.active = db;
      return await run();
    } finally {
      this.active = undefined;
      this.revision = undefined;
      try {
        if (transaction) await db.query('ROLLBACK');
        if (acquired) {
          const result = (
            await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released', [KEY])
          ).rows;
          if (result.length !== 1 || result[0].released !== true)
            throw Error('Rollout unlock unverified');
        }
      } finally {
        try {
          if (connected) await db.end();
        } finally {
          this.pending = false;
        }
      }
    }
  }
}
