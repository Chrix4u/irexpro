import { DataSource } from 'typeorm';
import { CreateDailyLossProtectionDecisions1796280000000 } from '../../../database/migrations/1796280000000-CreateDailyLossProtectionDecisions';
import { CreateLiveDailyLossRecovery1796280001000 } from '../../../database/migrations/1796280001000-CreateLiveDailyLossRecovery';
import { AddCountedBrokerPositionIdentities1796270006000 } from '../../../database/migrations/1796270006000-AddCountedBrokerPositionIdentities';
import { AllocationService } from './allocation.service';
import { BrokerService } from '../../broker/broker.service';
import { CapitalAllocation } from '../entities/capital-allocation.entity';
import { CapitalBudget } from '../entities/capital-budget.entity';
import { RiskProfile } from '../../risk/entities/risk-profile.entity';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { BrokerAccountSnapshot } from '../../broker/entities/broker-account-snapshot.entity';
import { BrokerAccount } from '../../broker/entities/broker-account.entity';
import { BrokerAccountSnapshotService } from '../../broker/services/broker-account-snapshot.service';
import type { PositionSizingInputs, SizedPosition } from './position-sizing.service';

/**
 * REAL PostgreSQL proof for the §6.7 reviewed LIVE concurrent-position gate
 * (independent review finding F2: the combined-exposure accounting was
 * previously exercised exclusively through mocked repositories — this spec
 * runs the REAL production allocation logic against REAL PostgreSQL
 * transactions).
 *
 * Proven here, on a disposable database:
 *
 *  1. ATOMICITY — concurrent allocation attempts for one account serialize
 *     on the real pg_advisory_xact_lock; the count-check-INSERT admits
 *     exactly the reviewed capacity, never more (no interleaving hole).
 *  2. THE F1 WINDOW — a trade filled between the provider fetch dispatch
 *     (provider_observed_at) and the snapshot accept write is NOT a proven
 *     mirror of the counted snapshot, even though its opened_at precedes
 *     the accept-time synced_at; it counts beside the provider count.
 *  3. PRE-DISPATCH MIRRORS — a fill proven before the dispatch instant IS
 *     deduplicated into the provider count (no double count).
 *  4. CAPACITY RELEASE — a CLOSED trade frees its slot on real durable
 *     truth; the next candidate is admitted again.
 *  5. The certified capacity-1 pilot keeps its typed rejection under the
 *     same real-transaction serialization.
 *
 * Environment contract (identical to execution.pg-integration.spec.ts):
 * DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME, NODE_ENV=test, and the
 * disposable CI database name — never a production database.
 */

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY = 'ctrader|pepperstone|live|usd|acct-pg';

/** Deterministic UUID for a short label (stable across seed + service call). */
const uuid = (label: string): string => {
  let h = 0x811c9dc5;
  for (const ch of label) h = (h ^ ch.charCodeAt(0)) * 0x01000193;
  const hex = (h >>> 0).toString(16).padStart(8, '0');
  return `${hex}-0000-4000-8000-${hex}${'0'.repeat(4)}`;
};

const intent = (label: string) => ({
  id: uuid(label),
  userId: USER,
  brokerConnectionId: CONN,
  instrument: 'EURUSD',
  direction: 'BUY' as const,
  strategyCode: 'TREND_V1',
  logicalAccountKey: KEY,
});

const sizingInputsFixture = (envelope: PositionSizingInputs['liveMicroPilotEnvelope']) =>
  ({
    accountCurrency: 'USD',
    equity: '1000.00',
    freeMargin: '950.00',
    riskPercent: '2.00',
    requestedRiskPercent: '2.00',
    baseRiskPercent: '2.00',
    adaptiveRiskMultiplier: '1',
    adaptiveRiskPercent: '2.00',
    sessionPeakEquity: null,
    currentDrawdownPercent: null,
    maxDrawdownPercent: null,
    drawdownRiskMultiplier: '1',
    combinedRiskMultiplier: '1',
    drawdownAdjustedRiskPercent: '2.00',
    riskCapitalBase: '1000.00',
    allocationAwarePaper: false,
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    riskAmountInQuoteCurrency: '20',
    riskCurrencyConversion: 'ACCOUNT_IS_QUOTE',
    entryPrice: '1.085',
    entryPriceSource: 'MARKET_QUOTE',
    stopLoss: '1.075',
    stopLossDistance: '0.01',
    contractSize: '100000',
    minLot: '0.01',
    maxLot: '1.00',
    lotStep: '0.01',
    profileMaxPositionSizeLot: '1.0',
    maxLeverageAllowed: '30',
    lotsByLeverageCeiling: '0.09',
    notionalPerLotAccountCurrency: '108500',
    finalNotionalAccountCurrency: '21700',
    finalEffectiveLeverage: '21.70',
    requestedLotUpperBound: '0.20',
    lotsByRiskBudget: '0.20',
    lotsBeforeStepNormalization: '0.20',
    grossNotional: '21700',
    requiredMargin: '100',
    computedAt: new Date(0).toISOString(),
    liveMicroPilotEnvelope: envelope,
  }) as PositionSizingInputs;

const liveEnvelope = (approvedPolicyRevision?: number) => ({
  artifact: 'pepperstone-usd-live-micro-pilot-v1' as const,
  maxLots: '1' as const,
  requestedMinimumLots: '0.01' as const,
  preferredMinimumLots: '0.10',
  ...(approvedPolicyRevision !== undefined ? { approvedPolicyRevision } : {}),
  brokerMinimumLots: '0.01',
  costRiskStepDownFromLots: null,
  maximumRiskUsd: '100',
  projectedCostInclusiveRiskUsd: '20',
  feeReservePerLotUsd: '8' as const,
  fixedSlippageReserveUsd: '0.20' as const,
  stopBufferMultiple: '1.20' as const,
  brokerLiveVerificationRequired: true as const,
});

const sized = (allocatedCapital = '100', approvedPolicyRevision?: number): SizedPosition => ({
  lots: '0.20',
  allocatedCapital,
  accountCurrency: 'USD',
  entryPrice: '1.085',
  inputs: sizingInputsFixture(liveEnvelope(approvedPolicyRevision)),
});

const approvedPolicyRecord = (capacity: number, revision = 7) => ({
  brokerConnectionId: CONN,
  logicalAccountKey: KEY,
  profileRevision: revision,
  policy: {
    version: 1,
    maxTradeRiskPercent: '4',
    maxDailyLossPercent: '4',
    maxEffectiveLeverage: 30,
    preferredLots: '0.10',
    maxConcurrentPositions: capacity,
  },
  currencyExposureReducePercent: 8,
  currencyExposureBlockPercent: 12,
});

describe('AllocationService §6.7 — real PostgreSQL concurrent-position gate', () => {
  let dataSource: DataSource;
  let service: AllocationService;

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'irexpro_risk_concurrency' || process.env.NODE_ENV !== 'test') {
      throw new Error(
        'The §6.7 real-PostgreSQL concurrency proof requires the disposable CI database ' +
          '(DB_NAME=irexpro_risk_concurrency, NODE_ENV=test) — never a production database',
      );
    }
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'irexpro',
      password: process.env.DB_PASSWORD ?? 'test_password',
      database: process.env.DB_NAME ?? 'irexpro_test',
      entities: [
        CapitalAllocation,
        CapitalBudget,
        RiskProfile,
        BrokerConnection,
        BrokerAccountSnapshot,
        BrokerAccount,
      ],
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();

    // Disposable per-run DDL — every table this spec owns is dropped first.
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS trading');
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS broker');
    for (const table of [
      'trading.daily_loss_protection_settings_audit',
      'trading.daily_loss_protection_settings',
      'trading.live_daily_loss_recovery_approvals',
      'trading.daily_loss_protection_requests',
      'trading.daily_loss_protection_decisions',
      'trading.capital_allocations',
      'trading.capital_budgets',
      'trading.trade_intents',
      'trading.trades',
      'trading.orders',
      'trading.risk_profiles',
      'broker.broker_connections',
      'broker.broker_accounts',
      'broker.broker_account_snapshots',
    ]) {
      await dataSource.query(`DROP TABLE IF EXISTS ${table}`);
    }

    await dataSource.query(
      'DROP FUNCTION IF EXISTS trading.reject_daily_loss_protection_decision_mutation()',
    );

    await dataSource.query(`CREATE TABLE trading.trade_intents (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL,
      intent_key VARCHAR(255) NOT NULL,
      signal_id VARCHAR(100) NOT NULL DEFAULT 'sig',
      signal_generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      broker_connection_id UUID NOT NULL,
      logical_account_key VARCHAR(255),
      strategy_code VARCHAR(100),
      instrument VARCHAR(30) NOT NULL,
      direction VARCHAR(4) NOT NULL,
      requested_lot_size NUMERIC(10,4) NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + interval '1 hour',
      status VARCHAR(30) NOT NULL DEFAULT 'CREATED',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE trading.trades (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      trade_intent_id UUID,
      broker_connection_id UUID NOT NULL,
      user_id UUID NOT NULL,
      logical_account_key VARCHAR(255),
      instrument VARCHAR(30) NOT NULL DEFAULT 'EURUSD',
      direction VARCHAR(4) NOT NULL DEFAULT 'BUY',
      status VARCHAR(30) NOT NULL,
      external_position_id VARCHAR(100),
      opened_at TIMESTAMPTZ,
      closed_at TIMESTAMPTZ,
      realised_pnl NUMERIC(18,8),
      commission NUMERIC(18,8),
      swap NUMERIC(18,8),
      fill_price NUMERIC(18,8),
      entry_price NUMERIC(18,8),
      exit_price NUMERIC(18,8),
      account_currency VARCHAR(3) NOT NULL DEFAULT 'USD',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE trading.orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      broker_connection_id UUID NOT NULL,
      trade_id UUID,
      provider_position_id VARCHAR(100),
      status VARCHAR(30) NOT NULL,
      instrument VARCHAR(30) NOT NULL DEFAULT 'EURUSD',
      direction VARCHAR(4) NOT NULL DEFAULT 'BUY',
      lot_size NUMERIC(10,4),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE trading.risk_profiles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL UNIQUE,
      kill_switch_active BOOLEAN NOT NULL DEFAULT false,
      kill_switch_reason TEXT,
      max_daily_loss_percent NUMERIC(5,2) NOT NULL DEFAULT 4,
      max_drawdown_percent NUMERIC(5,2) NOT NULL DEFAULT 20,
      max_open_trades INTEGER NOT NULL DEFAULT 3,
      max_daily_trades INTEGER NOT NULL DEFAULT 10,
      max_position_size_lot NUMERIC(10,2) NOT NULL DEFAULT 1,
      min_stop_loss_pips NUMERIC(10,2) NOT NULL DEFAULT 5,
      allowed_instruments JSONB,
      max_volatility_score NUMERIC(5,2) NOT NULL DEFAULT 100,
      reject_low_liquidity BOOLEAN NOT NULL DEFAULT true,
      risk_acknowledgement_accepted BOOLEAN NOT NULL DEFAULT false,
      risk_acknowledgement_accepted_at TIMESTAMPTZ,
      max_trade_risk_percent NUMERIC(5,2) NOT NULL DEFAULT 2,
      max_leverage_allowed INTEGER NOT NULL DEFAULT 30,
      allowed_trading_modes VARCHAR(30) NOT NULL DEFAULT 'PAPER_AND_LIVE',
      revision INTEGER NOT NULL DEFAULT 1,
      approved_live_risk_policy JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE broker.broker_connections (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL,
      broker_id VARCHAR(50) NOT NULL,
      broker_name VARCHAR(100) NOT NULL DEFAULT 'pepperstone',
      display_name VARCHAR(100),
      account_id VARCHAR(100),
      provider_broker_identity VARCHAR(100),
      logical_account_key VARCHAR(255),
      account_type VARCHAR(20),
      account_currency VARCHAR(3),
      account_leverage INTEGER,
      status VARCHAR(30) NOT NULL DEFAULT 'CONNECTED',
      authorization_status VARCHAR(30) NOT NULL DEFAULT 'AUTHORIZED',
      credential_status VARCHAR(30) NOT NULL DEFAULT 'VALID',
      credential_generation INTEGER NOT NULL DEFAULT 0,
      credential_refresh_lease_expires_at TIMESTAMPTZ,
      credential_refresh_lease_owner VARCHAR(64),
      authorized_at TIMESTAMPTZ,
      authorization_revoked_at TIMESTAMPTZ,
      encrypted_credentials TEXT,
      credential_iv VARCHAR(32),
      credential_tag VARCHAR(48),
      encryption_key_id VARCHAR(255),
      last_health_check_at TIMESTAMPTZ,
      last_sync_at TIMESTAMPTZ,
      consecutive_failure_count INTEGER NOT NULL DEFAULT 0,
      last_error_message TEXT,
      demo_validated BOOLEAN NOT NULL DEFAULT false,
      live_trading_enabled BOOLEAN NOT NULL DEFAULT false,
      deleted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE trading.capital_budgets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      logical_account_key VARCHAR(255) NOT NULL,
      account_currency VARCHAR(3) NOT NULL,
      total_capital NUMERIC(18,8) NOT NULL,
      max_instrument_concentration NUMERIC(5,2),
      max_strategy_concentration NUMERIC(5,2),
      live_risk_policy_proposal JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, logical_account_key))`);

    await dataSource.query(`CREATE TABLE trading.capital_allocations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      trade_intent_id UUID NOT NULL,
      broker_connection_id UUID NOT NULL,
      logical_account_key VARCHAR(255) NOT NULL,
      account_currency VARCHAR(3) NOT NULL,
      instrument VARCHAR(30) NOT NULL,
      direction VARCHAR(4) NOT NULL,
      strategy_code VARCHAR(100),
      allocated_lots NUMERIC(10,4) NOT NULL,
      allocated_capital NUMERIC(18,8) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
      sizing_inputs JSONB NOT NULL,
      released_reason VARCHAR(60),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (trade_intent_id))`);

    await dataSource.query(`CREATE TABLE broker.broker_accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      broker_connection_id UUID NOT NULL UNIQUE,
      balance VARCHAR(50) NOT NULL DEFAULT '0',
      equity VARCHAR(50) NOT NULL DEFAULT '0',
      margin VARCHAR(50) NOT NULL DEFAULT '0',
      free_margin VARCHAR(50) NOT NULL DEFAULT '0',
      margin_level VARCHAR(50) NOT NULL DEFAULT '0',
      currency VARCHAR(3),
      leverage INTEGER,
      open_positions_count INTEGER,
      synced_at TIMESTAMPTZ,
      last_snapshot_generation INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await dataSource.query(`CREATE TABLE broker.broker_account_snapshots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      connection_id UUID NOT NULL,
      generation INTEGER NOT NULL,
      provider_observed_at TIMESTAMPTZ,
      accepted_at TIMESTAMPTZ NOT NULL,
      balance VARCHAR(50),
      equity VARCHAR(50),
      margin VARCHAR(50),
      free_margin VARCHAR(50),
      margin_level VARCHAR(50),
      leverage INTEGER,
      open_positions_count INTEGER,
      currency VARCHAR(3),
      source VARCHAR(50) NOT NULL,
      provider_account_identity VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (connection_id, generation))`);

    const migrationRunner = dataSource.createQueryRunner();
    try {
      await new AddCountedBrokerPositionIdentities1796270006000().up(migrationRunner);
      await new CreateDailyLossProtectionDecisions1796280000000().up(migrationRunner);
      await new CreateLiveDailyLossRecovery1796280001000().up(migrationRunner);
    } finally {
      await migrationRunner.release();
    }

    // ── Durable truth seed: budget, LIVE connection, risk profile ──────
    await dataSource.query(
      `INSERT INTO trading.capital_budgets
         (user_id, logical_account_key, account_currency, total_capital)
       VALUES ($1, $2, 'USD', '10000')`,
      [USER, KEY],
    );
    await dataSource.query(
      `INSERT INTO broker.broker_connections
         (id, user_id, broker_id, provider_broker_identity, logical_account_key,
          account_type, account_currency, account_leverage, live_trading_enabled)
       VALUES ($1, $2, 'pepperstone-ctrader', 'pepperstone', $3, 'LIVE', 'USD', 30, true)`,
      [CONN, USER, KEY],
    );
    await dataSource.query(
      `INSERT INTO broker.broker_accounts
         (broker_connection_id, balance, equity, free_margin, currency, open_positions_count, synced_at, last_snapshot_generation)
       VALUES ($1, '1000.00', '1000.00', '950.00', 'USD', 0, NOW() - interval '100 milliseconds', 1)`,
      [CONN],
    );

    const brokerService = {
      findConnectionById: jest.fn().mockResolvedValue({
        id: CONN,
        userId: USER,
        logicalAccountKey: KEY,
      }),
      getBrokerAccountState: jest.fn().mockResolvedValue({
        balance: '1000.00',
        equity: '1000.00',
        freeMargin: '950.00',
        currency: 'USD',
      }),
    };
    service = new AllocationService(
      dataSource,
      brokerService as unknown as BrokerService,
      dataSource.getRepository(CapitalAllocation),
      dataSource.getRepository(CapitalBudget),
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      // Disposable database contract: leave nothing behind for other specs.
      for (const table of [
        'trading.daily_loss_protection_settings_audit',
        'trading.daily_loss_protection_settings',
        'trading.live_daily_loss_recovery_approvals',
        'trading.daily_loss_protection_requests',
        'trading.daily_loss_protection_decisions',
        'trading.capital_allocations',
        'trading.capital_budgets',
        'trading.trade_intents',
        'trading.trades',
        'trading.orders',
        'trading.risk_profiles',
        'broker.broker_connections',
        'broker.broker_accounts',
        'broker.broker_account_snapshots',
      ]) {
        await dataSource.query(`DROP TABLE IF EXISTS ${table}`);
      }
      await dataSource.query(
        'DROP FUNCTION IF EXISTS trading.reject_daily_loss_protection_decision_mutation()',
      );
      await dataSource.destroy();
    }
  });

  /** Seed one intent (status CREATED unless overridden) in durable truth. */
  const seedIntent = async (label: string, status = 'CREATED') => {
    await dataSource.query(
      `INSERT INTO trading.trade_intents
         (id, user_id, intent_key, broker_connection_id, logical_account_key,
          instrument, direction, status)
       VALUES ($1, $2, $3, $4, $5, 'EURUSD', 'BUY', $6)`,
      [uuid(label), USER, `ik-${label}`, CONN, KEY, status],
    );
  };

  /** Attach an OPEN trade with broker identity to an intent's allocation. */
  const seedOpenTrade = async (
    label: string,
    positionId: string,
    openedAtSql: string,
    status = 'OPEN',
  ) => {
    await dataSource.query(
      `INSERT INTO trading.trades
         (trade_intent_id, broker_connection_id, user_id, status, external_position_id, opened_at)
       VALUES ($1, $2, $3, $4, $5, ${openedAtSql})`,
      [uuid(label), CONN, USER, status, positionId],
    );
  };

  /** Insert the counted AUTHORITY snapshot generation (monotonic). */
  const seedCountedSnapshot = async (
    generation: number,
    count: number,
    observedAtSql: string,
    acceptedAtSql: string,
    positionIdsJson: string | null = null,
  ) => {
    await dataSource.query(
      `INSERT INTO broker.broker_account_snapshots
         (connection_id, generation, provider_observed_at, accepted_at,
          balance, equity, currency, open_positions_count, source, provider_position_ids)
       VALUES ($1, $2, ${observedAtSql}, ${acceptedAtSql}, '1000.00', '1000.00', 'USD', $3, 'state-reconciliation', $4)`,
      [CONN, generation, count, positionIdsJson],
    );
  };

  const allocationRows = async () =>
    dataSource.query(
      `SELECT trade_intent_id, status FROM trading.capital_allocations
       WHERE user_id = $1 AND logical_account_key = $2 ORDER BY created_at`,
      [USER, KEY],
    );

  beforeEach(async () => {
    await dataSource.query('DELETE FROM trading.daily_loss_protection_settings');
    await dataSource.query('DELETE FROM trading.capital_allocations');
    await dataSource.query('DELETE FROM trading.trades');
    await dataSource.query('DELETE FROM trading.orders');
    await dataSource.query('DELETE FROM trading.trade_intents');
    await dataSource.query('DELETE FROM trading.risk_profiles');
    await dataSource.query('DELETE FROM broker.broker_account_snapshots');
    await dataSource.query(
      `UPDATE broker.broker_accounts
       SET open_positions_count = 0, synced_at = NOW() - interval '100 milliseconds'`,
    );
  });

  it('enforces cost-inclusive gross loss at the exact LIVE threshold, while Disabled does not affect capacity rules', async () => {
    await dataSource.query(
      `INSERT INTO trading.daily_loss_protection_settings
          (user_id,broker_connection_id,logical_account_key,account_currency,account_type,mode,configured_daily_loss_usd,acknowledged,verification_method)
        VALUES ($1,$2,$3,'USD','LIVE','AUTOMATIC_PROTECTION',20,true,'STEP_UP')`,
      [USER, CONN, KEY],
    );
    await dataSource.query(
      `INSERT INTO trading.trades (user_id,broker_connection_id,logical_account_key,status,closed_at,realised_pnl,commission,swap)
        VALUES ($1,$2,$3,'CLOSED',NOW(),-19,-0.75,-0.25), ($1,$2,$3,'CLOSED',NOW(),200,0,0)`,
      [USER, CONN, KEY],
    );
    await seedIntent('threshold');
    const request = { intent: intent('threshold'), logicalAccountKey: KEY, sized: sized('100') };
    await expect(service.resolveOrAllocate(request)).rejects.toMatchObject({
      code: 'ALLOCATION_LIVE_MICRO_DAILY_LOSS',
    });
    expect(await allocationRows()).toHaveLength(0);
    await dataSource.query(
      "UPDATE trading.daily_loss_protection_settings SET mode='DISABLED' WHERE user_id=$1 AND broker_connection_id=$2",
      [USER, CONN],
    );
    await expect(service.resolveOrAllocate(request)).resolves.toMatchObject({ status: 'ACTIVE' });
  });

  it('admits exactly the reviewed capacity under REAL concurrent transactions (advisory lock)', async () => {
    // Approved reviewed capacity 2 on a profile revision the envelope pins.
    await dataSource.query(
      `INSERT INTO trading.risk_profiles
         (user_id, risk_acknowledgement_accepted, revision, approved_live_risk_policy)
       VALUES ($1, true, 7, $2)`,
      [USER, JSON.stringify(approvedPolicyRecord(2))],
    );
    const sizedPosition = sized('100', 7);
    for (const id of ['r1', 'r2', 'r3']) {
      await seedIntent(id);
    }
    // Fresh counted snapshot: dispatched 1 s ago, count 0.
    await seedCountedSnapshot(1, 0, `NOW() - interval '1 second'`, `NOW() - interval '1 second'`);

    const results = await Promise.allSettled([
      service.resolveOrAllocate({
        intent: intent('r1'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
      service.resolveOrAllocate({
        intent: intent('r2'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
      service.resolveOrAllocate({
        intent: intent('r3'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY',
    });
    // Exactly two durable rows, both ACTIVE — the count-check-INSERT is
    // atomic under the real advisory lock.
    const rows = await allocationRows();
    expect(rows).toHaveLength(2);
    expect(rows.every((r: { status: string }) => r.status === 'ACTIVE')).toBe(true);
  });

  it('keeps the certified capacity-1 pilot typed rejection under real transactions', async () => {
    // No approved policy — the certified single-position pilot.
    await dataSource.query(
      `INSERT INTO trading.risk_profiles (user_id, risk_acknowledgement_accepted, revision)
       VALUES ($1, true, 1)`,
      [USER],
    );
    const one = sized('100');
    await seedIntent('c1');
    await seedIntent('c2');
    const first = await service.resolveOrAllocate({
      intent: intent('c1'),
      logicalAccountKey: KEY,
      sized: one,
    });
    expect(first.status).toBe('ACTIVE');
    await expect(
      service.resolveOrAllocate({ intent: intent('c2'), logicalAccountKey: KEY, sized: one }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION' });
  });

  it('F1 window: a fill between fetch dispatch and snapshot accept is NOT a mirror (no under-count)', async () => {
    await dataSource.query(
      `INSERT INTO trading.risk_profiles
         (user_id, risk_acknowledgement_accepted, revision, approved_live_risk_policy)
       VALUES ($1, true, 7, $2)`,
      [USER, JSON.stringify(approvedPolicyRecord(3))],
    );
    const sizedPosition = sized('100', 7);
    await seedIntent('w1');
    // Baseline counted snapshot so the FIRST admission has provable evidence.
    await seedCountedSnapshot(1, 0, `NOW() - interval '1 second'`, `NOW() - interval '1 second'`);
    const admitted = await service.resolveOrAllocate({
      intent: intent('w1'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    expect(admitted.status).toBe('ACTIVE');

    // The trade FILLED 2 s ago with broker identity; the provider fetch was
    // DISPATCHED 5 s ago and the snapshot was ACCEPTED 100 ms ago. The
    // provider counted 2 positions at dispatch — both genuinely older — so
    // the window fill is NOT inside the count, even though opened_at ≤
    // synced_at (the flawed r2 proof).
    await seedOpenTrade('w1', 'pos-w1', `NOW() - interval '2 seconds'`);
    await seedCountedSnapshot(
      2,
      2,
      `NOW() - interval '5 seconds'`,
      `NOW() - interval '100 milliseconds'`,
      '["external-1","external-2"]',
    );
    await dataSource.query(
      `UPDATE broker.broker_accounts
       SET open_positions_count = 2, synced_at = NOW() - interval '100 milliseconds'`,
    );

    await seedIntent('w2');
    await expect(
      service.resolveOrAllocate({
        intent: intent('w2'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
  });

  it('the actual snapshot writer persists exact identity evidence in the migrated PostgreSQL table', async () => {
    const snapshots = new BrokerAccountSnapshotService(
      dataSource.getRepository(BrokerAccountSnapshot),
      dataSource.getRepository(BrokerAccount),
      dataSource,
    );
    const observed = {
      connectionId: CONN,
      balance: '1000.00',
      equity: '1000.00',
      margin: '0.00',
      freeMargin: '1000.00',
      marginLevel: '0.00',
      leverage: 30,
      openPositionsCount: 2,
      currency: 'USD',
      providerObservedAt: new Date(),
      providerAccountIdentity: 'account-pg',
      source: 'state-reconciliation',
    };
    const accepted = await snapshots.acceptSnapshot({
      ...observed,
      providerPositionIds: ['p-one', 'p-two'],
    });
    expect(accepted.accepted && accepted.snapshot.providerPositionIdsJson).toBe(
      '["p-one","p-two"]',
    );
    const duplicate = await snapshots.acceptSnapshot({
      ...observed,
      providerPositionIds: ['p-one', 'p-one'],
    });
    expect(duplicate.accepted && duplicate.snapshot.providerPositionIdsJson).toBeNull();
    const rows = await dataSource.query(
      'SELECT generation, provider_position_ids FROM broker.broker_account_snapshots WHERE connection_id=$1 ORDER BY generation',
      [CONN],
    );
    expect(rows).toEqual([
      { generation: 1, provider_position_ids: '["p-one","p-two"]' },
      { generation: 2, provider_position_ids: null },
    ]);
  });

  it('old local OPEN with different same-count broker ID consumes an independent real PG slot', async () => {
    await dataSource.query(
      `INSERT INTO trading.risk_profiles
         (user_id, risk_acknowledgement_accepted, revision, approved_live_risk_policy)
       VALUES ($1, true, 7, $2)`,
      [USER, JSON.stringify(approvedPolicyRecord(2))],
    );
    const sizedPosition = sized('100', 7);
    await seedIntent('wrong-id');
    await seedCountedSnapshot(
      1,
      0,
      `NOW() - interval '1 second'`,
      `NOW() - interval '1 second'`,
      '[]',
    );
    await service.resolveOrAllocate({
      intent: intent('wrong-id'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    await seedOpenTrade('wrong-id', 'local-pos', `NOW() - interval '10 seconds'`);
    await seedCountedSnapshot(
      2,
      1,
      `NOW() - interval '5 seconds'`,
      `NOW() - interval '100 milliseconds'`,
      '["other-pos"]',
    );
    await seedIntent('wrong-next');
    await expect(
      service.resolveOrAllocate({
        intent: intent('wrong-next'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
  });

  it('a fill PROVEN before the fetch dispatch deduplicates into the provider count', async () => {
    await dataSource.query(
      `INSERT INTO trading.risk_profiles
         (user_id, risk_acknowledgement_accepted, revision, approved_live_risk_policy)
       VALUES ($1, true, 7, $2)`,
      [USER, JSON.stringify(approvedPolicyRecord(3))],
    );
    const sizedPosition = sized('100', 7);
    await seedIntent('p1');
    await seedCountedSnapshot(1, 0, `NOW() - interval '1 second'`, `NOW() - interval '1 second'`);
    await service.resolveOrAllocate({
      intent: intent('p1'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    // Filled 10 s ago — provably before the 5 s-ago dispatch.
    await seedOpenTrade('p1', 'pos-p1', `NOW() - interval '10 seconds'`);
    await seedCountedSnapshot(
      2,
      2,
      `NOW() - interval '5 seconds'`,
      `NOW() - interval '100 milliseconds'`,
      '["pos-p1","external"]',
    );
    await dataSource.query(
      `UPDATE broker.broker_accounts
       SET open_positions_count = 2, synced_at = NOW() - interval '100 milliseconds'`,
    );

    await seedIntent('p2');
    const second = await service.resolveOrAllocate({
      intent: intent('p2'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    expect(second.status).toBe('ACTIVE'); // 2 + 0 unproven = 2, +1 ≤ 3
    // One slot beyond: 2 + 1 (p2 in flight) = 3 → the next does not fit.
    await seedIntent('p3');
    await expect(
      service.resolveOrAllocate({
        intent: intent('p3'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
  });

  it('a CLOSED trade releases its slot on real durable truth', async () => {
    await dataSource.query(
      `INSERT INTO trading.risk_profiles
         (user_id, risk_acknowledgement_accepted, revision, approved_live_risk_policy)
       VALUES ($1, true, 7, $2)`,
      [USER, JSON.stringify(approvedPolicyRecord(2))],
    );
    const sizedPosition = sized('100', 7);
    await seedIntent('x1');
    await seedCountedSnapshot(1, 0, `NOW() - interval '1 second'`, `NOW() - interval '1 second'`);
    await service.resolveOrAllocate({
      intent: intent('x1'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    await seedOpenTrade('x1', 'pos-x1', `NOW() - interval '10 seconds'`);
    await seedCountedSnapshot(
      2,
      1,
      `NOW() - interval '5 seconds'`,
      `NOW() - interval '100 milliseconds'`,
      '["pos-x1"]',
    );
    await dataSource.query(
      `UPDATE broker.broker_accounts
       SET open_positions_count = 1, synced_at = NOW() - interval '100 milliseconds'`,
    );
    // At capacity (1 mirrored + this candidate = 2 ≤ 2) — admitted.
    await seedIntent('x2');
    const second = await service.resolveOrAllocate({
      intent: intent('x2'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    expect(second.status).toBe('ACTIVE');
    // Now full: 1 + 1 = 2, next does not fit.
    await seedIntent('x3');
    await expect(
      service.resolveOrAllocate({
        intent: intent('x3'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    // The broker position closed and the local trade converged to CLOSED —
    // the mirror slot disappears and capacity is available again.
    await dataSource.query(
      `UPDATE trading.trades SET status = 'CLOSED', closed_at = NOW() WHERE trade_intent_id = $1`,
      [uuid('x1')],
    );
    await seedCountedSnapshot(3, 0, `NOW() - interval '2 seconds'`, `NOW() - interval '1 second'`);
    await dataSource.query(
      `UPDATE broker.broker_accounts
       SET open_positions_count = 0, synced_at = NOW() - interval '1 second'`,
    );
    const fourth = await service.resolveOrAllocate({
      intent: intent('x3'),
      logicalAccountKey: KEY,
      sized: sizedPosition,
    });
    expect(fourth.status).toBe('ACTIVE');
  });
});
