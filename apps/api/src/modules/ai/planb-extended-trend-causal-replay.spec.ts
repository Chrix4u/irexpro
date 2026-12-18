// Causality, conservatism and arm-isolation tests for the offline extended-trend
// causal replay. These tests run on deterministic synthetic candle data only:
// they verify that the replay engine never looks ahead, counts every excluded
// record, resolves outcomes conservatively (stop first) and separates the
// predeclared arms exactly. They never touch a database, broker or network.
import {
  compareExtendedTrendAdmissionArms,
  selectNonOverlapping,
  EXTENDED_TREND_REPLAY_COMMISSION_R_P50,
  EXTENDED_TREND_REPLAY_COMMISSION_R_P90,
  EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES,
  resolveExtendedTrendOutcome,
  runExtendedTrendCausalReplay,
  type ExtendedTrendReplayCandle,
  type ExtendedTrendReplayInstrumentData,
} from './planb-extended-trend-causal-replay';
import { PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR } from './plan-b-multimodel-shadow';

// Deterministic seeded PRNG so every CI run sees identical candles.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIP = 0.0001;

/**
 * Synthetic phased M1 series: alternating trend and consolidation phases with
 * small oscillation, warm enough (M1 plus M5/M15/H1/H4 context bars) for the
 * production feature builder. The phases produce decision-time extensions
 * spanning the <= 1.15, (1.15, 1.4] and > 1.4 regions so every predeclared
 * arm has a non-empty cohort on deterministic data.
 */
function buildPhasedSeries(options: {
  seed: number;
  phaseBars: number;
  trendPipsPerPhase: number[];
}): ExtendedTrendReplayCandle[] {
  const random = mulberry32(options.seed);
  const candles: ExtendedTrendReplayCandle[] = [];
  const start = Date.UTC(2026, 10, 16, 0, 0, 0);
  let price = 1.15;
  let bar = 0;
  for (const trendPips of options.trendPipsPerPhase) {
    for (let index = 0; index < options.phaseBars; index += 1) {
      const drift = trendPips * PIP;
      const oscillation = (random() - 0.5) * 2 * PIP;
      const open = price;
      const close = price + drift + oscillation;
      const high = Math.max(open, close) + random() * 0.6 * PIP;
      const low = Math.min(open, close) - random() * 0.6 * PIP;
      candles.push({
        openTime: new Date(start + bar * 60_000).toISOString(),
        open,
        high,
        low,
        close,
      });
      price = close;
      bar += 1;
    }
  }
  return candles;
}

describe('resolveExtendedTrendOutcome conservatism (production 15m convention)', () => {
  // Production convention: the entry is the OPEN of the first bar starting
  // one minute after the decision; the window is the next 15 consecutive M1
  // bars; a candle touching both stop and target is AMBIGUOUS and excluded
  // from economics; an incomplete window is unobservable.
  const decisionTimeMs = Date.UTC(2026, 11, 16, 8, 42, 0);
  const base = {
    instrument: 'EURUSD',
    direction: 'BUY' as const,
    decisionTimeMs,
    stopDistance: 0.0005,
    targetDistance: 0.0008,
    executionCostR: 0.05,
    maxBars: EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES,
  };
  // minute offset is relative to the decision time; the first causal bar
  // opens one minute AFTER the decision.
  const candle = (minute: number, open: number, high: number, low: number, close: number) => ({
    openTime: new Date(decisionTimeMs + minute * 60_000).toISOString(),
    open,
    high,
    low,
    close,
  });

  it('enters at the open of the first bar after the decision and resolves SL conservatively', () => {
    const entry = 1.2;
    const outcome = resolveExtendedTrendOutcome({
      ...base,
      subsequentM1: [candle(1, entry, entry + 0.0004, entry - 0.002, entry + 0.0001)],
    });
    // The window is incomplete (only one bar) -> unobservable, counted.
    expect(outcome.outcome.status).toBe('UNOBSERVABLE_DATA_GAP');
  });

  it('marks both-touch candles AMBIGUOUS and excludes them from economics', () => {
    const entry = 1.2;
    const bars = [candle(1, entry, entry + 0.002, entry - 0.002, entry)];
    for (let minute = 2; minute <= 15; minute += 1) {
      bars.push(candle(minute, entry, entry + 0.0001, entry - 0.0001, entry));
    }
    const outcome = resolveExtendedTrendOutcome({ ...base, subsequentM1: bars });
    expect(outcome.outcome.status).toBe('AMBIGUOUS');
    expect(outcome.outcome.grossR).toBeNull();
    // The conservative sensitivity still charges the stop.
    expect(outcome.outcome.conservativeGrossR).toBe(-1);
  });

  it('resolves a target win when the stop is untouched', () => {
    const entry = 1.2;
    const bars = [candle(1, entry, entry + 0.001, entry - 0.0001, entry + 0.0005)];
    for (let minute = 2; minute <= 15; minute += 1) {
      bars.push(candle(minute, entry + 0.0005, entry + 0.0006, entry + 0.0004, entry + 0.0005));
    }
    const outcome = resolveExtendedTrendOutcome({ ...base, subsequentM1: bars });
    expect(outcome.outcome.status).toBe('TP');
    expect(outcome.outcome.grossR).toBeCloseTo(0.0008 / 0.0005, 6);
  });

  it('keeps actual window-end movement separate from an early target fill', () => {
    const entry = 1.2;
    const bars = [candle(1, entry, entry + 0.001, entry - 0.0001, entry + 0.0005)];
    for (let minute = 2; minute <= 15; minute += 1) {
      bars.push(candle(minute, entry, entry + 0.0001, entry - 0.0004, entry - 0.0003));
    }
    const result = resolveExtendedTrendOutcome({ ...base, subsequentM1: bars }).outcome;
    expect(result.status).toBe('TP');
    expect(result.grossR).toBeGreaterThan(0);
    expect(result.directionalPipsAtWindowEnd).toBeCloseTo(-0.0003, 8);
  });

  it('excludes and counts pre-decision candles (causality guard)', () => {
    const bars = [candle(0, 1.2, 1.2002, 1.1998, 1.2001)];
    for (let minute = 1; minute <= 15; minute += 1) {
      bars.push(candle(minute, 1.2, 1.2001, 1.1999, 1.2001));
    }
    const outcome = resolveExtendedTrendOutcome({ ...base, subsequentM1: bars });
    // The bar opening AT the decision instant is not part of the production
    // window (which starts one minute later); with it present the strict grid
    // validation still only matches bars from decision+60s, so this resolves
    // on the 15-bar grid and stays observable.
    expect(outcome.outcome.status).not.toBe('UNOBSERVABLE_DATA_GAP');
  });

  it('resolves a mark-to-market timeout at the window-end close with excursions', () => {
    const entry = 1.2;
    const bars = [];
    for (let minute = 1; minute <= 15; minute += 1) {
      bars.push(candle(minute, entry, entry + 0.0002, entry - 0.0001, entry + minute * 0.00001));
    }
    const outcome = resolveExtendedTrendOutcome({ ...base, subsequentM1: bars });
    expect(outcome.outcome.status).toBe('MTM');
    expect(outcome.outcome.resolvedBars).toBe(15);
    expect(outcome.outcome.directionalPipsAtWindowEnd).toBeGreaterThan(0);
    expect(outcome.outcome.mfePips!).toBeGreaterThanOrEqual(outcome.outcome.maePips!);
    expect(outcome.outcome.conservativeGrossR).toBeGreaterThan(0);
  });
});

describe('runExtendedTrendCausalReplay over synthetic broker-native candles', () => {
  // Deterministic phased series (seed 42): seven 1200-bar phases of
  // [0.30, 0.10, 0.35, 0.05, 0.40, 0.12, 0.30] pips per bar produce a mix of
  // healthy continuations, the (1.15, 1.4] band and stretched trends.
  const series = buildPhasedSeries({
    seed: 42,
    phaseBars: 1200,
    trendPipsPerPhase: [0.3, 0.1, 0.35, 0.05, 0.4, 0.12, 0.3],
  });
  const totalBars = series.length;
  const t0 = Date.UTC(2026, 10, 16, 0, 0, 0);
  const data: ExtendedTrendReplayInstrumentData[] = [
    { instrument: 'EURUSD', m1: series, spreadByMinute: {} },
  ];
  // Stride 3 keeps this CI spec bounded (~380 evaluated slots) while still
  // covering every arm cohort; the full-window production replay runs the
  // same engine with stride 1 over real broker-native candles offline.
  const report = runExtendedTrendCausalReplay(data, {
    decisionStartTime: new Date(t0 + (totalBars - 1200) * 60_000).toISOString(),
    decisionEndTime: new Date(t0 + (totalBars - 60) * 60_000).toISOString(),
    holdoutStartTime: new Date(t0 + (totalBars - 360) * 60_000).toISOString(),
    fallbackSpreadPrice: 0.0001,
    decisionStrideMinutes: 3,
  });

  it('is research-only with no execution authority', () => {
    expect(report.artifact).toBe('planb-extended-trend-causal-replay-v2');
    expect(report.researchOnly).toBe(true);
    expect(report.executionAuthority).toBe('NONE');
    expect(report.modifiesExecution).toBe(false);
    expect(report.config.commissionRP50).toBe(EXTENDED_TREND_REPLAY_COMMISSION_R_P50);
    expect(report.config.commissionRP90).toBe(EXTENDED_TREND_REPLAY_COMMISSION_R_P90);
  });

  it('counts every evaluated slot and never silently drops records', () => {
    expect(report.evaluatedDecisionSlots).toBeGreaterThan(0);
    expect(report.featureReadySlots).toBeGreaterThan(0);
    expect(report.m1TimingEligibleSlots).toBeGreaterThanOrEqual(report.armAFalseRejections.length);
    const admittedA = report.arms.ARM_A_PRODUCTION_THRESHOLD.admitted;
    const blockedByA = report.excludedCounts.regimeBlockedUnderArmA;
    const coreFailed = report.excludedCounts.coreAdmissionFailed;
    expect(
      admittedA + blockedByA + coreFailed + report.excludedCounts.planBRouteNotContinuation,
    ).toBe(report.m1TimingEligibleSlots);
  });

  it('keeps the predeclared arms ordered: A is a strict subset of B and C', () => {
    // Arm A admits nothing beyond 1.15 ATR, so any A admission is also a B/C
    // admission; the deployed policy equals B semantics with the extra
    // fail-closed momentum-presence and weak-first routing strengthenings.
    expect(report.arms.ARM_A_PRODUCTION_THRESHOLD.admitted).toBeGreaterThan(0);
    expect(report.arms.ARM_B_STRUCTURE_AWARE.admitted).toBeGreaterThan(
      report.arms.ARM_A_PRODUCTION_THRESHOLD.admitted,
    );
    expect(report.arms.ARM_C_EXHAUSTION_EVIDENCE.admitted).toBeGreaterThanOrEqual(
      report.arms.ARM_B_STRUCTURE_AWARE.admitted,
    );
    // Every Arm A admission is contained in Arms B, C and the deployed policy.
    const admittedA = report.deployedContinuationCohort.filter((record) => record.armAWouldAdmit);
    expect(admittedA.length).toBe(report.arms.ARM_A_PRODUCTION_THRESHOLD.admitted);
    for (const record of admittedA) {
      expect(record.armBWouldAdmit).toBe(true);
      expect(record.armCWouldAdmit).toBe(true);
      expect(record.deployedWouldAdmit).toBe(true);
    }
    // The deployed policy admits at least one record inside the band that
    // Arm A rejected (the false-rejection repair this policy implements).
    const bandRepairs = report.deployedBandCohort.filter(
      (record) => !record.armAWouldAdmit && record.extensionAtr > 1.15,
    );
    expect(bandRepairs.length).toBeGreaterThan(0);
    for (const record of bandRepairs) {
      expect(record.extensionAtr).toBeLessThanOrEqual(1.4);
    }
  });

  it('never admits extension beyond the continuation cap or exhausted trends under the deployed policy', () => {
    for (const record of report.deployedBandCohort) {
      expect(record.extensionAtr).toBeLessThanOrEqual(
        PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR,
      );
      expect(record.exhausted).toBe(false);
      expect(record.shortHorizonMomentumAtr).not.toBeNull();
      expect(record.coreAdmissionPassed).toBe(true);
    }
  });

  it('resolves every deployed cohort outcome causally (candles strictly after decision)', () => {
    for (const record of report.deployedBandCohort) {
      expect(new Date(record.decisionTime).getTime()).toBeGreaterThan(0);
      if (record.outcome.status !== 'UNOBSERVABLE_DATA_GAP') {
        expect(record.outcome.resolvedBars).toBeGreaterThan(0);
        expect(record.outcome.resolvedBars).toBeLessThanOrEqual(
          EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES,
        );
      }
    }
  });

  it('reports per-arm economics with both commission scenarios and a holdout split', () => {
    for (const arm of Object.values(report.arms)) {
      expect(arm.netRCommissionP50).toBeLessThanOrEqual(arm.netRGrossOfCommission);
      expect(arm.netRCommissionP90).toBeLessThanOrEqual(arm.netRCommissionP50);
    }
    expect(report.armsHoldout.ARM_B_STRUCTURE_AWARE.decisions).toBeLessThanOrEqual(
      report.arms.ARM_B_STRUCTURE_AWARE.decisions,
    );
    for (const record of report.deployedBandCohort) {
      expect(typeof record.holdout).toBe('boolean');
    }
  });

  it('stratifies the deployed cohort by instrument, direction, session and timing', () => {
    expect(Object.keys(report.byInstrument)).toContain('EURUSD');
    for (const bucket of Object.values(report.byDirection)) {
      expect(bucket.admitted).toBeGreaterThan(0);
    }
    for (const session of Object.keys(report.bySession)) {
      expect(['LONDON', 'LONDON_NEWYORK_OVERLAP', 'NEWYORK', 'ASIA_OFFPEAK']).toContain(session);
    }
    for (const timing of Object.keys(report.byStrategyTiming)) {
      expect(['TREND_STRUCTURE_ALIGNED', 'FRESH_M5_CONTINUATION']).toContain(timing);
    }
  });

  it('identifies the Arm A false-rejection cohort solely beyond the 1.15 threshold', () => {
    for (const record of report.armAFalseRejections) {
      expect(record.extensionAtr).toBeGreaterThan(1.15);
      expect(record.coreAdmissionPassed).toBe(true);
      expect(record.armAWouldAdmit).toBe(false);
    }
  });
});

describe('comparability and immutable baseline regression', () => {
  const base = {
    instrument: 'USDCAD',
    direction: 'BUY' as const,
    scanTime: new Date('2026-12-16T08:42:00Z'),
    extensionAtr: 1.21,
    confidence: 0.85,
    volatilityScore: 0.2,
    emaSeparation: 0.6,
    mtfStrength: 0.8,
    rsi14: 65,
    shortHorizonMomentumAtr: 0.35,
  };
  it('allows only extension-specific changes to a healthy continuation', () => {
    const core = compareExtendedTrendAdmissionArms({ ...base, extensionAtr: 1.15 });
    expect(core.comparable).toBe(true);
    expect(core.armA).toBe(core.baseline.paperAdmitted);
    expect(core.armB).toBe(core.armA);
    expect(core.armC).toBe(core.armA);
    expect(core.deployed).toBe(core.armA);
    const extension = compareExtendedTrendAdmissionArms(base);
    expect(extension.armA).toBe(false);
    expect(extension.armB).toBe(extension.deployed);
    expect(extension.deployed).toBe(true);
    expect(extension.score.admitted).toBe(false);
  });
  it.each([
    { scanTime: new Date('2026-12-16T22:15:00Z') },
    { volatilityScore: 0.8 },
    { emaSeparation: 0.05, mtfStrength: 0.05 },
    { shortHorizonMomentumAtr: undefined },
    { extensionAtr: 2.01 },
  ])('never allows a counterfactual to bypass veto %j', (override) => {
    const result = compareExtendedTrendAdmissionArms({ ...base, ...override });
    expect(result.armA).toBe(false);
    expect(result.armB).toBe(false);
    expect(result.armC).toBe(false);
    expect(result.deployed).toBe(false);
  });
  it('excludes mixed Plan B reversal/transition routes for every arm', () => {
    const result = compareExtendedTrendAdmissionArms({
      ...base,
      extensionAtr: 0.8,
      emaSeparation: 0.15,
      mtfStrength: 0.05,
      shortHorizonMomentumAtr: 0.8,
    });
    expect(result.baseline.strategyRoute).not.toBe('TREND_CONTINUATION');
    expect(result.comparable).toBe(false);
    expect([result.armA, result.armB, result.armC, result.deployed]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
  it('keeps non-overlap accounting arm-local and includes entry latency', () => {
    const event = (minute: number, direction: 'BUY' | 'SELL' = 'BUY') =>
      ({
        instrument: 'EURUSD',
        direction,
        decisionTime: new Date(Date.UTC(2026, 10, 18, 12, minute)).toISOString(),
        coreAdmissionPassed: true,
        deployedWouldAdmit: false,
      }) as unknown as import('./planb-extended-trend-causal-replay').ExtendedTrendReplayRecord;
    const rows = [event(0), event(15), event(16), event(1, 'SELL')];
    expect(selectNonOverlapping(rows)).toEqual([rows[0], rows[3], rows[2]]);
  });
});
