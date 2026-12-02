import { randomUUID } from 'crypto';
import { Client, QueryResult } from 'pg';
import { resolve } from 'path';
import { createRequire } from 'module';

const loadRepairTool = createRequire(__filename);
const repairTool = loadRepairTool(
  resolve(__dirname, '../../../../scripts/deployment/paper-terminal-allocation-repair.cjs'),
) as {
  plan(client: QueryClient): Promise<{ count: number; planSha256: string; orphanCount: number }>;
  repair(
    client: QueryClient,
    expected: { count: number; hash: string; revision: string; token: string },
  ): Promise<{ released: number; orphanCount: number }>;
};
type QueryClient = { query(sql: string, params?: unknown[]): Promise<QueryResult> };

describe('offline paper allocation ledger repair — isolated PostgreSQL', () => {
  let c: Client;
  let schema: string;
  let q: QueryClient;
  const user = randomUUID();
  const conn = randomUUID();
  const native = randomUUID();
  const token = randomUUID();
  let eligible: string;
  let orphan: string;
  let foreign: string;
  let unresolved: string;
  let changedTrade: string;

  async function seed(connection: string, kind: 'eligible' | 'orphan' | 'unresolved') {
    const allocation = randomUUID(),
      intent = randomUUID(),
      trade = randomUUID(),
      signal = randomUUID();
    await q.query(
      "INSERT INTO trading.capital_allocations VALUES($1,$2,$3,$4,'ACTIVE',NULL,'USD','account','EURUSD','BUY',now())",
      [allocation, intent, user, connection],
    );
    if (kind !== 'orphan') {
      await q.query(
        "INSERT INTO trading.trade_intents VALUES($1,$2,$3,'EXECUTED','account','EURUSD','BUY',$4)",
        [intent, user, connection, signal],
      );
      await q.query(
        "INSERT INTO trading.trades VALUES($1,$2,$3,$4,'CLOSED','account','USD','EURUSD','BUY',$5,now()-interval '1 hour',now(),1,0,0,1.1,now())",
        [trade, intent, user, connection, signal],
      );
      if (kind === 'unresolved')
        await q.query(
          "INSERT INTO trading.orders VALUES($1,$2,$3,$4,$5,'RECONCILIATION_PENDING')",
          [randomUUID(), trade, user, connection, signal],
        );
      if (connection === conn && kind === 'eligible') changedTrade = trade;
    }
    return allocation;
  }

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'irexpro_risk_concurrency' || process.env.NODE_ENV !== 'test')
      throw new Error('Disposable CI database required');
    c = new Client({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
    await c.connect();
  });

  beforeEach(async () => {
    schema = 'paper_repair_' + randomUUID().replace(/-/g, '');
    await c.query(`CREATE SCHEMA ${schema}`);
    q = {
      query: (sql, params) => c.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
    };
    await q.query(
      'CREATE TABLE broker.broker_connections(id uuid PRIMARY KEY,user_id uuid,broker_id text,account_type text)',
    );
    await q.query(
      'CREATE TABLE trading.capital_allocations(id uuid PRIMARY KEY,trade_intent_id uuid,user_id uuid,broker_connection_id uuid,status text,released_reason text,account_currency text,logical_account_key text,instrument text,direction text,updated_at timestamptz)',
    );
    await q.query(
      'CREATE TABLE trading.trade_intents(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,status text,logical_account_key text,instrument text,direction text,signal_id text)',
    );
    await q.query(
      'CREATE TABLE trading.trades(id uuid PRIMARY KEY,trade_intent_id uuid,user_id uuid,broker_connection_id uuid,status text,logical_account_key text,account_currency text,instrument text,direction text,signal_id uuid,opened_at timestamptz,closed_at timestamptz,realised_pnl numeric,commission numeric,swap numeric,exit_price numeric,updated_at timestamptz)',
    );
    await q.query(
      'CREATE TABLE trading.orders(id uuid PRIMARY KEY,trade_id uuid,user_id uuid,broker_connection_id uuid,signal_id uuid,status text)',
    );
    await q.query(
      'CREATE TABLE trading.risk_grants(user_id uuid,broker_connection_id uuid,signal_id text,status text)',
    );
    await q.query(
      'CREATE TABLE trading.execution_confirmations(user_id uuid,broker_connection_id uuid,signal_id text,status text)',
    );
    await q.query(
      'CREATE TABLE trading.maintenance_admission(id int PRIMARY KEY,revision bigint,operator_token uuid)',
    );
    await q.query(
      "INSERT INTO broker.broker_connections VALUES($1,$2,'paper-broker','DEMO'),($3,$2,'pepperstone-ctrader','LIVE')",
      [conn, user, native],
    );
    await q.query('INSERT INTO trading.maintenance_admission VALUES(1,2,$1)', [token]);
    eligible = await seed(conn, 'eligible');
    orphan = await seed(conn, 'orphan');
    foreign = await seed(native, 'eligible');
    unresolved = await seed(conn, 'unresolved');
  });

  afterEach(async () => {
    await c.query('ROLLBACK');
    if (/^paper_repair_[a-f0-9]{32}$/.test(schema)) await c.query(`DROP SCHEMA ${schema} CASCADE`);
  });
  afterAll(async () => {
    if (c) await c.end();
  });

  it('repairs only the approved exact simulator cohort and is idempotent', async () => {
    const plan = await repairTool.plan(q);
    expect(plan).toMatchObject({ count: 1, orphanCount: 1 });
    expect(
      await repairTool.repair(q, { count: 1, hash: plan.planSha256, revision: '2', token }),
    ).toEqual({ released: 1, orphanCount: 1 });
    const rows = await q.query('SELECT id,status,released_reason FROM trading.capital_allocations');
    expect(rows.rows.find((r) => r.id === eligible)).toMatchObject({
      status: 'RELEASED',
      released_reason: 'PROVEN_TERMINAL_PAPER_SETTLEMENT',
    });
    for (const id of [orphan, foreign, unresolved])
      expect(rows.rows.find((r) => r.id === id)?.status).toBe('ACTIVE');
    expect((await repairTool.plan(q)).count).toBe(0);
    await expect(
      repairTool.repair(q, { count: 1, hash: plan.planSha256, revision: '2', token }),
    ).rejects.toThrow('APPROVED_COHORT_CHANGED');
  });

  it('refuses stale evidence or the wrong maintenance owner without releasing any allocation', async () => {
    const plan = await repairTool.plan(q);
    await expect(
      repairTool.repair(q, { count: 1, hash: plan.planSha256, revision: '2', token: randomUUID() }),
    ).rejects.toThrow('MAINTENANCE_OWNERSHIP_UNPROVEN');
    await q.query(
      "UPDATE trading.trades SET updated_at=updated_at+interval '1 second' WHERE id=$1",
      [changedTrade],
    );
    await expect(
      repairTool.repair(q, { count: 1, hash: plan.planSha256, revision: '2', token }),
    ).rejects.toThrow('APPROVED_COHORT_CHANGED');
    expect(
      (
        await q.query(
          "SELECT count(*)::int n FROM trading.capital_allocations WHERE status='RELEASED'",
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  });
});
