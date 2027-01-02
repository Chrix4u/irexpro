/**
 * Per-strategy performance report — REAL PostgreSQL evidence (architect
 * review P1-2: DB-backed reporting tests). Runs on the disposable CI
 * database. Proves against real SQL:
 *   - TRUE closed-equity-curve max drawdown (not the worst single trade)
 *   - floating P&L is UNKNOWN (null), never zero, without live marks
 *   - gross/net exactness (gross − costs = net) and currency separation
 *   - DEMO/LIVE separation
 *   - recovery stats reconciled to CONFIRMED executions
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

describe('engine performance report (real PostgreSQL, P1-2)', () => {
  let db: DataSource;
  let service: { report: (q: unknown) => Promise<Record<string, unknown>> };
  let user: string;

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'irexpro_risk_concurrency') {
      throw new Error('Report integration requires the disposable CI database');
    }
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
    });
    await db.initialize();
    const { EnginePerformanceReportService } = await import('./engine-performance-report.service');
    service = new EnginePerformanceReportService(db) as never;
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  beforeEach(async () => {
    await db.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
    await db.query(`DROP SCHEMA IF EXISTS broker CASCADE`);
    await db.query(`CREATE SCHEMA trading`);
    await db.query(`CREATE SCHEMA broker`);
    await db.query(`CREATE TABLE broker.broker_connections (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL,
      status varchar(24) NOT NULL DEFAULT 'CONNECTED'
    )`);
    await db.query(`CREATE TABLE trading.trades (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      broker_connection_id uuid NOT NULL,
      logical_account_key varchar(255),
      instrument varchar(20) NOT NULL,
      direction varchar(8) NOT NULL,
      status varchar(24) NOT NULL,
      engine_code varchar(24),
      entry_decision_id varchar(128),
      account_currency varchar(3),
      realised_pnl numeric,
      commission numeric,
      swap numeric,
      max_adverse_pnl numeric,
      max_favorable_pnl numeric,
      profit_giveback numeric,
      broker_rejection_reason varchar(255),
      opened_at timestamptz NOT NULL,
      closed_at timestamptz
    )`);
    await db.query(`CREATE TABLE trading.smart_recovery_states (
      id uuid PRIMARY KEY,
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      engine varchar(24) NOT NULL,
      instrument varchar(20) NOT NULL,
      state varchar(32) NOT NULL,
      window_elapsed_at timestamptz NOT NULL,
      decisions integer NOT NULL DEFAULT 0,
      last_rationale text,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL
    )`);
    user = randomUUID();
  });

  afterEach(async () => {
    await db.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
    await db.query(`DROP SCHEMA IF EXISTS broker CASCADE`);
  });

  async function seedConnection(accountType: 'DEMO' | 'LIVE'): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO broker.broker_connections (id, user_id, account_type) VALUES ($1, $2, $3)`,
      [id, user, accountType],
    );
    return id;
  }

  async function seedTrade(opts: {
    connectionId: string;
    engineCode: string | null;
    status: string;
    pnl?: number;
    commission?: number;
    swap?: number;
    currency?: string;
    closedAt?: Date;
    openedAt?: Date;
    mfe?: number;
    giveback?: number;
  }): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO trading.trades (id, user_id, broker_connection_id, instrument, direction, status,
        engine_code, account_currency, realised_pnl, commission, swap, max_favorable_pnl, profit_giveback,
        opened_at, closed_at)
       VALUES ($1,$2,$3,'EURUSD','BUY',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        user,
        opts.connectionId,
        opts.status,
        opts.engineCode,
        opts.currency ?? 'USD',
        opts.pnl ?? 0,
        opts.commission ?? 0,
        opts.swap ?? 0,
        opts.mfe ?? 0,
        opts.giveback ?? 0,
        opts.openedAt ?? new Date('2026-12-01T10:00:00Z'),
        opts.closedAt ?? null,
      ],
    );
    return id;
  }

  it('TRUE equity-curve max drawdown: +100, −30, +10, −80 → drawdown 100 (not the worst trade 80)', async () => {
    const conn = await seedConnection('DEMO');
    const t = (n: number, d: string) => new Date(`2026-12-01T10:${d}:00Z`);
    await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'CLOSED',
      pnl: 100,
      commission: 1,
      closedAt: t(0, '00'),
    });
    await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'CLOSED',
      pnl: -30,
      commission: 1,
      closedAt: t(0, '01'),
    });
    await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'CLOSED',
      pnl: 10,
      commission: 1,
      closedAt: t(0, '02'),
    });
    await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'CLOSED',
      pnl: -80,
      commission: 1,
      closedAt: t(0, '03'),
    });
    // Curve: 100 → 70 → 80 → 0. Peak 100, trough 0 → true max drawdown 100.
    // (The old MIN(pnl) metric would have reported 80.)
    const report = (await service.report({ userId: user, accountType: 'DEMO' })) as {
      rows: Array<{ maxDrawdown: string; engine: string }>;
    };
    const rse = report.rows.find((r) => r.engine === 'RAPID_SCALPING');
    expect(rse).toBeDefined();
    expect(rse?.maxDrawdown).toBe('100.00');
  });

  it('floating P&L is UNKNOWN (null) without live marks — never zero; counts still reported', async () => {
    const conn = await seedConnection('DEMO');
    await seedTrade({ connectionId: conn, engineCode: 'RAPID_SCALPING', status: 'OPEN' });
    await seedTrade({
      connectionId: conn,
      engineCode: 'EXTENDED_SCALPING',
      status: 'RECONCILIATION_PENDING',
    });
    const report = (await service.report({ userId: user })) as {
      rows: Array<{
        engine: string;
        openNow: number;
        floatingPnl: string | null;
        floatingPnlKnown: boolean;
        combinedRealizedPlusFloating: string | null;
        reconciliationPendingNow: number;
      }>;
      floatingPnlBasis: string;
      combinedFloatingIncluded: boolean;
    };
    expect(report.floatingPnlBasis).toBe('UNPROVABLE_WITHOUT_LIVE_MARKS');
    expect(report.combinedFloatingIncluded).toBe(false);
    const rse = report.rows.find((r) => r.engine === 'RAPID_SCALPING');
    expect(rse?.openNow).toBe(1);
    expect(rse?.floatingPnl).toBeNull(); // UNKNOWN, not '0.00'
    expect(rse?.floatingPnlKnown).toBe(false);
    expect(rse?.combinedRealizedPlusFloating).toBeNull();
    const ese = report.rows.find((r) => r.engine === 'EXTENDED_SCALPING');
    expect(ese?.reconciliationPendingNow).toBe(1);
    expect(ese?.floatingPnl).toBeNull();
  });

  it('floating P&L is reported when live marks exist for every open trade', async () => {
    const conn = await seedConnection('DEMO');
    const t1 = await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'OPEN',
    });
    const t2 = await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'OPEN',
    });
    const report = (await service.report({
      userId: user,
      liveNetByTradeId: new Map([
        [t1, '12.50'],
        [t2, '-2.50'],
      ]),
    })) as { rows: Array<{ engine: string; floatingPnl: string; floatingPnlKnown: boolean }> };
    const rse = report.rows.find((r) => r.engine === 'RAPID_SCALPING');
    expect(rse?.floatingPnl).toBe('10.00');
    expect(rse?.floatingPnlKnown).toBe(true);
  });

  it('gross/net exactness: net = gross − costs; currency and DEMO/LIVE separation', async () => {
    const demoUsd = await seedConnection('DEMO');
    const demoEur = await seedConnection('DEMO');
    const liveUsd = await seedConnection('LIVE');
    await seedTrade({
      connectionId: demoUsd,
      engineCode: 'STANDARD_AI',
      status: 'CLOSED',
      pnl: 100,
      commission: 2,
      swap: 1,
    });
    await seedTrade({
      connectionId: demoEur,
      engineCode: 'STANDARD_AI',
      status: 'CLOSED',
      pnl: 50,
      commission: 1,
      currency: 'EUR',
    });
    await seedTrade({
      connectionId: liveUsd,
      engineCode: 'STANDARD_AI',
      status: 'CLOSED',
      pnl: 200,
      commission: 5,
    });
    const report = (await service.report({ userId: user })) as {
      rows: Array<{
        engine: string;
        accountType: string;
        accountCurrency: string;
        grossRealizedPnl: string;
        transactionCosts: string;
        netRealizedPnl: string;
      }>;
    };
    const usd = report.rows.find((r) => r.accountCurrency === 'USD' && r.accountType === 'DEMO');
    expect(usd?.grossRealizedPnl).toBe('100.00');
    expect(usd?.transactionCosts).toBe('3.00');
    expect(usd?.netRealizedPnl).toBe('97.00');
    const eur = report.rows.find((r) => r.accountCurrency === 'EUR');
    expect(eur?.netRealizedPnl).toBe('49.00');
    const live = report.rows.find((r) => r.accountType === 'LIVE');
    expect(live?.netRealizedPnl).toBe('195.00');
    // Three separate rows — never mixed.
    expect(report.rows.length).toBe(3);
  });

  it('recovery stats reconcile to CONFIRMED executions only', async () => {
    const conn = await seedConnection('DEMO');
    const closedHarvest = await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'CLOSED',
      pnl: 4,
    });
    const stillOpenHarvest = await seedTrade({
      connectionId: conn,
      engineCode: 'RAPID_SCALPING',
      status: 'OPEN',
    });
    for (const [tradeId, state] of [
      [closedHarvest, 'HARVESTED'],
      [stillOpenHarvest, 'HARVESTED'],
    ] as const) {
      await db.query(
        `INSERT INTO trading.smart_recovery_states (id, trade_id, user_id, engine, instrument, state, window_elapsed_at, created_at, updated_at)
         VALUES ($1,$2,$3,'RAPID_SCALPING','EURUSD',$4, now(), now(), now())`,
        [randomUUID(), tradeId, user, state],
      );
    }
    const report = (await service.report({ userId: user })) as {
      rows: Array<{ recoveryTotal: number; recoveryHarvestedConfirmed: number }>;
    };
    const rse = report.rows.find((r) => r.recoveryTotal > 0);
    expect(rse?.recoveryTotal).toBe(2);
    // Only the CLOSED trade counts as a confirmed harvest (P0-5 discipline).
    expect(rse?.recoveryHarvestedConfirmed).toBe(1);
  });
});
