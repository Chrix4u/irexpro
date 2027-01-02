/**
 * Engine runtime driver — REAL migrated PostgreSQL + broker simulation
 * (architect re-review P0 "runtime DB contract" / "monetary valuation" /
 * "recovery facts" / "data integrity").
 *
 * Every pass of the production driver (tick, finalized-candle, monitor) is
 * invoked against the real entity-derived trading schema with real engine
 * services (registry, concurrency coordinator with pg_advisory locks,
 * verified valuation, RSE/ESE, Smart Recovery Manager, exit arbitration) and
 * a simulated broker (quotes, proven instrument specifications, account
 * state, close fills). Nothing in here mocks the defect under test.
 */

import { createEnginePgHarness, type EnginePgHarness } from './testing/engine-pg-harness';
import { EngineRuntimeDriverService } from './engine-runtime-driver.service';
import { EngineRegistryService } from './engine-registry.service';
import { EngineConcurrencyService } from './engine-concurrency.service';
import { EngineValuationService } from './engine-valuation.service';
import { ExitArbitrationService } from './exit-arbitration.service';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import { RseEngineService } from './rse/rse-engine.service';
import { EseEngineService } from './ese/ese-engine.service';
import { SmartRecoveryManagerService } from './recovery/smart-recovery-manager.service';
import { MicroApgShadowObserverService } from '../apg/micro/micro-apg-shadow-observer.service';
import { EngineShadowCounterfactualService } from './shadow/engine-shadow-counterfactual.service';
import { ProviderQuoteCandleStoreService } from '../../market-data/services/provider-quote-candle-store.service';
import type { BrokerService } from '../../broker/broker.service';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import { EngineSlotReservationEntity } from './entities/engine-slot-reservation.entity';
import { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import { EngineCloseIntentEntity } from './entities/engine-close-intent.entity';
import { SmartRecoveryStateEntity } from './recovery/smart-recovery-state.entity';
import { RseDecisionEvidenceEntity } from './rse/rse-evidence.entity';
import { EseDecisionEvidenceEntity } from './ese/ese-evidence.entity';
import { ApgMicroShadowEvidenceEntity } from '../apg/micro/apg-micro-evidence.entity';
import { EngineShadowCounterfactualEntity } from './shadow/engine-shadow-counterfactual.entity';
import { computeRseFeatures } from './rse/rse-features';
import {
  evaluateRseEntry,
  RSE_ENTRY_POLICY_DEFAULTS,
  RSE_NEUTRAL_HTF,
} from './rse/rse-entry-policy';
import { parseEngineConfig } from './engine-config-parser';
import { TradeDirection } from '../../execution/entities/trade.entity';

describe('engine runtime driver (real migrated PostgreSQL + broker simulation)', () => {
  let h: EnginePgHarness;
  let driver: EngineRuntimeDriverService;
  let rse: RseEngineService;
  let recovery: SmartRecoveryManagerService;
  let counterfactual: EngineShadowCounterfactualService;
  let signals: { receiveSignal: jest.Mock };
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    h = await createEnginePgHarness();
  });

  afterAll(async () => {
    await h.destroy();
  });

  beforeEach(async () => {
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    process.env.IREXPRO_ESE_MODE = 'DEMO_ACTIVE';
    process.env.IREXPRO_RSE_INSTRUMENTS = 'EURUSD';
    process.env.IREXPRO_ESE_INSTRUMENTS = 'EURUSD';
    delete process.env.IREXPRO_APG_MICRO_MODE;
    h.broker.quotes.clear();
    h.broker.specs.clear();
    h.broker.conversions.clear();
    h.broker.closeCalls.length = 0;
    h.broker.closeOutcome = { mode: 'CLOSED' };
    h.broker.accountState = {
      balance: '10000.00',
      equity: '10000.00',
      freeMargin: '9000.00',
      currency: 'USD',
    };
    h.broker.setFxSpec('EURUSD');
    h.broker.setFxSpec('USDJPY');
    specClockOverride = null;
    for (const table of [
      'trading.engine_close_intents',
      'trading.exit_arbitration_decisions',
      'trading.smart_recovery_states',
      'trading.rse_decision_evidence',
      'trading.ese_decision_evidence',
      'trading.engine_shadow_counterfactuals',
      'trading.apg_micro_shadow_evidence',
      'trading.engine_slot_reservations',
      'trading.engine_runtime_configs',
      'trading.trades',
      'market_data.provider_quote_candles',
    ]) {
      await h.db.query(`DELETE FROM ${table}`);
    }
    await h.seedEngineConfig('STANDARD_AI', true);
    await h.seedEngineConfig('RAPID_SCALPING', true);
    await h.seedEngineConfig('EXTENDED_SCALPING', true);
    ({ driver, rse, recovery, counterfactual, signals } = buildDriver(h));
  });

  afterAll(() => {
    process.env = { ...originalEnv };
  });

  /** Spec-level receipt clock override (null = real time). */
  let specClockOverride: number | null = null;

  function buildDriver(
    harness: EnginePgHarness,
    options: {
      receiptClock?: () => number;
      store?: ProviderQuoteCandleStoreService;
    } = {},
  ) {
    const db = harness.db;
    const brokerService = harness.broker.asBrokerService();
    const registry = new EngineRegistryService(db.getRepository(EngineRuntimeConfigEntity));
    const concurrency = new EngineConcurrencyService(
      db,
      db.getRepository(EngineSlotReservationEntity),
      db.getRepository(EngineRuntimeConfigEntity),
    );
    const valuation = new EngineValuationService(brokerService, harness.broker.asFxConversion());
    const execution = harness.broker.asExecutionService();
    const eventBus = { subscribe: jest.fn(() => () => undefined) };
    const arbitration = new ExitArbitrationService(
      db,
      db.getRepository(ExitArbitrationDecisionEntity),
      db.getRepository(EngineCloseIntentEntity),
      execution as never,
      new EngineOwnershipGuard(),
      eventBus as never,
    );
    const sig = { receiveSignal: jest.fn(async () => ({ outcome: 'EXECUTION_SUCCEEDED' })) };
    const cfRepo = db.getRepository(EngineShadowCounterfactualEntity);
    const cf = new EngineShadowCounterfactualService(cfRepo, valuation);
    const rseSvc = new RseEngineService(
      sig as never,
      execution as never,
      registry,
      concurrency,
      arbitration,
      new EngineOwnershipGuard(),
      valuation,
      cf,
      db.getRepository(RseDecisionEvidenceEntity),
    );
    const eseSvc = new EseEngineService(
      sig as never,
      execution as never,
      registry,
      concurrency,
      arbitration,
      new EngineOwnershipGuard(),
      valuation,
      cf,
      db.getRepository(EseDecisionEvidenceEntity),
    );
    const recoverySvc = new SmartRecoveryManagerService(
      execution as never,
      registry,
      arbitration,
      new EngineOwnershipGuard(),
      db.getRepository(SmartRecoveryStateEntity),
      db,
    );
    const microApg = new MicroApgShadowObserverService(
      db.getRepository(ApgMicroShadowEvidenceEntity),
    );
    const store = options.store ?? new ProviderQuoteCandleStoreService(db);
    const drv = new EngineRuntimeDriverService(
      db,
      brokerService,
      store,
      registry,
      concurrency,
      valuation,
      rseSvc,
      eseSvc,
      recoverySvc,
      microApg,
      cf,
      db.getRepository(SmartRecoveryStateEntity),
      db.getRepository(EngineRuntimeConfigEntity),
      options.receiptClock ?? (() => specClockOverride ?? Date.now()),
    );
    return { driver: drv, rse: rseSvc, recovery: recoverySvc, counterfactual: cf, signals: sig };
  }

  const now = () => new Date();

  // ── P0 runtime DB contract ────────────────────────────────────────────────

  it('runs all three driver passes against the real migrated schema (fill_price / lot_size / opened_at columns)', async () => {
    await h.insertTrade({ fillPrice: '1.08000', lotSize: '0.01' });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.tickPass();
    await driver.candlePass();
    await driver.monitorPass();
    const status = driver.status();
    expect(status.lastTickPassAt).not.toBeNull();
    expect(status.lastCandlePassAt).not.toBeNull();
    expect(status.lastMonitorPassAt).not.toBeNull();
    expect(status.ticksFed).toBeGreaterThanOrEqual(1);
    expect(status.monitorPasses).toBe(1);
    expect(status.containedErrors).toBe(0);
    expect(status.lastPassFailure).toBeNull();
    // The real column names are the only ones the driver ever references.
    const cols = await h.db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='trading' AND table_name='trades' AND column_name IN ('entry_price','fill_price','requested_entry_price','lot_size','opened_at') ORDER BY column_name`,
    );
    expect(cols.map((c: { column_name: string }) => c.column_name)).toEqual([
      'fill_price',
      'lot_size',
      'opened_at',
      'requested_entry_price',
    ]);
  });

  it('a position WITHOUT a confirmed fill is UNMONITORABLE — skipped and counted, never valued with a zero substitute', async () => {
    await h.insertTrade({ status: 'PENDING' as never, fillPrice: null, openedAt: null });
    h.broker.setQuote('EURUSD', '1.09000', '1.09010', now()); // would be a huge "profit" at a zero entry
    await driver.monitorPass();
    expect(driver.status().unmonitorablePositions).toBe(1);
    expect(h.broker.closeCalls).toHaveLength(0);
    const intents = await h.db.getRepository(EngineCloseIntentEntity).find();
    expect(intents).toHaveLength(0);
  });

  it('a position with a non-positive lot size is UNMONITORABLE', async () => {
    await h.insertTrade({ lotSize: '0' });
    h.broker.setQuote('EURUSD', '1.09000', '1.09010', now());
    await driver.monitorPass();
    expect(driver.status().unmonitorablePositions).toBe(1);
    expect(h.broker.closeCalls).toHaveLength(0);
  });

  it('top-level pass failures are contained, observable and retry-safe (the loop keeps running)', async () => {
    jest.useFakeTimers();
    try {
      const scheduler = (
        driver as unknown as {
          scheduleContained: (
            name: string,
            pass: () => Promise<void>,
            ms: number,
          ) => ReturnType<typeof setInterval>;
        }
      ).scheduleContained.bind(driver);
      let calls = 0;
      const pass = jest.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('simulated database outage');
      });
      const timer = scheduler('tick', pass, 1_000);
      jest.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(driver.status().containedErrors).toBe(1);
      expect(driver.status().lastPassFailure).toEqual(
        expect.objectContaining({
          pass: 'tick',
          error: expect.stringContaining('simulated database outage'),
        }),
      );
      jest.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(2); // retried on the next interval
      expect(driver.status().containedErrors).toBe(1);
      clearInterval(timer);
    } finally {
      jest.useRealTimers();
    }
  });

  // ── P0 monetary valuation ─────────────────────────────────────────────────

  it('harvest uses lots × contract size with signed costs and executable prices, and closes through the coordinator (CONFIRMED on broker CLOSED)', async () => {
    const trade = await h.insertTrade({
      direction: TradeDirection.BUY,
      fillPrice: '1.08000',
      lotSize: '0.01',
      commission: '-0.04',
      swap: '-0.01',
    });
    // BUY exits at BID: 0.01 lots × 100,000 = 1,000 units; (1.08500 − 1.08000) × 1000 = 5.00 gross.
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    expect(h.broker.closeCalls[0]!.reason).toBe('AI_CLOSE_SIGNAL');
    const persisted = await h.db.getRepository(SmartRecoveryStateEntity).find();
    expect(persisted).toHaveLength(0); // harvested, never handed off
    const intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent?.state).toBe('CONFIRMED');
    expect(intent?.attempts).toBe(1);
    expect(intent?.winnerSource).toBe('ENGINE_HARVEST');
    const row: Array<{ status: string; exit_price: string }> = await h.db.query(
      `SELECT status, exit_price::text FROM trading.trades WHERE id = $1`,
      [trade.id],
    );
    expect(row[0]!.status).toBe('CLOSED');
    expect(Number(row[0]!.exit_price)).toBe(1.085); // executable BID for a BUY exit
    const evidence = await h.db
      .getRepository(RseDecisionEvidenceEntity)
      .find({ where: { kind: 'HARVEST' } });
    const harvest = evidence.find((e) => (e.payload as { tradeId?: string }).tradeId === trade.id);
    expect(harvest).toBeDefined();
    expect(harvest!.payload).toEqual(
      expect.objectContaining({
        action: 'CLOSE_CONFIRMED',
        closeIntent: expect.objectContaining({ state: 'CONFIRMED', dispatched: true }),
      }),
    );
  });

  it('a SELL position is valued at the executable ASK (bid-for-both was the defect)', async () => {
    const trade = await h.insertTrade({
      direction: TradeDirection.SELL,
      fillPrice: '1.08000',
      lotSize: '0.01',
    });
    // SELL exits at ASK: (1.08000 − 1.07500) × 1000 = 5.00 gross — profitable only at the ASK side.
    h.broker.setQuote('EURUSD', '1.07490', '1.07500', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    const row: Array<{ exit_price: string }> = await h.db.query(
      `SELECT exit_price::text FROM trading.trades WHERE id = $1`,
      [trade.id],
    );
    expect(Number(row[0]!.exit_price)).toBe(1.075); // executable ASK for a SELL exit
  });

  it('unprovable contract size → valuation REFUSED, no money decision, position stays OPEN', async () => {
    h.broker.specs.clear(); // no proven EURUSD specification
    const trade = await h.insertTrade({});
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    await driver.monitorPass();
    expect(driver.status().valuationRefusals).toBeGreaterThanOrEqual(1);
    expect(h.broker.closeCalls).toHaveLength(0);
    const row: Array<{ status: string }> = await h.db.query(
      `SELECT status FROM trading.trades WHERE id = $1`,
      [trade.id],
    );
    expect(row[0]!.status).toBe('OPEN');
  });

  it('non-USD quote currency requires PROVEN conversion: USDJPY on a USD account is valued with the broker-native rate, refused without it', async () => {
    const trade = await h.insertTrade({
      instrument: 'USDJPY',
      fillPrice: '150.000',
      lotSize: '0.01',
      stopLoss: '149.500',
      takeProfit: '151.000',
    });
    // 0.01 lots × 100,000 = 1,000 units; (150.500 − 150.000) × 1000 = 500 JPY gross.
    h.broker.setQuote('USDJPY', '150.500', '150.510', now());
    await driver.monitorPass();
    // No USD/JPY conversion evidence yet → refused.
    expect(driver.status().valuationRefusals).toBeGreaterThanOrEqual(1);
    expect(h.broker.closeCalls).toHaveLength(0);

    // Broker-native conversion evidence (1 USD = 150 JPY → rate 0.006667 USD per JPY).
    h.broker.conversions.set('USD/JPY', '0.00666667');
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    const intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent?.state).toBe('CONFIRMED');
  });

  it('lot-sizing preference is propagated THROUGH the risk sizer (FIXED_LOTS → fixed lots; RISK_BASED → broker max lot)', async () => {
    const valuation = new EngineValuationService(
      h.broker.asBrokerService(),
      h.broker.asFxConversion(),
    );
    const fixed = await valuation.requestedLotUpperBound(h.userId, h.connectionId, 'EURUSD', {
      preference: 'FIXED_LOTS',
      fixedLots: '0.25',
    });
    expect(fixed).toEqual({ lots: 0.25, basis: 'USER_FIXED_LOTS' });
    const riskBased = await valuation.requestedLotUpperBound(h.userId, h.connectionId, 'EURUSD', {
      preference: 'RISK_BASED',
      fixedLots: '0.25',
    });
    expect(riskBased).toEqual({ lots: 50, basis: 'BROKER_MAX_LOT_RISK_ENGINE_SIZES' });
  });

  // ── P0 recovery facts ─────────────────────────────────────────────────────

  it('window-elapsed position is handed to the Smart Recovery Manager with COMPLETE, account-scoped facts', async () => {
    const trade = await h.insertTrade({
      openedAt: new Date(Date.now() - 120_000), // 30s window elapsed
      maxAdversePnl: '-0.80',
      maxFavorablePnl: '0.20',
    });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now()); // below target
    await driver.monitorPass();
    expect(driver.status().handoffsRegistered).toBe(1);
    const states = await h.db.getRepository(SmartRecoveryStateEntity).find();
    expect(states).toHaveLength(1);
    const state = states[0]!;
    expect(state.tradeId).toBe(trade.id);
    expect(state.accountType).toBe('DEMO');
    expect(state.logicalAccountKey).toBe(h.logicalAccountKey);
    expect(state.state).toBe('RECOVERY_MONITORING');
    expect(state.decisions).toBeGreaterThanOrEqual(1);
    expect(state.lastRationale).toEqual(expect.stringContaining('thesis'));
    expect(h.broker.closeCalls).toHaveLength(0); // monitored, not closed
  });

  it('the recovery capacity bound is ACCOUNT-SCOPED (another user/engine cannot trip it)', async () => {
    const mine = await h.insertTrade({
      openedAt: new Date(Date.now() - 120_000),
      engineCode: 'RAPID_SCALPING',
    });
    const recoveryRepo = h.db.getRepository(SmartRecoveryStateEntity);
    const other = recoveryRepo.create({
      tradeId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002',
      engine: 'RAPID_SCALPING',
      accountType: 'DEMO',
      logicalAccountKey: 'broker::demo::someone-else',
      instrument: 'EURUSD',
      state: 'RECOVERY_MONITORING',
      windowElapsedAt: new Date(),
      decisions: 0,
      lastRationale: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await recoveryRepo.save(other);
    const count = await recovery.accountRecoveryCount({
      tradeId: mine.id,
      userId: h.userId,
      accountType: 'DEMO',
      logicalAccountKey: h.logicalAccountKey,
      engine: 'RAPID_SCALPING',
      instrument: 'EURUSD',
      openedAtMs: 0,
      windowElapsedAtMs: 0,
      thesis: 'WEAKENED',
      netPnl: '0',
      targetNet: '1',
      maxAdverseExcursion: '0',
      maxFavorableExcursion: '0',
      spreadRatio: 1,
      riskHeadroomOk: true,
    });
    expect(count).toBe(0); // the other account's recovery is invisible to this scope
  });

  it('recovery disabled in config → no handoff (the engine keeps managing; broker SL/TP protect)', async () => {
    await h.db.query(`DELETE FROM trading.engine_runtime_configs WHERE engine = 'RAPID_SCALPING'`);
    await h.seedEngineConfig('RAPID_SCALPING', true, { recovery: { enabled: false } });
    await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.monitorPass();
    expect(driver.status().recoveryDisabledSkips).toBe(1);
    expect(await h.db.getRepository(SmartRecoveryStateEntity).count()).toBe(0);
  });

  it('a recovery state whose trade CLOSED through another path is reconciled to CLOSED_EXTERNAL', async () => {
    const trade = await h.insertTrade({ status: 'CLOSED' as never, closedAt: new Date() });
    const repo = h.db.getRepository(SmartRecoveryStateEntity);
    await repo.save(
      repo.create({
        tradeId: trade.id,
        userId: h.userId,
        engine: 'RAPID_SCALPING',
        accountType: 'DEMO',
        logicalAccountKey: h.logicalAccountKey,
        instrument: 'EURUSD',
        state: 'RECOVERY_MONITORING',
        windowElapsedAt: new Date(Date.now() - 60_000),
        decisions: 3,
        lastRationale: 'stale',
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    await driver.monitorPass();
    expect(driver.status().recoveryReconciled).toBe(1);
    const state = await repo.findOne({ where: { tradeId: trade.id } });
    expect(state!.state).toBe('CLOSED_EXTERNAL');
    expect(state!.lastRationale).toEqual(expect.stringContaining('CLOSED'));
  });

  it('recovery timeout closes protectively through the coordinator and applies the terminal state ONLY after broker confirmation', async () => {
    await h.db.query(`DELETE FROM trading.engine_runtime_configs WHERE engine = 'RAPID_SCALPING'`);
    await h.seedEngineConfig('RAPID_SCALPING', true, {
      recovery: { enabled: true, maxRecoverySeconds: 60 },
    });
    const trade = await h.insertTrade({ openedAt: new Date(Date.now() - 3_600_000) }); // window + recovery bound long elapsed
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());

    // 1) Ambiguous broker outcome: the close is dispatched but NOT confirmed.
    h.broker.closeOutcome = { mode: 'RECONCILIATION_PENDING' };
    await driver.monitorPass();
    const repo = h.db.getRepository(SmartRecoveryStateEntity);
    let state = await repo.findOne({ where: { tradeId: trade.id } });
    expect(state!.state).toBe('RECOVERY_MONITORING'); // never terminal on aspiration
    const intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent!.state).toBe('DISPATCHED');
    expect(intent!.winnerSource).toBe('RECOVERY_MANAGER_PROTECTIVE');
    expect(h.broker.closeCalls).toHaveLength(1);

    // 2) Broker confirms (trade CLOSED by reconciliation) → state converges.
    await h.db.query(
      `UPDATE trading.trades SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [trade.id],
    );
    await driver.monitorPass();
    state = await repo.findOne({ where: { tradeId: trade.id } });
    expect(state!.state).toBe('CLOSED_RECOVERY_TIMEOUT');
    const confirmed = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(confirmed!.state).toBe('CONFIRMED');
  });

  // ── P0 close coordination: restart safety through the REAL driver ─────────

  it('restart safety: a DISPATCHED intent left by a crashed pass is re-dispatched after the grace window (exactly one more close)', async () => {
    const trade = await h.insertTrade({});
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    h.broker.closeOutcome = { mode: 'NULL' }; // crash-like: dispatch happened, no result
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    let intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent!.state).toBe('DISPATCHED');
    expect(intent!.attempts).toBe(1);

    // "Restart": a brand-new driver instance over the same database.
    h.broker.closeOutcome = { mode: 'CLOSED' };
    const later = new Date(Date.now() + 60_000); // beyond the 15s grace
    // The restarted process's receipt clock reads the later instant.
    const restarted = buildDriver(h, { receiptClock: () => later.getTime() }).driver;
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', later);
    await restarted.monitorPass(later);
    expect(h.broker.closeCalls).toHaveLength(2); // one safe retry, not a storm
    intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent!.state).toBe('CONFIRMED');
    expect(intent!.attempts).toBe(2);
  });

  // ── P0 data integrity ─────────────────────────────────────────────────────

  it('broker-finalized contiguous candles are evaluated; provisional (non-finalized) candles make the pass WAIT and retry', async () => {
    // The newest CLOSED bucket is the minute that started one minute ago
    // (the current minute is still forming and is never evaluated).
    // Pin the pass clock to the fixture instant so a minute rollover between
    // fixture setup and the pass can never move the expected bucket.
    const fixedNow = new Date();
    const newestClosed = Math.floor((fixedNow.getTime() - 2_000) / 60_000) * 60_000 - 60_000;
    const buckets = Array.from({ length: 6 }, (_, i) => new Date(newestClosed - (5 - i) * 60_000));
    for (const [i, bucket] of buckets.entries()) {
      await h.insertCandle({
        instrument: 'EURUSD',
        bucketTime: bucket,
        open: String(1.08 + i * 0.0002),
        high: String(1.0805 + i * 0.0002),
        low: String(1.0795 + i * 0.0002),
        close: String(1.0802 + i * 0.0002),
        finalized: i < 5, // newest CLOSED bucket still provisional
      });
    }
    await driver.candlePass(fixedNow);
    expect(driver.status().candleFinalizationWaits).toBeGreaterThanOrEqual(1);
    expect(driver.status().candleEvaluations).toBe(0);

    // The collector's finalization pass lands.
    await h.insertCandle({
      instrument: 'EURUSD',
      bucketTime: buckets[5]!,
      open: '1.0810',
      high: '1.0815',
      low: '1.0805',
      close: '1.0812',
      finalized: true,
    });
    await driver.candlePass(new Date(fixedNow.getTime() + 1_000));
    expect(driver.status().candleEvaluations).toBe(1);
  });

  it('a gap in the finalized history (missing minute) is never evaluated across', async () => {
    const fixedNow = new Date();
    const newestClosed = Math.floor((fixedNow.getTime() - 2_000) / 60_000) * 60_000 - 60_000;
    // Five finalized candles, then a GAP, then the newest closed bucket.
    for (let i = 0; i < 5; i += 1) {
      await h.insertCandle({
        instrument: 'EURUSD',
        bucketTime: new Date(newestClosed - (7 - i) * 60_000),
        open: '1.0800',
        high: '1.0805',
        low: '1.0795',
        close: '1.0801',
        finalized: true,
      });
    }
    await h.insertCandle({
      instrument: 'EURUSD',
      bucketTime: new Date(newestClosed),
      open: '1.0800',
      high: '1.0805',
      low: '1.0795',
      close: '1.0801',
      finalized: true,
    });
    await driver.candlePass(fixedNow);
    expect(driver.status().candleEvaluations).toBe(0);
    expect(driver.status().candleFinalizationWaits).toBeGreaterThanOrEqual(1);
  });

  it('quotes are validated against the RECEIPT clock: a stale provider timestamp is refused, never "now"-substituted', async () => {
    await h.insertTrade({});
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', new Date(Date.now() - 30_000)); // 30s old
    await driver.monitorPass();
    expect(driver.status().staleQuoteRefusals).toBeGreaterThanOrEqual(1);
    expect(h.broker.closeCalls).toHaveLength(0);

    // Fresh quote → the same position is valued and harvested.
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
  });

  // ── order-free counterfactual SHADOW cohort ───────────────────────────────

  it('SHADOW entries become durable counterfactuals whose lifecycle is marked from real quotes (no broker order)', async () => {
    process.env.IREXPRO_RSE_MODE = 'SHADOW';
    process.env.IREXPRO_ESE_MODE = 'DISABLED';
    const config = parseEngineConfig('RAPID_SCALPING', {});
    const decisionId = 'cf-decision-1';
    const recorded = await counterfactual.recordEntry({
      decisionId,
      userId: h.userId,
      brokerConnectionId: h.connectionId,
      engineCode: 'RAPID_SCALPING',
      instrument: 'EURUSD',
      direction: 'BUY',
      lots: '0.01',
      bid: '1.08000',
      ask: '1.08010',
      stopLoss: '1.07500',
      takeProfit: '1.08500',
      targetNet: null, // resolved with the verified valuation inside the service
      profitTarget: config.profitTarget,
      harvestWindowSeconds: config.window.harvestWindowSeconds,
      maxRecoverySeconds: config.recovery.maxRecoverySeconds,
      accountCurrency: 'USD',
      sizingBasis: 'USER_FIXED_LOTS',
      nowMs: Date.now(),
    });
    expect(recorded).toBe(true);
    // Idempotent on decision_id.
    expect(
      await counterfactual.recordEntry({
        decisionId,
        userId: h.userId,
        brokerConnectionId: h.connectionId,
        engineCode: 'RAPID_SCALPING',
        instrument: 'EURUSD',
        direction: 'BUY',
        lots: '0.01',
        bid: '1.08000',
        ask: '1.08010',
        stopLoss: '1.07500',
        takeProfit: '1.08500',
        targetNet: null,
        profitTarget: config.profitTarget,
        harvestWindowSeconds: config.window.harvestWindowSeconds,
        maxRecoverySeconds: config.recovery.maxRecoverySeconds,
        accountCurrency: 'USD',
        sizingBasis: 'USER_FIXED_LOTS',
        nowMs: Date.now(),
      }),
    ).toBe(false);

    const repo = h.db.getRepository(EngineShadowCounterfactualEntity);
    const row = (await repo.findOne({ where: { decisionId } }))!;
    expect(row.state).toBe('OPEN');
    expect(row.units).toBe('1000.00000000'); // 0.01 lots × 100,000 — never lots-as-units
    expect(row.targetNet).not.toBeNull();

    // Real quote beyond the take-profit → terminal TAKE_PROFIT, no order.
    h.broker.setQuote('EURUSD', '1.08600', '1.08610', now());
    await driver.monitorPass();
    expect(driver.status().counterfactualMarks).toBe(1);
    const marked = (await repo.findOne({ where: { decisionId } }))!;
    expect(marked.state).toBe('TAKE_PROFIT');
    expect(marked.closedAt).not.toBeNull();
    expect(marked.observations).toBe(1);
    expect(h.broker.closeCalls).toHaveLength(0);
    expect(await h.db.getRepository(EngineCloseIntentEntity).count()).toBe(0);
  });

  it('the micro-APG SHADOW observer sees the counterfactual cohort (order-free research evidence)', async () => {
    process.env.IREXPRO_RSE_MODE = 'SHADOW';
    process.env.IREXPRO_ESE_MODE = 'DISABLED';
    process.env.IREXPRO_APG_MICRO_MODE = 'SHADOW';
    const config = parseEngineConfig('RAPID_SCALPING', {});
    // Feed the RSE tick window so the observer has features.
    for (let i = 0; i < 20; i += 1) {
      h.broker.setQuote(
        'EURUSD',
        String(1.08 + i * 0.00002),
        String(1.0801 + i * 0.00002),
        new Date(Date.now() - (20 - i) * 500),
      );
      specClockOverride = Date.now() - (20 - i) * 500; // receipt clock pinned to the pass instant
      await driver.tickPass(new Date(Date.now() - (20 - i) * 500));
    }
    specClockOverride = null;
    await counterfactual.recordEntry({
      decisionId: 'cf-decision-2',
      userId: h.userId,
      brokerConnectionId: h.connectionId,
      engineCode: 'RAPID_SCALPING',
      instrument: 'EURUSD',
      direction: 'BUY',
      lots: '0.01',
      bid: '1.08000',
      ask: '1.08010',
      stopLoss: '1.07500',
      takeProfit: '1.08500',
      targetNet: null,
      profitTarget: config.profitTarget,
      harvestWindowSeconds: config.window.harvestWindowSeconds,
      maxRecoverySeconds: config.recovery.maxRecoverySeconds,
      accountCurrency: 'USD',
      sizingBasis: 'USER_FIXED_LOTS',
      nowMs: Date.now(),
    });
    h.broker.setQuote('EURUSD', '1.08020', '1.08030', now());
    await driver.monitorPass();
    const evidence = await h.db.getRepository(ApgMicroShadowEvidenceEntity).find();
    expect(evidence.length).toBeGreaterThanOrEqual(1);
    expect(evidence[0]!.payload).toEqual(
      expect.objectContaining({ cohort: 'COUNTERFACTUAL', researchOnly: true }),
    );
  });

  // ── RSE qualification probe: the crafted tick series qualifies (test fixture sanity) ──

  it('test fixture sanity: a steady rising tick series qualifies for an RSE BUY entry', () => {
    const ticks = Array.from({ length: 20 }, (_, i) => ({
      bid: 1.08 + i * 0.00005,
      ask: 1.0801 + i * 0.00005,
      tsMs: i * 500,
    }));
    const features = computeRseFeatures(ticks, 20_000);
    expect(features).not.toBeNull();
    const decision = evaluateRseEntry(features!, RSE_ENTRY_POLICY_DEFAULTS, RSE_NEUTRAL_HTF);
    expect(decision.outcome).toBe('QUALIFIED');
    if (decision.outcome === 'NO_TRADE') throw new Error('fixture did not qualify');
    expect(decision.direction).toBe('BUY');
  });

  it('DEMO_ACTIVE: a qualified tick series dispatches through the standard pipeline with the propagated lot upper bound (no hardcoded 0.01)', async () => {
    await h.db.query(`DELETE FROM trading.engine_runtime_configs WHERE engine = 'RAPID_SCALPING'`);
    await h.seedEngineConfig('RAPID_SCALPING', true, {
      lotSizing: { preference: 'FIXED_LOTS', fixedLots: '0.25' },
    });
    const base = Date.now() - 20_000;
    for (let i = 0; i < 20; i += 1) {
      const at = new Date(base + i * 1_000);
      h.broker.setQuote('EURUSD', String(1.08 + i * 0.00005), String(1.0801 + i * 0.00005), at);
      specClockOverride = at.getTime(); // receipt clock pinned to the pass instant
      await driver.tickPass(at);
    }
    specClockOverride = null;
    expect(signals.receiveSignal).toHaveBeenCalled();
    const candidate = signals.receiveSignal.mock.calls[0]![0];
    expect(candidate.suggestedVolume).toBe(0.25); // FIXED_LOTS propagated through the sizer's upper bound
    expect(candidate.metadata).toEqual(
      expect.objectContaining({
        lotSizingPreference: 'FIXED_LOTS',
        requestedLotUpperBoundBasis: 'USER_FIXED_LOTS',
        engineCode: 'RAPID_SCALPING',
      }),
    );
    const evidence = await h.db
      .getRepository(RseDecisionEvidenceEntity)
      .find({ where: { kind: 'ENTRY_DISPATCHED' } });
    expect(evidence).toHaveLength(1);
    const reservation = await h.db.getRepository(EngineSlotReservationEntity).find();
    // The reservation was retained/converted per the pipeline outcome — never leaked as a second admission.
    expect(reservation.length).toBeLessThanOrEqual(1);
  });

  it('user-disabled engine: ticks are observed into the window but NO evaluation, NO dispatch (Standard AI untouched)', async () => {
    await h.db.query(`DELETE FROM trading.engine_runtime_configs WHERE engine = 'RAPID_SCALPING'`);
    await h.seedEngineConfig('RAPID_SCALPING', false);
    const base = Date.now() - 20_000;
    for (let i = 0; i < 20; i += 1) {
      const at = new Date(base + i * 1_000);
      h.broker.setQuote('EURUSD', String(1.08 + i * 0.00005), String(1.0801 + i * 0.00005), at);
      specClockOverride = at.getTime(); // receipt clock pinned to the pass instant
      await driver.tickPass(at);
    }
    specClockOverride = null;
    expect(driver.status().ticksFed).toBeGreaterThanOrEqual(1);
    expect(signals.receiveSignal).not.toHaveBeenCalled();
    expect(rse.status().stats.entryEvaluations).toBe(0);
    expect(await h.db.getRepository(RseDecisionEvidenceEntity).count()).toBe(0);
  });

  it('DEMO/LIVE isolation: the driver never drives LIVE sessions (structurally excluded from session discovery)', async () => {
    // A LIVE connection + FULL_AUTO session for the same user.
    const liveConnection = '99999999-9999-4999-8999-999999999999';
    await h.db.query(
      `INSERT INTO broker.broker_connections (id, user_id, account_type, status, logical_account_key, broker_id, account_currency, authorization_status, live_trading_enabled)
       VALUES ($1, $2, 'LIVE', 'CONNECTED', 'broker::live::x', 'cTrader', 'USD', 'ACTIVE', true)`,
      [liveConnection, h.userId],
    );
    await h.db.getRepository('TradingSession' as never).save({
      id: '88888888-8888-4888-8888-888888888888',
      userId: h.userId,
      brokerConnectionId: liveConnection,
      logicalAccountKey: 'broker::live::x',
      executionMode: 'FULL_AUTO',
      status: 'ACTIVE',
      startedAt: new Date(),
    } as never);
    const sessions: Array<{ account_type: string }> = await h.db.query(
      `SELECT bc.account_type FROM trading.trading_sessions s JOIN broker.broker_connections bc ON bc.id = s.broker_connection_id WHERE s.status='ACTIVE' AND s.execution_mode='FULL_AUTO'`,
    );
    expect(sessions.map((s) => s.account_type).sort()).toEqual(['DEMO', 'LIVE']);
    h.broker.setQuote('EURUSD', '1.08000', '1.08010', now());
    await driver.tickPass();
    // Only the DEMO session is driven: ticksFed counts DEMO session × instruments.
    expect(driver.status().activeSessions).toBe(1);
    expect(signals.receiveSignal).not.toHaveBeenCalled();
  });

  // ── final-review regression 1: quote receipt / decision-time freshness ────

  /** Store whose candle reads block on a gate so time can advance mid-pass. */
  class GatedStore extends ProviderQuoteCandleStoreService {
    gate: Promise<void> = Promise.resolve();
    async getStoredCandles(
      ...args: Parameters<ProviderQuoteCandleStoreService['getStoredCandles']>
    ) {
      await this.gate;
      return super.getStoredCandles(...args);
    }
  }

  it('regression 1: a quote that ages while later I/O is pending is refused at the DECISION boundary (no harvest)', async () => {
    let clock = Date.now();
    // Gate an await that sits BETWEEN quote receipt and the decision boundary
    // on the monitor path: the verified valuation's instrument-spec lookup.
    let releaseSpec!: () => void;
    const specGate = new Promise<void>((resolve) => {
      releaseSpec = resolve;
    });
    const baseService = h.broker.asBrokerService();
    const gatedBroker = {
      getCurrentPriceForConnection: baseService.getCurrentPriceForConnection.bind(baseService),
      getBrokerAccountState: baseService.getBrokerAccountState.bind(baseService),
      getInstrumentSpecForConnection: async (
        ...args: Parameters<BrokerService['getInstrumentSpecForConnection']>
      ) => {
        await specGate;
        return baseService.getInstrumentSpecForConnection(...args);
      },
    } as unknown as BrokerService;
    const originalAsBroker = h.broker.asBrokerService.bind(h.broker);
    h.broker.asBrokerService = () => gatedBroker;
    const drv = buildDriver(h, { receiptClock: () => clock }).driver;
    h.broker.asBrokerService = originalAsBroker;
    const trade = await h.insertTrade({});
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', new Date(clock)); // fresh at receipt
    const pass = drv.monitorPass(new Date(clock));
    // The quote has been received; 10s of real time pass while the valuation's
    // I/O is pending; then it completes and the decision boundary runs.
    await new Promise((r) => setTimeout(r, 30));
    clock += 10_000;
    releaseSpec();
    await pass;
    expect(h.broker.closeCalls).toHaveLength(0); // stale at decision → no harvest
    expect(drv.status().staleQuoteRefusals).toBeGreaterThanOrEqual(1);
    const row: Array<{ status: string }> = await h.db.query(
      `SELECT status FROM trading.trades WHERE id = $1`,
      [trade.id],
    );
    expect(row[0]!.status).toBe('OPEN');
  });

  it('regression 1: a fresh quote (clock not advanced) still harvests through the coordinator', async () => {
    const clock = Date.now();
    const store = new GatedStore(h.db);
    const drv = buildDriver(h, { receiptClock: () => clock, store }).driver;
    await h.insertTrade({});
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', new Date(clock));
    await drv.monitorPass(new Date(clock));
    expect(h.broker.closeCalls).toHaveLength(1);
    expect(h.broker.closeCalls[0]!.reason).toBe('AI_CLOSE_SIGNAL');
  });

  it('regression 1: time advancing while the FETCH itself is pending refuses the quote at receipt (no entry, no harvest)', async () => {
    let clock = Date.now();
    // The provider returns a quote stamped at the START of the call, but the
    // call takes 10s of real time — by receipt the quote is stale.
    const slowBroker = {
      getCurrentPriceForConnection: async () => {
        const stamped = new Date(clock);
        await new Promise((r) => setTimeout(r, 20));
        clock += 10_000;
        return {
          instrument: 'EURUSD',
          bid: '1.08500',
          ask: '1.08510',
          spread: '0.00010',
          timestamp: stamped,
        };
      },
      getInstrumentSpecForConnection: async (_u: string, _c: string, instrument: string) =>
        h.broker.specs.get(instrument) ?? null,
      getBrokerAccountState: async () => h.broker.accountState,
    } as unknown as BrokerService;
    const db = h.db;
    const registry = new EngineRegistryService(db.getRepository(EngineRuntimeConfigEntity));
    const valuation = new EngineValuationService(slowBroker, h.broker.asFxConversion());
    const execution = h.broker.asExecutionService();
    const arbitration = new ExitArbitrationService(
      db,
      db.getRepository(ExitArbitrationDecisionEntity),
      db.getRepository(EngineCloseIntentEntity),
      execution as never,
      new EngineOwnershipGuard(),
      { subscribe: jest.fn(() => () => undefined) } as never,
    );
    const rseSvc = new RseEngineService(
      { receiveSignal: jest.fn() } as never,
      execution as never,
      registry,
      new EngineConcurrencyService(
        db,
        db.getRepository(EngineSlotReservationEntity),
        db.getRepository(EngineRuntimeConfigEntity),
      ),
      arbitration,
      new EngineOwnershipGuard(),
      valuation,
      { recordEntry: jest.fn() } as never,
      db.getRepository(RseDecisionEvidenceEntity),
    );
    const drv = new EngineRuntimeDriverService(
      db,
      slowBroker,
      new ProviderQuoteCandleStoreService(db),
      registry,
      new EngineConcurrencyService(
        db,
        db.getRepository(EngineSlotReservationEntity),
        db.getRepository(EngineRuntimeConfigEntity),
      ),
      valuation,
      rseSvc,
      null as never,
      null as never,
      null as never,
      null as never,
      db.getRepository(SmartRecoveryStateEntity),
      db.getRepository(EngineRuntimeConfigEntity),
      () => clock,
    );
    await h.insertTrade({});
    await drv.monitorPass(new Date(clock));
    expect(h.broker.closeCalls).toHaveLength(0);
    expect(drv.status().staleQuoteRefusals).toBeGreaterThanOrEqual(1);
  });

  it('regression 1: a SHARED in-flight quote is revalidated per consumer — the second trade is not harvested on an aged quote', async () => {
    let offset = 0;
    const clock = () => Date.now() + offset;
    await h.insertTrade({ id: '10000000-0000-4000-8000-000000000001' });
    await h.insertTrade({ id: '10000000-0000-4000-8000-000000000002' });
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    h.broker.closeOutcome = { mode: 'CLOSED', latencyMs: 30 };
    // After the first trade's close completes, 10s pass before the second
    // trade's decision boundary (its quote was the SHARED in-flight result).
    let closes = 0;
    // Wrap the simulated broker's close to advance the clock after the first close.
    const originalAsExec = h.broker.asExecutionService.bind(h.broker);
    h.broker.asExecutionService = () => {
      const exec = originalAsExec();
      const close = exec.closeTrade.bind(exec);
      return {
        ...exec,
        closeTrade: async (tradeId: string, userId: string, reason: string, trigger: unknown) => {
          const out = await close(tradeId, userId, reason, trigger);
          closes += 1;
          if (closes === 1) offset += 10_000;
          return out;
        },
      } as typeof exec;
    };
    // Rebuild so the coordinator sees the wrapped execution seam.
    const drv2 = buildDriver(h, { receiptClock: clock }).driver;
    await drv2.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1); // only the first (fresh) trade
    expect(drv2.status().staleQuoteRefusals).toBeGreaterThanOrEqual(1);
    const rows: Array<{ id: string; status: string }> = await h.db.query(
      `SELECT id, status FROM trading.trades WHERE id IN ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002') ORDER BY id`,
    );
    expect(rows[0]!.status).toBe('CLOSED');
    expect(rows[1]!.status).toBe('OPEN');
  });

  it('regression 1 (entry path): a qualifying quote that ages before dispatch is abandoned with QUOTE_STALE_AT_DISPATCH', async () => {
    let offset = 0;
    const clock = () => Date.now() + offset;
    const drv = buildDriver(h, { receiptClock: clock }).driver;
    // Advance the clock while the reservation (awaited I/O) is in flight.
    const db = h.db;
    const concurrency = new EngineConcurrencyService(
      db,
      db.getRepository(EngineSlotReservationEntity),
      db.getRepository(EngineRuntimeConfigEntity),
    );
    const originalReserve = concurrency.reserveSlot.bind(concurrency);
    concurrency.reserveSlot = async (req) => {
      offset += 10_000; // 10s pass during the reservation
      return originalReserve(req);
    };
    const slow = buildDriver(h, { receiptClock: clock });
    // Replace the RSE service's concurrency with the slow one (same instance otherwise).
    (slow.rse as unknown as { concurrency: EngineConcurrencyService }).concurrency = concurrency;
    const base = Date.now() - 20_000;
    for (let i = 0; i < 20; i += 1) {
      const at = new Date(base + i * 1_000);
      h.broker.setQuote('EURUSD', String(1.08 + i * 0.00005), String(1.0801 + i * 0.00005), at);
      offset = at.getTime() - Date.now(); // receipt clock pinned to the pass instant
      await slow.driver.tickPass(at);
    }
    expect(slow.signals.receiveSignal).not.toHaveBeenCalled();
    const evidence = await db.getRepository(RseDecisionEvidenceEntity).find({
      where: { kind: 'ENTRY_REJECTED' },
    });
    const stale = evidence.find(
      (e) => (e.payload as { failureCode?: string }).failureCode === 'QUOTE_STALE_AT_DISPATCH',
    );
    expect(stale).toBeDefined();
    // The reservation was released — nothing leaked.
    expect(await db.getRepository(EngineSlotReservationEntity).count()).toBe(0);
    void drv;
  });

  // ── final-review regression 2: ESE cost-aware profit harvest ──────────────

  async function seedEseCandles(): Promise<void> {
    const newestClosed = Math.floor((Date.now() - 2_000) / 60_000) * 60_000 - 60_000;
    for (let i = 0; i < 15; i += 1) {
      const open = 1.08 + (i % 2) * 0.0002;
      await h.insertCandle({
        instrument: 'EURUSD',
        bucketTime: new Date(newestClosed - (14 - i) * 60_000),
        open: String(open),
        high: String(open + 0.0008), // range 0.0008 → ATR ≈ 0.0008, target ≈ 0.00112
        low: String(open),
        close: String(open + 0.0004),
        finalized: true,
      });
    }
  }

  it('regression 2: BUY — costs greater than gross profit at the ESE price target → NO profit harvest', async () => {
    await seedEseCandles();
    await h.insertTrade({ engineCode: 'EXTENDED_SCALPING', commission: '-10', swap: '0' });
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now()); // +0.005 ≥ target
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(0);
    const eseEvidence = await h.db.getRepository(EseDecisionEvidenceEntity).find();
    expect(eseEvidence.find((e) => e.kind === 'HARVEST')).toBeUndefined();
  });

  it('regression 2: SELL — costs greater than gross profit at the ESE price target → NO profit harvest', async () => {
    await seedEseCandles();
    await h.insertTrade({
      engineCode: 'EXTENDED_SCALPING',
      direction: TradeDirection.SELL,
      stopLoss: '1.08500',
      takeProfit: '1.07500',
      commission: '-10',
      swap: '0',
    });
    h.broker.setQuote('EURUSD', '1.07490', '1.07500', now()); // −0.005 ≥ target at the ASK
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(0);
  });

  it('regression 2: positive net BELOW the configured target at the price target → NO profit harvest (BUY)', async () => {
    await seedEseCandles();
    // gross 5.00 − |−2|×2 commission − slippage ≈ +0.9 → positive but < target 3.0
    await h.insertTrade({ engineCode: 'EXTENDED_SCALPING', commission: '-2', swap: '0' });
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(0);
  });

  it('regression 2: actual configured net target reached → ESE harvest through the coordinator with the verified basis recorded', async () => {
    await seedEseCandles();
    const trade = await h.insertTrade({ engineCode: 'EXTENDED_SCALPING', commission: '-0.04' });
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    expect(h.broker.closeCalls[0]!.reason).toBe('AI_CLOSE_SIGNAL');
    const intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent!.state).toBe('CONFIRMED');
    const eseEvidence = await h.db
      .getRepository(EseDecisionEvidenceEntity)
      .find({ where: { kind: 'HARVEST' } });
    const harvest = eseEvidence.find(
      (e) => (e.payload as { tradeId?: string }).tradeId === trade.id,
    );
    expect(harvest!.payload).toEqual(
      expect.objectContaining({
        costAwareTargetReached: true,
        netProfitBasis: expect.objectContaining({
          targetNet: expect.any(String),
          netPnl: expect.any(String),
        }),
        closeIntent: expect.objectContaining({ state: 'CONFIRMED' }),
      }),
    );
  });

  it('regression 2: SELL — actual net target reached → ESE harvest at the executable ASK', async () => {
    await seedEseCandles();
    const trade = await h.insertTrade({
      engineCode: 'EXTENDED_SCALPING',
      direction: TradeDirection.SELL,
      stopLoss: '1.08500',
      takeProfit: '1.07500',
      commission: '-0.04',
    });
    h.broker.setQuote('EURUSD', '1.07490', '1.07500', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(1);
    const row: Array<{ exit_price: string }> = await h.db.query(
      `SELECT exit_price::text FROM trading.trades WHERE id = $1`,
      [trade.id],
    );
    expect(Number(row[0]!.exit_price)).toBe(1.075);
  });

  it('regression 2: protective exits stay INDEPENDENT of the cost-aware gate — the virtual-stop tighten path still runs (and never harvests) with the gate OFF', async () => {
    await seedEseCandles();
    const trade = await h.insertTrade({
      engineCode: 'EXTENDED_SCALPING',
      stopLoss: '1.07500',
      commission: '-10',
    });
    // +1.6×ATR favorable: price target reached, net NEGATIVE (costs > gross) →
    // no profit harvest; the protective 1-ATR trail still tightens the stop.
    h.broker.setQuote('EURUSD', '1.08130', '1.08140', now());
    await driver.monitorPass();
    expect(h.broker.closeCalls).toHaveLength(0); // no harvest, no protective close needed
    const eseEvidence = await h.db.getRepository(EseDecisionEvidenceEntity).find();
    const tighten = eseEvidence.find(
      (e) => e.kind === 'TIGHTEN_STOP' && (e.payload as { tradeId?: string }).tradeId === trade.id,
    );
    expect(tighten).toBeDefined();
    expect(eseEvidence.find((e) => e.kind === 'HARVEST')).toBeUndefined();
  });

  // ── final-review regression 3: atomic account-scoped recovery capacity ─────

  async function seedExistingRecovery(tradeId: string, lak?: string): Promise<void> {
    const repo = h.db.getRepository(SmartRecoveryStateEntity);
    await repo.save(
      repo.create({
        tradeId,
        userId: h.userId,
        engine: 'RAPID_SCALPING',
        accountType: 'DEMO',
        logicalAccountKey: lak ?? h.logicalAccountKey,
        instrument: 'EURUSD',
        state: 'RECOVERY_MONITORING',
        windowElapsedAt: new Date(Date.now() - 60_000),
        decisions: 0,
        lastRationale: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  }

  async function setRecoveryCapacity(maxConcurrentRecovery: number): Promise<void> {
    await h.db.query(`DELETE FROM trading.engine_runtime_configs WHERE engine = 'RAPID_SCALPING'`);
    await h.seedEngineConfig('RAPID_SCALPING', true, {
      recovery: { enabled: true, maxConcurrentRecovery },
    });
  }

  it('regression 3 cap-1: a NEW handoff below the cap is admitted', async () => {
    await setRecoveryCapacity(2);
    const existing = await h.insertTrade({
      id: '20000000-0000-4000-8000-000000000001',
      openedAt: new Date(Date.now() - 120_000),
    });
    await seedExistingRecovery(existing.id);
    const trade = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.monitorPass();
    expect(driver.status().recoveryCapacityRefusals).toBe(0);
    const states = await h.db.getRepository(SmartRecoveryStateEntity).find();
    expect(states.map((s) => s.tradeId)).toContain(trade.id); // the new handoff was admitted
    expect(states.filter((s) => s.state === 'RECOVERY_MONITORING')).toHaveLength(2); // cap 2, never exceeded
    expect(h.broker.closeCalls).toHaveLength(0);
  });

  it('regression 3 cap: a NEW handoff AT the cap is refused atomically and closed protectively (no state row, no cap excess)', async () => {
    await setRecoveryCapacity(2);
    await seedExistingRecovery('20000000-0000-4000-8000-000000000001');
    await seedExistingRecovery('20000000-0000-4000-8000-000000000002');
    const trade = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.monitorPass();
    expect(driver.status().recoveryCapacityRefusals).toBe(1);
    expect(driver.status().handoffsRegistered).toBe(0);
    expect(
      await h.db.getRepository(SmartRecoveryStateEntity).count({ where: { tradeId: trade.id } }),
    ).toBe(0);
    expect(h.broker.closeCalls).toHaveLength(1);
    expect(h.broker.closeCalls[0]!.reason).toBe('PROFIT_PROTECTION');
    expect((h.broker.closeCalls[0]!.trigger as { reasonCode: string }).reasonCode).toBe(
      'CLOSE_RECOVERY_CAPACITY',
    );
    const intent = await h.db
      .getRepository(EngineCloseIntentEntity)
      .findOne({ where: { tradeId: trade.id } });
    expect(intent!.state).toBe('CONFIRMED');
    expect(intent!.winnerSource).toBe('RECOVERY_MANAGER_PROTECTIVE');
  });

  it('regression 3 cap+1: an EXISTING recovery continues to be managed at the cap (re-admitted, never closed for capacity)', async () => {
    await setRecoveryCapacity(2);
    const existing = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    await seedExistingRecovery(existing.id);
    await seedExistingRecovery('20000000-0000-4000-8000-000000000002');
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.monitorPass(); // sweep re-admits the existing recovery and keeps monitoring
    expect(driver.status().recoveryCapacityRefusals).toBe(0);
    expect(driver.status().recoveryManaged).toBe(1);
    expect(h.broker.closeCalls).toHaveLength(0);
    const state = await h.db
      .getRepository(SmartRecoveryStateEntity)
      .findOne({ where: { tradeId: existing.id } });
    expect(state!.state).toBe('RECOVERY_MONITORING');
    expect(state!.decisions).toBeGreaterThanOrEqual(1);
  });

  it('regression 3 concurrent: five competing NEW handoffs with max 2 admit EXACTLY two and close the other three protectively', async () => {
    await setRecoveryCapacity(2);
    const trades = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        h.insertTrade({
          id: `30000000-0000-4000-8000-00000000000${i + 1}`,
          openedAt: new Date(Date.now() - 120_000),
        }),
      ),
    );
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    h.broker.closeOutcome = { mode: 'CLOSED', latencyMs: 15 };
    const recovery = buildDriver(h).recovery;
    const positionFor = (tradeId: string) => ({
      tradeId,
      userId: h.userId,
      accountType: 'DEMO' as const,
      logicalAccountKey: h.logicalAccountKey,
      engine: 'RAPID_SCALPING' as const,
      instrument: 'EURUSD',
      openedAtMs: Date.now() - 120_000,
      windowElapsedAtMs: Date.now() - 90_000,
      thesis: 'WEAKENED' as const,
      netPnl: '-0.5',
      targetNet: '3',
      maxAdverseExcursion: '-0.8',
      maxFavorableExcursion: '0.1',
      spreadRatio: 1,
      riskHeadroomOk: true,
    });
    const outcomes = await Promise.all(
      trades.map((t) =>
        recovery.manage(
          positionFor(t.id),
          { maxRecoverySeconds: 1800, maxConcurrentRecovery: 2, currentRecoveryCount: 0 },
          Date.now(),
        ),
      ),
    );
    const admitted = outcomes.filter((o) => o === 'CONTINUE_MONITORING');
    const refused = outcomes.filter(
      (o) => o === 'CAPACITY_CLOSE_CONFIRMED' || o === 'CAPACITY_CLOSE_PENDING',
    );
    expect(admitted).toHaveLength(2);
    expect(refused).toHaveLength(3);
    const monitoring = await h.db
      .getRepository(SmartRecoveryStateEntity)
      .count({ where: { state: 'RECOVERY_MONITORING' } });
    expect(monitoring).toBe(2); // never one more than the cap
    const capacityCloses = h.broker.closeCalls.filter(
      (c) => (c.trigger as { reasonCode?: string }).reasonCode === 'CLOSE_RECOVERY_CAPACITY',
    );
    expect(capacityCloses).toHaveLength(3);
  });

  it('regression 3 reconciliation: a broker-confirmed close frees capacity — a new handoff is admitted again', async () => {
    await setRecoveryCapacity(1);
    const first = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    await seedExistingRecovery(first.id);
    // Cap full → a new handoff is refused and closed protectively.
    const refusedTrade = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    h.broker.setQuote('EURUSD', '1.08010', '1.08020', now());
    await driver.monitorPass();
    expect(driver.status().recoveryCapacityRefusals).toBe(1);
    expect(h.broker.closeCalls).toHaveLength(1);
    // The existing recovery's trade is closed and broker-confirmed → reconciled → capacity freed.
    await h.db.query(
      `UPDATE trading.trades SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [first.id],
    );
    await driver.monitorPass();
    expect(driver.status().recoveryReconciled).toBeGreaterThanOrEqual(1);
    expect(
      await h.db
        .getRepository(SmartRecoveryStateEntity)
        .count({ where: { state: 'RECOVERY_MONITORING' } }),
    ).toBe(0);
    // A new window-elapsed position is admitted again.
    const third = await h.insertTrade({ openedAt: new Date(Date.now() - 120_000) });
    await driver.monitorPass();
    expect(driver.status().recoveryCapacityRefusals).toBe(1); // unchanged
    const state = await h.db
      .getRepository(SmartRecoveryStateEntity)
      .findOne({ where: { tradeId: third.id } });
    expect(state?.state).toBe('RECOVERY_MONITORING');
    void refusedTrade;
  });
});
