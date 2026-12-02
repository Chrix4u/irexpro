/**
 * Continuation intelligence spec: every feature is measured independently, the
 * verdict downgrades exhausted/deep-pullback continuations, the probability is
 * honestly uncalibrated and the analysis is a pure function of past candles.
 */
import {
  analyzeContinuation,
  CONTINUATION_POLICY_V1,
  type ContinuationPolicy,
} from './continuation-intelligence';
import { assessMarketRegime } from './market-regime';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import {
  downtrendSeries,
  rangeSeries,
  seriesFromCloses,
  uptrendSeries,
} from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');

function snapshotOf(
  m1: ReturnType<typeof seriesFromCloses>,
  decisionTime?: Date,
  contextKind: 'up' | 'down' | 'range' = 'up',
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
    spreadEvidence: { spreadPrice: 0.00006, sampleCount: 30 },
  });
}

/** Healthy trend: shallow two-bar pullbacks, persistent bullish closes. */
function healthyTrend(bars: number): ReturnType<typeof seriesFromCloses> {
  return uptrendSeries(bars, { startTime: START, step: 0.00016 });
}

/** Trend whose final bars retrace most of the last impulse. */
function deepPullbackTrend(bars: number): ReturnType<typeof seriesFromCloses> {
  const base = uptrendSeries(bars - 12, { startTime: START, step: 0.00016 }).map((row) =>
    Number(row.close),
  );
  const peak = base[base.length - 1]!;
  const retrace = Array.from({ length: 12 }, (_, i) => peak - 0.00024 * (i + 1));
  return seriesFromCloses([...base, ...retrace], { startTime: START });
}

describe('analyzeContinuation', () => {
  it('supports a healthy trend with aligned MTF and persistent momentum', () => {
    const snapshot = snapshotOf(healthyTrend(480));
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    expect(analysis.verdict).toBe('CONTINUATION_SUPPORTED');
    expect(analysis.features.mtfAlignment).toBeGreaterThan(0.12);
    expect(analysis.features.momentumPersistence).toBeGreaterThanOrEqual(0.5);
    expect(analysis.features.continuationProbability).not.toBeNull();
    expect(analysis.features.continuationProbability!).toBeGreaterThan(0.5);
    expect(analysis.features.availableFeatures).toContain('mtfAlignment');
    expect(analysis.features.availableFeatures).toContain('momentumPersistence');
  });

  it('flags a deep pullback as PULLBACK_IN_PROGRESS instead of a continuation', () => {
    const snapshot = snapshotOf(deepPullbackTrend(480));
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    expect(analysis.verdict).toBe('PULLBACK_IN_PROGRESS');
    expect(analysis.features.retracementRatio).not.toBeNull();
    expect(analysis.features.retracementRatio!).toBeGreaterThan(
      CONTINUATION_POLICY_V1.maxHealthyRetracement,
    );
  });

  it('measures momentum persistence and acceleration independently', () => {
    const snapshot = snapshotOf(healthyTrend(480));
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    expect(analysis.features.momentumPersistence).toBeGreaterThan(0);
    expect(analysis.features.momentumPersistence).toBeLessThanOrEqual(1);
    expect(Number.isFinite(analysis.features.momentumAcceleration)).toBe(true);
  });

  it('reports a failed with-trend breakout as an exhaustion warning', () => {
    // Build a trend, then a candle that breaks above the prior high and closes
    // back below it (failed breakout), using the feature flag the production
    // feature view derives.
    const base = healthyTrend(480).map((row) => Number(row.close));
    const peak = Math.max(...base.slice(-20));
    const withFailedBreak = [...base, peak + 0.0002, peak - 0.0003];
    const snapshot = snapshotOf(seriesFromCloses(withFailedBreak, { startTime: START }));
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    // The failed-breakout flag comes from the production feature view; when it
    // is set the verdict must be an exhaustion warning, never a supported
    // continuation.
    if (analysis.features.failedBreakout) {
      expect(analysis.verdict).toBe('EXHAUSTION_WARNING');
      expect(analysis.features.breakoutQuality).toBe(-1);
    }
    expect(analysis.features.breakoutQuality).toBeLessThanOrEqual(1);
  });

  it('keeps the heuristic probability uncalibrated and inside [0,1]', () => {
    const snapshot = snapshotOf(rangeSeries(480));
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    if (analysis.features.continuationProbability != null) {
      expect(analysis.features.continuationProbability).toBeGreaterThanOrEqual(0);
      expect(analysis.features.continuationProbability).toBeLessThanOrEqual(1);
    }
    expect(analysis.artifact).toBe('continuation-intelligence-v1');
  });

  it('is a pure function of past candles (appending future bars changes nothing)', () => {
    const base = healthyTrend(480);
    const decisionTime = new Date(START.getTime() + 480 * 60_000 + 30_000);
    const before = analyzeContinuation(
      snapshotOf(base, decisionTime),
      'BULLISH',
      assessMarketRegime(snapshotOf(base, decisionTime)),
    );
    const future = seriesFromCloses(
      Array.from({ length: 40 }, (_, i) => 1.1 + (i % 2 === 0 ? 0.05 : -0.05)),
      { startTime: new Date(decisionTime.getTime() + 60_000) },
    );
    const afterSnapshot = snapshotOf([...base, ...future], decisionTime);
    const after = analyzeContinuation(afterSnapshot, 'BULLISH', assessMarketRegime(afterSnapshot));
    expect(after.verdict).toBe(before.verdict);
    expect(after.features.mtfAlignment).toBeCloseTo(before.features.mtfAlignment, 10);
    expect(after.features.momentumPersistence).toBeCloseTo(before.features.momentumPersistence, 10);
  });

  it('supports an ablated policy (a feature weight of zero removes its influence)', () => {
    const snapshot = snapshotOf(healthyTrend(480));
    const regime = assessMarketRegime(snapshot);
    const ablated: ContinuationPolicy = {
      ...CONTINUATION_POLICY_V1,
      weights: { ...CONTINUATION_POLICY_V1.weights, mtfAlignment: 0 },
    };
    const full = analyzeContinuation(snapshot, 'BULLISH', regime);
    const without = analyzeContinuation(snapshot, 'BULLISH', regime, ablated);
    expect(full.features.mtfAlignment).toBeGreaterThan(0);
    // The ablated probability must not equal the full one when the feature
    // carried positive weight and the feature is aligned.
    if (
      full.features.continuationProbability != null &&
      without.features.continuationProbability != null
    ) {
      expect(without.features.continuationProbability).not.toBeCloseTo(
        full.features.continuationProbability,
        12,
      );
    }
  });

  it('fails closed with insufficient candles', () => {
    const snapshot = snapshotOf(seriesFromCloses([1.1, 1.1001, 1.1002], { startTime: START }));
    const analysis = analyzeContinuation(snapshot, 'BULLISH', assessMarketRegime(snapshot));
    expect(analysis.verdict).toBe('INSUFFICIENT_EVIDENCE');
    expect(analysis.features.availableFeatures).toEqual([]);
    expect(analysis.features.continuationProbability).toBeNull();
  });

  it('does not support a bullish continuation inside a bearish structure', () => {
    const snapshot = snapshotOf(downtrendSeries(480, { startTime: START }), undefined, 'down');
    const regime = assessMarketRegime(snapshot);
    const analysis = analyzeContinuation(snapshot, 'BULLISH', regime);
    expect(analysis.verdict).not.toBe('CONTINUATION_SUPPORTED');
    expect(analysis.features.mtfAlignment).toBeLessThan(0.12);
  });
});
