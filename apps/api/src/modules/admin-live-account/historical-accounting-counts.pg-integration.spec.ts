import { DataSource, QueryRunner } from 'typeorm';
import {
  HISTORICAL_ACCOUNTING_COUNTS_SQL,
  mapHistoricalAccountingCounts,
} from './historical-accounting-counts';

/** Real SQL against connection-local temporary tables, never financial records. */
describe('historical accounting counts — PostgreSQL account attribution', () => {
  let db: DataSource;
  let runner: QueryRunner;
  const query = HISTORICAL_ACCOUNTING_COUNTS_SQL.replaceAll(
    'broker.broker_connections',
    'pg_temp.fixture_connections',
  )
    .replaceAll('trading.orders', 'pg_temp.fixture_orders')
    .replaceAll('trading.trades', 'pg_temp.fixture_trades');
  const stamp = new Date('2026-01-01T00:00:00Z');

  beforeAll(async () => {
    if (
      process.env.NODE_ENV !== 'test' ||
      process.env.DB_NAME !== 'irexpro_risk_concurrency' ||
      !['localhost', '127.0.0.1'].includes(process.env.DB_HOST ?? 'localhost')
    ) {
      throw new Error('Accounting counts integration requires the disposable CI database');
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
    runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query(`CREATE TEMP TABLE fixture_connections (
      id text PRIMARY KEY, user_id text NOT NULL, account_type text, deleted_at timestamptz
    ) ON COMMIT DROP`);
    await runner.query(`CREATE TEMP TABLE fixture_orders (
      id text PRIMARY KEY, broker_connection_id text, user_id text, status text
    ) ON COMMIT DROP`);
    await runner.query(`CREATE TEMP TABLE fixture_trades (
      id text PRIMARY KEY, broker_connection_id text, user_id text, status text,
      exit_price numeric, realised_pnl numeric, commission numeric, swap numeric
    ) ON COMMIT DROP`);
    await runner.query(`INSERT INTO pg_temp.fixture_connections VALUES
      ('demo-a','u','DEMO',NULL), ('demo-b','u','DEMO',NULL),
      ('live-a','u','LIVE',NULL), ('deleted','u','LIVE',now()),
      ('unknown','u','UNKNOWN',NULL)`);
  });

  afterEach(async () => {
    if (runner) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  it('reports explicit zero counts for an empty successful query', async () => {
    const report = mapHistoricalAccountingCounts(await runner.query(query), stamp);
    expect(report).toEqual({
      status: 'LOCAL_COUNTS_ONLY',
      generatedAt: stamp.toISOString(),
      demo: { pendingOrders: 0, closedWithoutEconomics: 0 },
      live: { pendingOrders: 0, closedWithoutEconomics: 0 },
      unattributed: { pendingOrders: 0, closedWithoutEconomics: 0 },
    });
  });

  it('preserves all matching records and never infers ownership from user alone', async () => {
    await runner.query(`INSERT INTO pg_temp.fixture_orders VALUES
      ('o1','demo-a','u','RECONCILIATION_PENDING'),
      ('o2','demo-b','u','RECONCILIATION_PENDING'),
      ('o3','live-a','u','RECONCILIATION_PENDING'),
      ('o4','live-a','other','RECONCILIATION_PENDING'),
      ('o5','missing','u','RECONCILIATION_PENDING'),
      ('o6','deleted','u','RECONCILIATION_PENDING'),
      ('o7','unknown','u','RECONCILIATION_PENDING'),
      ('o8',NULL,'u','RECONCILIATION_PENDING'),
      ('o9','demo-a','u','FILLED')`);
    await runner.query(`INSERT INTO pg_temp.fixture_trades VALUES
      ('t1','demo-a','u','CLOSED',NULL,NULL,NULL,NULL),
      ('t2','live-a','u','CLOSED',NULL,NULL,NULL,NULL),
      ('t3','live-a','other','CLOSED',NULL,NULL,NULL,NULL),
      ('t4','missing','u','CLOSED',NULL,NULL,NULL,NULL),
      ('t5','deleted','u','CLOSED',NULL,NULL,NULL,NULL),
      ('t6','unknown','u','CLOSED',NULL,NULL,NULL,NULL),
      ('t7','demo-a','u','OPEN',NULL,NULL,NULL,NULL),
      ('t8','demo-a','u','CLOSED',1,NULL,NULL,NULL),
      ('t9','demo-a','u','CLOSED',NULL,0,NULL,NULL),
      ('t10','demo-a','u','CLOSED',NULL,NULL,0,NULL),
      ('t11','demo-a','u','CLOSED',NULL,NULL,NULL,0)`);
    const snapshot = async () => ({
      orders: await runner.query('SELECT * FROM pg_temp.fixture_orders ORDER BY id'),
      trades: await runner.query('SELECT * FROM pg_temp.fixture_trades ORDER BY id'),
    });
    const before = await snapshot();
    const report = mapHistoricalAccountingCounts(await runner.query(query), stamp);
    expect(report.demo).toEqual({ pendingOrders: 2, closedWithoutEconomics: 1 });
    expect(report.live).toEqual({ pendingOrders: 1, closedWithoutEconomics: 1 });
    expect(report.unattributed).toEqual({ pendingOrders: 5, closedWithoutEconomics: 4 });
    expect(await snapshot()).toEqual(before);
    // An unchanged snapshot yields identical observations; no settlement or
    // disposition is performed by requesting the counts twice.
    expect(mapHistoricalAccountingCounts(await runner.query(query), stamp)).toEqual(report);
  });
});
