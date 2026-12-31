import { PostgresManagedRolloutLock } from './managed-rollout-lock';

describe('dedicated deployment-wide rollout lock', () => {
  function fixture(token: string | null = null, acquired = true) {
    const db = {
      connect: jest.fn(async () => undefined),
      end: jest.fn(async () => undefined),
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired }] };
        if (sql.includes('maintenance_admission'))
          return { rows: [{ revision: '17', operator_token: token }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: true }] };
        return { rows: [] };
      }),
    };
    return { db, lock: new PostgresManagedRolloutLock(() => db as never) };
  }
  it('holds the global lock and maintenance share fence for the callback', async () => {
    const { db, lock } = fixture();
    expect(
      await lock.withLock(async () => {
        await lock.assertHeld();
        return 'done';
      }),
    ).toBe('done');
    const statements = db.query.mock.calls.map(([sql]) => sql);
    expect(statements[0]).toContain('pg_try_advisory_lock');
    expect(statements.some((s) => s.includes('FOR SHARE'))).toBe(true);
    expect(statements.at(-2)).toBe('ROLLBACK');
    expect(statements.at(-1)).toContain('pg_advisory_unlock');
    expect(db.end).toHaveBeenCalledTimes(1);
    await expect(lock.assertHeld()).rejects.toThrow();
  });
  it('refuses busy global lock and an active flat maintenance fence', async () => {
    const run = jest.fn(async () => true);
    expect(await fixture(null, false).lock.withLock(run)).toBeNull();
    await expect(fixture('fenced').lock.withLock(run)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
