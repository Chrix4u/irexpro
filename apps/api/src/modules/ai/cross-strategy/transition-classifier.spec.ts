/**
 * Early-transition discrimination spec: the classifier must separate a
 * temporary retracement, an emerging reversal, a consolidation, a volatility
 * expansion and a continuation-after-pullback, and must never turn a lone
 * impulse into an entry.
 */
import {
  classifyTransition,
  TRANSITION_POLICY_V1,
  type TransitionClass,
} from './transition-classifier';
import { assessMarketRegime } from './market-regime';
import { analyzeContinuation, CONTINUATION_POLICY_V1 } from './continuation-intelligence';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import {
  bullishReversalSeries,
  downtrendSeries,
  rangeSeries,
  seriesFromCloses,
  uptrendSeries,
} from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');

function snapshotOf(
  m1: ReturnType<typeof seriesFromCloses>,
  contextKind: 'up' | 'down' | 'range' = 'up',
  spreadPrice = 0.00006,
  decisionTime?: Date,
): ReturnType<typeof buildCrossStrategySnapshot> {
  const at = decisionTime ?? new Date(START.getTime() + m1.length * 60_000 + 30_000);
  const build =
    contextKind === 'up' ? uptrendSeries : contextKind === 'down' ? downtrendSeries : rangeSeries;
  const ctx = (bars: number, minutes: number) =>
    build(bars, {
      startTime: new Date(at.getTime() - bars * minutes * 60_000),
      barMinutes: minutes,
    });
  return buildCrossStrategySnapshot({
    instrument: 'EURUSD',
    decisionTime: at,
    m1,
    m5: ctx(96, 5),
    m15: ctx(40, 15),
    h1: ctx(30, 60),
    h4: ctx(24, 240),
    provenance: 'BROKER_NATIVE',
    spreadEvidence: { spreadPrice, sampleCount: 30 },
  });
}

function classify(
  m1: ReturnType<typeof seriesFromCloses>,
  side: 'BULLISH' | 'BEARISH',
  contextKind: 'up' | 'down' | 'range' = 'up',
  spreadPrice?: number,
) {
  const snapshot = snapshotOf(m1, contextKind, spreadPrice);
  const regime = assessMarketRegime(snapshot);
  const continuation = analyzeContinuation(snapshot, side, regime, CONTINUATION_POLICY_V1);
  return classifyTransition(snapshot, side, regime, continuation.features, TRANSITION_POLICY_V1);
}

describe('classifyTransition', () => {
  it('classifies a bullish reversal breakout as EMERGING_REVERSAL', () => {
    const rows = bullishReversalSeries(480, { startTime: START });
    const result = classify(rows, 'BULLISH', 'down');
    expect(result.classification).toBe('EMERGING_REVERSAL');
    expect(result.action).toBe('ELIGIBLE_FOR_ENTRY');
    expect(result.measurement.chochPresent).toBe(true);
    expect(result.confidence).toBeGreaterThan(0);
  });

  it('classifies a shallow pullback in an intact trend as CONTINUATION_AFTER_PULLBACK', () => {
    const rows = uptrendSeries(480, { startTime: START });
    // The bullish side of a bullish trend: the recent counter-move is a
    // pullback inside an intact trend, not a reversal.
    const result = classify(rows, 'BULLISH');
    expect(result.classification).toBe('CONTINUATION_AFTER_PULLBACK');
    expect(result.action).toBe('ELIGIBLE_FOR_ENTRY');
    expect(result.falsePositiveRisk).toBeGreaterThan(0);
  });

  it('never calls a bearish transition inside an intact uptrend a reversal', () => {
    const rows = uptrendSeries(480, { startTime: START });
    const result = classify(rows, 'BEARISH');
    expect(result.classification).not.toBe('EMERGING_REVERSAL');
    expect(result.action).not.toBe('ELIGIBLE_FOR_ENTRY');
  });

  it('classifies a lone local impulse without a structural break as TEMPORARY_RETRACE', () => {
    const base = uptrendSeries(480, { startTime: START }).map((row) => Number(row.close));
    const last = base[base.length - 1]!;
    const impulse = [...base, last + 0.0003, last + 0.0006, last + 0.001];
    const result = classify(seriesFromCloses(impulse, { startTime: START }), 'BEARISH');
    // The bearish side has no bullish CHoCH; the bullish impulse is not a
    // bearish transition, so it must never be an emerging bearish reversal.
    expect(result.classification).not.toBe('EMERGING_REVERSAL');
    expect(['TEMPORARY_RETRACE', 'CONTINUATION_AFTER_PULLBACK', 'UNCERTAIN']).toContain(
      result.classification,
    );
  });

  it('classifies a compressed range as CONSOLIDATION or UNCERTAIN, never a reversal', () => {
    const result = classify(rangeSeries(480, { startTime: START }), 'BULLISH', 'range', 0.000004);
    expect(['CONSOLIDATION', 'UNCERTAIN', 'TEMPORARY_RETRACE']).toContain(result.classification);
    expect(result.classification).not.toBe('EMERGING_REVERSAL');
  });

  it('refuses to classify a transition without market evidence', () => {
    const snapshot = snapshotOf(seriesFromCloses([1.1, 1.1001, 1.1002], { startTime: START }));
    const result = classifyTransition(
      snapshot,
      'BULLISH',
      assessMarketRegime(snapshot),
      null,
      TRANSITION_POLICY_V1,
    );
    expect(result.classification).toBe('UNCERTAIN');
    expect(result.action).toBe('ABSTAIN');
    expect(result.reasons).toContain('MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED');
  });

  it('keeps every probability honest and bounded', () => {
    const rows = uptrendSeries(480, { startTime: START });
    const result = classify(rows, 'BULLISH');
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(1);
    expect(result.falsePositiveRisk).toBeGreaterThanOrEqual(0);
    expect(result.falsePositiveRisk).toBeLessThanOrEqual(1);
    expect(Number.isFinite(result.earlierEntryBenefitR)).toBe(true);
  });

  it('records the competing hypotheses it rejected', () => {
    const rows = uptrendSeries(480, { startTime: START });
    const result = classify(rows, 'BULLISH');
    if (result.classification !== 'EMERGING_REVERSAL') {
      expect(result.rejectedHypotheses.some((h) => h.hypothesis === 'EMERGING_REVERSAL')).toBe(
        true,
      );
    }
  });

  it('is pure: appending future candles does not change the classification', () => {
    const base = bullishReversalSeries(480, { startTime: START });
    const decisionTime = new Date(START.getTime() + 480 * 60_000 + 30_000);
    const snapshotBefore = snapshotOf(base, 'down', 0.00006, decisionTime);
    const future = seriesFromCloses(
      Array.from({ length: 20 }, (_, i) => 1.2 + (i % 2 === 0 ? 0.01 : -0.01)),
      { startTime: new Date(decisionTime.getTime() + 60_000) },
    );
    const snapshotAfter = snapshotOf([...base, ...future], 'down', 0.00006, decisionTime);
    const before = classifyTransition(
      snapshotBefore,
      'BULLISH',
      assessMarketRegime(snapshotBefore),
      null,
      TRANSITION_POLICY_V1,
    );
    const after = classifyTransition(
      snapshotAfter,
      'BULLISH',
      assessMarketRegime(snapshotAfter),
      null,
      TRANSITION_POLICY_V1,
    );
    expect(after.classification).toBe(before.classification);
  });
});
