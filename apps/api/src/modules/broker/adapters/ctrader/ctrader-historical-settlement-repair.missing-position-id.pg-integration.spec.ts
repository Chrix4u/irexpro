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

// ---------------------------------------------------------------------------
// 2026-12-06 historical settlement exceptions — USDJPY 2026-11-26 regression.
//
// Both USDJPY exceptions retained a numeric opening reference but NO local
// position id (external_position_id IS NULL). The broker position identity
// was independently proven before the plan was built; this suite pins that
// the correction transaction itself applies — and keeps applying fail-closed
// premises — when the local position id column is missing:
//   scenario A: the local reference is the native OPENING ORDER id;
//   scenario B: the local reference is the native POSITION id itself;
//   negative:   a reference that is neither refuses the premise.
// All data is synthetic; native ids model the reviewed reference structure.
// ---------------------------------------------------------------------------
const fixtureName = 'irexpro_historical_settlement_missing_position_fixture';
const enabled = process.env.NODE_ENV === 'test' && process.env.DB_NAME === fixtureName;
const suite = enabled ? describe : describe.skip;

suite('Historical DEMO settlement — missing local position ids (disposable PostgreSQL)', () => {
  let ds: DataSource;
  const token = randomUUID();
  const owner = randomUUID();
  const connection = randomUUID();
  const migration = new CreateHistoricalDemoSettlementReceipts1796262000000();
  const openedAt = Date.now() - 900000;
  const localClosedAt = openedAt + 600000;
  const brokerExecutedAt = openedAt + 899000;

  // Trade A: reference = native opening order id. Trade B: reference =
  // native position id. Trade C: reference matches neither (negative).
  const scenarios = [
    { tradeId: randomUUID(), positionId: 10, openingOrderId: 20, reference: '20' },
    { tradeId: randomUUID(), positionId: 110, openingOrderId: 120, reference: '110' },
    { tradeId: randomUUID(), positionId: 210, openingOrderId: 220, reference: '999' },
  ];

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
    for (const scenario of scenarios) {
      await ds.query(
        `INSERT INTO trading.trades
        (id,user_id,broker_connection_id,status,account_currency,instrument,direction,lot_size,
          fill_price,external_position_id,external_order_id,opened_at,closed_at,updated_at)
        VALUES ($1,$2,$3,'CLOSED','USD','USDJPY','BUY',0.1,1.1,NULL,$4,$5,$6,$6)`,
        [
          scenario.tradeId,
          owner,
          connection,
          scenario.reference,
          new Date(openedAt),
          new Date(localClosedAt),
        ],
      );
      await ds.query(
        "INSERT INTO trading.orders (id,user_id,broker_connection_id,trade_id,status) VALUES ($1,$2,$3,$4,'RECONCILIATION_PENDING')",
        [randomUUID(), owner, connection, scenario.tradeId],
      );
    }
  });
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  async function planFor(indices: number[]) {
    const { plan: template } = historicalSettlementFixture();
    const now = Date.now();
    const [b] = await ds.query(
      'SELECT xmin::text version FROM broker.broker_connections WHERE id=$1',
      [connection],
    );
    const rows = [];
    for (const index of indices) {
      const scenario = scenarios[index];
      const [t] = await ds.query('SELECT xmin::text version FROM trading.trades WHERE id=$1', [
        scenario.tradeId,
      ]);
      const row = template.rows[0];
      const deals = (row.dealPage.payload?.deal as Array<Record<string, unknown>>).map((d, n) => ({
        ...d,
        positionId: scenario.positionId,
        orderId: n === 0 ? scenario.openingOrderId : scenario.openingOrderId + 40,
        dealId: Number(d.dealId) + index,
        executionTimestamp: n === 0 ? openedAt : brokerExecutedAt,
      }));
      const orders = (row.orderPage.payload?.order as Array<Record<string, unknown>>).map(
        (o, n) => ({
          ...o,
          positionId: scenario.positionId,
          orderId: n === 0 ? scenario.openingOrderId : scenario.openingOrderId + 40,
          utcLastUpdateTimestamp: n === 0 ? openedAt : brokerExecutedAt,
        }),
      );
      rows.push({
        ...row,
        tradeId: scenario.tradeId,
        tradeVersion: t.version,
        connectionId: connection,
        accountVersion: b.version,
        instrument: 'USDJPY',
        providerInstrument: 'USDJPY',
        localOpenedAt: openedAt,
        snapshotAt: now,
        historyFrom: openedAt - 100000,
        historyTo: now,
        anchor: {
          ...row.anchor,
          positionId: scenario.positionId,
          openingOrderId: scenario.openingOrderId,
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
      (SELECT count(*)::int FROM trading.historical_demo_settlement_receipts) receipts`);
    return r;
  }

  it('refuses a foreign fence before any premise is evaluated', async () => {
    const { plan, approval } = await planFor([0, 1]);
    await expect(
      applyHistoricalDemoSettlement(ds, plan, { ...approval, token: randomUUID() }),
    ).rejects.toThrow('SETTLEMENT_FENCE_NOT_OWNED');
    expect(await counts()).toEqual({ corrected: 0, receipts: 0 });
  });

  it('corrects both missing-position-id scenarios and records the proven native identity', async () => {
    const { plan, approval } = await planFor([0, 1]);
    await expect(applyHistoricalDemoSettlement(ds, plan, approval)).resolves.toEqual({
      corrected: 2,
    });
    const receipts = await ds.query(
      `SELECT t.external_position_id AS local_position_id, r.native_position_id::text,
              t.exit_price::numeric=1.2 AND t.realised_pnl::numeric=2
                AND t.commission::numeric=-0.2 AND t.swap::numeric=-0.1 AS exact
       FROM trading.trades t JOIN trading.historical_demo_settlement_receipts r ON r.trade_id=t.id
       ORDER BY r.native_position_id`,
    );
    expect(receipts).toHaveLength(2);
    for (const [i, receipt] of receipts.entries()) {
      // The local position id column stays NULL — nothing is fabricated
      // locally; the proven native identity is recorded on the receipt.
      expect(receipt.local_position_id).toBeNull();
      expect(Number(receipt.native_position_id)).toBe(scenarios[i].positionId);
      expect(receipt.exact).toBe(true);
    }
    expect(await counts()).toEqual({ corrected: 2, receipts: 2 });
    // Replay is refused: the NULL-only premise no longer holds.
    await expect(applyHistoricalDemoSettlement(ds, plan, approval)).rejects.toThrow(
      'SETTLEMENT_PREMISE_CHANGED',
    );
  });

  it('refuses an unproven opening reference and changes nothing', async () => {
    // Trade C's reference '999' is neither the native position id nor the
    // native opening order id: the transaction must refuse the premise even
    // though the plan row itself is internally well-formed.
    const { plan, approval } = await planFor([2]);
    await expect(applyHistoricalDemoSettlement(ds, plan, approval)).rejects.toThrow(
      'SETTLEMENT_PREMISE_CHANGED',
    );
    const [trade] = await ds.query(
      'SELECT exit_price, realised_pnl FROM trading.trades WHERE id=$1',
      [scenarios[2].tradeId],
    );
    expect(trade.exit_price).toBeNull();
    expect(trade.realised_pnl).toBeNull();
    expect(await counts()).toEqual({ corrected: 2, receipts: 2 });
  });
});
