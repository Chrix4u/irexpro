import type { QueryRunner } from 'typeorm';
import { ConcurrentAccountSessionAuthority1796270000000 } from './1796270000000-ConcurrentAccountSessionAuthority';

/**
 * Concurrent DEMO/LIVE account session authority migration regression.
 *
 * up() must: add logical_account_key, backfill it from the connection, refuse
 * to proceed when duplicates already exist, install the two partial unique
 * indexes (logical account + connection, both over non-ended sessions), and
 * drop the old one-ACTIVE-per-user index.
 *
 * down() must REFUSE when a user still holds more than one non-ended session,
 * and otherwise restore the old index and drop only its own objects.
 */
describe('concurrent account session authority migration (1796270000000)', () => {
  function capturingQueryRunner(
    resultFor?: (statement: string) => Array<Record<string, unknown>>,
  ): { queryRunner: QueryRunner; sql: string[] } {
    const sql: string[] = [];
    const queryRunner = {
      query: jest.fn(async (statement: string) => {
        sql.push(statement);
        return resultFor ? resultFor(statement) : [];
      }),
    } as unknown as QueryRunner;
    return { queryRunner, sql };
  }

  it('up() adds the key, backfills it, installs both indexes and drops the per-user index', async () => {
    const { queryRunner, sql } = capturingQueryRunner(() => [
      { logical: 0, connection: 0 },
    ]);
    await new ConcurrentAccountSessionAuthority1796270000000().up(queryRunner);

    const joined = sql.join('\n');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS logical_account_key');
    expect(joined).toContain('UPDATE trading.trading_sessions s');
    expect(joined).toContain('SET logical_account_key = b.logical_account_key');
    expect(joined).toContain('uq_trading_sessions_one_open_per_logical_account');
    expect(joined).toContain('uq_trading_sessions_one_open_per_connection');
    expect(joined).toContain("DROP INDEX IF EXISTS trading.uq_trading_sessions_one_active_per_user");
    expect(joined).toContain("WHERE status <> 'ENDED'");
  });

  it('up() refuses to proceed when duplicates already exist', async () => {
    const { queryRunner, sql } = capturingQueryRunner(() => [
      { logical: 1, connection: 0 },
    ]);
    await expect(new ConcurrentAccountSessionAuthority1796270000000().up(queryRunner)).rejects.toThrow(
      /duplicate\(s\) already exist/,
    );
    expect(sql.join('\n')).not.toContain('CREATE UNIQUE INDEX');
  });

  it('down() refuses while a user still holds more than one non-ended session', async () => {
    const { queryRunner, sql } = capturingQueryRunner(() => [{ users: 2 }]);
    await expect(
      new ConcurrentAccountSessionAuthority1796270000000().down(queryRunner),
    ).rejects.toThrow(/rollback refused/);
    expect(sql.join('\n')).not.toContain('DROP COLUMN IF EXISTS logical_account_key');
  });

  it('down() restores the per-user index and drops only its own objects when safe', async () => {
    const { queryRunner, sql } = capturingQueryRunner(() => [{ users: 0 }]);
    await new ConcurrentAccountSessionAuthority1796270000000().down(queryRunner);

    const joined = sql.join('\n');
    expect(joined).toContain('uq_trading_sessions_one_active_per_user');
    expect(joined).toContain('DROP INDEX IF EXISTS trading.uq_trading_sessions_one_open_per_connection');
    expect(joined).toContain(
      'DROP INDEX IF EXISTS trading.uq_trading_sessions_one_open_per_logical_account',
    );
    expect(joined).toContain('DROP COLUMN IF EXISTS logical_account_key');
  });
});
