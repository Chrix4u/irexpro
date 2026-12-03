import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AddMaintenanceAdmissionBarrier1796241600000 } from '../../../../database/migrations/1796241600000-AddMaintenanceAdmissionBarrier';
import { CreateHistoricalDemoSettlementReceipts1796262000000 } from '../../../../database/migrations/1796262000000-CreateHistoricalDemoSettlementReceipts';
import {
  applyHistoricalDemoSettlement,
  historicalSettlementHash,
  HistoricalSettlementPlan,
} from './ctrader-historical-settlement-repair';
import { historicalSettlementFixture } from './ctrader-historical-settlement-repair.fixture';

const fixtureName = 'irexpro_historical_settlement_fixture';
const enabled = process.env.NODE_ENV === 'test' && process.env.DB_NAME === fixtureName;
const suite = enabled ? describe : describe.skip;

suite('Historical DEMO settlement transaction — disposable PostgreSQL', () => {
  let ds: DataSource;
  const token = randomUUID();
  const owner = randomUUID();
  const connection = randomUUID();
  const migration = new CreateHistoricalDemoSettlementReceipts1796262000000();
  const tradeIds = [randomUUID(), randomUUID()];
  const openedAt = Date.now() - 900000;
  const localClosedAt = openedAt + 600000;
  const brokerExecutedAt = openedAt + 899000;

  beforeAll(async () => {
    if (!enabled || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST ?? '')) {
      throw Error('disposable local fixture required');
    }
    ds = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: fixtureName,
      entities: [],
      synchronize: false,
      logging: false,
    });
    await ds.initialize();
    const [db] = await ds.query('SELECT current_database() AS name');
    expect(db.name).toBe(fixtureName);
    await ds.query('CREATE SCHEMA trading');
    await ds.query('CREATE SCHEMA broker');
    await ds.query(`CREATE TABLE broker.broker_connections (
      id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_id text,account_id text,
      account_currency text,account_type text,status text,deleted_at timestamptz)`);
    await ds.query(`CREATE TABLE trading.trades (
      id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,status text,
      account_currency text,instrument text,direction text,lot_size numeric(10,4),
      fill_price numeric(18,8),exit_price numeric(18,8),realised_pnl numeric(18,8),
      commission numeric(18,8),swap numeric(18,8),external_position_id text,
      external_order_id text,opened_at timestamptz,closed_at timestamptz,updated_at timestamptz)`);
    await ds.query(`CREATE TABLE trading.orders (
      id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,trade_id uuid,status text,
      provider_order_id text,provider_deal_id text)`);
    await ds.query(`CREATE TABLE trading.order_fill_evidence (
      order_id uuid,broker_connection_id uuid,provider_order_id text,provider_deal_id text)`);
    await ds.query('CREATE TABLE trading.trading_sessions (status text)');
    await ds.query('CREATE TABLE trading.risk_grants (status text,expires_at timestamptz)');
    await ds.query(
      'CREATE TABLE trading.execution_confirmations (status text,expires_at timestamptz)',
    );
    const qr = ds.createQueryRunner();
    try {
      await qr.connect();
      await new AddMaintenanceAdmissionBarrier1796241600000().up(qr);
      await migration.up(qr);
    } finally {
      await qr.release();
    }
    await ds.query("SELECT trading.acquire_maintenance_admission(1,$1,'synthetic fixture')", [
      token,
    ]);
    await ds.query(
      "INSERT INTO broker.broker_connections VALUES ($1,$2,'ctrader','3','USD','DEMO','CONNECTED',NULL)",
      [connection, owner],
    );
    for (let i = 0; i < tradeIds.length; i++) {
      const shift = i * 100;
      await ds.query(
        `INSERT INTO trading.trades
        (id,user_id,broker_connection_id,status,account_currency,instrument,direction,lot_size,
          fill_price,external_position_id,external_order_id,opened_at,closed_at,updated_at)
        VALUES ($1,$2,$3,'CLOSED','USD','EURUSD','BUY',0.1,1.1,$4,$5,$6,$7,$7)`,
        [
          tradeIds[i],
          owner,
          connection,
          String(10 + shift),
          String(20 + shift),
          new Date(openedAt),
          new Date(localClosedAt),
        ],
      );
      await ds.query(
        "INSERT INTO trading.orders (id,user_id,broker_connection_id,trade_id,status) VALUES ($1,$2,$3,$4,'RECONCILIATION_PENDING')",
        [randomUUID(), owner, connection, tradeIds[i]],
      );
    }
  });
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  async function evidence() {
    const { plan: template } = historicalSettlementFixture();
    const now = Date.now();
    const [b] = await ds.query(
      'SELECT xmin::text version FROM broker.broker_connections WHERE id=$1',
      [connection],
    );
    const rows = [];
    for (let i = 0; i < tradeIds.length; i++) {
      const shift = i * 100;
      const [t] = await ds.query('SELECT xmin::text version FROM trading.trades WHERE id=$1', [
        tradeIds[i],
      ]);
      const row = template.rows[0];
      const deals = (row.dealPage.payload?.deal as Array<Record<string, unknown>>).map((d, n) => ({
        ...d,
        positionId: 10 + shift,
        orderId: Number(d.orderId) + shift,
        dealId: Number(d.dealId) + shift,
        executionTimestamp: n === 0 ? openedAt : brokerExecutedAt,
      }));
      const orders = (row.orderPage.payload?.order as Array<Record<string, unknown>>).map(
        (o, n) => ({
          ...o,
          positionId: 10 + shift,
          orderId: Number(o.orderId) + shift,
          utcLastUpdateTimestamp: n === 0 ? openedAt : brokerExecutedAt,
        }),
      );
      rows.push({
        ...row,
        tradeId: tradeIds[i],
        tradeVersion: t.version,
        connectionId: connection,
        accountVersion: b.version,
        localOpenedAt: openedAt,
        snapshotAt: now,
        historyFrom: openedAt - 100000,
        historyTo: now,
        anchor: {
          ...row.anchor,
          positionId: 10 + shift,
          openingOrderId: 20 + shift,
          localClosedAt,
          observedAt: now,
        },
        dealPage: { ...row.dealPage, payload: { ...row.dealPage.payload, deal: deals } },
        orderPage: { ...row.orderPage, payload: { ...row.orderPage.payload, order: orders } },
      });
    }
    const plan: HistoricalSettlementPlan = { schema: 1, ownerId: owner, completedAt: now, rows };
    return {
      plan,
      approval: {
        ownerId: owner,
        receiptHash: historicalSettlementHash(plan),
        count: rows.length,
        revision: '2',
        token,
      },
    };
  }
  async function counts() {
    const [r] = await ds.query(`SELECT
      (SELECT count(*)::int FROM trading.trades WHERE exit_price IS NOT NULL) corrected,
      (SELECT count(*)::int FROM trading.historical_demo_settlement_receipts) receipts,
      (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') pending,
      (SELECT count(*)::int FROM trading.order_fill_evidence) fills`);
    return r;
  }
  it('rejects wrong fence ownership and an active worker session', async () => {
    const { plan, approval } = await evidence();
    await expect(
      applyHistoricalDemoSettlement(ds, plan, { ...approval, token: randomUUID() }),
    ).rejects.toThrow('SETTLEMENT_FENCE_NOT_OWNED');
    // A non-ended paused session is still a drain blocker.
    await ds.query("INSERT INTO trading.trading_sessions VALUES ('PAUSED')");
    try {
      await expect(applyHistoricalDemoSettlement(ds, plan, approval)).rejects.toThrow(
        'SETTLEMENT_NOT_DRAINED',
      );
    } finally {
      await ds.query("UPDATE trading.trading_sessions SET status='ENDED'");
    }
    expect(await counts()).toEqual({ corrected: 0, receipts: 0, pending: 2, fills: 0 });
  });
  it('rolls back the first correction when the second row version is stale', async () => {
    const { plan, approval } = await evidence();
    const stale = { ...plan, rows: [plan.rows[0], { ...plan.rows[1], tradeVersion: '1' }] };
    await expect(
      applyHistoricalDemoSettlement(ds, stale, {
        ...approval,
        receiptHash: historicalSettlementHash(stale),
      }),
    ).rejects.toThrow('SETTLEMENT_PREMISE_CHANGED');
    expect(await counts()).toEqual({ corrected: 0, receipts: 0, pending: 2, fills: 0 });
  });
  it('records exact native costs and times, refuses replay and keeps evidence append-only', async () => {
    const { plan, approval } = await evidence();
    const orders = await ds.query('SELECT * FROM trading.orders ORDER BY id');
    await expect(applyHistoricalDemoSettlement(ds, plan, approval)).resolves.toEqual({
      corrected: 2,
    });
    expect(await counts()).toEqual({ corrected: 2, receipts: 2, pending: 2, fills: 0 });
    expect(await ds.query('SELECT * FROM trading.orders ORDER BY id')).toEqual(orders);
    const records =
      await ds.query(`SELECT t.closed_at,r.local_closed_at,r.broker_executed_at,r.economics,
      t.exit_price::numeric=1.2 AND t.realised_pnl::numeric=2 AND t.commission::numeric=-0.2
      AND t.swap::numeric=-0.1 AS exact
      FROM trading.trades t JOIN trading.historical_demo_settlement_receipts r ON r.trade_id=t.id`);
    expect(records).toHaveLength(2);
    for (const row of records) {
      expect(row.exact).toBe(true);
      expect(row.closed_at).toEqual(new Date(localClosedAt));
      expect(row.local_closed_at).toEqual(new Date(localClosedAt));
      expect(row.broker_executed_at).toEqual(new Date(brokerExecutedAt));
      expect(row.economics.commissionEvidence).toEqual({
        openingCommission: '-0.07',
        closingCommission: '-0.13',
        totalCommission: '-0.20',
      });
    }
    await expect(applyHistoricalDemoSettlement(ds, plan, approval)).rejects.toThrow(
      'SETTLEMENT_PREMISE_CHANGED',
    );
    for (const sql of [
      'UPDATE trading.historical_demo_settlement_receipts SET recorded_at=NOW()',
      'DELETE FROM trading.historical_demo_settlement_receipts',
      'TRUNCATE trading.historical_demo_settlement_receipts',
    ]) {
      await expect(ds.query(sql)).rejects.toThrow('append-only');
    }
    const qr = ds.createQueryRunner();
    try {
      await qr.connect();
      await expect(migration.down(qr)).rejects.toThrow(
        'Historical settlement evidence must be retained',
      );
    } finally {
      await qr.release();
    }
    expect(await counts()).toEqual({ corrected: 2, receipts: 2, pending: 2, fills: 0 });
  });
});
