import { DataSource } from 'typeorm';
import { M1TacticalEvidenceService, parseOptionalUuid } from './m1-tactical-evidence.service';

/**
 * Real-PostgreSQL proof for the Strategy Intelligence evidence queries
 * (independent review findings 2 and 3, 2026-12-01).
 *
 * Isolated database ONLY (never production): the spec boots its own
 * DataSource and stands up the minimal real table shapes the queries touch
 * (broker.broker_connections, trading.m1_tactical_decisions,
 * trading.trade_intents, trading.trades), then runs the REAL
 * M1TacticalEvidenceService against them.
 *
 * Proves on a real database:
 *
 *  Finding 2 (uuid SQL contract):
 *   1. loadRecentCrossStrategyDecisions with a VALID connection uuid filters
 *      by that connection and returns only cross-strategy decisions.
 *   2. An OMITTED connection returns decisions across the user's connections.
 *   3. An INVALID connection id is rejected before the database (400-class
 *      INVALID_UUID error), never a PostgreSQL 42883 uuid = text operator
 *      failure.
 *   4. A FOREIGN (other user's) connection uuid yields no rows — exact
 *      owner/account scoping, no cross-owner leakage.
 *
 *  Finding 3 (economics integrity):
 *   5. Attribution is the AUTHORITATIVE EXECUTED intent attribution (earliest
 *      decision per intent); a shadow arbitration selectedFamily never
 *      relabels an executed trade.
 *   6. A trade linked through MULTIPLE decision records is counted exactly
 *      once (dedup by trade identity).
 *   7. ALL trades of an intent are included (two trades on one intent).
 *   8. Values are grouped per account currency and never summed across
 *      currencies.
 *   9. grossGains/grossLosses are gross of costs; netPnl = realised −
 *      |commission| + swap; swaps reported separately.
 *  10. The reporting window for closed trades is closed_at (an old closed
 *      trade is excluded; a recent open trade counts as unsettled).
 *  11. Incomplete settlements (closed without full settlement fields) count
 *      as unsettled and are never zero-filled into the money aggregates.
 *  12. The aggregate reconciles exactly to independent ledger totals
 *      computed directly over trading.trades with plain SQL.
 *
 *  Finding 4 support (scope resolution):
 *  13. loadBrokerConnectionExecutionScope resolves the exact DEMO/LIVE
 *      account type, CURRENT connection status and credential rotation
 *      generation for the owning user; foreign and missing connections are
 *      unverified.
 *
 *  Second independent review (2026-12-02):
 *  14. loadCrossStrategyDecisionForDispatchVerification resolves the
 *      persisted decision linked via trade_intent_id (preferred) or
 *      signal_id, owner+connection scoped.
 *  15. Attribution prioritizes the AUTHORITATIVE IMMUTABLE INTENT metadata
 *      (ti.strategy_code) over earliest-decision governance.
 *  16. A CLOSED trade WITHOUT closed_at is an explicit missing-close-time
 *      exception cohort: counted as unsettled AND reported separately in
 *      closedMissingCloseTime — never silently excluded, never zero-filled.
 */

describe('M1TacticalEvidenceService strategy intelligence — real PostgreSQL proof', () => {
  let dataSource: DataSource;
  let service: M1TacticalEvidenceService;

  const ownerUserId = '11111111-1111-1111-1111-111111111111';
  const foreignUserId = '99999999-9999-9999-9999-999999999999';
  const demoConnectionId = '22222222-2222-2222-2222-222222222222';
  const otherDemoConnectionId = '33333333-3333-3333-3333-333333333333';
  const liveConnectionId = '44444444-4444-4444-4444-444444444444';
  const foreignConnectionId = '55555555-5555-5555-5555-555555555555';

  /** Synthetic executed decision governance builder. */
  function governanceFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      crossStrategy: { arbitration: { selectedFamily: 'TREND_CONTINUATION' } },
      ...overrides,
    };
  }

  async function seedIntent(
    intentId: string,
    strategyCode: string | null,
    extras: { instrument?: string; direction?: string; metadata?: Record<string, unknown> } = {},
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO trading.trade_intents (id, user_id, intent_key, signal_id, signal_generated_at,
         broker_connection_id, requested_lot_size, expires_at, strategy_code, authority_generation,
         instrument, direction, metadata)
       VALUES ($1, $2, $3, $4, NOW(), $5, 0.01, NOW() + INTERVAL '5 minutes', $6, 1, $7, $8, $9::jsonb)`,
      [
        intentId,
        ownerUserId,
        `key-${intentId}`,
        `sig-${intentId}`,
        demoConnectionId,
        strategyCode,
        extras.instrument ?? 'EURUSD',
        extras.direction ?? 'BUY',
        JSON.stringify(extras.metadata ?? null),
      ],
    );
  }

  async function seedDecision(input: {
    decisionId: string;
    intentId: string;
    governance: Record<string, unknown>;
    route?: string;
    evaluatedAt?: Date;
    signalId?: string | null;
  }): Promise<void> {
    await dataSource.query(
      `INSERT INTO trading.m1_tactical_decisions (
         id, user_id, broker_connection_id, instrument, direction, route, bar_time,
         policy_version, execution_authority, candidate, governance, blockers, evaluated_at, trade_intent_id, signal_id)
       VALUES ($1, $2, $3, 'EURUSD', 'BUY', $4, NOW(), 'test-v1', 'NONE', '{}'::jsonb,
               $5::jsonb, '[]'::jsonb, $6, $7, $8)`,
      [
        input.decisionId,
        ownerUserId,
        demoConnectionId,
        input.route ?? 'M1_TREND_CONTINUATION',
        JSON.stringify(input.governance),
        (input.evaluatedAt ?? new Date(Date.now() - 3 * 60_000)).toISOString(),
        input.intentId,
        input.signalId ?? null,
      ],
    );
  }

  async function seedTradeRow(input: {
    tradeId: string;
    userId: string;
    connectionId: string;
    status: string;
    currency: string;
    realisedPnl: string | null;
    commission: string | null;
    swap: string | null;
    openedAt: Date;
    closedAt: Date | null;
    intentId?: string | null;
  }): Promise<void> {
    await dataSource.query(
      `INSERT INTO trading.trades (
         id, user_id, broker_connection_id, trade_intent_id, instrument, direction,
         lot_size, requested_entry_price, stop_loss, take_profit, status,
         realised_pnl, commission, swap, account_currency, opened_at, closed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'EURUSD', 'BUY', 0.01, 1.10000000, 1.09500000, 1.11000000, $5,
               $6, $7, $8, $9, $10, $11, NOW(), NOW())`,
      [
        input.tradeId,
        input.userId,
        input.connectionId,
        input.intentId ?? null,
        input.status,
        input.realisedPnl,
        input.commission,
        input.swap,
        input.currency,
        input.openedAt.toISOString(),
        input.closedAt ? input.closedAt.toISOString() : null,
      ],
    );
  }

  async function resetSchema(): Promise<void> {
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS trading');
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS broker');
    await dataSource.query('DROP TABLE IF EXISTS trading.m1_tactical_decisions');
    await dataSource.query('DROP TABLE IF EXISTS trading.trades');
    await dataSource.query('DROP TABLE IF EXISTS trading.trade_intents');
    await dataSource.query('DROP TABLE IF EXISTS broker.broker_connections');
    await dataSource.query(`
      CREATE TABLE broker.broker_connections (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        account_type varchar(10) NOT NULL DEFAULT 'DEMO',
        status varchar(30) NOT NULL DEFAULT 'DISCONNECTED',
        credential_generation integer NOT NULL DEFAULT 3,
        -- Third review (PR #917): the exact native account identity read at
        -- scope-resolution time (mirrors the real connection schema).
        account_id varchar(100) NULL,
        deleted_at timestamptz NULL
      )
    `);
    await dataSource.query(`
      CREATE TABLE trading.trade_intents (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        intent_key varchar(255) NOT NULL,
        signal_id varchar(100) NOT NULL,
        signal_generated_at timestamptz NOT NULL,
        broker_connection_id uuid NOT NULL,
        requested_lot_size numeric(10,4) NOT NULL,
        expires_at timestamptz NOT NULL,
        strategy_code varchar(100) NULL,
        authority_generation integer NOT NULL DEFAULT 1,
        instrument varchar(30) NULL,
        direction varchar(4) NULL,
        metadata jsonb NULL
      )
    `);
    await dataSource.query(`
      CREATE TABLE trading.m1_tactical_decisions (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        instrument varchar(30) NOT NULL,
        direction varchar(10) NOT NULL,
        route varchar(40) NOT NULL,
        bar_time timestamptz NOT NULL,
        evaluated_at timestamptz NOT NULL DEFAULT now(),
        policy_version varchar(100) NOT NULL,
        execution_authority varchar(30) NOT NULL DEFAULT 'NONE',
        candidate jsonb NOT NULL DEFAULT '{}'::jsonb,
        governance jsonb NOT NULL DEFAULT '{}'::jsonb,
        blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
        signal_id varchar(100) NULL,
        trade_intent_id uuid NULL,
        outcome_state varchar(40) NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await dataSource.query(`
      CREATE TABLE trading.trades (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        trade_intent_id uuid NULL,
        instrument varchar(50) NOT NULL,
        direction varchar(10) NOT NULL,
        lot_size numeric(10,4) NOT NULL,
        requested_entry_price numeric(18,8) NOT NULL,
        stop_loss numeric(18,8) NOT NULL,
        take_profit numeric(18,8) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'PENDING',
        realised_pnl numeric(18,8) NULL,
        commission numeric(18,8) NULL,
        swap numeric(18,8) NULL,
        account_currency varchar(3) NULL,
        opened_at timestamptz NULL,
        closed_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async function seedConnections(): Promise<void> {
    const insert = (
      id: string,
      userId: string,
      accountType: string,
      deleted = false,
      accountId: string | null = null,
    ) =>
      dataSource.query(
        `INSERT INTO broker.broker_connections (id, user_id, account_type, status, account_id, deleted_at)
         VALUES ($1, $2, $3, 'CONNECTED', $4, $5)`,
        [id, userId, accountType, accountId, deleted ? new Date().toISOString() : null],
      );
    // The DEMO connections carry their exact native account identity (the
    // scope resolution surfaces it for the dispatch-boundary binding —
    // third review, PR #917).
    await insert(demoConnectionId, ownerUserId, 'DEMO', false, 'demo-native-account-1');
    await insert(otherDemoConnectionId, ownerUserId, 'DEMO');
    await insert(liveConnectionId, ownerUserId, 'LIVE', false, 'live-native-account-1');
    await insert(foreignConnectionId, foreignUserId, 'DEMO');
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'irexpro',
      password: process.env.DB_PASSWORD ?? 'test_password',
      database: process.env.DB_NAME ?? 'irexpro_test',
      entities: [],
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();
    await resetSchema();
    await seedConnections();
    service = new M1TacticalEvidenceService(dataSource);
  });

  afterAll(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  describe('finding 2 — uuid SQL contract', () => {
    beforeAll(async () => {
      // One cross-strategy decision on each connection of the owner.
      await seedDecision({
        decisionId: 'aaaaaaa1-0000-0000-0000-000000000001',
        intentId: null as unknown as string,
        governance: governanceFor(),
      });
      // Patch the first decision to the demo connection (default) and add one
      // on the other demo connection.
      await dataSource.query(
        `UPDATE trading.m1_tactical_decisions SET broker_connection_id = $2 WHERE id = $1`,
        ['aaaaaaa1-0000-0000-0000-000000000001', demoConnectionId],
      );
      await seedDecision({
        decisionId: 'aaaaaaa1-0000-0000-0000-000000000002',
        intentId: null as unknown as string,
        governance: governanceFor(),
      });
      await dataSource.query(
        `UPDATE trading.m1_tactical_decisions SET broker_connection_id = $2 WHERE id = $1`,
        ['aaaaaaa1-0000-0000-0000-000000000002', otherDemoConnectionId],
      );
      // A decision WITHOUT cross-strategy governance must never surface.
      await seedDecision({
        decisionId: 'aaaaaaa1-0000-0000-0000-000000000003',
        intentId: null as unknown as string,
        governance: { multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' } },
      });
      await dataSource.query(
        `UPDATE trading.m1_tactical_decisions SET broker_connection_id = $2 WHERE id = $1`,
        ['aaaaaaa1-0000-0000-0000-000000000003', demoConnectionId],
      );
    });

    it('returns cross-strategy decisions for a VALID connection uuid', async () => {
      const rows = await service.loadRecentCrossStrategyDecisions({
        userId: ownerUserId,
        brokerConnectionId: demoConnectionId,
      });
      expect(rows.length).toBe(1);
      expect(rows[0]!.crossStrategy).not.toBeNull();
    });

    it('returns decisions across the user connections when OMITTED', async () => {
      const rows = await service.loadRecentCrossStrategyDecisions({
        userId: ownerUserId,
      });
      expect(rows.length).toBe(2);
    });

    it('rejects an INVALID connection id before the database (never 42883)', async () => {
      expect(() => parseOptionalUuid("not-a-uuid'; SELECT 1 --", 'brokerConnectionId')).toThrow(
        'INVALID_UUID:brokerConnectionId',
      );
      await expect(
        service.loadRecentCrossStrategyDecisions({
          userId: ownerUserId,
          brokerConnectionId: 'definitely-not-a-uuid',
        }),
      ).rejects.toThrow('INVALID_UUID:brokerConnectionId');
    });

    it('yields no rows for a FOREIGN connection (exact owner scoping)', async () => {
      const rows = await service.loadRecentCrossStrategyDecisions({
        userId: ownerUserId,
        brokerConnectionId: foreignConnectionId,
      });
      expect(rows).toHaveLength(0);
    });
  });

  describe('finding 3 — economics integrity', () => {
    const intentA = 'bbbbbbb1-0000-0000-0000-000000000001';
    const intentB = 'bbbbbbb1-0000-0000-0000-000000000002';
    const intentC = 'bbbbbbb1-0000-0000-0000-000000000003';
    const intentD = 'bbbbbbb1-0000-0000-0000-000000000004';
    const intentE = 'bbbbbbb1-0000-0000-0000-000000000005';
    const now = Date.now();
    const recent = new Date(now - 2 * 24 * 60 * 60_000);
    const old = new Date(now - 90 * 24 * 60 * 60_000);

    beforeAll(async () => {
      await resetSchema();
      await seedConnections();
      // Re-seed the finding-2 decisions (schema reset wiped them).
      await seedDecision({
        decisionId: 'aaaaaaa1-0000-0000-0000-000000000001',
        intentId: null as unknown as string,
        governance: governanceFor(),
      });
      await seedDecision({
        decisionId: 'aaaaaaa1-0000-0000-0000-000000000002',
        intentId: null as unknown as string,
        governance: governanceFor(),
      });
      await dataSource.query(
        `UPDATE trading.m1_tactical_decisions SET broker_connection_id = $2 WHERE id = $1`,
        ['aaaaaaa1-0000-0000-0000-000000000002', otherDemoConnectionId],
      );

      // Intent A: executed EARLY_TRANSITION (the November lesson). The shadow
      // arbitration said TREND_CONTINUATION — that must NOT relabel the trade.
      // TWO trades on this intent (partial fills) and a SECOND, later
      // decision referencing the same intent (dedup proof).
      await seedIntent(intentA, 'EARLY_TRANSITION');
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000001',
        intentId: intentA,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'EARLY_TRANSITION' },
        }),
        evaluatedAt: new Date(now - 3 * 60 * 60_000),
      });
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000002',
        intentId: intentA,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'WHATEVER_LATER' },
        }),
        evaluatedAt: new Date(now - 1 * 60 * 60_000),
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000001',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '100.00',
        commission: '-6.00',
        swap: '-0.50',
        openedAt: recent,
        closedAt: recent,
        intentId: intentA,
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000002',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '-50.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: recent,
        closedAt: recent,
        intentId: intentA,
      });

      // Intent B: EUR account — must never be summed into the USD row.
      await seedIntent(intentB, 'TREND_CONTINUATION');
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000003',
        intentId: intentB,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' },
        }),
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000003',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'EUR',
        realisedPnl: '25.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: recent,
        closedAt: recent,
        intentId: intentB,
      });

      // Intent C: OLD closed trade (outside the closed_at window) — excluded.
      await seedIntent(intentC, 'TREND_CONTINUATION');
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000004',
        intentId: intentC,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' },
        }),
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000004',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '999.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: old,
        closedAt: old,
        intentId: intentC,
      });

      // Intent D: CLOSED but INCOMPLETE settlement (no swap) — unsettled,
      // never zero-filled into money aggregates.
      await seedIntent(intentD, 'TREND_CONTINUATION');
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000005',
        intentId: intentD,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' },
        }),
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000005',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '42.00',
        commission: '-6.00',
        swap: null,
        openedAt: recent,
        closedAt: recent,
        intentId: intentD,
      });

      // Intent E: OPEN trade recently opened — counted as unsettled only.
      await seedIntent(intentE, 'TREND_CONTINUATION');
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-000000000006',
        intentId: intentE,
        governance: governanceFor({
          multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' },
        }),
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000006',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'OPEN',
        currency: 'USD',
        realisedPnl: null,
        commission: null,
        swap: null,
        openedAt: recent,
        closedAt: null,
        intentId: intentE,
      });

      // An UNATTRIBUTED recent trade (no intent) — explicit label.
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-000000000007',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '-10.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: recent,
        closedAt: recent,
        intentId: null,
      });
    });

    it('attributes by the AUTHORITATIVE executed intent attribution (earliest decision), never the shadow arbitration family', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const earlyTransition = rows.find(
        (row) => row.strategy === 'EARLY_TRANSITION' && row.currency === 'USD',
      );
      // The shadow arbitration said TREND_CONTINUATION for both trades of
      // intent A; the executed route was EARLY_TRANSITION and must win.
      expect(earlyTransition).toBeDefined();
      expect(earlyTransition!.closedTrades).toBe(2);
      expect(earlyTransition!.unsettledTrades).toBe(0);
    });

    it('counts each trade exactly once even when multiple decision records reference the intent', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const earlyTransition = rows.find(
        (row) => row.strategy === 'EARLY_TRANSITION' && row.currency === 'USD',
      )!;
      // Two trades on intent A (100 + -50), one duplicate decision row.
      expect(earlyTransition.closedTrades).toBe(2);
      expect(earlyTransition.grossGains).toBeCloseTo(100, 6);
      expect(earlyTransition.grossLosses).toBeCloseTo(-50, 6);
    });

    it('separates currencies and never sums across them', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const usd = rows.find((row) => row.currency === 'USD');
      const eur = rows.find((row) => row.currency === 'EUR');
      expect(usd).toBeDefined();
      expect(eur).toBeDefined();
      expect(eur!.grossGains).toBeCloseTo(25, 6);
      // The EUR amounts must not leak into the USD row.
      expect(usd!.grossGains).not.toBeCloseTo(125, 6);
    });

    it('computes gross vs net correctly (gross excludes costs; net = realised - |commission| + swap)', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const earlyTransition = rows.find(
        (row) => row.strategy === 'EARLY_TRANSITION' && row.currency === 'USD',
      )!;
      // Trades: +100 (comm -6, swap -0.5) and -50 (comm -6, swap 0).
      // gross gains = 100 (gross of costs); gross losses = -50.
      expect(earlyTransition.grossGains).toBeCloseTo(100, 6);
      expect(earlyTransition.grossLosses).toBeCloseTo(-50, 6);
      expect(earlyTransition.commissions).toBeCloseTo(12, 6);
      expect(earlyTransition.swaps).toBeCloseTo(-0.5, 6);
      // net = 100 - 6 - 0.5 + (-50 - 6 + 0) = 37.5
      expect(earlyTransition.netPnl).toBeCloseTo(37.5, 6);
    });

    it('uses the closed_at reporting window (old closed trades excluded, recent open trades unsettled)', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      // The 90-day-old +999 winner must be absent entirely.
      const allClosed = rows.reduce((sum, row) => sum + row.closedTrades, 0);
      const allGains = rows.reduce((sum, row) => sum + row.grossGains, 0);
      expect(allClosed).toBe(4); // 2 (intent A) + 1 (intent B) + 1 (unattributed)
      expect(allGains).not.toBeGreaterThan(135); // 100 + 25 + 0 + ... no 999
    });

    it('counts incomplete settlements as unsettled and never zero-fills money aggregates', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const continuation = rows.find(
        (row) => row.strategy === 'TREND_CONTINUATION' && row.currency === 'USD',
      )!;
      // Intent D (closed, missing swap) + intent E (open) are unsettled;
      // the +42 must NOT appear in the money aggregates.
      expect(continuation.unsettledTrades).toBe(2);
      expect(continuation.closedTrades).toBe(0);
      expect(continuation.grossGains).toBeCloseTo(0, 6);
    });

    it('labels trades without an intent link UNATTRIBUTED instead of guessing', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const unattributed = rows.find(
        (row) => row.strategy === 'UNATTRIBUTED' && row.currency === 'USD',
      );
      expect(unattributed).toBeDefined();
      expect(unattributed!.closedTrades).toBe(1);
      expect(unattributed!.netPnl).toBeCloseTo(-16, 6);
    });

    it('reconciles exactly to independent ledger totals over trading.trades', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const serviceNet = rows.reduce((sum, row) => sum + row.netPnl, 0);
      const serviceCommission = rows.reduce((sum, row) => sum + row.commissions, 0);
      const ledger = (await dataSource.query(
        `
        SELECT
          COALESCE(SUM(realised_pnl - ABS(commission) + swap)
            FILTER (WHERE status = 'CLOSED' AND realised_pnl IS NOT NULL
              AND commission IS NOT NULL AND swap IS NOT NULL
              AND closed_at IS NOT NULL AND closed_at >= NOW() - INTERVAL '30 days'), 0) AS net,
          COALESCE(SUM(ABS(commission))
            FILTER (WHERE status = 'CLOSED' AND realised_pnl IS NOT NULL
              AND commission IS NOT NULL AND swap IS NOT NULL
              AND closed_at IS NOT NULL AND closed_at >= NOW() - INTERVAL '30 days'), 0) AS commissions
        FROM trading.trades
        WHERE user_id = $1
      `,
        [ownerUserId],
      )) as Array<{ net: string; commissions: string }>;
      expect(Number(ledger[0]!.net)).toBeCloseTo(serviceNet, 6);
      expect(Number(ledger[0]!.commissions)).toBeCloseTo(serviceCommission, 6);
    });

    it('scopes economics to the exact connection and owner', async () => {
      const scoped = await service.loadStrategyEconomics({
        userId: ownerUserId,
        brokerConnectionId: otherDemoConnectionId,
      });
      expect(scoped).toHaveLength(0);
    });
  });

  describe('finding 4 support — verified execution scope', () => {
    it('resolves the exact DEMO account type for the owning user', async () => {
      const scope = await service.loadBrokerConnectionExecutionScope(ownerUserId, demoConnectionId);
      expect(scope).toEqual({
        accountType: 'DEMO',
        ownerVerified: true,
        connectionStatus: 'CONNECTED',
        credentialGeneration: 3,
        // The exact native account identity (third review, PR #917): the
        // dispatch-boundary binding re-verifies it EXACTLY.
        nativeAccountId: 'demo-native-account-1',
      });
    });

    it('resolves LIVE truthfully (the caller fails closed on it)', async () => {
      const scope = await service.loadBrokerConnectionExecutionScope(ownerUserId, liveConnectionId);
      expect(scope.accountType).toBe('LIVE');
      expect(scope.ownerVerified).toBe(true);
    });

    it('is unverified for a foreign user connection and a missing connection', async () => {
      const foreign = await service.loadBrokerConnectionExecutionScope(
        ownerUserId,
        foreignConnectionId,
      );
      expect(foreign.ownerVerified).toBe(false);
      expect(foreign.accountType).toBe('UNKNOWN');
      const missing = await service.loadBrokerConnectionExecutionScope(
        ownerUserId,
        '77777777-7777-7777-7777-777777777777',
      );
      expect(missing.ownerVerified).toBe(false);
    });

    it('rejects a non-uuid connection id before the database', async () => {
      await expect(
        service.loadBrokerConnectionExecutionScope(ownerUserId, 'not-a-uuid'),
      ).rejects.toThrow('INVALID_UUID:brokerConnectionId');
    });
  });

  describe('second review — persisted decision lookup for dispatch verification', () => {
    const intentId = 'bbbbbbb1-0000-0000-0000-0000000000a1';
    const signalId = 'sig-bbbbbbb1-0000-0000-0000-0000000000a1';

    beforeAll(async () => {
      await resetSchema();
      await seedConnections();
      await seedIntent(intentId, 'TREND_CONTINUATION', {
        instrument: 'EURUSD',
        direction: 'BUY',
      });
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-0000000000a1',
        intentId,
        signalId,
        governance: {
          crossStrategy: {
            mode: 'authorized',
            arbitration: { selectedFamily: 'TREND_CONTINUATION' },
          },
        },
      });
    });

    it('resolves the persisted decision linked via trade_intent_id (preferred) and via signal_id', async () => {
      const byIntent = await service.loadCrossStrategyDecisionForDispatchVerification({
        userId: ownerUserId,
        brokerConnectionId: demoConnectionId,
        signalId: 'unrelated-signal',
        tradeIntentId: intentId,
      });
      expect(byIntent).not.toBeNull();
      expect(byIntent!.governance?.['crossStrategy']).toMatchObject({ mode: 'authorized' });

      const bySignal = await service.loadCrossStrategyDecisionForDispatchVerification({
        userId: ownerUserId,
        brokerConnectionId: demoConnectionId,
        signalId,
        tradeIntentId: null,
      });
      expect(bySignal).not.toBeNull();
      expect(bySignal!.decisionId).toBe(byIntent!.decisionId);
    });

    it('is owner+connection scoped (a foreign owner or another connection finds nothing)', async () => {
      const foreign = await service.loadCrossStrategyDecisionForDispatchVerification({
        userId: foreignUserId,
        brokerConnectionId: demoConnectionId,
        signalId,
        tradeIntentId: intentId,
      });
      expect(foreign).toBeNull();
      const otherConnection = await service.loadCrossStrategyDecisionForDispatchVerification({
        userId: ownerUserId,
        brokerConnectionId: otherDemoConnectionId,
        signalId,
        tradeIntentId: intentId,
      });
      expect(otherConnection).toBeNull();
    });
  });

  describe('second review — economics attribution and missing-close-time cohort', () => {
    const now = Date.now();
    const recent = new Date(now - 2 * 24 * 60 * 60_000);
    const intentF = 'bbbbbbb1-0000-0000-0000-0000000000f1';
    const intentG = 'bbbbbbb1-0000-0000-0000-0000000000e1';

    beforeAll(async () => {
      await resetSchema();
      await seedConnections();

      // Intent F: the immutable intent metadata says CONFIRMED_REVERSAL, but
      // the earliest decision governance says TREND_CONTINUATION — the
      // AUTHORITATIVE INTENT metadata must win.
      await seedIntent(intentF, 'CONFIRMED_REVERSAL', {
        instrument: 'EURUSD',
        direction: 'BUY',
      });
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-0000000000f1',
        intentId: intentF,
        governance: {
          crossStrategy: { mode: 'shadow', arbitration: { selectedFamily: 'TREND_CONTINUATION' } },
          multimodelEnsemble: { strategyRoute: 'TREND_CONTINUATION' },
        },
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-0000000000f1',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '80.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: recent,
        closedAt: recent,
        intentId: intentF,
      });

      // Intent G: CLOSED WITHOUT closed_at — the explicit missing-close-time
      // exception cohort (unsettled, separate counter, no zero-filling).
      await seedIntent(intentG, 'CONFIRMED_REVERSAL', {
        instrument: 'EURUSD',
        direction: 'BUY',
      });
      await seedDecision({
        decisionId: 'ccccccc1-0000-0000-0000-0000000000e1',
        intentId: intentG,
        governance: {
          crossStrategy: { mode: 'shadow', arbitration: { selectedFamily: 'TREND_CONTINUATION' } },
        },
      });
      await seedTradeRow({
        tradeId: 'ddddddd1-0000-0000-0000-0000000000e1',
        userId: ownerUserId,
        connectionId: demoConnectionId,
        status: 'CLOSED',
        currency: 'USD',
        realisedPnl: '500.00',
        commission: '-6.00',
        swap: '0.00',
        openedAt: recent,
        closedAt: null,
        intentId: intentG,
      });
    });

    it('attributes by the AUTHORITATIVE IMMUTABLE INTENT metadata (strategy_code) over decision governance', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const reversal = rows.find(
        (row) => row.strategy === 'CONFIRMED_REVERSAL' && row.currency === 'USD',
      );
      expect(reversal).toBeDefined();
      // BOTH trades (F settled + G missing-close-time unsettled) belong to
      // the CONFIRMED_REVERSAL intent attribution, not the shadow
      // TREND_CONTINUATION governance route.
      expect(reversal!.closedTrades).toBe(1);
      expect(reversal!.unsettledTrades).toBe(1);
      expect(reversal!.grossGains).toBeCloseTo(80, 6);
      // No TREND_CONTINUATION row exists (the governance route never
      // relabeled the intent).
      expect(rows.find((row) => row.strategy === 'TREND_CONTINUATION')).toBeUndefined();
    });

    it('counts a CLOSED trade WITHOUT closed_at as the explicit missing-close-time cohort (unsettled, never zero-filled)', async () => {
      const rows = await service.loadStrategyEconomics({ userId: ownerUserId });
      const reversal = rows.find(
        (row) => row.strategy === 'CONFIRMED_REVERSAL' && row.currency === 'USD',
      )!;
      expect(reversal.closedMissingCloseTime).toBe(1);
      expect(reversal.unsettledTrades).toBe(1);
      expect(reversal.closedTrades).toBe(1);
      // The un-close-timed +500 NEVER leaks into the money aggregates.
      expect(reversal.grossGains).toBeCloseTo(80, 6);
      expect(reversal.netPnl).toBeCloseTo(74, 6); // 80 - 6 + 0
    });
  });
});
