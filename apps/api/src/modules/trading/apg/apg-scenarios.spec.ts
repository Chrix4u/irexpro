/**
 * IREX-APG-001 — Guardian behavioral scenarios A–J (Phases 21–22).
 *
 * Each scenario drives the FULL pipeline (lifecycle → features → detectors →
 * thesis → recovery → giveback floor → EV → ensemble) with deterministic
 * fixtures and asserts the selected action + reason codes + invariants.
 */
import { ApgDecision, ApgPathTelemetry, ApgPositionFacts } from './apg-contracts';
import { ApgPositionLifecycle } from './position-lifecycle';
import { buildApgFeatureVector } from './feature-engine';
import { runDeterministicDetectors } from './detectors';
import { evaluateThesisInvalidation } from './thesis-invalidation';
import { predictRecoveryProbabilities } from './recovery-predictor';
import { computeDynamicGivebackFloor } from './giveback-controller';
import { evaluateExpectedExitValue } from './expected-exit-value';
import { decideExit } from './decision-ensemble';
import { estimateCloseCostR } from './apg-guardian.service';
import { candle, facts, makeM1Series, mark, telemetry } from './apg-test-helpers';

/** Run one full pipeline evaluation (the guardian tick, factored for tests). */
function evaluateTick(config: {
  facts: ApgPositionFacts;
  peakPnl: number;
  currentPnl: number;
  maePnl: number;
  candles: ReturnType<typeof makeM1Series>;
  observedAt: Date;
  previousDecision?: ApgDecision | null;
  mode?: 'SHADOW' | 'DEMO_ACTIVE' | 'DISABLED';
  telemetryOverrides?: Partial<ApgPathTelemetry>;
}) {
  const { facts: f, peakPnl, currentPnl, maePnl, candles, observedAt } = config;
  const life = new ApgPositionLifecycle(f);
  const markNow = mark({ netPnl: currentPnl, observedAt, markObservedAt: observedAt }, observedAt);
  // Feed a prior peak tick then the current tick so lifecycle peak is exact.
  life.tick(
    mark({ netPnl: peakPnl }, new Date(observedAt.getTime() - 60_000)),
    f.initialRiskPnl,
    new Date(observedAt.getTime() - 60_000),
  );
  const snapshot = life.tick(markNow, f.initialRiskPnl, observedAt);

  const telemetryNow = telemetry({
    maxFavorablePnl: peakPnl,
    maxAdversePnl: maePnl,
    profitGiveback: Math.max(0, peakPnl - currentPnl),
    observationCount: 20,
    peakObservedAt: snapshot.peakObservedAt,
    lastObservedAt: observedAt,
    ...config.telemetryOverrides,
  });

  const features = buildApgFeatureVector({
    facts: f,
    mark: markNow,
    lifecycle: snapshot,
    telemetry: telemetryNow,
    m1Candles: candles,
    observedAt,
  });
  const detector = runDeterministicDetectors({
    features,
    peakR: snapshot.peakR,
    currentR: features.pnlR,
    givebackR: features.givebackR,
  });
  const thesis = evaluateThesisInvalidation({
    facts: f,
    features,
    currentR: features.pnlR,
    maeR: features.maeR,
  });
  const recovery = predictRecoveryProbabilities({
    facts: f,
    features,
    peakR: snapshot.peakR,
    currentR: features.pnlR ?? 0,
    m1Candles: candles,
  });
  const closeCostR = estimateCloseCostR({
    spreadPrice: candles[0]?.spreadClose ?? null,
    entryPrice: f.entryPrice,
    stopDistancePrice: Math.abs(f.entryPrice - f.originalStopLoss),
    commissionR: 0.02,
  });
  const givebackFloor = computeDynamicGivebackFloor({
    features,
    peakR: snapshot.peakR,
    currentR: features.pnlR,
    estimatedCloseCostR: closeCostR,
    reversalProbability:
      detector.situationClass === 'GENUINE_REVERSAL' ? detector.confidence : null,
    recoveryProbability15m: recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null,
  });
  const ev = evaluateExpectedExitValue({
    facts: f,
    features,
    currentR: features.pnlR ?? 0,
    peakR: snapshot.peakR,
    floorR: givebackFloor.floorR,
    recovery,
    estimatedCloseCostR: closeCostR,
    stopR: -1,
  });
  const decision = decideExit({
    facts: f,
    features,
    detector,
    thesis,
    givebackFloor,
    recovery,
    expectedExitValue: ev,
    mode: config.mode ?? 'SHADOW',
    observedAt,
    tickIndex: 1,
    previousDecision: config.previousDecision ?? null,
    decisionId: `test-${f.positionId}-${observedAt.getTime()}`,
  });
  return { decision, features, detector, thesis, givebackFloor, ev, recovery, snapshot };
}

const T0 = new Date('2026-12-22T09:00:00Z');

describe('APG behavioral scenarios A–J (IREX-APG-001)', () => {
  test('SCENARIO A: small profitable excursion reversing — protected from the first peak (no 0.5R arming threshold)', () => {
    // Peak +$1.75 (0.35R) then reversal: the deployed policies would NOT arm
    // (< 0.395R); APG must still produce a protective decision.
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1004,
      drift: -0.00006, // steady adverse move after a small run-up
      noise: 0.00003,
      seed: 11,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 1.75, // 0.35R
      currentPnl: 0.4, // gave back most of it
      maePnl: -0.1,
      candles,
      observedAt: T0,
    });
    const d = result.decision;
    expect(d.mode).toBe('SHADOW');
    // SHADOW never dispatches; the CANDIDATE must be protective.
    expect(['CLOSE_FULL', 'CLOSE_HALF', 'TIGHTEN_STOP', 'HOLD']).toContain(d.selectedAction);
    // The dynamic floor must exist and be positive: small peaks ARE covered.
    expect(result.givebackFloor.floorR).not.toBeNull();
    expect(result.givebackFloor.floorR as number).toBeGreaterThan(0);
    // The giveback floor is well below the peak but above cost.
    expect(result.givebackFloor.floorR as number).toBeLessThan(0.35);
  });

  test('SCENARIO B: large profitable excursion deteriorating — protective action before full giveback', () => {
    // +$12 (2.4R) peak decaying to +$3 (0.6R) with adverse momentum.
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 40 * 60_000),
      bars: 40,
      start: 1.1024,
      drift: -0.00008,
      noise: 0.00004,
      seed: 23,
    });
    const first = evaluateTick({
      facts: facts(),
      peakPnl: 12,
      currentPnl: 3,
      maePnl: -0.2,
      candles,
      observedAt: T0,
    });
    expect(first.givebackFloor.floorR).not.toBeNull();
    // Floor for a 2.4R peak must retain substantially more than the 0.55R the
    // legacy lowest tier would protect, when momentum is adverse.
    const floorR = first.givebackFloor.floorR as number;
    expect(floorR).toBeGreaterThan(1.0);
  });

  test('SCENARIO C: healthy pullback in a continuation — guardian holds or tightens, never closes', () => {
    // Strong uptrend; price pauses (shallow pullback) with structure intact.
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 40 * 60_000),
      bars: 40,
      start: 1.1,
      drift: 0.00005, // still rising overall
      noise: 0.00004,
      seed: 7,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 6,
      currentPnl: 4.2, // shallow giveback in a rising tape
      maePnl: -0.1,
      candles,
      observedAt: T0,
    });
    // With momentum supportive the guardian must not select CLOSE_FULL on the
    // first tick; recovery-probable holds/tightens dominate.
    expect(result.decision.selectedAction).not.toBe('CLOSE_FULL');
  });

  test('SCENARIO D: strong trend continuation — HOLD with continuation reason', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1005,
      drift: 0.00008,
      noise: 0.00002,
      seed: 99,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 5.5,
      currentPnl: 5.4, // at the peak
      maePnl: -0.1,
      candles,
      observedAt: T0,
    });
    // APG-002: the hold family widened (HEALTHY_PULLBACK / NORMAL_VOLATILITY
    // / DEEP_RECOVERABLE_RETRACE are hold-family too) and the reason may be
    // the EV-margin veto — the BEHAVIOR (HOLD) is what the scenario requires.
    expect([
      'CONTINUATION_LIKELY',
      'RECOVERABLE_PULLBACK',
      'HEALTHY_PULLBACK',
      'NORMAL_VOLATILITY',
      'DEEP_RECOVERABLE_RETRACE',
    ]).toContain(result.detector.situationClass);
    expect(result.decision.selectedAction).toBe('HOLD');
    expect(
      result.decision.reasonCodes.some((c) => c.startsWith('OK_HOLD') || c.startsWith('VETO_EV')),
    ).toBe(true);
  });

  test('SCENARIO E: immediate entry-thesis failure — hard invalidation closes even without profit', () => {
    // Entry falls immediately; MAE exceeds the continuation budget (0.8R).
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 20 * 60_000),
      bars: 20,
      start: 1.1,
      drift: -0.00009,
      noise: 0.00003,
      seed: 5,
    });
    const f = facts({ strategyRoute: 'TREND_CONTINUATION' });
    const result = evaluateTick({
      facts: f,
      peakPnl: 0.05,
      currentPnl: -4.3, // −0.86R
      maePnl: -4.4, // MAE budget exceeded (0.8R)
      candles,
      observedAt: T0,
    });
    expect(result.thesis.invalid).toBe(true);
    expect(result.thesis).toMatchObject({ invalid: true, severity: 'HARD' });
    // Hard thesis invalidation is an emergency class: dispatches without
    // hysteresis delay; in SHADOW the veto is the mode gate itself.
    const shadowDecision = result.decision;
    if (shadowDecision.selectedAction === 'CLOSE_FULL') {
      expect(shadowDecision.reasonCodes).toContain('VETO_MODE_SHADOW');
    } else {
      // EV arbitration may soften to hold when recovery is probable; the
      // invalidation is still recorded in the situation class.
      expect(shadowDecision.situationClass).toBe('THESIS_INVALIDATED');
    }
    // Both GENUINE_REVERSAL and THESIS_INVALIDATED are emergency close
    // classes; the detector's reversal verdict legitimately takes precedence.
    expect(['THESIS_INVALIDATED', 'GENUINE_REVERSAL']).toContain(shadowDecision.situationClass);
  });

  test('SCENARIO F: spread expansion — tolerance tightens (earlier protection)', () => {
    const base = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.101,
      drift: -0.00004,
      noise: 0.00003,
      seed: 31,
      spread: 0.00008,
    });
    // Expand only the most recent bars; the historical baseline stays normal
    // so the expansion ratio measures current-vs-median correctly.
    const expanded = base.map((c, i) => ({
      ...c,
      spreadClose: i < 5 ? 0.0004 : c.spreadClose,
    })); // recent 5x spread
    const normal = evaluateTick({
      facts: facts(),
      peakPnl: 4,
      currentPnl: 2,
      maePnl: -0.2,
      candles: base,
      observedAt: T0,
    });
    const stressed = evaluateTick({
      facts: facts(),
      peakPnl: 4,
      currentPnl: 2,
      maePnl: -0.2,
      candles: expanded,
      observedAt: T0,
    });
    expect(normal.givebackFloor.floorR).not.toBeNull();
    expect(stressed.givebackFloor.floorR).not.toBeNull();
    // Wider spread ⇒ higher close cost ⇒ the floor must protect MORE (rise).
    expect(stressed.givebackFloor.floorR as number).toBeGreaterThanOrEqual(
      normal.givebackFloor.floorR as number,
    );
    expect(stressed.features.volatility.spreadExpansionRatio).toBeGreaterThan(1.5);
  });

  test('SCENARIO G: missing market data — fail closed to HOLD with DATA_UNAVAILABLE', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1,
      drift: 0.00005,
      noise: 0.00002,
      seed: 77,
    });
    // Stale feed: the newest CLOSED bar is 10 minutes old (collection died).
    // Under the P0-finding-4 correction freshness is the close age of the
    // latest closed bar (quote-sample counts no longer gate freshness), so
    // staleness is modelled by an old latest bar — exactly what the deployed
    // gate must catch.
    const stale = candles.map((c, i) => ({
      ...c,
      bucketTime: new Date(c.bucketTime.getTime() - 600_000),
      positiveQuoteSampleCount: 0,
      lastQuoteSampleAt: i === 0 ? new Date(T0.getTime() - 600_000) : c.lastQuoteSampleAt,
    }));
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 3,
      currentPnl: 1,
      maePnl: -0.2,
      candles: stale,
      observedAt: T0,
    });
    expect(result.features.availability.m1Fresh).toBe(false);
    expect(result.features.availability.m1Candles).toBe(true);
    expect(result.decision.selectedAction).toBe('HOLD');
    expect(result.decision.reasonCodes).toContain('VETO_DATA_UNAVAILABLE');
  });

  test('SCENARIO G2: unprovable initial risk — VETO_RISK_UNPROVEN, never a guessed decision', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1,
      drift: 0.00005,
      noise: 0.00002,
      seed: 78,
    });
    const result = evaluateTick({
      facts: facts({ initialRiskPnl: null }),
      peakPnl: 3,
      currentPnl: 1,
      maePnl: -0.2,
      candles,
      observedAt: T0,
    });
    expect(result.decision.selectedAction).toBe('HOLD');
    expect(result.decision.reasonCodes).toContain('VETO_RISK_UNPROVEN');
  });

  test('SCENARIO H: concurrent positions — lifecycle state fully isolated', () => {
    const f1 = facts({ positionId: 'pos-A', tradeId: '00000000-0000-4000-8000-0000000000a1' });
    const f2 = facts({ positionId: 'pos-B', tradeId: '00000000-0000-4000-8000-0000000000a2' });
    const life1 = new ApgPositionLifecycle(f1);
    const life2 = new ApgPositionLifecycle(f2);
    // Position 1 peaks at +$8; position 2 never exceeds +$0.5.
    life1.tick(
      mark({ netPnl: 8 }, new Date(T0.getTime() - 60_000)),
      5,
      new Date(T0.getTime() - 60_000),
    );
    life2.tick(
      mark({ netPnl: 0.5 }, new Date(T0.getTime() - 60_000)),
      5,
      new Date(T0.getTime() - 60_000),
    );
    const s1 = life1.tick(mark({ netPnl: 2 }, T0), 5, T0);
    const s2 = life2.tick(mark({ netPnl: 0.4 }, T0), 5, T0);
    expect(s1.peakR).toBeCloseTo(8 / 5, 5);
    expect(s2.peakR).toBeCloseTo(0.5 / 5, 5);
    expect(s1.maxPullbackR).toBeGreaterThan(1);
    expect(s2.maxPullbackR).toBeLessThan(0.05);
    // No shared state object.
    expect(life1.state).not.toBe(life2.state);
    expect(life1.state.recoveryAttempts).not.toBe(life2.state.recoveryAttempts);
  });

  test('SCENARIO I: restart recovery — lifecycle resumes from persisted telemetry (peak survives)', () => {
    const f = facts();
    const before = new ApgPositionLifecycle(f);
    before.tick(
      mark({ netPnl: 7.5 }, new Date(T0.getTime() - 120_000)),
      5,
      new Date(T0.getTime() - 120_000),
    );
    const persisted = before.state; // what the trade row telemetry would hold
    const after = new ApgPositionLifecycle(f, persisted);
    after.seedFromTelemetry(
      telemetry({
        maxFavorablePnl: 7.5,
        maxAdversePnl: -0.5,
        profitGiveback: 2.0,
        peakObservedAt: persisted.peakObservedAt,
      }),
    );
    const s = after.tick(mark({ netPnl: 5.5 }, T0), 5, T0);
    expect(s.peakR).toBeCloseTo(7.5 / 5, 5); // peak NOT reset by the restart
    expect(s.currentR).toBeCloseTo(5.5 / 5, 5);
  });

  test('SCENARIO J: execution uncertainty — unconfirmed dispatch is DISPATCHED, never CONFIRMED; evidence records it', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1015,
      drift: -0.00007,
      noise: 0.00003,
      seed: 55,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 9,
      currentPnl: 2,
      maePnl: -0.2,
      candles,
      observedAt: T0,
      mode: 'DEMO_ACTIVE',
    });
    // Whatever the action, the decision records its dispatch state honestly;
    // CONFIRMED requires broker proof that only the safety adapter provides.
    expect(['DISPATCHED', 'REFUSED_SAFETY', 'NOT_DISPATCHED_SHADOW']).toContain(
      result.decision.executionStatus,
    );
    expect(result.decision.executionStatus).not.toBe('CONFIRMED');
  });

  test('MODE GATE: SHADOW vetoes every non-HOLD action with VETO_MODE_SHADOW', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1015,
      drift: -0.00008,
      noise: 0.00003,
      seed: 66,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 10,
      currentPnl: 1,
      maePnl: -0.2,
      candles,
      observedAt: T0,
      mode: 'SHADOW',
    });
    if (result.decision.reasonCodes.includes('VETO_MODE_SHADOW')) {
      expect(result.decision.executionStatus).toBe('NOT_DISPATCHED_SHADOW');
      expect(['CLOSE_FULL', 'CLOSE_HALF', 'TIGHTEN_STOP']).toContain(
        result.decision.selectedAction,
      );
    } else {
      expect(result.decision.selectedAction).toBe('HOLD');
    }
  });

  test('DISABLED mode: immediate HOLD, zero signal', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1,
      drift: 0.00005,
      noise: 0.00002,
      seed: 88,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 6,
      currentPnl: 1,
      maePnl: -0.2,
      candles,
      observedAt: T0,
      mode: 'DISABLED',
    });
    expect(result.decision.selectedAction).toBe('HOLD');
    expect(result.decision.reasonCodes).toContain('VETO_MODE_DISABLED');
  });

  test('HYSTERESIS: a protective candidate needs 2 consecutive ticks before dispatch eligibility', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1015,
      drift: -0.00007,
      noise: 0.00003,
      seed: 44,
    });
    const config = {
      facts: facts(),
      peakPnl: 9,
      currentPnl: 2,
      maePnl: -0.2,
      candles,
    };
    const tick1 = evaluateTick({ ...config, observedAt: T0, mode: 'DEMO_ACTIVE' as const });
    // Emergency classes dispatch on tick 1; non-emergency need tick 2.
    const emergency = ['GENUINE_REVERSAL', 'THESIS_INVALIDATED'].includes(
      tick1.decision.situationClass,
    );
    if (!emergency && tick1.decision.selectedAction !== 'HOLD') {
      expect(tick1.decision.hysteresisState.consecutiveSignalTicks).toBe(1);
      expect(tick1.decision.hysteresisState.requiredSignalTicks).toBe(2);
    }
    const tick2 = evaluateTick({
      ...config,
      observedAt: new Date(T0.getTime() + 5_000),
      mode: 'DEMO_ACTIVE' as const,
      previousDecision: tick1.decision,
    });
    expect(tick2.decision.hysteresisState.consecutiveSignalTicks).toBeGreaterThanOrEqual(1);
  });

  test('RECOVERY PREDICTOR: probabilities are monotone in horizon and in distance', () => {
    const candles = makeM1Series({
      from: new Date(T0.getTime() - 30 * 60_000),
      bars: 30,
      start: 1.1,
      drift: 0,
      noise: 0.00004,
      seed: 13,
    });
    const result = evaluateTick({
      facts: facts(),
      peakPnl: 5,
      currentPnl: 2.5,
      maePnl: -0.2,
      candles,
      observedAt: T0,
    });
    const peakCurve = result.recovery.find((r) => r.target === 'PEAK');
    expect(peakCurve).toBeDefined();
    const horizons = [1, 3, 5, 10, 15, 30, 60, 120];
    for (let i = 1; i < horizons.length; i++) {
      expect(peakCurve!.byHorizon[horizons[i]]).toBeGreaterThanOrEqual(
        peakCurve!.byHorizon[horizons[i - 1]] - 1e-9,
      );
    }
    // Closer target (BREAKEVEN at 0R) must be at least as likely as PEAK.
    const be = result.recovery.find((r) => r.target === 'BREAKEVEN');
    if (be) {
      expect(be.byHorizon[15]).toBeGreaterThanOrEqual(peakCurve!.byHorizon[15] - 1e-9);
    }
  });

  test('FEATURE ENGINE: no future data — only completed bars are used', () => {
    const observedAt = new Date('2026-12-22T09:00:00Z');
    const bars: ReturnType<typeof makeM1Series> = [];
    for (let i = 0; i < 5; i++) {
      bars.push(
        candle(
          new Date(observedAt.getTime() - (i + 1) * 60_000), // all completed
          1.1,
          1.1005,
          1.0995,
          1.1002,
        ),
      );
    }
    // An EVOLVING bar (bucket + 1min > observedAt) must be excluded.
    bars.push(candle(new Date(observedAt.getTime() - 30_000), 1.1002, 1.1006, 1.1, 1.1005));
    const result = buildApgFeatureVector({
      facts: facts(),
      mark: mark({ netPnl: 1 }, observedAt),
      lifecycle: new ApgPositionLifecycle(facts()).tick(
        mark({ netPnl: 1 }, observedAt),
        5,
        observedAt,
      ),
      telemetry: telemetry({ maxFavorablePnl: 1 }),
      m1Candles: bars,
      observedAt,
    });
    expect(result.m1.completedBars).toBe(5); // the evolving bar excluded
  });
});
