import { randomUUID } from 'crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { AddMaintenanceAdmissionBarrier1796241600000 } from './migrations/1796241600000-AddMaintenanceAdmissionBarrier';

/**
 * Run only on the explicitly named disposable CI database. Every test uses
 * its own schema; migration SQL is unchanged except for that schema prefix.
 * The row locks are real PostgreSQL locks held by separate connections.
 */
describe('maintenance admission — real PostgreSQL interleavings', () => {
  let db: DataSource;
  let schema: string;
  let a: QueryRunner;
  let b: QueryRunner;
  const token = randomUUID();
  const other = randomUUID();
  const migration = new AddMaintenanceAdmissionBarrier1796241600000();
  const query = (statement: string, params?: unknown[]) =>
    db.query(statement.replace(/trading\./g, schema + '.'), params);
  const acquire = (runner: QueryRunner, revision = 1, owner = token) =>
    runner.query(
      `SELECT ${schema}.acquire_maintenance_admission($1, $2, 'fixture-operator') AS revision`,
      [revision, owner],
    );
  const release = (runner: QueryRunner, revision = 2, owner = token) =>
    runner.query(`SELECT ${schema}.release_maintenance_admission($1, $2) AS revision`, [
      revision,
      owner,
    ]);

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'irexpro_risk_concurrency' || process.env.NODE_ENV !== 'test') {
      throw new Error('Maintenance integration requires the disposable CI database');
    }
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
      logging: false,
    });
    await db.initialize();
  });

  beforeEach(async () => {
    schema = 'maintenance_fixture_' + randomUUID().replace(/-/g, '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await query('CREATE TABLE trading.trading_sessions (id int PRIMARY KEY, status text NOT NULL)');
    await query('CREATE TABLE trading.orders (id int PRIMARY KEY, status text NOT NULL)');
    await query(
      'CREATE TABLE trading.fixture_grants (id int PRIMARY KEY, consumed boolean NOT NULL)',
    );
    await migration.up({ query } as unknown as QueryRunner);
    a = db.createQueryRunner();
    b = db.createQueryRunner();
    await a.connect();
    await b.connect();
  });

  afterEach(async () => {
    for (const runner of [a, b]) {
      if (!runner) continue;
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
    if (db?.isInitialized && /^maintenance_fixture_[a-f0-9]{32}$/.test(schema)) {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  it('fences new starts, resumes and commitments while allowing ending and reconciliation', async () => {
    await query(
      "INSERT INTO trading.trading_sessions VALUES (1,'ACTIVE'),(2,'SUSPENDED_RISK_LIMIT')",
    );
    await query("INSERT INTO trading.orders VALUES (1,'SUBMITTED'),(2,'DISPATCH_COMMITTED')");
    await acquire(a);
    await expect(
      query("INSERT INTO trading.trading_sessions VALUES (3,'ACTIVE')"),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await expect(
      query("UPDATE trading.trading_sessions SET status='ACTIVE' WHERE id=2"),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await expect(
      query("UPDATE trading.orders SET status='DISPATCH_COMMITTED' WHERE id=1"),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await query("UPDATE trading.trading_sessions SET status='ENDED' WHERE id=1");
    await query("UPDATE trading.orders SET status='FILLED' WHERE id=2");
    await query("INSERT INTO trading.orders VALUES (3,'SUBMITTED')");
    await query("UPDATE trading.orders SET status='FILLED' WHERE id=3");
    await release(a);
    await query("UPDATE trading.trading_sessions SET status='ACTIVE' WHERE id=2");
    await query("UPDATE trading.orders SET status='DISPATCH_COMMITTED' WHERE id=1");
  });

  it('cannot acquire ahead of a transaction that has already admitted a session', async () => {
    await a.startTransaction();
    await a.query(`INSERT INTO ${schema}.trading_sessions VALUES (1,'ACTIVE')`);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='200ms'");
    await expect(acquire(b)).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await acquire(b);
    expect(
      await query("SELECT count(*)::int n FROM trading.trading_sessions WHERE status='ACTIVE'"),
    ).toEqual([{ n: 1 }]);
  });

  it('cannot acquire ahead of a committed-in-flight order transition', async () => {
    await query("INSERT INTO trading.orders VALUES (1,'SUBMITTED')");
    await a.startTransaction();
    await a.query(`UPDATE ${schema}.orders SET status='DISPATCH_COMMITTED' WHERE id=1`);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='200ms'");
    await expect(acquire(b)).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await acquire(b);
    expect(await query('SELECT status FROM trading.orders WHERE id=1')).toEqual([
      { status: 'DISPATCH_COMMITTED' },
    ]);
  });

  it('blocks a racing session admission until the operator commits the closed state', async () => {
    await a.startTransaction();
    await acquire(a);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='200ms'");
    await expect(
      b.query(`INSERT INTO ${schema}.trading_sessions VALUES (1,'ACTIVE')`),
    ).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await expect(
      query("INSERT INTO trading.trading_sessions VALUES (1,'ACTIVE')"),
    ).rejects.toMatchObject({ code: 'PMA01' });
  });

  it('rolls back grant consumption if the commitment is denied', async () => {
    await query("INSERT INTO trading.orders VALUES (1,'SUBMITTED')");
    await query('INSERT INTO trading.fixture_grants VALUES (1,false)');
    await acquire(a);
    await b.startTransaction();
    await b.query(`UPDATE ${schema}.fixture_grants SET consumed=true WHERE id=1`);
    await expect(
      b.query(`UPDATE ${schema}.orders SET status='DISPATCH_COMMITTED' WHERE id=1`),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await b.rollbackTransaction();
    expect(await query('SELECT consumed FROM trading.fixture_grants')).toEqual([
      { consumed: false },
    ]);
    expect(await query('SELECT status FROM trading.orders')).toEqual([{ status: 'SUBMITTED' }]);
  });

  it('allows only the current revision owner to release and persists the fence across reconnects', async () => {
    await acquire(a);
    await expect(acquire(b, 2, other)).rejects.toMatchObject({ code: 'PMA02' });
    await expect(release(b, 2, other)).rejects.toMatchObject({ code: 'PMA02' });
    await expect(release(b, 1)).rejects.toMatchObject({ code: 'PMA02' });
    await a.release();
    a = db.createQueryRunner();
    await a.connect();
    await expect(
      a.query(`INSERT INTO ${schema}.trading_sessions VALUES (1,'ACTIVE')`),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await release(b);
    await expect(acquire(a, 1)).rejects.toMatchObject({ code: 'PMA02' });
    expect(
      await query('SELECT action FROM trading.maintenance_admission_history ORDER BY revision'),
    ).toEqual([{ action: 'ACQUIRE' }, { action: 'RELEASE' }]);
  });

  it('fails closed for missing singleton evidence and refuses down while held', async () => {
    await acquire(a);
    await a.startTransaction();
    await expect(
      migration.down({
        query: (sql: string) => a.query(sql.replace(/trading\./g, schema + '.')),
      } as unknown as QueryRunner),
    ).rejects.toThrow('Maintenance barrier cannot be removed');
    await a.rollbackTransaction();
    await release(a);
    await query('DELETE FROM trading.maintenance_admission WHERE id=1');
    await expect(
      query("INSERT INTO trading.trading_sessions VALUES (1,'ACTIVE')"),
    ).rejects.toMatchObject({ code: 'PMA01' });
  });
});
