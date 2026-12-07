import { randomUUID } from 'crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { ORDER_STATUSES } from '../modules/execution/orders/order.enums';
import { AddProviderClosedUnattributedOrderDisposition1796270004000 } from './migrations/1796270004000-AddProviderClosedUnattributedOrderDisposition';
import { RestoreOrderStatusConstraint1796270005000 } from './migrations/1796270005000-RestoreOrderStatusConstraint';
import { AddMaintenanceAdmissionBarrier1796241600000 } from './migrations/1796241600000-AddMaintenanceAdmissionBarrier';

/** Disposable database only; synthetic rows, no provider I/O or real account data. */
describe('order status constraint migration chain — real PostgreSQL', () => {
  let db: DataSource;
  let runner: QueryRunner;
  let schema: string;
  const query = (sql: string, params?: unknown[]) =>
    runner.query(sql.replace(/trading\./g, schema + '.'), params);
  const migrationRunner = () => ({ query }) as unknown as QueryRunner;

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'irexpro_risk_concurrency') {
      throw new Error('Requires the explicitly named disposable test database');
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
    runner = db.createQueryRunner();
    await runner.connect();
  });

  beforeEach(async () => {
    await runner.startTransaction();
    schema = 'status_fixture_' + randomUUID().replace(/-/g, '');
    await runner.query('CREATE SCHEMA ' + schema);
    await query(`
      CREATE TABLE trading.orders (
        id int PRIMARY KEY,
        status text NOT NULL,
        filled_quantity numeric NOT NULL DEFAULT 0,
        avg_fill_price numeric,
        provider_order_id text,
        provider_position_id text,
        provider_deal_id text,
        CONSTRAINT chk_orders_status CHECK (status IN (
          'CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED',
          'PARTIALLY_FILLED','FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING'
        ))
      )
    `);
    await query('CREATE TABLE trading.trading_sessions (id int PRIMARY KEY, status text NOT NULL)');
    await new AddMaintenanceAdmissionBarrier1796241600000().up(migrationRunner());
    await new AddProviderClosedUnattributedOrderDisposition1796270004000().up(migrationRunner());
    await query(
      "INSERT INTO trading.orders (id,status) VALUES (1,'SUBMITTED'),(2,'PROVIDER_CLOSED_UNATTRIBUTED')",
    );
  });

  afterEach(async () => {
    if (runner?.isTransactionActive) await runner.rollbackTransaction();
  });

  afterAll(async () => {
    if (runner && !runner.isReleased) await runner.release();
    if (db?.isInitialized) await db.destroy();
  });

  it('reproduces the historical migration regression, then verifies the complete enum on the repaired fixture', async () => {
    await runner.query('SAVEPOINT before_expected_rejection');
    await expect(
      query("UPDATE trading.orders SET status='DISPATCH_COMMITTED' WHERE id=1"),
    ).rejects.toMatchObject({ code: '23514', constraint: 'chk_orders_status' });
    await runner.query('ROLLBACK TO SAVEPOINT before_expected_rejection');

    await new RestoreOrderStatusConstraint1796270005000().up(migrationRunner());
    await query("UPDATE trading.orders SET status='DISPATCH_COMMITTED' WHERE id=1");
    expect(await query('SELECT status FROM trading.orders ORDER BY id')).toEqual([
      { status: 'DISPATCH_COMMITTED' },
      { status: 'PROVIDER_CLOSED_UNATTRIBUTED' },
    ]);
    for (const [i, status] of ORDER_STATUSES.entries()) {
      await query('INSERT INTO trading.orders (id,status) VALUES ($1,$2)', [100 + i, status]);
    }
    await runner.query('SAVEPOINT before_unknown_status');
    await expect(
      query("INSERT INTO trading.orders (id,status) VALUES (999,'NOT_A_STATUS')"),
    ).rejects.toMatchObject({ code: '23514', constraint: 'chk_orders_status' });
    await runner.query('ROLLBACK TO SAVEPOINT before_unknown_status');
  });

  it('retains the disposition-no-fill check and maintenance admission trigger unchanged', async () => {
    await new RestoreOrderStatusConstraint1796270005000().up(migrationRunner());
    await runner.query('SAVEPOINT before_bad_disposition');
    await expect(
      query('UPDATE trading.orders SET filled_quantity=1 WHERE id=2'),
    ).rejects.toMatchObject({ code: '23514', constraint: 'chk_orders_disposition_no_fill' });
    await runner.query('ROLLBACK TO SAVEPOINT before_bad_disposition');

    await query('SELECT trading.acquire_maintenance_admission(1,$1,$2)', [
      randomUUID(),
      'synthetic-fixture',
    ]);
    await runner.query('SAVEPOINT before_fenced_transition');
    await expect(
      query("UPDATE trading.orders SET status='DISPATCH_COMMITTED' WHERE id=1"),
    ).rejects.toMatchObject({ code: 'PMA01' });
    await runner.query('ROLLBACK TO SAVEPOINT before_fenced_transition');
    expect(await query('SELECT status FROM trading.orders ORDER BY id')).toEqual([
      { status: 'SUBMITTED' },
      { status: 'PROVIDER_CLOSED_UNATTRIBUTED' },
    ]);
  });
});
