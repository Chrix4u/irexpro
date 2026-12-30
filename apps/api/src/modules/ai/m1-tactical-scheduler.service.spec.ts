import type { OrderRuntimeOperationService } from '../execution/runtime-handover/order-runtime-operation.service';
import * as fs from 'fs';
import * as path from 'path';
import type { ConfigService } from '@nestjs/config';
import type { LivePaperCandleInput } from '../broker/services/live-paper-market-data.service';
import type { AiSignalService } from './ai-signal.service';
import type { ExecutionService } from '../execution/execution.service';
import type { TradeIntentService } from '../execution/services/trade-intent.service';
import type { AllocationService } from '../execution/services/allocation.service';
import type { HighConvictionBrokerExpertService } from './high-conviction-broker-expert.service';
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import { M1_TACTICAL_POLICY_V2, buildM1TacticalCandidates } from './m1-tactical-candidate';
import {
  M1_TACTICAL_FEATURE_ARTIFACT,
  type M1TacticalFeatureSnapshot,
} from './m1-tactical-features';
import { classifyM1TacticalRoute } from './m1-tactical-route';
import type { MacroEventRiskService } from './macro-event-risk.service';
import type { M1TacticalEvidenceService } from './m1-tactical-evidence.service';
import type {
  M1TacticalMarketDataService,
  M1TacticalMarketSnapshot,
} from './m1-tactical-market-data.service';
import {
  M1TacticalSchedulerService,
  M1_TACTICAL_ROLLOUT_POLICY_V1,
  M1_TACTICAL_ROLLOUT_POLICY_V2,
  M1_TACTICAL_ROLLOUT_POLICY_V3,
  M1_TACTICAL_ROLLOUT_POLICY_V4,
  M1_TACTICAL_ROLLOUT_POLICY_V5,
  M1_TACTICAL_ROLLOUT_POLICY_V6,
  M1_TACTICAL_ROLLOUT_POLICY_V7,
  M1_TACTICAL_ROLLOUT_POLICY_V8,
  M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
  M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_COMMISSION,
  M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_FEE_SHADOW,
  M1_TACTICAL_ROLLOUT_POLICY_V8_SIX_PAIR_FEE_SHADOW,
  M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_TWO_FEE_SHADOW,
  M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW,
  m1RiskMarketRegime,
  m1RouteExecutableInPhase,
  m1ShadowOutcomeEligible,
} from './m1-tactical-scheduler.service';

function seriesEndingAt(
  decisionTime: Date,
  count: number,
  minutes: number,
  base = 1.1,
  step = 0.00008,
): LivePaperCandleInput[] {
  const ms = minutes * 60_000;
  return Array.from({ length: count }, (_, index) => {
    const openTime = new Date(decisionTime.getTime() - (count - index) * ms);
    const mid = base + index * step;
    return {
      timestamp: openTime,
      open: mid.toFixed(6),
      high: (mid + 0.00025).toFixed(6),
      low: (mid - 0.0002).toFixed(6),
      close: (mid + step * 0.6).toFixed(6),
    };
  });
}

function snapshot(instrument: string, decisionTime: Date): M1TacticalMarketSnapshot {
  return {
    connectionId: 'conn-1',
    instrument,
    decisionTime,
    candleSource: 'metaapi-rpc-sampled',
    marketDataAuthority: 'BROKER_NATIVE',
    m1: seriesEndingAt(decisionTime, 60, 1),
    m5: seriesEndingAt(decisionTime, 35, 5, 1.09, 0.00012),
    m15: seriesEndingAt(decisionTime, 35, 15, 1.08, 0.00015),
    h1: seriesEndingAt(decisionTime, 35, 60, 1.06, 0.0002),
    h4: seriesEndingAt(decisionTime, 35, 240, 1.02, 0.0003),
    spreadEvidence: {
      source: 'BROKER_OBSERVED_P90',
      spreadPrice: 0.00004,
      sampleCount: 20,
      percentile: 0.9,
      windowMinutes: 30,
      latestSampleAt: new Date(decisionTime.getTime() - 5_000).toISOString(),
    },
  };
}

function harness(
  options: {
    marketDataErrorFor?: string;
    warm?: boolean;
    runtime?: OrderRuntimeOperationService;
  } = {},
) {
  const configValues: Record<string, unknown> = {
    'vpsForexScanner.enabled': true,
    'vpsForexScanner.userId': 'user-1',
    'vpsForexScanner.brokerConnectionId': 'conn-1',
  };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => configValues[key] ?? fallback),
  } as unknown as ConfigService;
  const loadSnapshot = jest.fn(async (_connectionId: string, instrument: string, at: Date) => {
    if (options.marketDataErrorFor === instrument) throw new Error('M1 data failure');
    return options.warm === false ? null : snapshot(instrument, at);
  });
  const getLastReadiness = jest.fn((_connectionId: string, instrument: string) =>
    options.warm === false
      ? {
          ready: false,
          reason: 'PAPER_M1_STALE',
          authority: null,
          observedAt: OPEN_NOW.toISOString(),
          instrument,
        }
      : null,
  );
  const marketData = { loadSnapshot, getLastReadiness } as unknown as M1TacticalMarketDataService;
  const assess = jest.fn().mockResolvedValue({ state: 'CLEAR' });
  const macro = { assess } as unknown as MacroEventRiskService;
  const recordDecision = jest.fn(async (value: any) => ({
    id: `decision-${value.instrument}-${value.direction}-${value.route}`,
    ...value,
    signalId: null,
    tradeIntentId: null,
    outcomeState: null,
    outcomeObservedAt: null,
    createdAt: value.evaluatedAt,
    updatedAt: value.evaluatedAt,
  }));
  const loadRoutePairSideEvidence = jest.fn().mockResolvedValue([]);
  const loadPendingDriftCounterfactuals = jest.fn().mockResolvedValue([]);
  const markDriftCounterfactual15m = jest.fn().mockResolvedValue(undefined);
  const loadMatureShadowEpisodeLeaders = jest.fn().mockResolvedValue([]);
  const markShadowOutcome15mV1 = jest.fn().mockResolvedValue(undefined);
  const loadMatureLowVolRangeLeaders = jest.fn().mockResolvedValue([]);
  const markLowVolRangeShadowOutcome = jest.fn().mockResolvedValue(undefined);
  const evidence = {
    recordDecision,
    loadRoutePairSideEvidence,
    loadPendingDriftCounterfactuals,
    markDriftCounterfactual15m,
    loadMatureShadowEpisodeLeaders,
    markShadowOutcome15mV1,
    loadMatureLowVolRangeLeaders,
    markLowVolRangeShadowOutcome,
  } as unknown as M1TacticalEvidenceService;
  const receiveSignal = jest.fn();
  const signal = { receiveSignal } as unknown as AiSignalService;
  const service = new M1TacticalSchedulerService(
    config,
    marketData,
    macro,
    evidence,
    signal,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.runtime,
  );
  return {
    service,
    loadSnapshot,
    getLastReadiness,
    assess,
    recordDecision,
    loadRoutePairSideEvidence,
    loadPendingDriftCounterfactuals,
    markDriftCounterfactual15m,
    loadMatureShadowEpisodeLeaders,
    markShadowOutcome15mV1,
    loadMatureLowVolRangeLeaders,
    markLowVolRangeShadowOutcome,
    receiveSignal,
  };
}

const OPEN_NOW = new Date('2026-10-15T12:30:15.000Z');

describe('managed M1 worker scope', () => {
  it('does not auto-start candidate scanning; exposes only the configured managed cadence', async () => {
    jest.useFakeTimers();
    try {
      const h = harness({ runtime: {} as OrderRuntimeOperationService });
      const run = jest.spyOn(h.service, 'runOnce').mockResolvedValue(undefined);
      h.service.onModuleInit();
      await jest.advanceTimersByTimeAsync(120_000);
      expect(run).not.toHaveBeenCalled();
      const cycle = h.service.getManagedCycle();
      expect(cycle.intervalMs).toBe(h.service.getStatus().cadenceSeconds * 1000);
      await cycle.run();
      expect(run).toHaveBeenCalledTimes(1);
      h.service.onModuleDestroy();
      expect(() => harness().service.getManagedCycle()).toThrow();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not scan a broker account owned by another runtime', async () => {
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(false),
      withAccountWork: jest.fn(),
    };
    const h = harness({ runtime: runtime as unknown as OrderRuntimeOperationService });
    await h.service.runOnce(OPEN_NOW);
    expect(runtime.canRunAccount).toHaveBeenCalledWith('conn-1');
    expect(h.loadSnapshot).not.toHaveBeenCalled();
    expect(runtime.withAccountWork).not.toHaveBeenCalled();
  });
  it('pins each account decision before the first provider read; a raced admission causes no scan', async () => {
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(true),
      withAccountWork: jest.fn().mockRejectedValue(new Error('ownership changed')),
    };
    const h = harness({ runtime: runtime as unknown as OrderRuntimeOperationService });
    await h.service.runOnce(OPEN_NOW);
    expect(runtime.withAccountWork).toHaveBeenCalledWith('conn-1', expect.any(Function));
    expect(h.loadSnapshot).not.toHaveBeenCalled();
  });
});
describe('M1 active-rollout shadow outcome eligibility', () => {
  it('keeps a reliability-demoted but otherwise clean sleeve learning in shadow', () => {
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_EARLY_TRANSITION',
        routeReason: 'EARLY_TRANSITION',
        routePayoffEligible: true,
        blockers: ['M1_RELIABILITY_RECENT_NEGATIVE_PAYOFF'],
        eventRisk: 'CLEAR',
        paperExecutionCostUsable: true,
      }),
    ).toBe(true);
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_EARLY_TRANSITION',
        routeReason: 'EARLY_TRANSITION_IMPULSE',
        routePayoffEligible: true,
        blockers: ['M1_TIERED_SCOUT_RELIABILITY_WEAK_PROVISIONAL_EXPECTANCY'],
        eventRisk: 'CLEAR',
        paperExecutionCostUsable: true,
      }),
    ).toBe(true);
  });

  it('keeps hard safety failures out of the promotion ledger', () => {
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_EARLY_TRANSITION',
        routeReason: 'EARLY_TRANSITION',
        routePayoffEligible: true,
        blockers: ['EXECUTION_SPREAD_UNAVAILABLE'],
        eventRisk: 'CLEAR',
        paperExecutionCostUsable: false,
      }),
    ).toBe(false);
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_EARLY_TRANSITION',
        routeReason: 'EARLY_TRANSITION',
        routePayoffEligible: true,
        blockers: ['EVENT_RISK_UNVERIFIED'],
        eventRisk: 'UNVERIFIED',
        paperExecutionCostUsable: true,
      }),
    ).toBe(false);
  });

  it('allows only the explicit local-impulse drift counterfactual exception', () => {
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_EARLY_TRANSITION',
        routeReason: 'LOCAL_IMPULSE_AGAINST_HTF',
        routePayoffEligible: true,
        blockers: ['DRIFT_OUT_OF_DISTRIBUTION', 'M1_RELIABILITY_NEGATIVE_EXPECTANCY'],
        eventRisk: 'CLEAR',
        paperExecutionCostUsable: true,
      }),
    ).toBe(true);
    expect(
      m1ShadowOutcomeEligible({
        routeEligible: true,
        route: 'M1_TREND_CONTINUATION',
        routeReason: 'TREND_CONTINUATION',
        routePayoffEligible: true,
        blockers: ['DRIFT_OUT_OF_DISTRIBUTION'],
        eventRisk: 'CLEAR',
        paperExecutionCostUsable: true,
      }),
    ).toBe(false);
  });
});

describe('M1 tactical aligned-currency exposure guard', () => {
  function guardHarness(
    allocatedCapital: number,
    positions: Array<{ instrument: string; direction: 'BUY' | 'SELL'; riskAtStop: number | null }>,
    approvedLiveExecutionPolicy?: {
      maxTradeRiskPercent: string;
      currencyExposureReducePercent: number;
      currencyExposureBlockPercent: number;
    },
  ) {
    const evidence = {
      loadOpenPaperRiskPositions: jest.fn().mockResolvedValue(positions),
    } as unknown as M1TacticalEvidenceService;
    const allocation = {
      getUserCapitalAllocationState: jest.fn().mockResolvedValue({
        hasAllocation: true,
        allocatedCapital: String(allocatedCapital),
        ...(approvedLiveExecutionPolicy ? { approvedLiveExecutionPolicy } : {}),
      }),
    } as unknown as AllocationService;
    const service = new M1TacticalSchedulerService(
      {} as ConfigService,
      {} as M1TacticalMarketDataService,
      {} as MacroEventRiskService,
      evidence,
      {} as AiSignalService,
      undefined,
      undefined,
      undefined,
      allocation,
    );
    return { service, evidence, allocation };
  }

  const candidate = {
    instrument: 'EURUSD',
    direction: 'SELL',
    entry: 1.1222,
    stopLoss: 1.1227,
  } as any;

  it('finds the largest clear 0.001-step pre-screen cap without exceeding the model ceiling', async () => {
    const { service } = guardHarness(900, []);
    const professionalCandidate = {
      instrument: 'EURUSD',
      direction: 'BUY',
      entry: 1.1123,
      stopLoss: 1.1118,
    } as any;

    await expect(
      (service as any).resolveM1CurrencyExposureGuard('user-1', 'conn-1', professionalCandidate, 4),
    ).resolves.toMatchObject({
      allowed: true,
      volumeCap: 0.359,
      decision: { capacity: 'CLEAR' },
      productFloorBlocked: false,
    });
  });

  it('uses a 0.25% Pepperstone DEMO stop-risk cap without adding a general no-trade gate', async () => {
    const { service } = guardHarness(40000, []);
    const professional = {
      instrument: 'EURUSD',
      direction: 'SELL',
      entry: 1.11535,
      stopLoss: 1.11585,
    } as any;
    const normal = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'conn-1',
      professional,
      4,
      false,
    );
    const pilot = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'conn-1',
      professional,
      4,
      true,
    );
    expect(normal.allowed).toBe(true);
    expect(normal.volumeCap).toBe(4);
    expect(pilot.allowed).toBe(true);
    expect(pilot.volumeCap).toBe(2);
  });

  it('uses the approved connection-specific LIVE trade-risk ceiling for pre-screen volume', async () => {
    const { service, allocation } = guardHarness(40000, [], {
      maxTradeRiskPercent: '0.5',
      currencyExposureReducePercent: 1,
      currencyExposureBlockPercent: 1.25,
    });
    const result = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'live-conn-1',
      {
        instrument: 'EURUSD',
        direction: 'SELL',
        entry: 1.11535,
        stopLoss: 1.11585,
      },
      8,
      false,
    );

    expect(allocation.getUserCapitalAllocationState).toHaveBeenCalledWith('user-1', 'live-conn-1');
    expect(result).toMatchObject({
      allowed: true,
      volumeCap: 4,
      decision: { capacity: 'CLEAR' },
      productFloorBlocked: false,
    });
  });

  it('uses approved LIVE aligned-exposure thresholds for the exact broker connection', async () => {
    const { service, allocation } = guardHarness(
      40000,
      [
        { instrument: 'EURUSD', direction: 'SELL', riskAtStop: 100 },
        { instrument: 'GBPUSD', direction: 'SELL', riskAtStop: 100 },
        { instrument: 'USDJPY', direction: 'BUY', riskAtStop: 100 },
      ],
      {
        maxTradeRiskPercent: '0.5',
        currencyExposureReducePercent: 0.5,
        currencyExposureBlockPercent: 1,
      },
    );
    const result = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'live-conn-2',
      {
        instrument: 'AUDUSD',
        direction: 'SELL',
        entry: 0.68712,
        stopLoss: 0.68762,
      },
      8,
      false,
    );

    expect(allocation.getUserCapitalAllocationState).toHaveBeenCalledWith('user-1', 'live-conn-2');
    expect(result.allowed).toBe(true);
    expect(result.volumeCap).toBeGreaterThan(0);
    expect(result.volumeCap).toBeLessThan(4);
    expect(result.decision.capacity).toBe('REDUCED');
    expect(result.decision.projectedAlignedRiskPercent).toBeLessThan(1);
  });

  it('fails closed when the approved LIVE trade-risk policy is invalid', async () => {
    const { service } = guardHarness(40000, [], {
      maxTradeRiskPercent: '0',
      currencyExposureReducePercent: 1,
      currencyExposureBlockPercent: 1.25,
    });
    const result = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'live-conn-3',
      {
        instrument: 'EURUSD',
        direction: 'SELL',
        entry: 1.11535,
        stopLoss: 1.11585,
      },
      4,
      false,
    );

    expect(result).toMatchObject({
      allowed: false,
      volumeCap: 0,
      productFloorBlocked: false,
    });
  });

  it('sizes down a fourth same-USD position rather than blocking unrelated pairs', async () => {
    const { service } = guardHarness(40000, [
      { instrument: 'EURUSD', direction: 'SELL', riskAtStop: 100 },
      { instrument: 'GBPUSD', direction: 'SELL', riskAtStop: 100 },
      { instrument: 'USDJPY', direction: 'BUY', riskAtStop: 100 },
    ]);
    const candidate = {
      instrument: 'AUDUSD',
      direction: 'SELL',
      entry: 0.68712,
      stopLoss: 0.68762,
    } as any;
    const decision = await (service as any).resolveM1CurrencyExposureGuard(
      'user-1',
      'conn-1',
      candidate,
      4,
      true,
    );
    expect(decision.allowed).toBe(true);
    expect(decision.volumeCap).toBeGreaterThan(0);
    expect(decision.volumeCap).toBeLessThan(2);
    expect(decision.decision.projectedAlignedRiskPercent).toBeLessThan(1);
  });

  it('keeps full M1 scout size while aligned stop-risk stays below two percent', async () => {
    const { service } = guardHarness(1000, [
      { instrument: 'GBPUSD', direction: 'SELL', riskAtStop: 5 },
    ]);
    await expect(
      (service as any).resolveM1CurrencyExposureGuard('user-1', 'conn-1', candidate, 0.1),
    ).resolves.toMatchObject({
      allowed: true,
      volumeCap: 0.1,
      decision: { capacity: 'CLEAR' },
    });
  });

  it('passes a reduced micro scout cap to the final broker/risk gate rather than imposing a 0.20 floor', async () => {
    const { service } = guardHarness(1000, [
      { instrument: 'GBPUSD', direction: 'SELL', riskAtStop: 25 },
    ]);
    await expect(
      (service as any).resolveM1CurrencyExposureGuard('user-1', 'conn-1', candidate, 0.1),
    ).resolves.toMatchObject({
      allowed: true,
      volumeCap: 0.001,
      decision: { capacity: 'REDUCED' },
    });
  });

  it('blocks another aligned M1 entry when even 0.05 lots remains above three percent', async () => {
    const { service } = guardHarness(1000, [
      { instrument: 'GBPUSD', direction: 'SELL', riskAtStop: 35 },
    ]);
    await expect(
      (service as any).resolveM1CurrencyExposureGuard('user-1', 'conn-1', candidate, 0.1),
    ).resolves.toMatchObject({
      allowed: false,
      volumeCap: 0,
      decision: { capacity: 'BLOCKED' },
    });
  });
});

describe('M1TacticalSchedulerService shadow phase', () => {
  afterEach(() => jest.useRealTimers());

  it('owns an independent 15-second wake-up and defaults to SHADOW', () => {
    jest.useFakeTimers();
    const interval = jest.spyOn(global, 'setInterval');
    const { service } = harness();

    service.onModuleInit();

    expect(M1_TACTICAL_ROLLOUT_POLICY_V1.phase).toBe('SHADOW');
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 15_000);
    service.onModuleDestroy();
    interval.mockRestore();
  });

  it('reports latest per-pair timing breakdown without changing signal authority', async () => {
    const h = harness();
    await h.service.runOnce(OPEN_NOW);

    const timings = h.service.getStatus().scanTimings;
    expect(Object.keys(timings)).toHaveLength(6);
    for (const instrument of ['AUDUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'USDCAD', 'USDCHF']) {
      const timing = timings[instrument];
      expect(timing).toEqual(
        expect.objectContaining({
          slotTime: '2026-10-15T12:30:00.000Z',
          startedAfterSlotMs: expect.any(Number),
          finishedAfterSlotMs: expect.any(Number),
          totalMs: expect.any(Number),
          marketLoadMs: expect.any(Number),
          decisionEvaluationMs: expect.any(Number),
          trainedExpertFetchMs: null,
          shadowSettlementMs: expect.any(Number),
          state: 'COMPLETED',
        }),
      );
      expect(timing.totalMs).toBeGreaterThanOrEqual(0);
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision).toHaveBeenCalledTimes(12);
  });

  it('evaluates both sides of all six pairs before blocking on historical shadow settlements', async () => {
    const h = harness();
    await h.service.runOnce(OPEN_NOW);

    const lastEntryDecisionWrite = Math.max(...h.recordDecision.mock.invocationCallOrder);
    expect(h.recordDecision).toHaveBeenCalledTimes(12);
    for (const loadResearch of [
      h.loadPendingDriftCounterfactuals,
      h.loadMatureShadowEpisodeLeaders,
      h.loadMatureLowVolRangeLeaders,
    ]) {
      expect(loadResearch).toHaveBeenCalledTimes(6);
      const firstResearchCall = Math.min(...loadResearch.mock.invocationCallOrder);
      expect(firstResearchCall).toBeGreaterThan(lastEntryDecisionWrite);
    }
    for (const instrument of ['AUDUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'USDCAD', 'USDCHF']) {
      expect(h.service.getStatus().scanTimings[instrument].shadowSettlementMs).toEqual(
        expect.any(Number),
      );
      expect(h.service.getStatus().scanTimings[instrument].trainedExpertFetchMs).toBeNull();
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('marks missing market data and pair fetch failures without stopping other instruments', async () => {
    const unready = harness({ warm: false });
    await unready.service.runOnce(OPEN_NOW);
    expect(unready.service.getStatus().scanTimings.EURUSD).toEqual(
      expect.objectContaining({
        state: 'MARKET_NOT_READY',
        marketLoadMs: expect.any(Number),
        decisionEvaluationMs: null,
        shadowSettlementMs: null,
      }),
    );
    const failed = harness({ marketDataErrorFor: 'EURUSD' });
    await failed.service.runOnce(OPEN_NOW);
    expect(failed.service.getStatus().scanTimings.EURUSD).toEqual(
      expect.objectContaining({ state: 'ERROR', decisionEvaluationMs: null }),
    );
    expect(failed.service.getStatus().scanTimings.USDJPY.state).toBe('COMPLETED');
    expect(failed.receiveSignal).not.toHaveBeenCalled();
  });

  it('observes busy next-minute wakeups once without skipping a recoverable minute or adding trade authority', async () => {
    const h = harness();
    let releaseMarket: (() => void) | undefined;
    const marketGate = new Promise<void>((resolve) => {
      releaseMarket = resolve;
    });
    const initialLoad = h.loadSnapshot.getMockImplementation();
    expect(initialLoad).toBeDefined();
    h.loadSnapshot.mockImplementation(
      async (connectionId: string, instrument: string, at: Date) => {
        await marketGate;
        return initialLoad!(connectionId, instrument, at);
      },
    );

    const initialRun = h.service.runOnce(OPEN_NOW);
    expect(h.service.getStatus().running).toBe(true);
    await h.service.runOnce(new Date('2026-10-15T12:30:45.000Z'));
    expect(h.service.getStatus().busyMinuteOverlapCount).toBe(0);

    await h.service.runOnce(new Date('2026-10-15T12:31:15.000Z'));
    await h.service.runOnce(new Date('2026-10-15T12:31:45.000Z'));
    await h.service.runOnce(new Date('2026-10-17T12:32:15.000Z'));
    expect(h.service.getStatus()).toEqual(
      expect.objectContaining({
        running: true,
        lastSlotKey: '2026-10-15T12:30:00.000Z',
        busyMinuteOverlapCount: 1,
        lastBusyOverlapSlotKey: '2026-10-15T12:31:00.000Z',
      }),
    );
    expect(h.loadSnapshot).toHaveBeenCalledTimes(1);
    expect(h.recordDecision).not.toHaveBeenCalled();

    releaseMarket!();
    await initialRun;
    // A later wake-up within that same minute is still processed normally.
    await h.service.runOnce(new Date('2026-10-15T12:31:50.000Z'));
    expect(h.service.getStatus().lastSlotKey).toBe('2026-10-15T12:31:00.000Z');
    expect(h.service.getStatus().busyMinuteOverlapCount).toBe(1);
    expect(h.recordDecision).toHaveBeenCalledTimes(24);
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('evaluates one completed minute only once even when woken again inside the same minute', async () => {
    const h = harness();
    await h.service.runOnce(OPEN_NOW);
    await h.service.runOnce(new Date('2026-10-15T12:30:45.000Z'));

    expect(h.loadSnapshot).toHaveBeenCalledTimes(6);
    expect(h.recordDecision).toHaveBeenCalledTimes(12);
  });

  it('skips the closed FX weekly session', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-17T12:30:15.000Z'));
    expect(h.loadSnapshot).not.toHaveBeenCalled();
    expect(h.recordDecision).not.toHaveBeenCalled();
  });

  it('waits for warm history instead of creating a decision from incomplete context', async () => {
    const h = harness({ warm: false });
    await h.service.runOnce(OPEN_NOW);
    expect(h.loadSnapshot).toHaveBeenCalledTimes(6);
    expect(h.recordDecision).not.toHaveBeenCalled();
  });

  it('surfaces per-pair readiness when warm history is unavailable', async () => {
    const h = harness({ warm: false });

    await h.service.runOnce(OPEN_NOW);

    expect(h.service.getStatus()).toEqual(
      expect.objectContaining({
        marketReadiness: expect.objectContaining({
          EURUSD: expect.objectContaining({
            ready: false,
            reason: 'PAPER_M1_STALE',
          }),
          USDJPY: expect.objectContaining({
            ready: false,
            reason: 'PAPER_M1_STALE',
          }),
        }),
      }),
    );
    expect(h.recordDecision).not.toHaveBeenCalled();
  });

  it('evaluates all six pairs independently and persists both BUY and SELL observations', async () => {
    const h = harness();
    await h.service.runOnce(OPEN_NOW);

    const instruments = h.loadSnapshot.mock.calls.map((call) => call[1]);
    expect(new Set(instruments)).toEqual(
      new Set(['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF']),
    );
    const persisted = h.recordDecision.mock.calls.map((call) => call[0]);
    expect(persisted.filter((row) => row.direction === 'BUY')).toHaveLength(6);
    expect(persisted.filter((row) => row.direction === 'SELL')).toHaveLength(6);
    for (const row of persisted) {
      expect(row.executionAuthority).toBe('NONE');
      expect(row.blockers).toContain('M1_PHASE_SHADOW');
      expect(row.policyVersion).toBe('m1-tactical-v2-m5-lifecycle');
      expect(row.barTime).toBeInstanceOf(Date);
      expect(typeof row.governance.shadowOutcomeEligible).toBe('boolean');
      expect(row.governance.expectancy).toEqual(
        expect.objectContaining({
          artifact: 'm1-tactical-statistical-expectancy-v2',
          targetR: 1.6,
          statisticalExpectedR: expect.any(Number),
        }),
      );
      expect(row.governance.netExpectedR).not.toBeCloseTo(1.6, 6);
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('settles a mature drift-blocked decision from real completed M1 bars without submitting a signal', async () => {
    const h = harness();
    h.loadPendingDriftCounterfactuals.mockImplementation(async (request: any) =>
      request.instrument === 'EURUSD'
        ? [
            {
              id: 'decision-drift-1',
              instrument: 'EURUSD',
              direction: 'BUY',
              route: 'M1_TREND_CONTINUATION',
              evaluatedAt: new Date('2026-10-15T12:14:00.000Z'),
              stopDistance: 0.0005,
              targetDistance: 0.0008,
              estimatedExecutionCostR: 0.0625,
              driftState: 'OUT_OF_DISTRIBUTION',
              driftDiagnostics: ['extensionAtr:HARD_HIGH'],
              driftEvidenceSource: 'MULTIMODEL',
              nonDriftBlockers: ['ENSEMBLE_NOT_PAPER_ADMITTED', 'PAPER_NET_EXPECTED_R'],
            },
          ]
        : [],
    );

    await h.service.runOnce(OPEN_NOW);

    expect(h.loadPendingDriftCounterfactuals).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
      asOf: new Date('2026-10-15T12:30:00.000Z'),
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
    });
    expect(h.markDriftCounterfactual15m).toHaveBeenCalledTimes(1);
    expect(h.markDriftCounterfactual15m.mock.calls[0]![0]).toBe('decision-drift-1');
    expect(h.markDriftCounterfactual15m.mock.calls[0]![1]).toEqual(
      expect.objectContaining({
        artifact: 'm1-drift-counterfactual-15m-v1',
        modifiesExecution: false,
        source: 'COMPLETED_M1_OHLC',
        horizonBars: 15,
        selectionPolicy: 'FIXED_UTC_16M_EPISODE_RESEARCH',
        driftEvidenceSource: 'MULTIMODEL',
        driftStateAtDecision: 'OUT_OF_DISTRIBUTION',
        driftWasOnlySubstantiveBlocker: false,
        nonDriftBlockersAtDecision: ['ENSEMBLE_NOT_PAPER_ADMITTED', 'PAPER_NET_EXPECTED_R'],
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('settles a mature governance-clean SHADOW episode from the existing M1 window without dispatching a signal', async () => {
    const h = harness();
    h.loadMatureShadowEpisodeLeaders.mockImplementation(async (request: any) =>
      request.instrument === 'EURUSD'
        ? [
            {
              id: 'shadow-leader-1',
              instrument: 'EURUSD',
              direction: 'BUY',
              route: 'M1_EARLY_TRANSITION',
              barTime: new Date('2026-10-15T12:14:00.000Z'),
              evaluatedAt: new Date('2026-10-15T12:14:00.000Z'),
              policyVersion: 'm1-tactical-v2-m5-lifecycle',
              stopDistance: 0.0005,
              targetDistance: 0.0008,
              estimatedExecutionCostR: 0.0625,
              executionCostSource: 'BROKER_OBSERVED_P90',
              rolloutPhase: 'SHADOW',
            },
          ]
        : [],
    );

    await h.service.runOnce(OPEN_NOW);

    expect(h.loadMatureShadowEpisodeLeaders).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      asOf: new Date('2026-10-15T12:30:00.000Z'),
    });
    expect(h.markShadowOutcome15mV1).toHaveBeenCalledTimes(1);
    expect(h.markShadowOutcome15mV1).toHaveBeenCalledWith(
      'shadow-leader-1',
      expect.objectContaining({
        artifact: 'm1-shadow-outcome-15m-v1',
        modifiesExecution: false,
        episodeLeaderDecisionId: 'shadow-leader-1',
        route: 'M1_EARLY_TRANSITION',
        instrument: 'EURUSD',
        direction: 'BUY',
        policyVersion: 'm1-tactical-v2-m5-lifecycle',
        source: 'COMPLETED_M1_OHLC',
        outcome: 'TP',
      }),
    );
    expect(M1_TACTICAL_ROLLOUT_POLICY_V1.phase).toBe('SHADOW');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('keeps a SHADOW episode pending while its causal 15-bar window is not complete', async () => {
    const h = harness();
    h.loadMatureShadowEpisodeLeaders.mockImplementation(async (request: any) =>
      request.instrument === 'EURUSD'
        ? [
            {
              id: 'shadow-pending-1',
              instrument: 'EURUSD',
              direction: 'SELL',
              route: 'M1_TREND_CONTINUATION',
              barTime: new Date('2026-10-15T12:20:00.000Z'),
              evaluatedAt: new Date('2026-10-15T12:20:00.000Z'),
              policyVersion: 'm1-tactical-v2-m5-lifecycle',
              stopDistance: 0.0005,
              targetDistance: 0.0008,
              estimatedExecutionCostR: 0.05,
              executionCostSource: 'PAPER_SIMULATION_SPREAD',
              rolloutPhase: 'SHADOW',
            },
          ]
        : [],
    );

    await h.service.runOnce(OPEN_NOW);

    expect(h.markShadowOutcome15mV1).not.toHaveBeenCalled();
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('finalizes an unreconstructable SHADOW episode beyond the 60-minute observability boundary as a data gap', async () => {
    const h = harness();
    h.loadMatureShadowEpisodeLeaders.mockImplementation(async (request: any) =>
      request.instrument === 'EURUSD'
        ? [
            {
              id: 'shadow-gap-1',
              instrument: 'EURUSD',
              direction: 'BUY',
              route: 'M1_CONFIRMED_REVERSAL',
              barTime: new Date('2026-10-15T11:20:00.000Z'),
              evaluatedAt: new Date('2026-10-15T11:20:00.000Z'),
              policyVersion: 'm1-tactical-v2-m5-lifecycle',
              stopDistance: 0.0005,
              targetDistance: 0.0008,
              estimatedExecutionCostR: 0.07,
              executionCostSource: 'BROKER_OBSERVED_P90',
              rolloutPhase: 'SHADOW',
            },
          ]
        : [],
    );

    await h.service.runOnce(OPEN_NOW);

    expect(h.markShadowOutcome15mV1).toHaveBeenCalledTimes(1);
    expect(h.markShadowOutcome15mV1).toHaveBeenCalledWith(
      'shadow-gap-1',
      expect.objectContaining({
        artifact: 'm1-shadow-outcome-15m-v1',
        modifiesExecution: false,
        source: 'UNOBSERVABLE_DATA_GAP',
        outcome: 'UNOBSERVABLE_DATA_GAP',
        grossRMultiple: null,
        netRMultiple: null,
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('generates the same durable identity after a restart so the database fence can converge duplicates', async () => {
    const first = harness();
    const second = harness();
    await first.service.runOnce(OPEN_NOW);
    await second.service.runOnce(OPEN_NOW);

    const identity = (call: any[]) => {
      const row = call[0];
      return `${row.userId}|${row.brokerConnectionId}|${row.instrument}|${row.direction}|${row.route}|${row.barTime.toISOString()}|${row.policyVersion}`;
    };
    expect(first.recordDecision.mock.calls.map(identity).sort()).toEqual(
      second.recordDecision.mock.calls.map(identity).sort(),
    );
    expect(first.receiveSignal).not.toHaveBeenCalled();
    expect(second.receiveSignal).not.toHaveBeenCalled();
  });

  it('isolates one M1 pair failure and leaves M5 ownership structurally independent', async () => {
    const h = harness({ marketDataErrorFor: 'EURUSD' });
    const m5State = { slot: 'm5-unchanged', calls: 0 };
    const m5Cycle = jest.fn(() => {
      m5State.calls += 1;
    });
    m5Cycle();

    await expect(h.service.runOnce(OPEN_NOW)).resolves.toBeUndefined();
    m5Cycle();

    expect(h.loadSnapshot).toHaveBeenCalledTimes(6);
    expect(h.recordDecision).toHaveBeenCalledTimes(10);
    expect(m5State).toEqual({ slot: 'm5-unchanged', calls: 2 });
    const m5Source = fs.readFileSync(
      path.resolve(__dirname, './vps-forex-signal-collector.service.ts'),
      'utf8',
    );
    expect(m5Source).not.toContain('M1TacticalSchedulerService');
    expect(m5Source).not.toContain("'./m1-tactical-scheduler.service'");
  });
});

function cleanContinuationFeatures(): M1TacticalFeatureSnapshot {
  return {
    artifact: M1_TACTICAL_FEATURE_ARTIFACT,
    instrument: 'EURUSD',
    decisionTime: new Date('2026-10-15T10:30:00.000Z'),
    latestM1OpenTime: new Date('2026-10-15T10:29:00.000Z'),
    price: 1.1,
    atr14: 0.0005,
    rsi14: 58,
    bodyRangeRatio: 0.55,
    upperWickRatio: 0.15,
    lowerWickRatio: 0.3,
    closeLocation: 0.8,
    ema9: 1.1002,
    ema21: 1.0998,
    emaSeparationAtr: 0.4,
    emaSlopeAtr: 0.22,
    momentum1Atr: 0.22,
    momentum3Atr: 0.55,
    momentum5Atr: 0.72,
    m5BodyPressure3: 0.35,
    m5Momentum1Atr: 0.22,
    m5Momentum3Atr: 0.48,
    breakoutUpAtr: 0.18,
    breakoutDownAtr: 0,
    failedBreakoutUp: false,
    failedBreakoutDown: false,
    efficiency5: 0.72,
    volatilityChange: 0.08,
    extensionAtr: 0.4,
    volatilityScore: 0.28,
    session: 'LONDON',
    alignment: { m5: 0.6, m15: 0.72, h1: 0.65, h4: 0.52 },
    higherTimeframeAgreement: 0.6225,
  };
}

function phase2Harness(
  options: {
    session?: Record<string, unknown> | null;
    currentSession?: Record<string, unknown> | null;
    macroState?: 'CLEAR' | 'HIGH_IMPACT_BLOCK' | 'UNVERIFIED';
    spreadUsable?: boolean;
    reliabilityLosses?: number;
    signalOutcome?: 'EXECUTION_SUCCEEDED' | 'RISK_REJECTED';
    suspendTrendContinuation?: boolean;
    enableAlternativeTrial?: boolean;
    enableCounterPilot?: boolean;
    counterPilotOwnerId?: string;
    enableAdvisoryAlternates?: boolean;
    enableContinuousAdvisory?: boolean;
    enableQualityRisk?: boolean;
    enablePatternMemory?: boolean;
    enableHighConvictionSixLots?: boolean;
    enableOwnerLossAdvisory?: boolean;
    enableOwnerPredispatchConfluenceShadow?: boolean;
    rollout?: any;
    evidenceByRoute?: Record<string, any[]>;
    shadowPairSideOutcomes?: Array<{ observedAt: Date; netR: number }>;
    shadowPairSideOutcomesByConnection?: Record<string, Array<{ observedAt: Date; netR: number }>>;
    /** Verified broker account environment per connection id (default DEMO). */
    accountScopesByConnection?: Record<string, 'DEMO' | 'LIVE' | null>;
    openPositions?: any[];
    duplicateOppositeIntent?: boolean;
    duplicateSameDirectionIntent?: boolean;
    tradeIntentId?: string | null;
    extensionExhaustionReliability?: {
      samples: number;
      wins: number;
      losses: number;
      totalNetR: number;
      averageNetR: number;
      profitFactor: number | null;
      recent3R: number;
    };
    m5EarlyTransitionEvidence?: {
      instrument: string;
      direction: 'BUY' | 'SELL';
      marketBarTime: Date;
      evaluatedAt: Date;
      strategyRoute: string;
      paperAdmitted: boolean;
      paperExecutionEligible: boolean;
      eventRisk: 'CLEAR' | 'HIGH_IMPACT_BLOCK' | 'UNVERIFIED';
      driftState: string;
      netExpectedR: number;
      ensembleScore: number;
      consensusPassed: number;
      consensusRequired: number;
    } | null;
    fastStopBrake?: {
      active: boolean;
      reason: 'CLEAR' | 'RECENT_FAST_STOP';
      latestFastStopClosedAt: Date | null;
      latestFastStopDurationMinutes: number | null;
      cooldownMinutes: number;
      maxStopDurationMinutes: number;
    };
    portfolioNetLossBrake?: {
      artifact: 'm1-portfolio-net-loss-brake-v1';
      active: boolean;
      reason: 'CLEAR' | 'RECENT_PORTFOLIO_NET_LOSS_STREAK';
      recentClosedTrades: number;
      consecutiveNetLosses: number;
      latestClosedAt: Date | null;
      cooldownMinutes: number;
      cooldownRemainingSeconds: number;
    };
    multimodelLossStreakBrake?: {
      artifact: 'm1-multimodel-loss-streak-brake-v1';
      active: boolean;
      reason: 'CLEAR' | 'RECENT_MULTIMODEL_LOSS_STREAK';
      strategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION';
      recentClosedTrades: number;
      recentLosses: number;
      recentWins: number;
      cumulativeRealisedPnl: number;
      latestClosedAt: Date | null;
      cooldownHours: number;
      cooldownRemainingSeconds: number;
    };
    trainedExpertState?: 'CONFIRM' | 'CONFLICT' | 'ABSTAIN' | 'STALE' | 'UNAVAILABLE';
    trainedExpertDirection?: 'BUY' | 'SELL';
    existingDecision?: {
      signalId?: string | null;
      tradeIntentId?: string | null;
      outcomeState?: string | null;
      outcomeReason?: string | null;
    };
  } = {},
) {
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'conn-1',
        'vpsForexScanner.m1MarketDataConnectionId': 'demo-conn-1',
        IREXPRO_PEPPERSTONE_DEMO_PAUSE_TREND_CONTINUATION: options.suspendTrendContinuation
          ? 'enabled'
          : '',
        IREXPRO_PEPPERSTONE_DEMO_ALTERNATIVE_TRIAL: options.enableAlternativeTrial ? 'enabled' : '',
        IREXPRO_PEPPERSTONE_DEMO_COUNTER_PILOT: options.enableCounterPilot ? 'enabled' : '',
        IREXPRO_PEPPERSTONE_DEMO_ADVISORY_ALTERNATES: options.enableAdvisoryAlternates
          ? 'enabled'
          : '',
        IREXPRO_PEPPERSTONE_DEMO_CONTINUOUS_ALTERNATES: options.enableContinuousAdvisory
          ? 'enabled'
          : '',
        IREXPRO_PEPPERSTONE_DEMO_ADVISORY_QUALITY_RISK: options.enableQualityRisk ? 'enabled' : '',
        IREXPRO_PEPPERSTONE_DEMO_PATTERN_MEMORY: options.enablePatternMemory ? 'enabled' : '',
        IREXPRO_PEPPERSTONE_DEMO_HIGH_CONVICTION_6LOT: options.enableHighConvictionSixLots
          ? 'enabled'
          : '',
        IREXPRO_OWNER_DEMO_LOSS_PAUSES_ADVISORY_ONLY: options.enableOwnerLossAdvisory
          ? 'enabled'
          : '',
        IREXPRO_OWNER_DEMO_PREDISPATCH_FEE_CONFLUENCE_SHADOW:
          options.enableOwnerPredispatchConfluenceShadow ? 'enabled' : '',
        VPS_FOREX_SCANNER_USER_ID:
          options.counterPilotOwnerId ??
          (options.enableContinuousAdvisory || options.enableOwnerLossAdvisory ? 'user-1' : ''),
      };
      return values[key] ?? fallback;
    }),
  } as unknown as ConfigService;
  const marketData = { loadSnapshot: jest.fn() } as unknown as M1TacticalMarketDataService;
  const macro = {
    assess: jest.fn().mockResolvedValue({ state: options.macroState ?? 'CLEAR' }),
  } as unknown as MacroEventRiskService;
  const recordDecision = jest.fn(async (value: any) => ({
    id: `decision-${value.instrument}-${value.direction}-${value.route}`,
    ...value,
    signalId: options.existingDecision?.signalId ?? null,
    tradeIntentId: options.existingDecision?.tradeIntentId ?? null,
    outcomeState: options.existingDecision?.outcomeState ?? null,
    outcomeReason: options.existingDecision?.outcomeReason ?? null,
    outcomeObservedAt: null,
    createdAt: value.evaluatedAt,
    updatedAt: value.evaluatedAt,
  }));
  const lossCount = options.reliabilityLosses ?? 0;
  const continuationLosses = Array.from({ length: lossCount }, (_, index) => ({
    route: 'M1_TREND_CONTINUATION',
    instrument: 'EURUSD',
    direction: 'BUY',
    policyVersion: 'm1-tactical-v2-m5-lifecycle',
    realisedPnl: -1,
    closedAt: new Date(`2026-10-15T10:${20 + index}:00.000Z`),
  }));
  const loadRoutePairSideEvidence = jest.fn(
    async (request: any) => options.evidenceByRoute?.[request.route] ?? continuationLosses,
  );
  const loadShadowPairSideOutcomes = jest.fn(async (request: any) => {
    return (
      options.shadowPairSideOutcomesByConnection?.[request.brokerConnectionId] ??
      options.shadowPairSideOutcomes ??
      []
    );
  });
  const markExecutionLink = jest.fn().mockResolvedValue(undefined);
  const markOutcomeState = jest.fn().mockResolvedValue(undefined);
  const loadOpenPaperPositions = jest.fn().mockResolvedValue(options.openPositions ?? []);
  const loadOpenPaperRiskPositions = jest.fn().mockResolvedValue([]);
  const loadLatestM5EarlyTransitionEvidence = jest
    .fn()
    .mockResolvedValue(options.m5EarlyTransitionEvidence ?? null);
  const loadExtensionExhaustionShadowReliability = jest.fn().mockResolvedValue(
    options.extensionExhaustionReliability ?? {
      samples: 0,
      wins: 0,
      losses: 0,
      totalNetR: 0,
      averageNetR: 0,
      profitFactor: null,
      recent3R: 0,
    },
  );
  const loadFastStopRegimeBrake = jest.fn().mockResolvedValue(
    options.fastStopBrake ?? {
      active: false,
      reason: 'CLEAR',
      latestFastStopClosedAt: null,
      latestFastStopDurationMinutes: null,
      cooldownMinutes: 5,
      maxStopDurationMinutes: 2,
    },
  );
  const loadPortfolioNetLossStreakBrake = jest.fn().mockResolvedValue(
    options.portfolioNetLossBrake ?? {
      artifact: 'm1-portfolio-net-loss-brake-v1',
      active: false,
      reason: 'CLEAR',
      recentClosedTrades: 0,
      consecutiveNetLosses: 0,
      latestClosedAt: null,
      cooldownMinutes: 120,
      cooldownRemainingSeconds: 0,
    },
  );
  const loadMultimodelLossStreakBrake = jest.fn().mockResolvedValue(
    options.multimodelLossStreakBrake ?? {
      artifact: 'm1-multimodel-loss-streak-brake-v1',
      active: false,
      reason: 'CLEAR',
      strategyRoute: 'TREND_CONTINUATION',
      recentClosedTrades: 0,
      recentLosses: 0,
      recentWins: 0,
      cumulativeRealisedPnl: 0,
      latestClosedAt: null,
      cooldownHours: 12,
      cooldownRemainingSeconds: 0,
    },
  );
  const hasRecentM1RecoveryCanary = jest.fn().mockResolvedValue(false);
  const isActiveConnectedOwnerDemoBroker = jest.fn().mockResolvedValue(false);
  const loadQualifiedM1ContinuationAfterFeeEvidence = jest.fn().mockResolvedValue(null);
  const hasRecentM1QualifiedContinuationCanary = jest.fn().mockResolvedValue(false);
  const hasActiveM1Intent = jest
    .fn()
    .mockResolvedValue(options.duplicateSameDirectionIntent ?? false);
  const hasActiveOppositeM1Intent = jest
    .fn()
    .mockResolvedValue(options.duplicateOppositeIntent ?? false);
  const markRescueObservation = jest.fn().mockResolvedValue(undefined);
  // Existing generic cTrader, PAPER and IC Markets tests remain outside the
  // explicitly owned Pepperstone DEMO loss-control pilot.
  const isPepperstoneDemoBrokerConnection = jest.fn().mockResolvedValue(false);
  const isPepperstoneUsdDemoBrokerConnection = jest
    .fn()
    .mockResolvedValue(options.enableOwnerLossAdvisory === true);
  const loadDemoAlternativeTrialEntryCount = jest.fn().mockResolvedValue(0);
  const loadRecentlyProtectedSameSideReentry = jest.fn().mockResolvedValue({
    active: false,
    cooldownRemainingSeconds: 0,
  });
  const loadPriorClosedCommissionRiskR = jest.fn().mockResolvedValue({
    sampleCount: 27,
    p90FeeR: 0.285,
  });
  const loadPepperstonePairSideAsOfRows = jest.fn().mockResolvedValue([]);
  const loadOwnerPepperstoneDemoAdvisoryRecentNet = jest.fn().mockResolvedValue({
    samples: 5,
    losing: 4,
    winning: 1,
    averageNetR: -0.42,
  });
  const loadOwnerPepperstoneDemoPatternHistory = jest.fn().mockResolvedValue([]);
  const loadPendingDriftCounterfactuals = jest.fn().mockResolvedValue([]);
  const markDriftCounterfactual15m = jest.fn().mockResolvedValue(undefined);
  const loadMatureLowVolRangeLeaders = jest.fn().mockResolvedValue([]);
  const markLowVolRangeShadowOutcome = jest.fn().mockResolvedValue(undefined);
  const getBrokerConnectionAccountScope = jest.fn(async (request: any) =>
    request?.brokerConnectionId
      ? (options.accountScopesByConnection?.[request.brokerConnectionId] ?? 'DEMO')
      : null,
  );
  const evidence = {
    recordDecision,
    loadRoutePairSideEvidence,
    loadShadowPairSideOutcomes,
    markExecutionLink,
    markOutcomeState,
    loadOpenPaperPositions,
    loadOpenPaperRiskPositions,
    loadLatestM5EarlyTransitionEvidence,
    loadExtensionExhaustionShadowReliability,
    loadFastStopRegimeBrake,
    loadPortfolioNetLossStreakBrake,
    loadMultimodelLossStreakBrake,
    hasRecentM1RecoveryCanary,
    isActiveConnectedOwnerDemoBroker,
    loadQualifiedM1ContinuationAfterFeeEvidence,
    hasRecentM1QualifiedContinuationCanary,
    hasActiveM1Intent,
    hasActiveOppositeM1Intent,
    markRescueObservation,
    isPepperstoneDemoBrokerConnection,
    isPepperstoneUsdDemoBrokerConnection,
    loadDemoAlternativeTrialEntryCount,
    loadRecentlyProtectedSameSideReentry,
    loadPriorClosedCommissionRiskR,
    loadPepperstonePairSideAsOfRows,
    loadOwnerPepperstoneDemoAdvisoryRecentNet,
    loadOwnerPepperstoneDemoPatternHistory,
    loadPendingDriftCounterfactuals,
    markDriftCounterfactual15m,
    loadMatureLowVolRangeLeaders,
    markLowVolRangeShadowOutcome,
    getBrokerConnectionAccountScope,
  } as unknown as M1TacticalEvidenceService;
  const receiveSignal = jest.fn(async (candidate: any) => ({
    outcome: options.signalOutcome ?? 'EXECUTION_SUCCEEDED',
    signalId: candidate.signalId,
    ...(options.signalOutcome === 'RISK_REJECTED'
      ? { reason: 'risk gate rejected test candidate' }
      : { tradeId: 'trade-1' }),
  }));
  const signal = { receiveSignal } as unknown as AiSignalService;
  const getActiveSession = jest
    .fn()
    .mockResolvedValue(
      options.session === undefined
        ? { id: 'session-1', executionMode: ExecutionMode.PAPER_ONLY, brokerConnectionId: 'conn-1' }
        : options.session,
    );
  const getActiveSessionForClient = jest
    .fn()
    .mockResolvedValue(options.currentSession === undefined ? null : options.currentSession);
  // CONCURRENT ACCOUNT AUTHORITY: the scheduler resolves the session for the
  // exact connection it is evaluating, never a user-wide "current session".
  const getActiveSessionForConnection = jest
    .fn()
    .mockImplementation(async () => getActiveSession());
  const getOpenSessionForConnection = jest
    .fn()
    .mockImplementation(async (userId: string) => getActiveSessionForClient(userId));
  const listActiveSessions = jest.fn().mockImplementation(async () => {
    const session = await getActiveSession();
    return session ? [session] : [];
  });
  const closeTrade = jest.fn();
  const execution = {
    getActiveSession,
    getActiveSessionForClient,
    getActiveSessionForConnection,
    getOpenSessionForConnection,
    listActiveSessions,
    closeTrade,
  } as unknown as ExecutionService;
  const findBySignal = jest
    .fn()
    .mockResolvedValue(options.tradeIntentId ? { id: options.tradeIntentId } : null);
  const tradeIntent = { findBySignal } as unknown as TradeIntentService;
  const rollout = {
    ...(options.rollout ?? M1_TACTICAL_ROLLOUT_POLICY_V2),
    instruments: ['EURUSD'] as const,
  };
  const allocation = {
    getUserCapitalAllocationState: jest.fn().mockResolvedValue({
      hasAllocation: true,
      allocatedCapital: '1000',
    }),
  } as unknown as AllocationService;
  const trainedExpertEvaluate = jest.fn().mockImplementation(async (input: any) => {
    const state = options.trainedExpertState ?? 'CONFIRM';
    const direction = options.trainedExpertDirection ?? input.candidateDirection;
    return {
      state,
      reason: state === 'UNAVAILABLE' ? 'BROKER_MARKET_DATA_UNAVAILABLE' : null,
      decisionTime: input.candidateCloseTime.toISOString(),
      freshnessSeconds: 0,
      allBrokerNative: state !== 'STALE',
      direction: state === 'ABSTAIN' || state === 'UNAVAILABLE' ? null : direction,
      admitted: state === 'CONFIRM' || state === 'CONFLICT',
      ensembleConfidence: 0.76,
      meanOpportunityProbability: 0.63,
      longVotes: direction === 'BUY' ? 3 : 0,
      shortVotes: direction === 'SELL' ? 3 : 0,
      regime: 'calm',
      modifiesExecution: false,
    };
  });
  const highConvictionExpert = {
    evaluate: trainedExpertEvaluate,
  } as unknown as HighConvictionBrokerExpertService;
  const service = new M1TacticalSchedulerService(
    config,
    marketData,
    macro,
    evidence,
    signal,
    rollout,
    execution,
    options.tradeIntentId === undefined ? undefined : tradeIntent,
    allocation,
  );
  (service as any).highConvictionBrokerExpert = highConvictionExpert;
  return {
    service,
    recordDecision,
    loadRoutePairSideEvidence,
    loadShadowPairSideOutcomes,
    markExecutionLink,
    markOutcomeState,
    receiveSignal,
    getActiveSession,
    getActiveSessionForClient,
    getActiveSessionForConnection,
    getOpenSessionForConnection,
    listActiveSessions,
    closeTrade,
    loadOpenPaperPositions,
    loadOpenPaperRiskPositions,
    loadLatestM5EarlyTransitionEvidence,
    loadExtensionExhaustionShadowReliability,
    loadFastStopRegimeBrake,
    loadPortfolioNetLossStreakBrake,
    loadMultimodelLossStreakBrake,
    hasRecentM1RecoveryCanary,
    getBrokerConnectionAccountScope,
    isActiveConnectedOwnerDemoBroker,
    loadQualifiedM1ContinuationAfterFeeEvidence,
    hasRecentM1QualifiedContinuationCanary,
    hasActiveM1Intent,
    hasActiveOppositeM1Intent,
    markRescueObservation,
    isPepperstoneDemoBrokerConnection,
    isPepperstoneUsdDemoBrokerConnection,
    loadDemoAlternativeTrialEntryCount,
    loadRecentlyProtectedSameSideReentry,
    loadPriorClosedCommissionRiskR,
    loadPepperstonePairSideAsOfRows,
    loadOwnerPepperstoneDemoAdvisoryRecentNet,
    loadOwnerPepperstoneDemoPatternHistory,
    loadPendingDriftCounterfactuals,
    markDriftCounterfactual15m,
    loadMatureLowVolRangeLeaders,
    markLowVolRangeShadowOutcome,
    findBySignal,
    trainedExpertEvaluate,
    loadSnapshot: (marketData as any).loadSnapshot as jest.Mock,
  };
}

describe('M1 tactical scheduler broker binding', () => {
  it('binds professional DEMO V8 execution to the broker-native M1 connection', () => {
    const { service } = phase2Harness({ rollout: M1_TACTICAL_ROLLOUT_POLICY_V8 });

    expect((service as any).connectionId()).toBe('demo-conn-1');
  });

  it('reports promoted DEMO authority in V8 startup telemetry', () => {
    const { service } = phase2Harness({ rollout: M1_TACTICAL_ROLLOUT_POLICY_V8 });
    const log = jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);

    service.onModuleInit();
    service.onModuleDestroy();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('authority=DEMO_FULL_AUTO_PROMOTED'));
  });

  it('keeps PAPER rollout execution bound to the research paper connection', () => {
    const { service } = phase2Harness({ rollout: M1_TACTICAL_ROLLOUT_POLICY_V7 });

    expect((service as any).connectionId()).toBe('conn-1');
  });
});

async function driveCleanContinuation(
  h: ReturnType<typeof phase2Harness>,
  options: { spreadUsable?: boolean } = {},
) {
  const features = cleanContinuationFeatures();
  const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
  const route = classifyM1TacticalRoute(buy, sell, features, M1_TACTICAL_POLICY_V2);
  expect(route.route).toBe('M1_TREND_CONTINUATION');
  expect(route.eligible).toBe(true);
  const spreadEvidence =
    options.spreadUsable === false
      ? null
      : {
          source: 'BROKER_OBSERVED_P90' as const,
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: '2026-10-15T10:30:00.000Z',
        };
  await (h.service as any).persistCandidate(
    'user-1',
    'conn-1',
    buy,
    sell,
    features,
    'CLEAR',
    spreadEvidence,
    features.decisionTime,
  );
}

describe('M1 risk-regime contract', () => {
  it('maps M1 strategy routes into the risk engine regime vocabulary', () => {
    expect(m1RiskMarketRegime('M1_TREND_CONTINUATION')).toBe('TREND_HEALTHY');
    expect(m1RiskMarketRegime('M1_CONFIRMED_REVERSAL')).toBe('REVERSAL');
    expect(m1RiskMarketRegime('M1_EARLY_TRANSITION')).toBe('TRANSITION');
    expect(m1RiskMarketRegime('ABSTAIN')).toBeUndefined();
  });
});

describe('M1TacticalSchedulerService PAPER continuation phase', () => {
  it('version-gates route execution so phase 2 permits continuation only', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V2.phase).toBe('PAPER_CONTINUATION');
    expect(m1RouteExecutableInPhase('PAPER_CONTINUATION', 'M1_TREND_CONTINUATION')).toBe(true);
    expect(m1RouteExecutableInPhase('PAPER_CONTINUATION', 'M1_CONFIRMED_REVERSAL')).toBe(false);
    expect(m1RouteExecutableInPhase('PAPER_CONTINUATION', 'M1_EARLY_TRANSITION')).toBe(false);
    expect(m1RouteExecutableInPhase('PAPER_CONTINUATION', 'ABSTAIN')).toBe(false);
  });

  it('submits a governed continuation only with the exact active PAPER session', async () => {
    const h = phase2Harness();
    await driveCleanContinuation(h);
    expect(h.getActiveSessionForConnection).toHaveBeenCalledWith('user-1', 'conn-1');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);

    for (const badSession of [
      null,
      { id: 'session-2', executionMode: ExecutionMode.FULL_AUTO, brokerConnectionId: 'conn-1' },
      {
        id: 'session-3',
        executionMode: ExecutionMode.PAPER_ONLY,
        brokerConnectionId: 'other-conn',
      },
    ]) {
      const bad = phase2Harness({ session: badSession });
      await driveCleanContinuation(bad);
      expect(bad.receiveSignal).not.toHaveBeenCalled();
    }
  });

  it('keeps PAPER execution independent when the counterfactual observer is unavailable', async () => {
    const h = phase2Harness();
    h.loadPendingDriftCounterfactuals.mockRejectedValueOnce(new Error('observer unavailable'));
    const market = snapshot('EURUSD', new Date('2026-10-15T10:30:00.000Z'));

    await expect(
      (h.service as any).settleMatureDriftCounterfactuals(
        'user-1',
        'conn-1',
        'EURUSD',
        new Date('2026-10-15T10:30:00.000Z'),
        market.m1,
      ),
    ).resolves.toBeUndefined();
    await driveCleanContinuation(h);

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('emits a PAPER-only M1 signal with durable decision and payoff metadata', async () => {
    const h = phase2Harness();
    await driveCleanContinuation(h);
    const signal = h.receiveSignal.mock.calls[0]![0];
    expect(signal).toMatchObject({
      userId: 'user-1',
      tradingSessionId: 'session-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
      direction: 'BUY',
      timeframe: 'M1',
      strategyCode: 'external-irexpro-m1-tactical',
      modelVersion: 'external-provider/irexpro-m1-tactical/m1-tactical-v2-m5-lifecycle',
      marketRegime: 'TREND_HEALTHY',
      metadata: expect.objectContaining({
        external_provider_paper_only: true,
        production_eligible: false,
        position_sizing_tier: 'RESEARCH',
        m1_tactical_route: 'M1_TREND_CONTINUATION',
        m1_policy_version: 'm1-tactical-v2-m5-lifecycle',
        m1_decision_id: 'decision-EURUSD-BUY-M1_TREND_CONTINUATION',
        m1_gross_expected_r: expect.any(Number),
        m1_execution_cost_r: expect.any(Number),
        m1_net_expected_r: expect.any(Number),
      }),
    });
    expect(signal.signalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.markExecutionLink).toHaveBeenCalledWith(
      'decision-EURUSD-BUY-M1_TREND_CONTINUATION',
      signal.signalId,
      undefined,
    );
  });

  it('does not resubmit a durable decision that already created a trade intent', async () => {
    const h = phase2Harness({
      existingDecision: {
        signalId: 'existing-signal',
        tradeIntentId: 'existing-intent',
        outcomeState: 'EXECUTION_SUCCEEDED',
      },
    });

    await driveCleanContinuation(h);

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.markExecutionLink).not.toHaveBeenCalled();
    expect(h.markOutcomeState).not.toHaveBeenCalled();
  });

  it('keeps a pre-intent RISK_REJECTED decision retryable', async () => {
    const h = phase2Harness({
      existingDecision: {
        signalId: 'existing-signal',
        tradeIntentId: null,
        outcomeState: 'RISK_REJECTED',
      },
    });

    await driveCleanContinuation(h);

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('backfills the durable TradeIntent id onto an executed M1 decision after signal processing', async () => {
    const h = phase2Harness({ tradeIntentId: 'intent-1' });
    await driveCleanContinuation(h);

    const signalId = h.receiveSignal.mock.calls[0]![0].signalId;
    expect(h.findBySignal).toHaveBeenCalledWith('user-1', signalId);
    expect(h.markExecutionLink).toHaveBeenLastCalledWith(
      'decision-EURUSD-BUY-M1_TREND_CONTINUATION',
      signalId,
      'intent-1',
    );
  });

  it('allows conservative PAPER simulation spread without upgrading it to production evidence', async () => {
    const h = phase2Harness();
    const features = { ...cleanContinuationFeatures(), closeLocation: 0.85 };
    const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);

    await (h.service as any).persistCandidate(
      'user-1',
      'conn-1',
      buy,
      sell,
      features,
      'CLEAR',
      null,
      features.decisionTime,
      0.0001,
    );

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({
        external_provider_paper_only: true,
        production_eligible: false,
        m1_execution_cost_source: 'PAPER_SIMULATION_SPREAD',
      }),
    );
    expect(h.recordDecision.mock.calls[0]![0].governance.genericGovernance).toEqual(
      expect.objectContaining({
        executionCostSource: 'PAPER_SIMULATION_SPREAD',
        executionSpreadEvidenceValid: false,
        paperExecutionCostUsable: true,
        paperPromotionEligible: false,
      }),
    );
  });

  it('keeps event-risk, spread and reliability blockers ahead of signal submission', async () => {
    const eventBlocked = phase2Harness({ macroState: 'UNVERIFIED' });
    const features = cleanContinuationFeatures();
    const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
    await (eventBlocked.service as any).persistCandidate(
      'user-1',
      'conn-1',
      buy,
      sell,
      features,
      'UNVERIFIED',
      {
        source: 'BROKER_OBSERVED_P90',
        spreadPrice: 0.00004,
        sampleCount: 20,
        percentile: 0.9,
        windowMinutes: 30,
        latestSampleAt: '2026-10-15T10:30:00.000Z',
      },
      features.decisionTime,
    );
    expect(eventBlocked.receiveSignal).not.toHaveBeenCalled();

    const spreadBlocked = phase2Harness();
    await driveCleanContinuation(spreadBlocked, { spreadUsable: false });
    expect(spreadBlocked.receiveSignal).not.toHaveBeenCalled();

    const reliabilityBlocked = phase2Harness({ reliabilityLosses: 3 });
    await driveCleanContinuation(reliabilityBlocked);
    expect(reliabilityBlocked.receiveSignal).not.toHaveBeenCalled();
  });

  it('blocks an otherwise executable pair-side for five minutes after an unusually fast stop-out', async () => {
    const h = phase2Harness({
      fastStopBrake: {
        active: true,
        reason: 'RECENT_FAST_STOP',
        latestFastStopClosedAt: new Date('2026-10-15T10:28:30.000Z'),
        latestFastStopDurationMinutes: 0.75,
        cooldownMinutes: 5,
        maxStopDurationMinutes: 2,
      },
    });

    await driveCleanContinuation(h);

    expect(h.loadFastStopRegimeBrake).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'conn-1',
        instrument: 'EURUSD',
        direction: 'BUY',
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        executionAuthority: 'NONE',
        blockers: expect.arrayContaining(['M1_FAST_STOP_REGIME_BRAKE']),
        governance: expect.objectContaining({
          fastStopRegimeBrake: expect.objectContaining({
            active: true,
            reason: 'RECENT_FAST_STOP',
          }),
        }),
      }),
    );
  });

  it('persists downstream risk rejection and reuses the same signal identity on retry/restart', async () => {
    const rejected = phase2Harness({ signalOutcome: 'RISK_REJECTED' });
    await driveCleanContinuation(rejected);
    expect(rejected.markOutcomeState).toHaveBeenCalledWith(
      'decision-EURUSD-BUY-M1_TREND_CONTINUATION',
      'RISK_REJECTED',
      expect.any(Date),
      'risk gate rejected test candidate',
    );

    const first = phase2Harness();
    const second = phase2Harness();
    await driveCleanContinuation(first);
    await driveCleanContinuation(second);
    expect(first.receiveSignal.mock.calls[0]![0].signalId).toBe(
      second.receiveSignal.mock.calls[0]![0].signalId,
    );
  });
});

function reversalFeatures(): M1TacticalFeatureSnapshot {
  return {
    ...cleanContinuationFeatures(),
    failedBreakoutDown: true,
    breakoutUpAtr: 0.1,
    emaSeparationAtr: 0.22,
    emaSlopeAtr: 0.35,
    momentum1Atr: 0.55,
    momentum3Atr: 0.72,
    momentum5Atr: 0.48,
    alignment: { m5: 0.08, m15: -0.08, h1: -0.18, h4: -0.22 },
    higherTimeframeAgreement: -0.1,
    closeLocation: 0.9,
    lowerWickRatio: 0.55,
    upperWickRatio: 0.05,
  };
}

function transitionFeatures(): M1TacticalFeatureSnapshot {
  return {
    ...cleanContinuationFeatures(),
    // 0.28 remains an M1 early-transition structure while mapping to the
    // frozen Plan-B transition minimum (0.14 after the historical /2 scale).
    emaSeparationAtr: 0.28,
    emaSlopeAtr: 0.32,
    momentum1Atr: 0.42,
    momentum3Atr: 0.5,
    momentum5Atr: 0.45,
    breakoutUpAtr: 0.12,
    alignment: { m5: 0.25, m15: 0.11, h1: -0.06, h4: -0.08 },
    higherTimeframeAgreement: 0.055,
    efficiency5: 0.78,
    closeLocation: 0.88,
  };
}

async function driveFeatures(
  h: ReturnType<typeof phase2Harness>,
  features: M1TacticalFeatureSnapshot,
  options: {
    eventRisk?: 'CLEAR' | 'HIGH_IMPACT_BLOCK' | 'UNVERIFIED';
    spreadEvidence?: any;
    brokerConnectionId?: string;
    brokerMarketContext?: M1TacticalMarketSnapshot;
  } = {},
) {
  const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
  const route = classifyM1TacticalRoute(buy, sell, features, M1_TACTICAL_POLICY_V2);
  await (h.service as any).persistCandidate(
    'user-1',
    options.brokerConnectionId ?? 'conn-1',
    buy,
    sell,
    features,
    options.eventRisk ?? 'CLEAR',
    options.spreadEvidence === undefined
      ? {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        }
      : options.spreadEvidence,
    features.decisionTime,
    undefined,
    undefined,
    options.brokerMarketContext,
  );
  return route;
}

describe('M1TacticalSchedulerService PAPER all-routes phase', () => {
  it('version-gates phase 3 to all three research routes', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V3.phase).toBe('PAPER_ALL_ROUTES');
    expect(m1RouteExecutableInPhase('PAPER_ALL_ROUTES', 'M1_TREND_CONTINUATION')).toBe(true);
    expect(m1RouteExecutableInPhase('PAPER_ALL_ROUTES', 'M1_CONFIRMED_REVERSAL')).toBe(true);
    expect(m1RouteExecutableInPhase('PAPER_ALL_ROUTES', 'M1_EARLY_TRANSITION')).toBe(true);
    expect(m1RouteExecutableInPhase('PAPER_ALL_ROUTES', 'ABSTAIN')).toBe(false);
  });

  it('uses a distinct M5-lifecycle policy version so pre-lifecycle losses cannot veto fresh timing evidence', async () => {
    const h = phase2Harness();

    await driveCleanContinuation(h);

    expect(h.loadRoutePairSideEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        currentPolicyVersion: 'm1-tactical-v2-m5-lifecycle',
        compatiblePolicyVersions: ['m1-tactical-v2-m5-lifecycle'],
      }),
    );
    expect(h.recordDecision).toHaveBeenCalledWith(
      expect.objectContaining({ policyVersion: 'm1-tactical-v2-m5-lifecycle' }),
    );
  });

  it('qualifies reversal only from the reversal route evidence key and never borrows continuation losses', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V3,
      evidenceByRoute: {
        M1_TREND_CONTINUATION: Array.from({ length: 3 }, () => ({
          route: 'M1_TREND_CONTINUATION',
          instrument: 'EURUSD',
          direction: 'BUY',
          policyVersion: 'm1-tactical-v2-m5-lifecycle',
          realisedPnl: -1,
          closedAt: new Date('2026-10-15T10:20:00.000Z'),
        })),
        M1_CONFIRMED_REVERSAL: [],
      },
    });
    const route = await driveFeatures(h, reversalFeatures());
    expect(route.route).toBe('M1_CONFIRMED_REVERSAL');
    expect(h.loadRoutePairSideEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ route: 'M1_CONFIRMED_REVERSAL' }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata.m1_tactical_route).toBe(
      'M1_CONFIRMED_REVERSAL',
    );
  });

  it('qualifies early transition only from the transition evidence key with its own route floor', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V3,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const route = await driveFeatures(h, transitionFeatures());
    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.loadRoutePairSideEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ route: 'M1_EARLY_TRANSITION' }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({
        m1_tactical_route: 'M1_EARLY_TRANSITION',
        m1_route_net_expected_r_floor: expect.any(Number),
      }),
    );
  });

  it('preserves same pair-side participation while realised reliability remains eligible', async () => {
    const h = phase2Harness({ duplicateSameDirectionIntent: true });

    await driveCleanContinuation(h);

    expect(h.hasActiveM1Intent).not.toHaveBeenCalled();
    expect(h.recordDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        blockers: expect.not.arrayContaining(['M1_ACTIVE_PAIR_SIDE_INTENT']),
        executionAuthority: 'PAPER_ONLY_RESEARCH',
      }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('loads the authoritative open M1 position and duplicate-opposite state before recording rescue shadow evidence', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V3,
      openPositions: [
        {
          tradeId: 'trade-1',
          tradeIntentId: 'intent-1',
          instrument: 'EURUSD',
          direction: 'SELL',
          openedAt: new Date('2026-10-15T10:00:00.000Z'),
          decisionId: 'decision-old',
          route: 'M1_TREND_CONTINUATION',
          policyVersion: 'm1-tactical-v2-m5-lifecycle',
          originalNetExpectedR: 0.18,
        },
      ],
      duplicateOppositeIntent: false,
    });

    const rescue = await (h.service as any).observeOpenPositionRescueShadow({
      decisionId: 'decision-current',
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
      originalDirection: 'SELL',
      oppositeDirection: 'BUY',
      originalInvalidated: true,
      originalNetExpectedR: -0.1,
      oppositeNetExpectedR: 0.45,
      oppositeGovernanceEligible: true,
      oppositeBlockers: [],
      observedAt: new Date('2026-10-15T10:31:00.000Z'),
    });

    expect(h.loadOpenPaperPositions).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
    });
    expect(h.hasActiveOppositeM1Intent).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      instrument: 'EURUSD',
      direction: 'BUY',
    });
    expect(rescue).toMatchObject({
      eligible: true,
      reason: 'SHADOW_RESCUE_CANDIDATE',
      executionAuthority: 'NONE',
      modifiesExecution: false,
    });
    expect(h.markRescueObservation).toHaveBeenCalledWith(
      'decision-current',
      expect.objectContaining({
        openTradeId: 'trade-1',
        openDecisionId: 'decision-old',
        rescue: expect.objectContaining({ executionAuthority: 'NONE', modifiesExecution: false }),
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.closeTrade).not.toHaveBeenCalled();
  });

  it('records a rescue candidate as shadow evidence without submitting or closing anything', async () => {
    const h = phase2Harness({ rollout: M1_TACTICAL_ROLLOUT_POLICY_V3 });
    const schedulerSource = fs.readFileSync(
      path.resolve(__dirname, './m1-tactical-scheduler.service.ts'),
      'utf8',
    );
    const decision = await (h.service as any).recordFailedMoveRescueShadow(
      'decision-current',
      {
        originalInvalidated: true,
        originalNetExpectedR: -0.1,
        oppositeNetExpectedR: 0.45,
        oppositeGovernanceEligible: true,
        oppositeBlockers: [],
        duplicateOppositeIntent: false,
        reversalAllowedByPolicy: true,
      },
      { openTradeId: 'trade-1', openDecisionId: 'decision-old' },
      new Date('2026-10-15T10:31:00.000Z'),
    );
    expect(decision).toMatchObject({
      eligible: true,
      reason: 'SHADOW_RESCUE_CANDIDATE',
      executionAuthority: 'NONE',
      modifiesExecution: false,
    });
    expect(h.markRescueObservation).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.closeTrade).not.toHaveBeenCalled();
    expect(schedulerSource).not.toContain('BrokerAdapter');
    expect(schedulerSource).not.toContain('BrokerService');
  });
});

describe('M1 early-transition micro PAPER phase', () => {
  const positiveShadowOutcomes = [
    { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 1.5 },
    { observedAt: new Date('2026-10-15T09:20:00.000Z'), netR: 0.225 },
    { observedAt: new Date('2026-10-15T08:20:00.000Z'), netR: -0.195 },
  ];

  it('executes only early-transition at a 0.01 lot cap', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V4.phase).toBe('PAPER_EARLY_TRANSITION_MICRO');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V4.paperVolumeCap).toBe(0.01);
    expect(m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_MICRO', 'M1_EARLY_TRANSITION')).toBe(
      true,
    );
    expect(m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_MICRO', 'M1_TREND_CONTINUATION')).toBe(
      false,
    );
    expect(m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_MICRO', 'M1_CONFIRMED_REVERSAL')).toBe(
      false,
    );
    expect(m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_MICRO', 'ABSTAIN')).toBe(false);
  });

  it('submits a causally qualified early-transition sleeve at micro size', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    const route = await driveFeatures(h, transitionFeatures());

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'conn-1',
      route: 'M1_EARLY_TRANSITION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      evaluatedAt: new Date('2026-10-15T10:30:00.000Z'),
    });
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.01,
        timeframe: 'M1',
        metadata: expect.objectContaining({
          m1_rollout_phase: 'PAPER_EARLY_TRANSITION_MICRO',
          m1_shadow_pair_side_reliability_reason: 'POSITIVE_SHADOW_EXPECTANCY',
          m1_shadow_pair_side_reliability_samples: 3,
        }),
      }),
    );
  });

  it('keeps an early-transition sleeve shadow-only until causal pair-side evidence qualifies', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes.slice(0, 2),
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures());

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        executionAuthority: 'NONE',
        blockers: expect.arrayContaining(['M1_SHADOW_RELIABILITY_INSUFFICIENT_SHADOW_EVIDENCE']),
      }),
    );
  });

  it('rescues only an out-of-distribution generic governance blocker for a qualified micro sleeve', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const features = { ...transitionFeatures(), volatilityScore: 0.9 };

    const route = await driveFeatures(h, features);

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({ m1_micro_drift_only_rescue: true }),
    );
  });

  it('never lets micro authority bypass event, cost, or mature actual-trade reliability blockers', async () => {
    const eventBlocked = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    await driveFeatures(eventBlocked, transitionFeatures(), { eventRisk: 'UNVERIFIED' });
    expect(eventBlocked.receiveSignal).not.toHaveBeenCalled();

    const costBlocked = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    await driveFeatures(costBlocked, transitionFeatures(), { spreadEvidence: null });
    expect(costBlocked.receiveSignal).not.toHaveBeenCalled();

    const reliabilityBlocked = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V4,
      shadowPairSideOutcomes: positiveShadowOutcomes,
      evidenceByRoute: {
        M1_EARLY_TRANSITION: [0, 1, 2].map((index) => ({
          route: 'M1_EARLY_TRANSITION',
          instrument: 'EURUSD',
          direction: 'BUY',
          policyVersion: 'm1-tactical-v2-m5-lifecycle',
          realisedPnl: -1,
          closedAt: new Date(`2026-10-15T10:${20 + index}:00.000Z`),
        })),
      },
    });
    await driveFeatures(reliabilityBlocked, transitionFeatures());
    expect(reliabilityBlocked.receiveSignal).not.toHaveBeenCalled();
  });
});

describe('M1 meaningful-size shadow module wiring', () => {
  it('keeps the historical 0.01 V4 cohort immutable but makes V5 shadow-only at the 0.20 product floor', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V4.phase).toBe('PAPER_EARLY_TRANSITION_MICRO');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V4.paperVolumeCap).toBe(0.01);
    expect(M1_TACTICAL_ROLLOUT_POLICY_V5).toMatchObject({
      version: 'm1-tactical-rollout-v5-meaningful-size-shadow',
      phase: 'SHADOW',
      paperVolumeCap: 0.2,
    });
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V5.phase, 'M1_EARLY_TRANSITION'),
    ).toBe(false);
  });

  it('keeps historical V5 immutable but no longer binds it as the active rollout', () => {
    const moduleSource = fs.readFileSync(path.resolve(__dirname, './ai.module.ts'), 'utf8');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V5).toMatchObject({
      version: 'm1-tactical-rollout-v5-meaningful-size-shadow',
      phase: 'SHADOW',
      paperVolumeCap: 0.2,
    });
    expect(moduleSource).not.toMatch(
      /provide:\s*M1_TACTICAL_ROLLOUT_POLICY_TOKEN[\s\S]*useValue:\s*M1_TACTICAL_ROLLOUT_POLICY_V5/,
    );
    expect(moduleSource).not.toMatch(/process\.env[^\n]*M1_TACTICAL/);
  });
});

describe('M1 early-transition meaningful 0.10 PAPER scout phase', () => {
  const matureHealthyOutcomes = [
    { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.74 },
    { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.44 },
    { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
    { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.08 },
    { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.46 },
    { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.06 },
  ];

  it('version-gates V6 to early-transition only at a 0.10 lot cap', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V6).toMatchObject({
      version: 'm1-tactical-rollout-v6-early-transition-scout-010',
      phase: 'PAPER_EARLY_TRANSITION_SCOUT_010',
      paperVolumeCap: 0.1,
    });
    expect(
      m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_SCOUT_010', 'M1_EARLY_TRANSITION'),
    ).toBe(true);
    expect(
      m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_SCOUT_010', 'M1_TREND_CONTINUATION'),
    ).toBe(false);
    expect(
      m1RouteExecutableInPhase('PAPER_EARLY_TRANSITION_SCOUT_010', 'M1_CONFIRMED_REVERSAL'),
    ).toBe(false);
  });

  it('submits only a mature healthy early-transition sleeve at 0.10 lots with explicit sizing provenance', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    const route = await driveFeatures(h, transitionFeatures());

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.1,
        timeframe: 'M1',
        strategyCode: 'external-irexpro-m1-tactical',
        metadata: expect.objectContaining({
          m1_rollout_phase: 'PAPER_EARLY_TRANSITION_SCOUT_010',
          m1_evidence_qualified_scout_eligible: true,
          m1_meaningful_scout_reliability_artifact: 'm1-meaningful-scout-reliability-v1',
          m1_meaningful_scout_reliability_samples: 6,
          m1_meaningful_scout_reliability_recent_net_r: expect.any(Number),
        }),
      }),
    );
  });

  it('executes a mature healthy local-impulse scout despite bounded HTF drift conflict', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const features = {
      ...transitionFeatures(),
      emaSeparationAtr: 1.04,
      emaSlopeAtr: 0.54,
      momentum1Atr: 0.38,
      momentum3Atr: 2.01,
      momentum5Atr: 2.87,
      alignment: { m5: 1, m15: -0.27, h1: -0.37, h4: 0.3 },
      higherTimeframeAgreement: -0.336,
      efficiency5: 0.82,
      closeLocation: 0.9,
      extensionAtr: 0.4,
      volatilityScore: 0.28,
    };

    const route = await driveFeatures(h, features);

    expect(route).toMatchObject({
      route: 'M1_EARLY_TRANSITION',
      direction: 'BUY',
      reason: 'LOCAL_IMPULSE_AGAINST_HTF',
      eligible: true,
    });
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.1,
        timeframe: 'M1',
        metadata: expect.objectContaining({
          m1_evidence_qualified_scout_eligible: true,
          m1_local_impulse_drift_only_rescue: true,
        }),
      }),
    );
  });

  it('keeps a strong three-sample sleeve shadow-only until meaningful evidence matures', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes.slice(0, 3),
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures());

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision.mock.calls[0]![0].blockers).toEqual(
      expect.arrayContaining(['M1_MEANINGFUL_SCOUT_RELIABILITY_INSUFFICIENT_MEANINGFUL_EVIDENCE']),
    );
  });

  it('does not carry the legacy micro OOD-only rescue into meaningful 0.10 sizing', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const features = { ...transitionFeatures(), volatilityScore: 0.9 };

    const route = await driveFeatures(h, features);

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision.mock.calls[0]![0].blockers).toEqual(
      expect.arrayContaining(['DRIFT_OUT_OF_DISTRIBUTION']),
    );
  });

  it('keeps continuation and confirmed-reversal shadow-only in V6', async () => {
    const continuation = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes,
    });
    await driveCleanContinuation(continuation);
    expect(continuation.receiveSignal).not.toHaveBeenCalled();

    const reversal = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V6,
      shadowPairSideOutcomes: matureHealthyOutcomes,
    });
    const route = await driveFeatures(reversal, reversalFeatures());
    expect(route.route).toBe('M1_CONFIRMED_REVERSAL');
    expect(reversal.receiveSignal).not.toHaveBeenCalled();
  });

  it('keeps historical V6 immutable but no longer binds it once v7 is active', () => {
    const moduleSource = fs.readFileSync(path.resolve(__dirname, './ai.module.ts'), 'utf8');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V6).toMatchObject({
      version: 'm1-tactical-rollout-v6-early-transition-scout-010',
      phase: 'PAPER_EARLY_TRANSITION_SCOUT_010',
      paperVolumeCap: 0.1,
    });
    expect(moduleSource).not.toMatch(
      /provide:\s*M1_TACTICAL_ROLLOUT_POLICY_TOKEN[\s\S]*useValue:\s*M1_TACTICAL_ROLLOUT_POLICY_V6/,
    );
  });
});

describe('M1 early-transition tiered v7 PAPER scout', () => {
  const strongProvisionalOutcomes = [
    { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 1.5 },
    { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.3 },
    { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
  ];
  const matureHealthyOutcomes = [
    { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.74 },
    { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.44 },
    { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
    { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.08 },
    { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.46 },
    { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.06 },
  ];

  it('version-gates v7 to early-transition and keeps trend/reversal shadow-only', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V7).toMatchObject({
      version: 'm1-tactical-rollout-v7-early-transition-tiered-scout',
      phase: 'PAPER_EARLY_TRANSITION_SCOUT_TIERED',
      paperVolumeCap: 0.1,
    });
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V7.phase, 'M1_EARLY_TRANSITION'),
    ).toBe(true);
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V7.phase, 'M1_TREND_CONTINUATION'),
    ).toBe(false);
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V7.phase, 'M1_CONFIRMED_REVERSAL'),
    ).toBe(false);
  });

  it('executes a strong three-sample provisional sleeve at 0.05 lots with explicit provenance', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V7,
      shadowPairSideOutcomes: strongProvisionalOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures());

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.05,
        metadata: expect.objectContaining({
          m1_rollout_phase: 'PAPER_EARLY_TRANSITION_SCOUT_TIERED',
          m1_scout_reliability_tier: 'PROVISIONAL',
          m1_provisional_scout_reliability_artifact: 'm1-provisional-scout-reliability-v1',
          m1_provisional_scout_reliability_samples: 3,
          m1_provisional_scout_reliability_recent_net_r: expect.any(Number),
        }),
      }),
    );
  });

  it('keeps a mature healthy sleeve at the existing 0.10 meaningful tier', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V7,
      shadowPairSideOutcomes: matureHealthyOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures());

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.1,
        metadata: expect.objectContaining({
          m1_scout_reliability_tier: 'MATURE',
          m1_meaningful_scout_reliability_artifact: 'm1-meaningful-scout-reliability-v1',
          m1_meaningful_scout_reliability_samples: 6,
          m1_provisional_scout_reliability_artifact: null,
        }),
      }),
    );
  });

  it('keeps the tiered v7 rollout immutable but no longer binds it once v8 is active', () => {
    const moduleSource = fs.readFileSync(path.resolve(__dirname, './ai.module.ts'), 'utf8');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V7).toMatchObject({
      version: 'm1-tactical-rollout-v7-early-transition-tiered-scout',
      phase: 'PAPER_EARLY_TRANSITION_SCOUT_TIERED',
      paperVolumeCap: 0.1,
    });
    expect(moduleSource).not.toMatch(
      /provide:\s*M1_TACTICAL_ROLLOUT_POLICY_TOKEN[\s\S]*useValue:\s*M1_TACTICAL_ROLLOUT_POLICY_V7/,
    );
  });

  it('does not let weak mature evidence fall back to the provisional tier', async () => {
    const weakMature = [
      { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.4 },
      { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: -0.8 },
      { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: 0.2 },
      { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.6 },
      { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.1 },
      { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.5 },
    ];
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V7,
      shadowPairSideOutcomes: weakMature,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures());

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.recordDecision.mock.calls[0]![0].blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('M1_TIERED_SCOUT_RELIABILITY_')]),
    );
  });
});

describe('M1 professional v8 DEMO promotion', () => {
  it('evaluates every active FULL_AUTO account once per completed minute', async () => {
    const h = phase2Harness({ rollout: M1_TACTICAL_ROLLOUT_POLICY_V8 });
    const accounts = ['demo-conn-1', 'live-conn-1'];
    h.listActiveSessions.mockResolvedValue(
      accounts.map((brokerConnectionId) => ({
        id: 'session-' + brokerConnectionId,
        brokerConnectionId,
        executionMode: ExecutionMode.FULL_AUTO,
      })),
    );
    // Test scan routing separately from strategy eligibility; no dispatch.
    const evaluate = jest.spyOn(h.service as any, 'processInstrument').mockResolvedValue(null);
    await h.service.runOnce(OPEN_NOW);
    await h.service.runOnce(OPEN_NOW);
    expect(evaluate.mock.calls.map((call) => call[1])).toEqual(accounts);
    expect(evaluate.mock.calls.every((call) => call[5] === true)).toBe(true);
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  const matureHealthyOutcomes = [
    { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.74 },
    { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.44 },
    { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
    { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.08 },
    { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.46 },
    { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.06 },
  ];

  it('keeps the validated early-transition route but replaces the scout cap with a 4.00 professional ceiling', () => {
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8).toMatchObject({
      version: 'm1-tactical-rollout-v8-demo-professional',
      phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
      paperVolumeCap: 4,
    });
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V8.phase, 'M1_EARLY_TRANSITION'),
    ).toBe(true);
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V8.phase, 'M1_TREND_CONTINUATION'),
    ).toBe(false);
    expect(
      m1RouteExecutableInPhase(M1_TACTICAL_ROLLOUT_POLICY_V8.phase, 'M1_CONFIRMED_REVERSAL'),
    ).toBe(false);
  });

  it('binds AiModule to explicit reversible DEMO primary-only probation and preserves v7/v8 historical policies', () => {
    const moduleSource = fs.readFileSync(path.resolve(__dirname, './ai.module.ts'), 'utf8');
    expect(M1_TACTICAL_ROLLOUT_POLICY_V7).toMatchObject({
      version: 'm1-tactical-rollout-v7-early-transition-tiered-scout',
      paperVolumeCap: 0.1,
    });
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8.demoPrimaryOnlyProbation).toBeUndefined();
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION).toMatchObject({
      phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
      demoPrimaryOnlyProbation: true,
      paperVolumeCap: 4,
    });
    expect(
      M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION.demoBrokerCommissionFloor,
    ).toBeUndefined();
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_COMMISSION).toMatchObject({
      phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
      demoPrimaryOnlyProbation: true,
      demoBrokerCommissionFloor: true,
      paperVolumeCap: 4,
    });
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_FEE_SHADOW).toMatchObject({
      phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
      demoPrimaryOnlyProbation: true,
      demoBrokerCommissionFloor: false,
      demoBrokerCommissionShadow: true,
      demoEntryInstruments: ['AUDUSD', 'GBPUSD', 'EURUSD'],
      paperVolumeCap: 4,
    });
    expect(moduleSource).toMatch(
      /provide:\s*M1_TACTICAL_ROLLOUT_POLICY_TOKEN[\s\S]*useValue:\s*M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW/,
    );
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_SIX_PAIR_FEE_SHADOW.demoEntryInstruments).toEqual([
      'AUDUSD',
      'GBPUSD',
      'EURUSD',
      'USDCAD',
      'USDCHF',
      'USDJPY',
    ]);
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_TWO_FEE_SHADOW.demoEntryInstruments).toEqual([
      'EURUSD',
      'AUDUSD',
    ]);
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW.demoEntryInstruments).toEqual([
      'EURUSD',
      'AUDUSD',
      'USDCAD',
      'USDJPY',
    ]);
    expect(M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW).toMatchObject({
      phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
      demoPrimaryOnlyProbation: true,
      demoBrokerCommissionShadow: true,
      paperVolumeCap: 4,
    });
  });

  it('records causal commission-adjusted M1 and Plan-B economics only after DEMO admission has been denied', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      fastStopBrake: {
        active: true,
        reason: 'RECENT_FAST_STOP',
        latestFastStopClosedAt: new Date('2026-10-15T10:29:00.000Z'),
        latestFastStopDurationMinutes: 1,
        cooldownMinutes: 5,
        maxStopDurationMinutes: 2,
      },
      session: {
        id: 'demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
    });
    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.map((call) => call[0]);
    const nonAbstain = recorded.filter((item) => item.route !== 'ABSTAIN');
    expect(nonAbstain.length).toBeGreaterThan(0);
    const withCosts = nonAbstain.find(
      (item) => item.governance.zaiDemoDiagnostics?.historicalCommissionCostShadow?.m1,
    );
    expect(withCosts).toBeDefined();
    expect(withCosts.executionAuthority).toBe('NONE');
    expect(withCosts.governance.zaiDemoDiagnostics.historicalCommissionCostShadow).toEqual(
      expect.objectContaining({
        m1: expect.objectContaining({
          mode: 'SHADOW_ONLY',
          modifiesExecution: false,
          sampleCount: 27,
          p90AdditionalCommissionAndAdverseFinancingR: 0.285,
          noTradeAuthority: true,
        }),
        planB: expect.objectContaining({ noTradeAuthority: true }),
      }),
    );
    expect(h.loadPriorClosedCommissionRiskR).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        asOf: expect.any(Date),
      }),
    );
  });

  it('uses the active FULL_AUTO session connection for V8 market-data routing instead of the configured paper connection', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
    });
    h.loadSnapshot.mockResolvedValue(null);

    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));

    expect(h.loadSnapshot).toHaveBeenCalledWith(
      'demo-conn-2',
      'EURUSD',
      new Date('2026-10-15T10:30:00.000Z'),
      { requireExecutionBrokerSource: true },
    );
  });

  it('Pepperstone DEMO protected GBPUSD re-entry holds only the same side during its 3-minute cooling interval', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      shadowPairSideOutcomesByConnection: {
        'demo-conn-2': [],
        'conn-1': [
          { observedAt: new Date('2026-10-15T10:20:00Z'), netR: 0.6 },
          { observedAt: new Date('2026-10-15T10:10:00Z'), netR: 0.4 },
          { observedAt: new Date('2026-10-15T10:00:00Z'), netR: -0.1 },
        ],
      },
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
    h.loadRecentlyProtectedSameSideReentry.mockResolvedValue({
      active: true,
      cooldownRemainingSeconds: 165,
    });
    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.isPepperstoneDemoBrokerConnection).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
    });
    expect(h.loadRecentlyProtectedSameSideReentry).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: expect.any(String),
        direction: expect.any(String),
        evaluatedAt: expect.any(Date),
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.markOutcomeState).toHaveBeenCalledWith(
      expect.any(String),
      'RISK_REJECTED',
      expect.any(Date),
      expect.stringContaining('M1_PEPPERSTONE_DEMO_SAME_SIDE_PROTECTED_EXIT_COOLDOWN'),
    );
  });

  it('bootstraps V8 provisional reliability from at most three compatible paper outcomes until cTrader has its own minimum sample', async () => {
    const bootstrapOutcomes = [
      { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 0.6 },
      { observedAt: new Date('2026-10-15T10:10:00.000Z'), netR: 0.4 },
      { observedAt: new Date('2026-10-15T10:00:00.000Z'), netR: -0.1 },
    ];
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      shadowPairSideOutcomesByConnection: {
        'demo-conn-2': [],
        'conn-1': bootstrapOutcomes,
      },
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'demo-conn-2' }),
    );
    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'conn-1' }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    // Commission research cannot delay or gate an already-executable DEMO trade.
    expect(h.loadPriorClosedCommissionRiskR).not.toHaveBeenCalled();
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({
        m1_scout_broker_native_reliability_samples: 0,
        m1_scout_bootstrap_reliability_samples: 3,
        m1_scout_evidence_connection_ids: ['demo-conn-2', 'conn-1'],
      }),
    );
  });

  it('never bootstraps a LIVE evaluation with DEMO outcomes and fails closed on insufficient LIVE scout evidence', async () => {
    const bootstrapOutcomes = [
      { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 0.6 },
      { observedAt: new Date('2026-10-15T10:10:00.000Z'), netR: 0.4 },
      { observedAt: new Date('2026-10-15T10:00:00.000Z'), netR: -0.1 },
    ];
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-live-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'live-conn-1',
      },
      accountScopesByConnection: { 'live-conn-1': 'LIVE', 'conn-1': 'DEMO' },
      shadowPairSideOutcomesByConnection: {
        'live-conn-1': [],
        'conn-1': bootstrapOutcomes,
      },
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'live-conn-1' });

    // The LIVE target's scout evidence stays connection-local: the DEMO
    // scanner connection's outcomes are never merged into a LIVE admission
    // decision, in either direction.
    expect(h.getBrokerConnectionAccountScope).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'live-conn-1',
    });
    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledTimes(1);
    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'live-conn-1' }),
    );
    expect(h.loadShadowPairSideOutcomes).not.toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'conn-1' }),
    );
    // LIVE cold start fails closed with an explicit LIVE-labelled veto.
    const decision = h.recordDecision.mock.calls.at(-1)![0] as any;
    expect(decision.blockers).toContain('M1_LIVE_SCOUT_EVIDENCE_INSUFFICIENT');
    expect(decision.blockers.join(',')).not.toContain('M1_DEMO_');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('does not let a scope-verification outage bypass the LIVE cold-start veto (347dca30 follow-up)', async () => {
    // The DEMO scanner holds outcomes that must NOT flow into the LIVE
    // evaluation, and the scope lookups fail with a simulated outage. The
    // evaluation then runs with an UNRESOLVED scope and connection-local
    // evidence only — which must still fail closed, not silently pass the
    // reliability gate the way a verified-LIVE lookup would have prevented.
    const bootstrapOutcomes = [
      { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 0.6 },
      { observedAt: new Date('2026-10-15T10:10:00.000Z'), netR: 0.4 },
      { observedAt: new Date('2026-10-15T10:00:00.000Z'), netR: -0.1 },
    ];
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-live-2',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'live-conn-2',
      },
      accountScopesByConnection: { 'live-conn-2': 'LIVE', 'conn-1': 'DEMO' },
      shadowPairSideOutcomesByConnection: {
        'live-conn-2': [],
        'conn-1': bootstrapOutcomes,
      },
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    h.getBrokerConnectionAccountScope.mockRejectedValue(
      new Error('simulated scope verification outage'),
    );

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'live-conn-2' });

    // Bootstrap refused (no DEMO outcomes merged) and the cold start is
    // vetoed with the environment-neutral unresolved-scope code: the veto
    // must not vanish just because the scope lookup failed.
    expect(h.loadShadowPairSideOutcomes).not.toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'conn-1' }),
    );
    const decision = h.recordDecision.mock.calls.at(-1)![0] as any;
    expect(decision.blockers).toContain('M1_SCOUT_EVIDENCE_INSUFFICIENT');
    expect(decision.blockers.join(',')).not.toContain('M1_DEMO_');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('stops using paper bootstrap evidence once cTrader has three native reliability samples', async () => {
    const nativeOutcomes = [
      { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 0.6 },
      { observedAt: new Date('2026-10-15T10:10:00.000Z'), netR: 0.4 },
      { observedAt: new Date('2026-10-15T10:00:00.000Z'), netR: -0.1 },
    ];
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      shadowPairSideOutcomesByConnection: {
        'demo-conn-2': nativeOutcomes,
        'conn-1': [
          { observedAt: new Date('2026-10-15T10:25:00.000Z'), netR: 1.2 },
          { observedAt: new Date('2026-10-15T10:15:00.000Z'), netR: 1.1 },
          { observedAt: new Date('2026-10-15T10:05:00.000Z'), netR: 1.0 },
        ],
      },
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledTimes(1);
    expect(h.loadShadowPairSideOutcomes).toHaveBeenCalledWith(
      expect.objectContaining({ brokerConnectionId: 'demo-conn-2' }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({
        m1_scout_broker_native_reliability_samples: 3,
        m1_scout_bootstrap_reliability_samples: 0,
        m1_scout_evidence_connection_ids: ['demo-conn-2'],
      }),
    );
  });

  it('halves adaptive risk after the first exact pair/side winner-to-loser giveback while keeping the setup eligible', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:20:00.000Z'), netR: 0.74 },
        { observedAt: new Date('2026-10-15T10:10:00.000Z'), netR: 0.44 },
        { observedAt: new Date('2026-10-15T10:00:00.000Z'), netR: -0.1 },
        { observedAt: new Date('2026-10-15T09:50:00.000Z'), netR: 0.3 },
        { observedAt: new Date('2026-10-15T09:40:00.000Z'), netR: -0.05 },
        { observedAt: new Date('2026-10-15T09:30:00.000Z'), netR: 0.2 },
      ],
      evidenceByRoute: {
        M1_EARLY_TRANSITION: [
          {
            route: 'M1_EARLY_TRANSITION',
            instrument: 'EURUSD',
            direction: 'BUY',
            policyVersion: 'm1-tactical-v2-m5-lifecycle',
            realisedPnl: -9,
            riskAtStop: 9,
            maxFavorablePnl: 6,
            profitGiveback: 15,
            closedAt: new Date('2026-10-15T10:25:00.000Z'),
          },
        ],
      },
    });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0].metadata).toEqual(
      expect.objectContaining({
        adaptive_risk_multiplier: 0.5,
        m1_route_reliability_reason: 'PROFIT_GIVEBACK_CAUTION',
      }),
    );
  });

  it('follows the exact active FULL_AUTO DEMO session connection and emits a professional-sized M1 candidate', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      shadowPairSideOutcomes: matureHealthyOutcomes,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    const signal = h.receiveSignal.mock.calls[0]![0];
    const historicalOodDecision = h.recordDecision.mock.calls.find(
      ([entry]) => entry.route !== 'ABSTAIN' && entry.instrument === signal.instrument,
    )?.[0];
    expect(historicalOodDecision?.governance.oodResearchFeatures).toMatchObject({
      version: 'm1-ood-asof-envelope-v1',
      extensionAtr: expect.any(Number),
      volatilityScore: expect.any(Number),
      emaSeparation: expect.any(Number),
      mtfStrength: expect.any(Number),
      rsi14: expect.any(Number),
      shortHorizonMomentumAtr: expect.any(Number),
    });
    expect(signal.brokerConnectionId).toBe('demo-conn-2');
    expect(signal.suggestedVolume).toBeGreaterThanOrEqual(0.2);
    expect(signal.suggestedVolume).toBeLessThanOrEqual(4);
    expect(signal.metadata).toEqual(
      expect.objectContaining({
        m1_rollout_phase: 'DEMO_EARLY_TRANSITION_PROFESSIONAL',
        position_sizing_tier: expect.stringMatching(/^(BASE|STRONG|VERY_STRONG|ELITE)$/),
        feature_candidate_score: expect.any(Number),
        feature_extension_atr: expect.any(Number),
        feature_volatility_score: expect.any(Number),
        feature_ema_separation: expect.any(Number),
        feature_mtf_strength: expect.any(Number),
        feature_rsi14: expect.any(Number),
      }),
    );
  });
});

describe('M1 V8 multi-model DEMO authority', () => {
  const fullAutoSession = {
    id: 'session-demo-1',
    executionMode: ExecutionMode.FULL_AUTO,
    brokerConnectionId: 'demo-conn-2',
  };

  it('does not auto-close an opposite DEMO position merely because new confirmed reversal wants to enter', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      openPositions: [
        {
          tradeId: 'trade-old-sell',
          tradeIntentId: 'intent-old-sell',
          instrument: 'EURUSD',
          direction: 'SELL',
          openedAt: new Date('2026-10-15T10:27:00.000Z'),
          decisionId: 'decision-old-sell',
          route: 'M1_EARLY_TRANSITION',
          policyVersion: 'm1-tactical-v2-m5-lifecycle',
          originalNetExpectedR: 0.18,
        },
      ],
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'CONFIRMED_REVERSAL',
            paperAdmitted: true,
          },
          trainedExpert: {
            ...result.trainedExpert,
            allBrokerNative: true,
            direction: 'BUY',
            longVotes: 3,
            shortVotes: 0,
            ensembleConfidence: 0.76,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.loadOpenPaperPositions).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
    });
    expect(h.closeTrade).not.toHaveBeenCalled();
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_ACTIVE_OPPOSITE_POSITION');
    expect(recorded?.governance?.directionFlipConflict).toMatchObject({
      exitRequested: false,
      action: 'WAIT_EXISTING_OPPOSITE_POSITION',
    });
  });

  it('waits instead of hedging when an opposite open DEMO position exists without a confirmed reversal', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      openPositions: [
        {
          tradeId: 'trade-old-sell',
          tradeIntentId: 'intent-old-sell',
          instrument: 'EURUSD',
          direction: 'SELL',
          openedAt: new Date('2026-10-15T10:27:00.000Z'),
          decisionId: 'decision-old-sell',
          route: 'M1_EARLY_TRANSITION',
          policyVersion: 'm1-tactical-v2-m5-lifecycle',
          originalNetExpectedR: 0.18,
        },
      ],
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'EARLY_TRANSITION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.closeTrade).not.toHaveBeenCalled();
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_ACTIVE_OPPOSITE_POSITION');
  });

  it('promotes an evidence-qualified extension-exhaustion DEMO scout at no more than 0.10 lot', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      extensionExhaustionReliability: {
        samples: 9,
        wins: 4,
        losses: 5,
        totalNetR: 1.233,
        averageNetR: 0.137,
        profitFactor: 1.235,
        recent3R: 2.186,
      },
    });
    const features = {
      ...cleanContinuationFeatures(),
      extensionAtr: 1.2,
      m5Momentum1Atr: 0.14,
      m5Momentum3Atr: 0.24,
    };

    const route = await driveFeatures(h, features, { brokerConnectionId: 'demo-conn-2' });

    expect(route.route).toBe('M1_TREND_CONTINUATION');
    expect(h.loadExtensionExhaustionShadowReliability).toHaveBeenCalled();
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedVolume: expect.any(Number),
        metadata: expect.objectContaining({
          extension_exhaustion_demo_scout: true,
          multimodel_execution_authority_path: 'EXTENSION_EXHAUSTION_DEMO_SCOUT',
        }),
      }),
    );
    const signal = h.receiveSignal.mock.calls[0][0];
    expect(signal.suggestedVolume).toBeLessThanOrEqual(0.1);
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.governance.extensionExhaustionDemoScout).toMatchObject({
      eligible: true,
      lotCap: 0.1,
    });
  });

  it('keeps extension-exhaustion shadow-only when recent pair-side payoff deteriorates', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      extensionExhaustionReliability: {
        samples: 9,
        wins: 4,
        losses: 5,
        totalNetR: 1.0,
        averageNetR: 0.12,
        profitFactor: 1.2,
        recent3R: -0.4,
      },
    });
    await driveFeatures(
      h,
      {
        ...cleanContinuationFeatures(),
        extensionAtr: 1.2,
        m5Momentum1Atr: 0.14,
        m5Momentum3Atr: 0.24,
      },
      { brokerConnectionId: 'demo-conn-2' },
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.governance.extensionExhaustionDemoScout).toMatchObject({
      eligible: false,
      reason: 'RELIABILITY_RECENT_R_NOT_POSITIVE',
    });
  });

  it('keeps extension-exhaustion shadow-only when trained experts unanimously oppose the candidate', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      trainedExpertState: 'CONFLICT',
      trainedExpertDirection: 'SELL',
      extensionExhaustionReliability: {
        samples: 9,
        wins: 4,
        losses: 5,
        totalNetR: 1.233,
        averageNetR: 0.137,
        profitFactor: 1.235,
        recent3R: 2.186,
      },
    });
    await driveFeatures(
      h,
      {
        ...cleanContinuationFeatures(),
        extensionAtr: 1.2,
        m5Momentum1Atr: 0.14,
        m5Momentum3Atr: 0.24,
      },
      { brokerConnectionId: 'demo-conn-2' },
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.governance.extensionExhaustionDemoScout).toMatchObject({
      eligible: false,
      reason: 'TRAINED_EXPERT_OPPOSED',
    });
  });

  it('does not stack a second extension-exhaustion scout on an active same-side intent', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      duplicateSameDirectionIntent: true,
      extensionExhaustionReliability: {
        samples: 9,
        wins: 4,
        losses: 5,
        totalNetR: 1.233,
        averageNetR: 0.137,
        profitFactor: 1.235,
        recent3R: 2.186,
      },
    });
    await driveFeatures(
      h,
      {
        ...cleanContinuationFeatures(),
        extensionAtr: 1.2,
        m5Momentum1Atr: 0.14,
        m5Momentum3Atr: 0.24,
      },
      { brokerConnectionId: 'demo-conn-2' },
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(recorded?.blockers).toContain('M1_EXTENSION_EXHAUSTION_ACTIVE_SAME_SIDE_INTENT');
  });

  it('keeps a qualified M5 handoff ahead of the extension-exhaustion scout', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      extensionExhaustionReliability: {
        samples: 9,
        wins: 4,
        losses: 5,
        totalNetR: 1.233,
        averageNetR: 0.137,
        profitFactor: 1.235,
        recent3R: 2.186,
      },
      m5EarlyTransitionEvidence: {
        instrument: 'EURUSD',
        direction: 'BUY',
        marketBarTime: new Date('2026-10-15T10:25:00.000Z'),
        evaluatedAt: new Date('2026-10-15T10:29:00.000Z'),
        strategyRoute: 'EARLY_TRANSITION',
        paperAdmitted: true,
        paperExecutionEligible: true,
        eventRisk: 'CLEAR',
        driftState: 'NORMAL',
        netExpectedR: 0.3,
        ensembleScore: 0.72,
        consensusPassed: 6,
        consensusRequired: 6,
      },
    });
    await driveFeatures(
      h,
      {
        ...cleanContinuationFeatures(),
        extensionAtr: 1.2,
        m5Momentum1Atr: 0.14,
        m5Momentum3Atr: 0.24,
      },
      { brokerConnectionId: 'demo-conn-2' },
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedVolume: 0.2,
        metadata: expect.objectContaining({
          m5_early_transition_handoff: true,
          multimodel_execution_authority_path: 'M5_EARLY_TRANSITION_HANDOFF',
          extension_exhaustion_demo_scout: false,
        }),
      }),
    );
    expect(h.loadExtensionExhaustionShadowReliability).not.toHaveBeenCalled();
  });

  it('promotes a fresh durable M5 early transition as a 0.20 DEMO canary when cTrader M1 confirms continuation', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      m5EarlyTransitionEvidence: {
        instrument: 'EURUSD',
        direction: 'BUY',
        marketBarTime: new Date('2026-10-15T10:25:00.000Z'),
        evaluatedAt: new Date('2026-10-15T10:29:00.000Z'),
        strategyRoute: 'EARLY_TRANSITION',
        paperAdmitted: true,
        paperExecutionEligible: true,
        eventRisk: 'CLEAR',
        driftState: 'NORMAL',
        netExpectedR: 0.31,
        ensembleScore: 0.66,
        consensusPassed: 7,
        consensusRequired: 6,
      },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    const route = await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route.route).toBe('M1_TREND_CONTINUATION');
    expect(h.loadLatestM5EarlyTransitionEvidence).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
      direction: 'BUY',
      asOf: new Date('2026-10-15T10:30:00.000Z'),
    });
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        brokerConnectionId: 'demo-conn-2',
        suggestedVolume: 0.2,
        strategyCode: 'external-irexpro-multimodel-ensemble',
        metadata: expect.objectContaining({
          multimodel_execution_authority_path: 'M5_EARLY_TRANSITION_HANDOFF',
          m5_early_transition_handoff: true,
          m5_early_transition_handoff_reason: 'M5_EARLY_TRANSITION_M1_CONFIRMED_PROBE',
          m5_early_transition_net_expected_r: 0.31,
        }),
      }),
    );
  });

  it('blocks independently admitted M5 handoff after three net losses anywhere in the same DEMO session', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      m5EarlyTransitionEvidence: {
        instrument: 'EURUSD',
        direction: 'BUY',
        marketBarTime: new Date('2026-10-15T10:25:00.000Z'),
        evaluatedAt: new Date('2026-10-15T10:29:00.000Z'),
        strategyRoute: 'EARLY_TRANSITION',
        paperAdmitted: true,
        paperExecutionEligible: true,
        eventRisk: 'CLEAR',
        driftState: 'NORMAL',
        netExpectedR: 0.31,
        ensembleScore: 0.66,
        consensusPassed: 7,
        consensusRequired: 6,
      },
      portfolioNetLossBrake: {
        artifact: 'm1-portfolio-net-loss-brake-v1',
        active: true,
        reason: 'RECENT_PORTFOLIO_NET_LOSS_STREAK',
        recentClosedTrades: 3,
        consecutiveNetLosses: 3,
        latestClosedAt: new Date('2026-10-15T10:27:00.000Z'),
        cooldownMinutes: 120,
        cooldownRemainingSeconds: 7020,
      },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.loadPortfolioNetLossStreakBrake).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        tradingSessionId: fullAutoSession.id,
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.blockers).toContain('M1_PORTFOLIO_NET_LOSS_STREAK_BRAKE');
    expect(recorded?.governance.portfolioNetLossBrake).toMatchObject({
      active: true,
      consecutiveNetLosses: 3,
    });
  });

  it('keeps the M5 early-transition canary blocked after three recent losses on the same demo pair-side-route', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      m5EarlyTransitionEvidence: {
        instrument: 'EURUSD',
        direction: 'BUY',
        marketBarTime: new Date('2026-10-15T10:25:00.000Z'),
        evaluatedAt: new Date('2026-10-15T10:29:00.000Z'),
        strategyRoute: 'EARLY_TRANSITION',
        paperAdmitted: true,
        paperExecutionEligible: true,
        eventRisk: 'CLEAR',
        driftState: 'NORMAL',
        netExpectedR: 0.31,
        ensembleScore: 0.66,
        consensusPassed: 7,
        consensusRequired: 6,
      },
      multimodelLossStreakBrake: {
        artifact: 'm1-multimodel-loss-streak-brake-v1',
        active: true,
        reason: 'RECENT_MULTIMODEL_LOSS_STREAK',
        strategyRoute: 'EARLY_TRANSITION',
        recentClosedTrades: 3,
        recentLosses: 3,
        recentWins: 0,
        cumulativeRealisedPnl: -24.37,
        latestClosedAt: new Date('2026-10-15T10:27:00.000Z'),
        cooldownHours: 12,
        cooldownRemainingSeconds: 42_900,
      },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.loadMultimodelLossStreakBrake).toHaveBeenCalledWith(
      expect.objectContaining({
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        direction: 'BUY',
        strategyRoute: 'EARLY_TRANSITION',
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.blockers).toContain('M1_MULTIMODEL_LOSS_STREAK_BRAKE');
  });

  it('persists USDJPY as research-only even when primary Plan B would otherwise approve it', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_COMMISSION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
            rescueVolumeCap: null,
          },
        };
      });
    await driveFeatures(
      h,
      { ...cleanContinuationFeatures(), instrument: 'USDJPY' },
      { brokerConnectionId: 'demo-conn-2' },
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.instrument === 'USDJPY' && value.direction === 'BUY',
    )?.[0];
    expect(recorded).toBeDefined();
    expect(recorded.blockers).toContain('M1_DEMO_INSTRUMENT_RESEARCH_ONLY');
    expect(recorded.executionAuthority).toBe('NONE');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('keeps formerly executable bootstrap continuation observational in DEMO primary-only probation', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.governance.professionalM1Fallback).toMatchObject({
      eligible: true,
      tier: 'BOOTSTRAP_CONTINUATION',
    });
    expect(recorded?.blockers).toContain('M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION');
    expect(recorded?.governance.demoPrimaryOnlyProbation).toMatchObject({
      enabled: true,
      blocked: true,
      chosenAuthorityPath: 'BOOTSTRAP_CONTINUATION',
    });
  });

  const positiveContinuationSeven = () =>
    Array.from({ length: 7 }, (_, index) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY' as const,
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      realisedPnl: index < 5 ? 8 : -5,
      riskAtStop: 10,
      closedAt: new Date(Date.UTC(2026, 9, 15, 10, 20 - index, 0)),
    }));

  function qualifiedContinuationProbationHarness(suspendTrendContinuation = false) {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      suspendTrendContinuation,
      evidenceByRoute: { M1_TREND_CONTINUATION: positiveContinuationSeven() },
    });
    h.isActiveConnectedOwnerDemoBroker.mockResolvedValue(true);
    h.loadQualifiedM1ContinuationAfterFeeEvidence.mockResolvedValue({
      sampleCount: 7,
      netWins: 5,
      averageNetR: 0.274286,
      recentNetR: 0.42,
      complete: true,
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const v = await original(...args);
        return {
          ...v,
          ensemble: { ...v.ensemble, strategyRoute: 'TREND_CONTINUATION', paperAdmitted: false },
          authority: {
            ...v.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    return h;
  }

  it('allows only owner-verified qualified continuation DEMO with 0.01 lot and unchanged broker risk gates', async () => {
    const h = qualifiedContinuationProbationHarness();
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const approved = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(approved?.governance.reliability).toMatchObject({
      reason: 'POSITIVE_EXPECTANCY',
      eligible: true,
      samples: 7,
      wins: 5,
      losses: 2,
    });
    expect(approved?.governance.professionalM1Fallback).toMatchObject({
      eligible: true,
      tier: 'QUALIFIED_CONTINUATION',
    });
    expect(approved?.governance.demoPrimaryOnlyProbation).toMatchObject({
      enabled: true,
      blocked: false,
      qualifiedContinuationCanary: true,
      reason: 'QUALIFIED_CONTINUATION_CANARY',
    });
    expect(approved?.executionAuthority).toBe('BROKER_NATIVE');
    expect(approved?.governance.executionVolumeCap).toBe(0.01);
    expect(approved?.governance.qualifiedContinuationAfterFeeEvidence).toMatchObject({
      sampleCount: 7,
      netWins: 5,
      averageNetR: 0.274286,
      recentNetR: 0.42,
      complete: true,
    });
    expect(approved?.blockers).not.toContain('M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION');
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedVolume: 0.01 }),
    );
    expect(h.hasRecentM1QualifiedContinuationCanary).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: 'EURUSD',
        direction: 'BUY',
        cooldownMinutes: 90,
        brokerConnectionId: 'demo-conn-2',
      }),
    );
  });

  it('pauses the previously qualified M1 continuation canary on Pepperstone DEMO', async () => {
    const h = qualifiedContinuationProbationHarness(true);
    h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const record = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(record?.governance.demoPrimaryOnlyProbation).toMatchObject({
      qualifiedContinuationCanary: true,
      blocked: false,
    });
    expect(record?.governance.demoContinuationPause).toMatchObject({
      enabled: true,
      blocked: true,
      reason: 'CONTINUATION_PAUSED',
    });
    expect(record?.executionAuthority).toBe('NONE');
    expect(record?.blockers).toContain('M1_PEPPERSTONE_DEMO_TREND_CONTINUATION_PAUSED');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('does not authorize a route with positive gross but negative real after-fee R', async () => {
    const h = qualifiedContinuationProbationHarness();
    h.loadQualifiedM1ContinuationAfterFeeEvidence.mockResolvedValue({
      sampleCount: 7,
      netWins: 4,
      averageNetR: -0.1,
      recentNetR: -0.22,
      complete: true,
    });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const blocked = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(blocked?.blockers).toContain('M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION');
    expect(blocked?.governance.demoPrimaryOnlyProbation.qualifiedContinuationCanary).toBe(false);
  });

  it('blocks duplicate qualifying continuation for 90 minutes', async () => {
    const h = qualifiedContinuationProbationHarness();
    h.hasRecentM1QualifiedContinuationCanary.mockResolvedValue(true);
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const blocked = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(blocked?.executionAuthority).toBe('NONE');
    expect(blocked?.blockers).toContain('M1_DEMO_QUALIFIED_CONTINUATION_CANARY_REPEAT_COOLDOWN');
  });

  it('fails closed when the DEMO broker cannot be owner-verified', async () => {
    const h = qualifiedContinuationProbationHarness();
    h.isActiveConnectedOwnerDemoBroker.mockResolvedValue(false);
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const blocked = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(blocked?.blockers).toContain('M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION');
    expect(blocked?.governance.demoPrimaryOnlyProbation.qualifiedContinuationCanary).toBe(false);
  });

  it('fails closed when canary-history evidence cannot be read', async () => {
    const h = qualifiedContinuationProbationHarness();
    h.hasRecentM1QualifiedContinuationCanary.mockRejectedValue(
      new Error('simulated database timeout'),
    );
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const blocked = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(blocked?.executionAuthority).toBe('NONE');
    expect(blocked?.blockers).toContain(
      'M1_DEMO_QUALIFIED_CONTINUATION_CANARY_HISTORY_UNAVAILABLE',
    );
  });

  it('keeps explicitly qualified primary Plan B executable during DEMO probation', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.governance.demoPrimaryOnlyProbation).toMatchObject({
      enabled: true,
      blocked: false,
      chosenAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(recorded?.blockers ?? []).not.toContain('M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('bridges an independently approved DEMO reversal with same-side expert ABSTAIN majority', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-17T16:20:40.000Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableAdvisoryAlternates: true,
        suspendTrendContinuation: true,
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
      jest
        .spyOn(h.service as any, 'evaluateDemoMultimodel')
        .mockImplementation(async (...args: any[]) => {
          const x = await original(...args);
          return {
            ...x,
            portfolioSnapshotAvailable: true,
            ensemble: {
              ...x.ensemble,
              strategyRoute: 'CONFIRMED_REVERSAL',
              paperAdmitted: true,
              ensembleScore: 0.7,
              directionQuality: 0.7,
            },
            governance: {
              ...x.governance,
              paperExecutionEligible: true,
              paperExecutionBlockers: [],
              paperExecutionCostUsable: true,
              executionSpreadEvidenceValid: true,
              netExpectedR: 0.23,
              eventRisk: 'CLEAR',
              driftState: 'IN_DISTRIBUTION',
              sleeveState: 'COLLECTING',
            },
            trainedExpert: {
              ...x.trainedExpert,
              state: 'ABSTAIN',
              admitted: false,
              direction: args[2].direction,
              allBrokerNative: true,
              longVotes: args[2].direction === 'BUY' ? 2 : 1,
              shortVotes: args[2].direction === 'SELL' ? 2 : 1,
              meanOpportunityProbability: 0.3,
              freshnessSeconds: 60,
              ensembleConfidence: 0.5,
            },
            authority: {
              ...x.authority,
              executable: false,
              authorityPath: 'BLOCKED',
              trainedExpertOpposed: false,
              blockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
            },
          };
        });
      const features = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-17T16:20:00.000Z'),
        latestM1OpenTime: new Date('2026-11-17T16:19:00.000Z'),
        emaSeparationAtr: 0,
      };
      await driveFeatures(h, features, { brokerConnectionId: 'demo-conn-2' });
      const record = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(record?.governance.advisoryAlternateTrial).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
        maxLot: 4,
        route: 'CONFIRMED_REVERSAL',
      });
      expect(record?.executionAuthority).toBe('BROKER_NATIVE');
      expect(h.receiveSignal).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'BUY',
          suggestedVolume: expect.any(Number),
          metadata: expect.objectContaining({
            m1_pepperstone_demo_advisory_alternates: true,
            multimodel_execution_authority_path: 'DEMO_ADVISORY_REVERSAL_EARLY_ENTRY_PILOT',
          }),
        }),
      );
      expect(h.closeTrade).not.toHaveBeenCalled();
      expect(h.loadDemoAlternativeTrialEntryCount).toHaveBeenCalledWith(
        expect.objectContaining({
          startsAt: '2026-11-16T23:36:00.000Z',
          endsAt: '2026-11-17T20:00:00.000Z',
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('continues owner-scoped Pepperstone DEMO advisory reversals beyond 4 entries and the prior expiry, without bypassing risk', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-18T10:20:40.000Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableAdvisoryAlternates: true,
        enableContinuousAdvisory: true,
        enableQualityRisk: true,
        enablePatternMemory: true,
        enableHighConvictionSixLots: true,
        enableOwnerPredispatchConfluenceShadow: true,
        enableOwnerLossAdvisory: true,
        suspendTrendContinuation: true,
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      h.loadDemoAlternativeTrialEntryCount.mockResolvedValue(4);
      const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
      jest
        .spyOn(h.service as any, 'evaluateDemoMultimodel')
        .mockImplementation(async (...args: any[]) => {
          const x = await original(...args);
          return {
            ...x,
            portfolioSnapshotAvailable: true,
            ensemble: {
              ...x.ensemble,
              strategyRoute: 'CONFIRMED_REVERSAL',
              paperAdmitted: true,
              ensembleScore: 0.7,
              directionQuality: 0.7,
            },
            governance: {
              ...x.governance,
              paperExecutionEligible: true,
              paperExecutionBlockers: [],
              paperExecutionCostUsable: true,
              executionSpreadEvidenceValid: true,
              netExpectedR: 0.23,
              eventRisk: 'CLEAR',
              driftState: 'IN_DISTRIBUTION',
              sleeveState: 'COLLECTING',
            },
            trainedExpert: {
              ...x.trainedExpert,
              state: 'ABSTAIN',
              admitted: false,
              direction: args[2].direction,
              allBrokerNative: true,
              longVotes: args[2].direction === 'BUY' ? 2 : 1,
              shortVotes: args[2].direction === 'SELL' ? 2 : 1,
              meanOpportunityProbability: 0.3,
              freshnessSeconds: 60,
            },
            authority: {
              ...x.authority,
              executable: false,
              authorityPath: 'BLOCKED',
              trainedExpertOpposed: false,
              blockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
            },
          };
        });
      const features = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-18T10:20:00.000Z'),
        latestM1OpenTime: new Date('2026-11-18T10:19:00.000Z'),
        emaSeparationAtr: 0,
      };
      expect(h.service.getStatus().advisoryAlternatePilot).toMatchObject({
        enabled: true,
        activeNow: true,
        continuousEvidence: true,
        maxEntries: null,
        endsAt: null,
        maxLot: 4,
      });
      await driveFeatures(h, features, { brokerConnectionId: 'demo-conn-2' });
      const record = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(record?.governance.advisoryAlternateTrial).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
        entryLimit: null,
        endsAt: null,
        continuousEvidence: true,
        route: 'CONFIRMED_REVERSAL',
      });
      expect(record?.executionAuthority).toBe('BROKER_NATIVE');
      expect(record?.governance.ownerDemoPreDispatchFeeConfluenceShadow).toMatchObject({
        artifact: 'owner-demo-predispatch-fee-dual-abstain-research-v1',
        evaluationPhase: 'BEFORE_DURABLE_DECISION_AND_BEFORE_ORDER_DISPATCH',
        ownerDemoScopeVerified: true,
        selectedForDispatch: true,
        researchOnly: true,
        strategyRoute: 'CONFIRMED_REVERSAL',
        noOrderBlock: true,
        noNewExecutionGate: true,
        noLotSizingChange: true,
        noStopChange: true,
        noExitAuthority: true,
      });
      // The primary reversal was blocked by M1 timing, but the owner-scoped
      // alternate independently admitted this decision. The recorded active
      // blockers must not claim an authorized trade was denied.
      expect(record?.blockers).not.toContain('MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED');
      expect(record?.governance.primaryPlanBBlockersSupersededByDemoAlternate).toContain(
        'MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED',
      );
      expect(h.loadDemoAlternativeTrialEntryCount).not.toHaveBeenCalled();
      expect(h.isPepperstoneDemoBrokerConnection).toHaveBeenCalled();
      expect(h.loadOwnerPepperstoneDemoAdvisoryRecentNet).toHaveBeenCalledWith(
        expect.objectContaining({
          instrument: 'EURUSD',
          direction: 'BUY',
          strategyRoute: 'CONFIRMED_REVERSAL',
        }),
      );
      expect(h.loadOwnerPepperstoneDemoPatternHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          instrument: 'EURUSD',
          direction: 'BUY',
          strategyRoute: 'CONFIRMED_REVERSAL',
        }),
      );
      expect(record?.governance.patternMemory).toMatchObject({
        artifact: 'pepperstone-demo-causal-pattern-memory-v1',
        shadowOnly: true,
        modifiesExecution: false,
        hypothesis: 'INSUFFICIENT_MATCHED_HISTORY',
      });
      expect(h.receiveSignal).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'BUY',
          suggestedVolume: expect.any(Number),
          metadata: expect.objectContaining({
            m1_pepperstone_demo_advisory_alternates: true,
            m1_pepperstone_demo_continuous_evidence: true,
            m1_advisory_quality_risk_artifact:
              'pepperstone-demo-continuous-advisory-quality-risk-v1',
            m1_advisory_quality_risk_fraction: 0.35,
            m1_pattern_memory_artifact: 'pepperstone-demo-causal-pattern-memory-v1',
            m1_pattern_memory_hypothesis: 'INSUFFICIENT_MATCHED_HISTORY',
            m1_pattern_memory_shadow_only: true,
            m1_high_conviction_ceiling_eligible: false,
            m1_high_conviction_ceiling_reason: 'INDEPENDENT_EXPERT_UNCONFIRMED',
            m1_high_conviction_ceiling_lots: 4,
            m1_high_conviction_stop_unchanged: true,
            multimodel_execution_authority_path: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
            m1_pepperstone_demo_alternative_trial_expires_at: null,
          }),
        }),
      );
      const sent = h.receiveSignal.mock.calls[0]?.[0];
      expect(sent.suggestedVolume).toBeGreaterThan(0);
      expect(sent.suggestedVolume).toBeLessThan(2);
      expect(h.closeTrade).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('executes a separately qualified BUY counter into the existing Pepperstone DEMO risk path', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-20T21:15:40.000Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableCounterPilot: true,
        counterPilotOwnerId: 'user-1',
        suspendTrendContinuation: true,
        trainedExpertState: 'CONFIRM',
        trainedExpertDirection: 'BUY',
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      h.isPepperstoneUsdDemoBrokerConnection.mockResolvedValue(true);
      const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
      jest
        .spyOn(h.service as any, 'evaluateDemoMultimodel')
        .mockImplementation(async (...args: any[]) => {
          const result = await original(...args);
          const isCounter = args[2].direction === 'BUY';
          return {
            ...result,
            portfolioSnapshotAvailable: true,
            ensemble: {
              ...result.ensemble,
              strategyRoute: isCounter ? 'EARLY_TRANSITION' : 'CONFIRMED_REVERSAL',
              paperAdmitted: true,
              ensembleScore: 0.75,
              directionQuality: 0.73,
            },
            governance: {
              ...result.governance,
              paperExecutionEligible: true,
              paperExecutionBlockers: [],
              paperExecutionCostUsable: true,
              executionSpreadEvidenceValid: true,
              netExpectedR: 0.23,
              eventRisk: 'CLEAR',
              driftState: 'IN_DISTRIBUTION',
              sleeveState: 'COLLECTING',
            },
            trainedExpert: {
              ...result.trainedExpert,
              state: isCounter ? 'CONFIRM' : 'CONFLICT',
              admitted: true,
              allBrokerNative: true,
              direction: 'BUY',
              longVotes: 3,
              shortVotes: 0,
              ensembleConfidence: 0.78,
              meanOpportunityProbability: 0.75,
              freshnessSeconds: 40,
            },
            authority: {
              ...result.authority,
              executable: false,
              authorityPath: 'BLOCKED',
              trainedExpertOpposed: !isCounter,
              blockers: [
                isCounter
                  ? 'MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED'
                  : 'MULTIMODEL_TRAINED_EXPERT_DIRECTION_CONFLICT',
              ],
            },
          };
        });
      const features = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-20T21:15:00Z'),
        latestM1OpenTime: new Date('2026-11-20T21:14:00Z'),
        emaSeparationAtr: 0,
      };
      await driveFeatures(h, features, { brokerConnectionId: 'demo-conn-2' });
      const decision = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(decision?.governance.counterPilot).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
        sourceSide: 'SELL',
        maxLot: 4,
      });
      expect(decision?.executionAuthority).toBe('BROKER_NATIVE');
      expect(h.receiveSignal).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'BUY',
          suggestedVolume: expect.any(Number),
          metadata: expect.objectContaining({
            m1_pepperstone_demo_counter_pilot: true,
            m1_pepperstone_demo_counter_source_side: 'SELL',
            multimodel_execution_authority_path: 'DEMO_EXPERT_COUNTER_ENTRY_PILOT',
          }),
        }),
      );
      const counterOrder = h.receiveSignal.mock.calls.find(
        ([signal]) =>
          signal.direction === 'BUY' && signal.metadata?.m1_pepperstone_demo_counter_pilot === true,
      )?.[0];
      expect(counterOrder?.suggestedVolume).toBeGreaterThan(0);
      expect(counterOrder?.suggestedVolume).toBeLessThanOrEqual(4);
      expect(h.closeTrade).not.toHaveBeenCalled();
      expect(h.loadDemoAlternativeTrialEntryCount).toHaveBeenCalledWith(
        expect.objectContaining({
          startsAt: '2026-11-20T21:12:00.000Z',
          endsAt: '2026-11-20T22:00:00.000Z',
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the counter pilot unable to authorize DEMO orders at its configured historical cutoff', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-20T22:00:00Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableCounterPilot: true,
        counterPilotOwnerId: 'user-1',
        suspendTrendContinuation: true,
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      h.isPepperstoneUsdDemoBrokerConnection.mockResolvedValue(true);
      const features = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-20T22:00:00Z'),
        latestM1OpenTime: new Date('2026-11-20T21:59:00Z'),
        emaSeparationAtr: 0,
      };
      await driveFeatures(h, features, { brokerConnectionId: 'demo-conn-2' });
      const decision = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(decision?.governance.counterPilot.eligible).toBe(false);
      expect(h.receiveSignal).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('routes a timeboxed independently confirmed DEMO reversal through the real risk pipeline at 0.01 lot', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-16T20:20:40.000Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableAlternativeTrial: true,
        suspendTrendContinuation: true,
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
      jest
        .spyOn(h.service as any, 'evaluateDemoMultimodel')
        .mockImplementation(async (...args: any[]) => {
          const v = await original(...args);
          return {
            ...v,
            ensemble: {
              ...v.ensemble,
              strategyRoute: 'CONFIRMED_REVERSAL',
              paperAdmitted: true,
              ensembleScore: 0.72,
              directionQuality: 0.73,
            },
            governance: {
              ...v.governance,
              paperExecutionEligible: true,
              paperExecutionBlockers: [],
              paperExecutionCostUsable: true,
              executionSpreadEvidenceValid: true,
              netExpectedR: 0.24,
              eventRisk: 'CLEAR',
              sleeveState: 'COLLECTING',
            },
            authority: {
              ...v.authority,
              executable: false,
              authorityPath: 'BLOCKED',
              trainedExpertOpposed: false,
              blockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
            },
          };
        });
      const f = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-16T20:20:00.000Z'),
        latestM1OpenTime: new Date('2026-11-16T20:19:00.000Z'),
        emaSeparationAtr: 0,
      };
      const [buy, sell] = buildM1TacticalCandidates(f, M1_TACTICAL_POLICY_V2);
      expect(classifyM1TacticalRoute(buy, sell, f, M1_TACTICAL_POLICY_V2).route).toBe('ABSTAIN');
      await driveFeatures(h, f, { brokerConnectionId: 'demo-conn-2' });
      const decided = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(decided?.governance.demoAlternativeTrial).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
        maxLot: 0.01,
      });
      expect(decided?.executionAuthority).toBe('BROKER_NATIVE');
      expect(decided?.governance.demoContinuationPause.blocked).toBe(false);
      expect(h.receiveSignal).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'BUY',
          suggestedVolume: 0.01,
          metadata: expect.objectContaining({
            m1_pepperstone_demo_alternative_trial: true,
            multimodel_execution_authority_path: 'DEMO_ALTERNATIVE_TIMING_TRIAL',
          }),
        }),
      );
      expect(h.loadDemoAlternativeTrialEntryCount).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('never force-closes an opposite DEMO trade merely because the micro trial resolves M1 abstention', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-16T20:20:40.000Z'),
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'],
    });
    try {
      const h = phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
        session: fullAutoSession,
        enableAlternativeTrial: true,
        suspendTrendContinuation: true,
        openPositions: [
          {
            tradeId: 'old-sell',
            tradeIntentId: 'old-sell-intent',
            instrument: 'EURUSD',
            direction: 'SELL',
            openedAt: new Date('2026-11-16T20:01:00.000Z'),
            decisionId: 'old-sell-decision',
            route: 'M1_EARLY_TRANSITION',
            policyVersion: 'm1-tactical-v2-m5-lifecycle',
            originalNetExpectedR: 0.2,
          },
        ],
      });
      h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
      const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
      jest
        .spyOn(h.service as any, 'evaluateDemoMultimodel')
        .mockImplementation(async (...args: any[]) => {
          const x = await original(...args);
          return {
            ...x,
            ensemble: {
              ...x.ensemble,
              strategyRoute: 'CONFIRMED_REVERSAL',
              paperAdmitted: true,
              ensembleScore: 0.73,
              directionQuality: 0.75,
            },
            governance: {
              ...x.governance,
              paperExecutionEligible: true,
              paperExecutionBlockers: [],
              paperExecutionCostUsable: true,
              executionSpreadEvidenceValid: true,
              netExpectedR: 0.23,
              eventRisk: 'CLEAR',
              sleeveState: 'COLLECTING',
            },
            authority: {
              ...x.authority,
              executable: false,
              authorityPath: 'BLOCKED',
              trainedExpertOpposed: false,
              blockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
            },
          };
        });
      const f = {
        ...cleanContinuationFeatures(),
        decisionTime: new Date('2026-11-16T20:20:00Z'),
        latestM1OpenTime: new Date('2026-11-16T20:19:00Z'),
        emaSeparationAtr: 0,
      };
      await driveFeatures(h, f, { brokerConnectionId: 'demo-conn-2' });
      const decision = h.recordDecision.mock.calls.find(([v]) => v.direction === 'BUY')?.[0];
      expect(decision?.governance.demoAlternativeTrial).toMatchObject({
        eligible: true,
        reason: 'ELIGIBLE',
      });
      expect(h.closeTrade).not.toHaveBeenCalled();
      expect(h.receiveSignal).not.toHaveBeenCalled();
      expect(decision?.blockers).toContain('M1_ACTIVE_OPPOSITE_POSITION');
      expect(decision?.blockers).not.toContain('M1_DIRECTION_FLIP_EXIT_PENDING');
    } finally {
      jest.useRealTimers();
    }
  });

  it('pauses new owner Pepperstone DEMO primary continuation without dispatch', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      suspendTrendContinuation: true,
    });
    h.isPepperstoneDemoBrokerConnection.mockResolvedValue(true);
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const value = await original(...args);
        return {
          ...value,
          ensemble: { ...value.ensemble, strategyRoute: 'TREND_CONTINUATION', paperAdmitted: true },
          authority: {
            ...value.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const record = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(record?.executionAuthority).toBe('NONE');
    expect(record?.blockers).toContain('M1_PEPPERSTONE_DEMO_TREND_CONTINUATION_PAUSED');
    expect(record?.governance.demoContinuationPause).toMatchObject({
      enabled: true,
      blocked: true,
      reason: 'CONTINUATION_PAUSED',
      changesOpenPositions: false,
      overridesAlternativeAdmission: false,
    });
    expect(h.isPepperstoneDemoBrokerConnection).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
    });
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('does not pause other DEMO brokers when the Pepperstone option is enabled', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      suspendTrendContinuation: true,
    });
    h.isPepperstoneDemoBrokerConnection.mockResolvedValue(false);
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const value = await original(...args);
        return {
          ...value,
          ensemble: { ...value.ensemble, strategyRoute: 'TREND_CONTINUATION', paperAdmitted: true },
          authority: {
            ...value.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const record = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(record?.governance.demoContinuationPause).toMatchObject({
      enabled: true,
      blocked: false,
      reason: 'OTHER_BROKER',
    });
    expect(record?.executionAuthority).toBe('BROKER_NATIVE');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('does not grant or veto the separately qualified reversal path', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      suspendTrendContinuation: true,
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const value = await original(...args);
        return {
          ...value,
          ensemble: { ...value.ensemble, strategyRoute: 'CONFIRMED_REVERSAL', paperAdmitted: true },
          authority: {
            ...value.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const record = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(record?.governance.demoContinuationPause).toMatchObject({
      blocked: false,
      reason: 'DISABLED',
    });
    expect(record?.blockers).not.toContain('M1_PEPPERSTONE_DEMO_TREND_CONTINUATION_PAUSED');
    expect(record?.executionAuthority).toBe('BROKER_NATIVE');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('persists pair-side loss-streak research without changing a qualified Plan B order', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    h.loadPepperstonePairSideAsOfRows.mockResolvedValue([
      { closedAt: '2026-10-14T11:00:00Z', netPnl: '-20', riskAtStop: '100' },
      { closedAt: '2026-10-14T11:10:00Z', netPnl: '-30', riskAtStop: '100' },
      { closedAt: '2026-10-14T11:20:00Z', netPnl: '-40', riskAtStop: '100' },
    ]);
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.governance.pepperstonePairSideAsOfShadow).toMatchObject({
      mode: 'RESEARCH_ONLY',
      modifiesExecution: false,
      grantsExecution: false,
      entryVeto: false,
      historyClosedTrades: 3,
      consecutiveNetLosses: 3,
      threeLossStreakCaution: true,
      state: 'UNKNOWN',
    });
    expect(h.loadPepperstonePairSideAsOfRows).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        direction: 'BUY',
        asOf: expect.any(Date),
      }),
    );
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.blockers).toEqual([]);
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('does not block a qualified Plan B order if research history lookup fails', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    h.loadPepperstonePairSideAsOfRows.mockRejectedValue(new Error('simulated research timeout'));
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.governance.pepperstonePairSideAsOfShadow).toMatchObject({
      state: 'UNKNOWN',
      reason: 'HISTORY_LOOKUP_FAILED',
      entryVeto: false,
      modifiesExecution: false,
    });
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('ignores a slow research lookup after 350ms without delaying the approved order', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_PROBATION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    h.loadPepperstonePairSideAsOfRows.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([]), 1000)),
    );
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    const started = Date.now();
    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });
    expect(Date.now() - started).toBeLessThan(950);
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.governance.pepperstonePairSideAsOfShadow).toMatchObject({
      state: 'UNKNOWN',
      reason: 'HISTORY_LOOKUP_FAILED',
      entryVeto: false,
    });
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  async function commissionGuardHarness(
    fee: { sampleCount: number; p90FeeR: number | null } | Error,
  ) {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_COMMISSION,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    if (fee instanceof Error) {
      h.loadPriorClosedCommissionRiskR.mockRejectedValue(fee);
    } else {
      h.loadPriorClosedCommissionRiskR.mockResolvedValue(fee);
    }
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    return { ...h, recorded };
  }

  it('allows a previously fee-vetoed qualified DEMO primary entry while recording the old fee rejection as SHADOW', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_FEE_SHADOW,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    h.loadPriorClosedCommissionRiskR.mockResolvedValue({ sampleCount: 9, p90FeeR: 9 });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const recorded = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(h.loadPriorClosedCommissionRiskR).toHaveBeenCalledTimes(1);
    expect(recorded?.governance.demoBrokerCommissionGate).toMatchObject({
      enabled: false,
      blocked: false,
      reason: 'NOT_ENABLED',
      shadowOnly: true,
      shadowWouldHaveBlocked: true,
      shadowReason: 'AFTER_BROKER_FEES_BELOW_FLOOR',
      shadowBrokerFeeP90R: 9,
      grantsExecution: false,
    });
    expect(recorded?.blockers ?? []).not.toContain(
      'M1_DEMO_BROKER_COMMISSION_AFTER_BROKER_FEES_BELOW_FLOOR',
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('never allows shadow fees to override an independent active risk or Plan B veto', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8_PRIMARY_ONLY_FEE_SHADOW,
      session: fullAutoSession,
      fastStopBrake: {
        active: true,
        reason: 'RECENT_FAST_STOP',
        latestFastStopClosedAt: new Date('2026-10-15T10:29:00.000Z'),
        latestFastStopDurationMinutes: 1,
        cooldownMinutes: 5,
        maxStopDurationMinutes: 2,
      },
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([v]) => v.direction === 'BUY' && v.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.blockers).toContain('M1_FAST_STOP_REGIME_BRAKE');
  });

  it('keeps a primary Plan B DEMO order eligible when broker p90 commission is small enough', async () => {
    const h = await commissionGuardHarness({ sampleCount: 9, p90FeeR: 0.001 });
    expect(h.loadPriorClosedCommissionRiskR).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
      asOf: expect.any(Date),
    });
    expect(h.recorded?.governance.demoBrokerCommissionGate).toMatchObject({
      enabled: true,
      selectedPrimary: true,
      blocked: false,
      reason: 'AFTER_BROKER_FEES_ELIGIBLE',
      brokerFeeP90R: 0.001,
    });
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('blocks a primary Plan B order when observed commission exceeds pre-fee expected R', async () => {
    const h = await commissionGuardHarness({ sampleCount: 9, p90FeeR: 9 });
    expect(h.recorded?.governance.demoBrokerCommissionGate).toMatchObject({
      enabled: true,
      selectedPrimary: true,
      blocked: true,
      reason: 'AFTER_BROKER_FEES_BELOW_FLOOR',
      brokerFeeP90R: 9,
    });
    expect(h.recorded?.blockers).toContain(
      'M1_DEMO_BROKER_COMMISSION_AFTER_BROKER_FEES_BELOW_FLOOR',
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('does not assume commission is free when the exact DEMO pair lacks enough closed trades', async () => {
    const h = await commissionGuardHarness({ sampleCount: 3, p90FeeR: 0.01 });
    expect(h.recorded?.governance.demoBrokerCommissionGate).toMatchObject({
      blocked: true,
      reason: 'INSUFFICIENT_SAME_ACCOUNT_PRIOR_FILLS',
      afterFeeExpectedR: null,
    });
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('fails closed when broker commission history cannot be retrieved', async () => {
    const h = await commissionGuardHarness(new Error('broker fee evidence offline'));
    expect(h.recorded?.governance.demoBrokerCommissionGate).toMatchObject({
      blocked: true,
      reason: 'FEE_LOOKUP_UNAVAILABLE',
    });
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('bootstraps a strong cold-start M1 continuation at the conservative cap without Plan-B admission', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
            admitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED', 'MULTIMODEL_GOVERNANCE_BLOCKED'],
          },
        };
      });

    const route = await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route).toEqual(
      expect.objectContaining({ route: 'M1_TREND_CONTINUATION', eligible: true }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.2,
        strategyCode: 'external-irexpro-m1-tactical',
        metadata: expect.objectContaining({
          m1_professional_fallback: true,
          m1_professional_fallback_tier: 'BOOTSTRAP_CONTINUATION',
          m1_tactical_route: 'M1_TREND_CONTINUATION',
        }),
      }),
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({
        eligible: true,
        tier: 'BOOTSTRAP_CONTINUATION',
        reason: 'M1_COLD_START_CONTINUATION_BOOTSTRAP',
        lotCap: 0.2,
      }),
    );
  });

  it('allows strong non-extended cold-start continuation through a drift-only OOD veto', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    const driftOnly = cleanContinuationFeatures();
    driftOnly.rsi14 = 70;

    await driveFeatures(h, driftOnly, { brokerConnectionId: 'demo-conn-2' });

    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.genericGovernance.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(recorded?.governance.genericGovernance.paperExecutionBlockers).toEqual([
      'DRIFT_OUT_OF_DISTRIBUTION',
    ]);
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: true, tier: 'BOOTSTRAP_CONTINUATION' }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
  });

  it('bootstraps an early-stage continuation before M5 alignment fully turns', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    const earlyStage = cleanContinuationFeatures();
    earlyStage.alignment.m5 = -0.13;
    earlyStage.m5BodyPressure3 = 0.063;
    earlyStage.m5Momentum1Atr = 0.171;
    earlyStage.m5Momentum3Atr = 0.256;
    earlyStage.extensionAtr = 1.256;

    const route = await driveFeatures(h, earlyStage, { brokerConnectionId: 'demo-conn-2' });

    expect(route).toEqual(
      expect.objectContaining({ route: 'M1_TREND_CONTINUATION', eligible: true }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({
        eligible: true,
        tier: 'BOOTSTRAP_CONTINUATION',
        reason: 'M1_COLD_START_CONTINUATION_BOOTSTRAP',
      }),
    );
  });

  it('does not stack a second bootstrap continuation on the same pair and direction', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      duplicateSameDirectionIntent: true,
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.hasActiveM1Intent).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
      direction: 'BUY',
    });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.blockers).toContain('M1_BOOTSTRAP_ACTIVE_SAME_SIDE_INTENT');
  });

  it('keeps cold-start continuation blocked after a recent realized loss', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: {
        M1_TREND_CONTINUATION: [
          {
            route: 'M1_TREND_CONTINUATION',
            instrument: 'EURUSD',
            direction: 'BUY',
            policyVersion: 'm1-tactical-v2-m5-lifecycle',
            realisedPnl: -4,
            riskAtStop: 10,
            closedAt: new Date('2026-10-15T10:19:00.000Z'),
          },
        ],
      },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.reliability).toEqual(
      expect.objectContaining({ reason: 'INSUFFICIENT_EVIDENCE', recentRealizedR: -0.4 }),
    );
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: false }),
    );
  });

  it('keeps cold-start continuation blocked when broker execution cost destroys expected R', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
      spreadEvidence: {
        source: 'BROKER_OBSERVED_P90',
        spreadPrice: 0.0006,
        sampleCount: 30,
        percentile: 0.9,
        windowMinutes: 30,
        latestSampleAt: cleanContinuationFeatures().decisionTime.toISOString(),
      },
    });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.genericGovernance.paperExecutionBlockers).not.toContain(
      'PAPER_NET_EXPECTED_R',
    );
    expect(recorded?.governance.genericGovernance.predictedCostShadow).toMatchObject({
      mode: 'SHADOW_ONLY',
      paperWouldHaveBlocked: true,
      modifiesExecution: false,
    });
    // This fallback must still pass its independent route-quality admission.
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: false }),
    );
  });

  it('keeps a stretched cold-start continuation blocked even when Plan-B is unavailable', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    const stretched = cleanContinuationFeatures();
    stretched.extensionAtr = 1.8;

    await driveFeatures(h, stretched, { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: false }),
    );
  });

  it('executes only a mature positive-expectancy M1 continuation fallback at the conservative cap', async () => {
    const maturePositiveContinuation = [
      { realisedPnl: 8, riskAtStop: 10, closedAt: '2026-10-15T10:29:00.000Z' },
      { realisedPnl: 6, riskAtStop: 10, closedAt: '2026-10-15T10:19:00.000Z' },
      { realisedPnl: -2, riskAtStop: 10, closedAt: '2026-10-15T10:09:00.000Z' },
      { realisedPnl: 5, riskAtStop: 10, closedAt: '2026-10-15T09:59:00.000Z' },
      { realisedPnl: 4, riskAtStop: 10, closedAt: '2026-10-15T09:49:00.000Z' },
      { realisedPnl: 3, riskAtStop: 10, closedAt: '2026-10-15T09:39:00.000Z' },
    ].map((row) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      ...row,
      closedAt: new Date(row.closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: maturePositiveContinuation },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
            admitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED', 'MULTIMODEL_GOVERNANCE_BLOCKED'],
          },
        };
      });

    const route = await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route.route).toBe('M1_TREND_CONTINUATION');
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        suggestedVolume: 0.2,
        strategyCode: 'external-irexpro-m1-tactical',
        metadata: expect.objectContaining({
          m1_professional_fallback: true,
          m1_professional_fallback_tier: 'QUALIFIED_CONTINUATION',
          m1_tactical_route: 'M1_TREND_CONTINUATION',
        }),
      }),
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: true, tier: 'QUALIFIED_CONTINUATION', lotCap: 0.2 }),
    );
    expect(recorded?.governance.professionalM1FallbackExecutionEnabled).toBe(true);
  });

  it('does not stack a mature qualified continuation on an active same pair-side M1 intent', async () => {
    const maturePositiveContinuation = [
      { realisedPnl: 8, riskAtStop: 10, closedAt: '2026-10-15T10:29:00.000Z' },
      { realisedPnl: 6, riskAtStop: 10, closedAt: '2026-10-15T10:19:00.000Z' },
      { realisedPnl: -2, riskAtStop: 10, closedAt: '2026-10-15T10:09:00.000Z' },
      { realisedPnl: 5, riskAtStop: 10, closedAt: '2026-10-15T09:59:00.000Z' },
      { realisedPnl: 4, riskAtStop: 10, closedAt: '2026-10-15T09:49:00.000Z' },
      { realisedPnl: 3, riskAtStop: 10, closedAt: '2026-10-15T09:39:00.000Z' },
    ].map((row) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      ...row,
      closedAt: new Date(row.closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: maturePositiveContinuation },
      duplicateSameDirectionIntent: true,
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
            admitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED', 'MULTIMODEL_GOVERNANCE_BLOCKED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.hasActiveM1Intent).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
      direction: 'BUY',
    });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_PROFESSIONAL_ACTIVE_SAME_SIDE_INTENT');
  });

  it('keeps continuation fallback blocked when the exact M1 sleeve has a recent loss streak', async () => {
    const lossStreakEvidence = [
      { realisedPnl: -4, closedAt: '2026-10-15T10:29:00.000Z' },
      { realisedPnl: -3, closedAt: '2026-10-15T10:19:00.000Z' },
      { realisedPnl: -2, closedAt: '2026-10-15T10:09:00.000Z' },
      { realisedPnl: 8, closedAt: '2026-10-15T09:59:00.000Z' },
      { realisedPnl: 7, closedAt: '2026-10-15T09:49:00.000Z' },
      { realisedPnl: 6, closedAt: '2026-10-15T09:39:00.000Z' },
    ].map((row) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      riskAtStop: 10,
      ...row,
      closedAt: new Date(row.closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: lossStreakEvidence },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.reliability.reason).toBe('EARLY_LOSS_STREAK');
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: false }),
    );
  });

  it('does not promote a mature continuation when M1 drift is out of distribution', async () => {
    const maturePositiveContinuation = Array.from({ length: 6 }, (_, index) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      realisedPnl: index === 2 ? -2 : 5,
      riskAtStop: 10,
      closedAt: new Date(
        `2026-10-15T${String(10 - Math.floor(index / 3)).padStart(2, '0')}:${String(29 - (index % 3) * 10).padStart(2, '0')}:00.000Z`,
      ),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: maturePositiveContinuation },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });
    const outOfDistribution = cleanContinuationFeatures();
    outOfDistribution.extensionAtr = 1.8;

    await driveFeatures(h, outOfDistribution, { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.genericGovernance.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(recorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: false }),
    );
  });

  it('keeps a qualified M1 early-transition fallback observational while direct M1 DEMO authority is paused', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.74 },
        { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.44 },
        { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
        { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.08 },
        { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.46 },
        { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.06 },
      ],
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
            admitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: [
              'MULTIMODEL_PLAN_B_NOT_ADMITTED',
              'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
            ],
          },
        };
      });

    const route = await driveFeatures(h, transitionFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_EARLY_TRANSITION',
    )?.[0];
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_PROFESSIONAL_FALLBACK_OBSERVATIONAL_ONLY');
    expect(recorded?.governance).toEqual(
      expect.objectContaining({
        professionalM1Fallback: expect.objectContaining({ eligible: true, tier: 'QUALIFIED' }),
        professionalM1FallbackExecutionEnabled: false,
      }),
    );
  });

  it('keeps a recovery-probe M1 fallback observational while direct M1 DEMO authority is paused', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.35 },
        { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.25 },
        { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: 0.15 },
        { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.6 },
        { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: -0.5 },
        { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.4 },
      ],
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const strongTransition = transitionFeatures();
    strongTransition.emaSeparationAtr = 0.9;
    strongTransition.emaSlopeAtr = 0.9;
    strongTransition.momentum1Atr = 0.7;
    strongTransition.momentum3Atr = 0.95;
    strongTransition.momentum5Atr = 0.9;
    strongTransition.closeLocation = 0.95;
    strongTransition.lowerWickRatio = 0.8;
    strongTransition.upperWickRatio = 0.05;
    strongTransition.rsi14 = 70;
    strongTransition.breakoutUpAtr = 0.5;
    strongTransition.efficiency5 = 0.9;
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
            admitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: [
              'MULTIMODEL_PLAN_B_NOT_ADMITTED',
              'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
            ],
          },
        };
      });

    const route = await driveFeatures(h, strongTransition, { brokerConnectionId: 'demo-conn-2' });

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    const recoveryRecorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_EARLY_TRANSITION',
    )?.[0];
    expect(recoveryRecorded?.governance.professionalM1Fallback).toEqual(
      expect.objectContaining({ eligible: true, tier: 'RECOVERY_PROBE' }),
    );
    expect(recoveryRecorded?.governance.professionalM1FallbackExecutionEnabled).toBe(false);
    expect(recoveryRecorded?.executionAuthority).toBe('NONE');
    expect(recoveryRecorded?.blockers).toContain('M1_PROFESSIONAL_FALLBACK_OBSERVATIONAL_ONLY');
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('does not let the professional M1 fallback bypass a high-impact event block', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.74 },
        { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.44 },
        { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
        { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: -0.08 },
        { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.46 },
        { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: -0.06 },
      ],
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          },
        };
      });

    await driveFeatures(h, transitionFeatures(), {
      brokerConnectionId: 'demo-conn-2',
      eventRisk: 'HIGH_IMPACT_BLOCK',
    });

    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('vetoes an otherwise executable primary Plan-B continuation when M1 reliability is EARLY_LOSS_STREAK', async () => {
    const lossStreakEvidence = [
      { realisedPnl: -5, closedAt: '2026-10-15T10:29:00.000Z' },
      { realisedPnl: -4, closedAt: '2026-10-15T10:19:00.000Z' },
      { realisedPnl: -3, closedAt: '2026-10-15T10:09:00.000Z' },
    ].map((row) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      riskAtStop: 10,
      ...row,
      closedAt: new Date(row.closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: lossStreakEvidence },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.reliability.reason).toBe('EARLY_LOSS_STREAK');
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK');
    expect(recorded?.governance.demoProfitabilityReliabilityGate).toEqual(
      expect.objectContaining({ executable: false, lossStreakVeto: true }),
    );
  });

  it('recovers the primary DEMO route after 180m only at 0.01 lot and suppresses repeats for four hours', async () => {
    const oldLosses = [
      '2026-10-15T07:29:00.000Z',
      '2026-10-15T07:19:00.000Z',
      '2026-10-15T07:09:00.000Z',
    ].map((closedAt) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      realisedPnl: -5,
      riskAtStop: 10,
      closedAt: new Date(closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: oldLosses },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const first = h.recordDecision.mock.calls.find(
      ([v]) => v.route === 'M1_TREND_CONTINUATION' && v.direction === 'BUY',
    )?.[0];
    expect(first?.governance.reliability.reason).toBe('EARLY_LOSS_STREAK_RECOVERY_CANARY');
    expect(first?.governance.reliability.eligible).toBe(false);
    expect(first?.governance.recoveryCanary).toBe(true);
    expect(first?.governance.executionVolumeCap).toBe(0.01);
    expect(first?.executionAuthority).toBe('BROKER_NATIVE');
    expect(h.hasRecentM1RecoveryCanary).toHaveBeenCalledWith(
      expect.objectContaining({
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        direction: 'BUY',
        cooldownMinutes: 240,
      }),
    );
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedVolume: 0.01 }),
    );

    // Even if the M1 model repeats the identical BUY a minute later,
    // an already-authorized recovery attempt blocks another broker order.
    h.receiveSignal.mockClear();
    h.recordDecision.mockClear();
    h.hasRecentM1RecoveryCanary.mockResolvedValue(true);
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const repeat = h.recordDecision.mock.calls.find(
      ([v]) => v.route === 'M1_TREND_CONTINUATION' && v.direction === 'BUY',
    )?.[0];
    expect(repeat?.executionAuthority).toBe('NONE');
    expect(repeat?.blockers).toContain('M1_RECOVERY_CANARY_REPEAT_COOLDOWN');
  });

  it('owner Pepperstone USD DEMO no longer gets a 0.01-lot history canary or four-hour repeat gate', async () => {
    const oldLosses = [
      '2026-10-15T07:29:00.000Z',
      '2026-10-15T07:19:00.000Z',
      '2026-10-15T07:09:00.000Z',
    ].map((closedAt) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      realisedPnl: -5,
      riskAtStop: 10,
      closedAt: new Date(closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: oldLosses },
      enableOwnerLossAdvisory: true,
    });
    const evaluate = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const r = await evaluate(...args);
        return {
          ...r,
          ensemble: { ...r.ensemble, strategyRoute: 'TREND_CONTINUATION', paperAdmitted: true },
          authority: {
            ...r.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    // Old entry evidence may report a repeat; it is no longer an automatic
    // four-hour pause for the exact owner DEMO account.
    h.hasRecentM1RecoveryCanary.mockResolvedValue(true);
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    const row = h.recordDecision.mock.calls.find(
      ([x]) => x.route === 'M1_TREND_CONTINUATION' && x.direction === 'BUY',
    )?.[0];
    expect(row?.governance.reliability.reason).toBe('EARLY_LOSS_STREAK_RECOVERY_CANARY');
    expect(row?.governance.ownerDemoRecoveryCanarySizing).toEqual(
      expect.objectContaining({
        historicalLossRecoveryAdvisory: true,
        enforceHistoricalCanarySpacing: false,
        volumeCap: expect.any(Number),
      }),
    );
    expect(row?.governance.executionVolumeCap).toBeGreaterThan(0.01);
    expect(h.hasRecentM1RecoveryCanary).not.toHaveBeenCalled();
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedVolume: expect.any(Number) }),
    );
    expect(h.receiveSignal.mock.calls[0]?.[0].suggestedVolume).toBeGreaterThan(0.01);
    expect(h.isPepperstoneUsdDemoBrokerConnection).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
    });
  });

  it('fails closed when recovery-canary prior order evidence cannot be read', async () => {
    const oldLosses = [
      '2026-10-15T07:29:00.000Z',
      '2026-10-15T07:19:00.000Z',
      '2026-10-15T07:09:00.000Z',
    ].map((closedAt) => ({
      route: 'M1_TREND_CONTINUATION',
      instrument: 'EURUSD',
      direction: 'BUY',
      policyVersion: 'm1-tactical-v2-m5-lifecycle',
      realisedPnl: -5,
      riskAtStop: 10,
      closedAt: new Date(closedAt),
    }));
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_TREND_CONTINUATION: oldLosses },
    });
    h.hasRecentM1RecoveryCanary.mockRejectedValue(new Error('simulated database error'));
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: true,
          },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const blocked = h.recordDecision.mock.calls.find(
      ([v]) => v.route === 'M1_TREND_CONTINUATION' && v.direction === 'BUY',
    )?.[0];
    expect(blocked?.blockers).toContain('M1_RECOVERY_CANARY_HISTORY_UNAVAILABLE');
    expect(blocked?.executionAuthority).toBe('NONE');
  });

  it('vetoes an otherwise executable primary Plan-B early transition when pair-side evidence is degraded', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      evidenceByRoute: { M1_EARLY_TRANSITION: [] },
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: -0.4 },
        { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: -0.3 },
        { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: -0.2 },
        { observedAt: new Date('2026-10-15T09:59:00.000Z'), netR: 0.8 },
        { observedAt: new Date('2026-10-15T09:49:00.000Z'), netR: 0.7 },
        { observedAt: new Date('2026-10-15T09:39:00.000Z'), netR: 0.6 },
      ],
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: { ...result.ensemble, strategyRoute: 'EARLY_TRANSITION', paperAdmitted: true },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'PRIMARY_PLAN_B',
            blockers: [],
          },
        };
      });

    const route = await driveFeatures(h, transitionFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route.route).toBe('M1_EARLY_TRANSITION');
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_EARLY_TRANSITION' && value.direction === 'BUY',
    )?.[0];
    expect(recorded?.governance.shadowPairSideReliability.reason).toBe(
      'RECENT_MEANINGFUL_DEGRADATION',
    );
    expect(recorded?.executionAuthority).toBe('NONE');
    expect(recorded?.blockers).toContain('M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED');
    expect(recorded?.governance.demoProfitabilityReliabilityGate).toEqual(
      expect.objectContaining({ executable: false, degradedEarlyTransitionVeto: true }),
    );
  });

  it('keeps a real M1 early-transition loss streak blocked even when Plan-B disagrees on the route', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      shadowPairSideOutcomes: [
        { observedAt: new Date('2026-10-15T10:29:00.000Z'), netR: 0.4 },
        { observedAt: new Date('2026-10-15T10:19:00.000Z'), netR: 0.3 },
        { observedAt: new Date('2026-10-15T10:09:00.000Z'), netR: 0.2 },
      ],
      evidenceByRoute: {
        M1_EARLY_TRANSITION: [
          {
            route: 'M1_EARLY_TRANSITION',
            instrument: 'EURUSD',
            direction: 'BUY',
            policyVersion: 'm1-tactical-v2-m5-lifecycle',
            realisedPnl: -10,
            riskAtStop: 10,
            closedAt: new Date('2026-10-15T10:25:00.000Z'),
          },
          {
            route: 'M1_EARLY_TRANSITION',
            instrument: 'EURUSD',
            direction: 'BUY',
            policyVersion: 'm1-tactical-v2-m5-lifecycle',
            realisedPnl: -9,
            riskAtStop: 9,
            closedAt: new Date('2026-10-15T10:15:00.000Z'),
          },
        ],
      },
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            strategyRoute: 'TREND_CONTINUATION',
            paperAdmitted: false,
          },
          authority: {
            ...result.authority,
            executable: false,
            authorityPath: 'BLOCKED',
            rescueVolumeCap: null,
            blockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
          },
        };
      });

    await driveFeatures(h, transitionFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_EARLY_TRANSITION',
    )?.[0];
    expect(recorded?.governance.reliability.reason).toBe('EARLY_LOSS_STREAK');
  });

  it('starts one per-slot expert score before waiting for independent macro risk', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
    });
    h.loadSnapshot.mockImplementation(async (_account: string, pair: string, when: Date) =>
      snapshot(pair, when),
    );
    let macroEntered!: () => void;
    let releaseMacro!: () => void;
    const entered = new Promise<void>((resolve) => {
      macroEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseMacro = resolve;
    });
    (h.service as any).macroEventRisk.assess = jest.fn(async () => {
      macroEntered();
      await gate;
      return { state: 'CLEAR' };
    });
    const makeOverlay = (side: 'BUY' | 'SELL') => ({
      state: 'ABSTAIN',
      reason: null,
      direction: side,
      decisionTime: OPEN_NOW.toISOString(),
      freshnessSeconds: 0,
      allBrokerNative: true,
      admitted: false,
      ensembleConfidence: 0.61,
      meanOpportunityProbability: 0.43,
      longVotes: 0,
      shortVotes: 0,
      regime: 'calm',
      modifiesExecution: false,
    });
    const score = jest.fn(async () => ({
      BUY: makeOverlay('BUY'),
      SELL: makeOverlay('SELL'),
    }));
    (h.service as any).highConvictionBrokerExpert.evaluatePair = score;

    const pass = h.service.runOnce(OPEN_NOW);
    await entered;
    try {
      // Previous serial ordering made the broker model wait on macro I/O.
      expect(score).toHaveBeenCalledTimes(1);
      expect(score).toHaveBeenCalledWith({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        candidateCloseTime: new Date('2026-10-15T12:30:00.000Z'),
      });
      expect(h.recordDecision).not.toHaveBeenCalled();
    } finally {
      releaseMacro();
      await pass;
    }
    // Both side decisions still have durable records and the same score.
    expect(score).toHaveBeenCalledTimes(1);
    expect(h.recordDecision).toHaveBeenCalledTimes(2);
    expect(h.service.getStatus().scanTimings.EURUSD.trainedExpertFetchMs).toEqual(
      expect.any(Number),
    );
  });

  it('does not fetch an expert without a verified market snapshot', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
    });
    h.loadSnapshot.mockResolvedValue(null);
    const score = jest.fn();
    (h.service as any).highConvictionBrokerExpert.evaluatePair = score;

    await h.service.runOnce(OPEN_NOW);
    expect(score).not.toHaveBeenCalled();
    expect(h.recordDecision).not.toHaveBeenCalled();
  });

  it('scores one DEMO pair only once for both directional M1 candidates in one slot', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
    });
    h.loadSnapshot.mockImplementation(async (_account: string, instrument: string, when: Date) =>
      snapshot(instrument, when),
    );
    const perPairScore = jest.fn(async (input: any) => {
      const common = {
        reason: null,
        decisionTime: input.candidateCloseTime.toISOString(),
        freshnessSeconds: 0,
        allBrokerNative: true,
        direction: 'BUY',
        admitted: true,
        ensembleConfidence: 0.76,
        meanOpportunityProbability: 0.63,
        longVotes: 3,
        shortVotes: 0,
        regime: 'calm',
        modifiesExecution: false,
      };
      return {
        BUY: { ...common, state: 'CONFIRM' },
        SELL: { ...common, state: 'CONFLICT' },
      };
    });
    (h.service as any).highConvictionBrokerExpert.evaluatePair = perPairScore;

    await h.service.runOnce(OPEN_NOW);

    expect(perPairScore).toHaveBeenCalledTimes(1);
    expect(perPairScore).toHaveBeenCalledWith({
      userId: 'user-1',
      brokerConnectionId: 'demo-conn-2',
      instrument: 'EURUSD',
      candidateCloseTime: new Date('2026-10-15T12:30:00.000Z'),
    });
    expect(h.trainedExpertEvaluate).not.toHaveBeenCalled();
    const byDirection = Object.fromEntries(
      h.recordDecision.mock.calls.map(([row]) => [row.direction, row]),
    );
    expect(Object.keys(byDirection).sort()).toEqual(['BUY', 'SELL']);
    expect(byDirection.BUY.governance.multimodelTrainedExpert.state).toBe('CONFIRM');
    expect(byDirection.SELL.governance.multimodelTrainedExpert.state).toBe('CONFLICT');
    // The very first BUY decision includes a synchronous SELL tactical
    // snapshot, even if the SELL database row is persisted after its order.
    expect(byDirection.BUY.governance.oppositeM1AtSignal).toMatchObject({
      artifact: 'm1-opposite-tactical-same-snapshot-v1',
      direction: 'SELL',
      route: byDirection.SELL.governance.routeDecision.route,
      executionAuthority: 'NONE',
      modifiesExecution: false,
      grantsOppositeTrade: false,
    });
    expect(byDirection.SELL.governance.oppositeM1AtSignal).toMatchObject({
      direction: 'BUY',
      route: byDirection.BUY.governance.routeDecision.route,
      executionAuthority: 'NONE',
      modifiesExecution: false,
    });
    // The shared trained score does not short-circuit per-direction persistence.
    expect(h.recordDecision).toHaveBeenCalledTimes(2);
  });

  it('lets a Plan-B + trained-expert confirmed continuation execute even though the M1 rollout route was historically shadow-only', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      trainedExpertState: 'CONFIRM',
    });

    const route = await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(route.route).toBe('M1_TREND_CONTINUATION');
    expect(h.trainedExpertEvaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        candidateDirection: 'BUY',
      }),
    );
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        brokerConnectionId: 'demo-conn-2',
        strategyCode: 'external-irexpro-multimodel-ensemble',
        modelVersion: expect.stringContaining('irexpro-multimodel-ensemble-v1'),
        metadata: expect.objectContaining({
          signal_source: 'EXTERNAL_PROVIDER',
          external_provider_code: 'irexpro-multimodel-ensemble-v1',
          primary_engine_code: 'irexpro-multimodel-ensemble-v1',
          m1_tactical_role: 'TIMING_SPECIALIST',
          m1_opposite_tactical_route_asof: expect.any(String),
          m1_opposite_tactical_direction_asof: 'SELL',
          m1_opposite_tactical_snapshot_time: expect.any(String),
          m1_opposite_tactical_shadow_only: true,
          multimodel_trained_expert_state: 'CONFIRM',
          multimodel_trained_expert_long_votes: 3,
          multimodel_trained_expert_short_votes: 0,
        }),
      }),
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.blockers ?? []).not.toContain('M1_PHASE_ROUTE_SHADOW');
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.governance).toEqual(
      expect.objectContaining({
        primaryEngineCode: 'irexpro-multimodel-ensemble-v1',
        m1TacticalRole: 'TIMING_SPECIALIST',
        multimodelAuthority: expect.objectContaining({ executable: true }),
        productionQualificationShadow: expect.objectContaining({
          artifact: 'production-qualification-decision-audit-v1',
          mode: 'SHADOW_ONLY',
          modifiesExecution: false,
          grantsExecution: false,
          trainedExpertConfirmed: true,
          expertChecks: [],
        }),
        secondaryPredictedCostShadow: expect.objectContaining({
          mode: 'SHADOW_ONLY',
          modifiesExecution: false,
          m1Continuation: expect.objectContaining({
            mode: 'SHADOW_ONLY',
            oldRequiredNetR: 0.2,
            modifiesExecution: false,
          }),
        }),
        lowVolRangeShadow: expect.objectContaining({
          artifact: 'low-vol-range-shadow-v1',
          mode: 'SHADOW_ONLY',
          grantsExecution: false,
          modifiesExecution: false,
          productionEligible: false,
          executionAuthority: 'NONE',
        }),
      }),
    );
  });

  it('submits trained-expert confidence for an EARLY_TRANSITION high-conviction rescue', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      trainedExpertState: 'CONFIRM',
    });
    const original = (h.service as any).evaluateDemoMultimodel.bind(h.service);
    jest
      .spyOn(h.service as any, 'evaluateDemoMultimodel')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...args);
        return {
          ...result,
          ensemble: {
            ...result.ensemble,
            ensembleScore: 0.579,
            paperAdmitted: false,
            strategyRoute: 'EARLY_TRANSITION' as const,
          },
          trainedExpert: { ...result.trainedExpert, ensembleConfidence: 0.738 },
          authority: {
            ...result.authority,
            executable: true,
            authorityPath: 'HIGH_CONVICTION_RESCUE',
            rescueVolumeCap: 0.2,
            blockers: [],
          },
        };
      });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        confidenceScore: 0.738,
        strategyCode: 'external-irexpro-multimodel-ensemble',
        metadata: expect.objectContaining({
          multimodel_execution_authority_path: 'HIGH_CONVICTION_RESCUE',
          multimodel_trained_expert_confidence: 0.738,
        }),
      }),
    );
  });

  it('blocks V8 execution after three recent losses on the same Plan-B pair-side-route while retaining telemetry', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      trainedExpertState: 'CONFIRM',
      multimodelLossStreakBrake: {
        artifact: 'm1-multimodel-loss-streak-brake-v1',
        active: true,
        reason: 'RECENT_MULTIMODEL_LOSS_STREAK',
        strategyRoute: 'TREND_CONTINUATION',
        recentClosedTrades: 3,
        recentLosses: 3,
        recentWins: 0,
        cumulativeRealisedPnl: -31.2,
        latestClosedAt: new Date('2026-10-15T10:25:00.000Z'),
        cooldownHours: 12,
        cooldownRemainingSeconds: 42900,
      },
    });
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.loadMultimodelLossStreakBrake).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        brokerConnectionId: 'demo-conn-2',
        instrument: 'EURUSD',
        direction: 'BUY',
        strategyRoute: 'TREND_CONTINUATION',
      }),
    );
    expect(h.receiveSignal).not.toHaveBeenCalled();
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded).toEqual(
      expect.objectContaining({
        executionAuthority: 'NONE',
        blockers: expect.arrayContaining(['M1_MULTIMODEL_LOSS_STREAK_BRAKE']),
        governance: expect.objectContaining({
          multimodelLossStreakBrake: expect.objectContaining({
            active: true,
            reason: 'RECENT_MULTIMODEL_LOSS_STREAK',
            recentLosses: 3,
          }),
        }),
      }),
    );
  });

  it('executes a promoted PAPER champion at reduced size when broker-native trained experts unanimously conflict', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      trainedExpertState: 'CONFLICT',
      trainedExpertDirection: 'SELL',
    });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.trainedExpertEvaluate).toHaveBeenCalled();
    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'BUY',
        suggestedVolume: 0.2,
        metadata: expect.objectContaining({
          multimodel_trained_expert_state: 'CONFLICT',
        }),
      }),
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.direction === 'BUY' && value.route === 'M1_TREND_CONTINUATION',
    )?.[0];
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.blockers).not.toContain('MULTIMODEL_TRAINED_EXPERT_DIRECTION_CONFLICT');
    expect(recorded?.governance).toEqual(
      expect.objectContaining({
        multimodelAuthority: expect.objectContaining({
          executable: true,
          trainedExpertOpposed: true,
          expertConflictVolumeCap: 0.2,
          blockers: [],
        }),
      }),
    );
  });

  it('keeps an unavailable trained expert observational when the promoted PAPER champion qualifies', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: fullAutoSession,
      trainedExpertState: 'UNAVAILABLE',
    });

    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.receiveSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ multimodel_trained_expert_state: 'UNAVAILABLE' }),
      }),
    );
    const recorded = h.recordDecision.mock.calls.find(
      ([value]) => value.route === 'M1_TREND_CONTINUATION' && value.direction === 'BUY',
    )?.[0];
    // Research-only comparison must explain the missing expert without
    // silently changing the existing broker admission.
    expect(recorded?.executionAuthority).toBe('BROKER_NATIVE');
    expect(recorded?.governance.productionQualificationShadow).toMatchObject({
      mode: 'SHADOW_ONLY',
      grantsExecution: false,
      modifiesExecution: false,
      trainedExpertConfirmed: false,
      strictAgreementCounterfactual: false,
      expertChecks: expect.arrayContaining(['EXPERT_NOT_CONFIRMED']),
    });
  });

  it('reports a risk-suspended FULL_AUTO session as risk protection instead of session inactivity', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: null,
      currentSession: {
        ...fullAutoSession,
        status: 'SUSPENDED_RISK_LIMIT',
      },
      trainedExpertState: 'CONFIRM',
    });

    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.getActiveSessionForClient).toHaveBeenCalledWith('user-1');
    expect(h.markOutcomeState).toHaveBeenCalledWith(
      expect.any(String),
      'RISK_REJECTED',
      expect.any(Date),
      expect.stringContaining('SUSPENDED_RISK_LIMIT'),
    );
    expect(h.markOutcomeState).not.toHaveBeenCalledWith(
      expect.any(String),
      'SESSION_INACTIVE',
      expect.any(Date),
      expect.any(String),
    );
  });

  it('still requires the exact active FULL_AUTO broker connection at final dispatch', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        ...fullAutoSession,
        brokerConnectionId: 'different-demo-connection',
      },
      trainedExpertState: 'CONFIRM',
    });

    await driveFeatures(h, cleanContinuationFeatures(), {
      brokerConnectionId: 'demo-conn-2',
    });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    expect(h.markOutcomeState).toHaveBeenCalledWith(
      expect.any(String),
      'SESSION_INACTIVE',
      expect.any(Date),
      expect.stringContaining('exact active FULL_AUTO DEMO session'),
    );
  });

  it('leaves historical PAPER route gating independent of the trained expert', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V2,
      trainedExpertState: 'CONFLICT',
    });

    await driveCleanContinuation(h);

    expect(h.receiveSignal).toHaveBeenCalledTimes(1);
    expect(h.trainedExpertEvaluate).not.toHaveBeenCalled();
  });
});

describe('Owner DEMO after-fee entry scoring wiring', () => {
  it('records a research model status using the authoritative scanner owner binding, without changing order permission', async () => {
    // phase2Harness deliberately omits the raw VPS_FOREX_SCANNER_USER_ID
    // key in this configuration, but contains vpsForexScanner.userId.
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'owner-entry-shadow-test-session',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
    });
    const features = {
      ...cleanContinuationFeatures(),
      decisionTime: new Date('2026-11-20T01:00:00Z'),
      latestM1OpenTime: new Date('2026-11-20T00:59:00Z'),
    };
    const brokerContext = {
      ...snapshot('EURUSD', features.decisionTime),
      connectionId: 'demo-conn-2',
      marketDataAuthority: 'BROKER_NATIVE' as const,
    };
    await driveFeatures(h, features, {
      brokerConnectionId: 'demo-conn-2',
      brokerMarketContext: brokerContext,
    });
    const record = h.recordDecision.mock.calls.find(([value]) => value.direction === 'BUY')?.[0];
    expect(record).toBeDefined();
    expect(record?.governance?.ownerDemoPreEntryCandleSnapshot?.source).toBe('metaapi-rpc-sampled');
    // The synthetic connection is not the owner DEMO training account;
    // it MUST be scored as mismatched, never granted model authority.
    expect(record?.governance?.ownerDemoEntryOutcomeShadow).toMatchObject({
      status: 'MODEL_SCOPE_MISMATCH',
      shadowOnly: true,
      modifiesExecution: false,
      grantsTradeAuthority: false,
      vetoRecommended: false,
    });
  });
});
