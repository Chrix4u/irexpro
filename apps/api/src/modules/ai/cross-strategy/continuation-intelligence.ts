/**
 * Trend-continuation intelligence (2026-12-02 V2 challenger directive,
 * section 4).
 *
 * Distinguishes genuine directional continuation from exhaustion and temporary
 * corrections using INDEPENDENTLY COMPUTED features, each exposed separately so
 * an ablation experiment can measure its incremental predictive value:
 *
 *   mtfAlignment          weighted multi-timeframe directional agreement
 *   pullbackDepthAtr      retracement depth of the ongoing pullback in ATR
 *   pullbackDurationBars  age of the pullback in completed bars
 *   retracementRatio      pullback depth divided by the preceding impulse
 *   momentumPersistence   fraction of recent bars closing with the trend
 *   momentumAcceleration  recent momentum minus slower momentum, ATR-normalised
 *   breakoutQuality       follow-through quality of the latest breakout
 *   failedBreakout        the latest with-trend breakout already failed
 *   volatilityRegimeScore volatility percentile of the current regime
 *   continuationProbability  heuristic continuation probability (UNCALIBRATED
 *                            until a walk-forward calibration is fitted)
 *
 * Every feature is computed only from candles that closed at or before the
 * decision time. Nothing here can submit, size or modify an order.
 */

import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import type { StructureCandleInput } from './market-structure';
import type { RegimeAssessment } from './market-regime';

export const CONTINUATION_INTELLIGENCE_ARTIFACT = 'continuation-intelligence-v1';

export type ContinuationSide = 'BULLISH' | 'BEARISH';

export interface ContinuationFeatures {
  /** Weighted multi-timeframe agreement in [-1, 1] for this side. */
  mtfAlignment: number;
  /** Ongoing pullback depth in ATR units (0 when no pullback is present). */
  pullbackDepthAtr: number;
  /** Age of the pullback extreme in completed M1 bars. */
  pullbackDurationBars: number;
  /** Pullback depth divided by the preceding impulse leg, in [0, 1]. */
  retracementRatio: number | null;
  /** Fraction of the last 10 completed bars closing with the trend, [0, 1]. */
  momentumPersistence: number;
  /** Recent (3-bar) minus slower (10-bar) momentum, ATR-normalised. */
  momentumAcceleration: number;
  /** Breakout follow-through in [-1, 1] (negative = failed breakout). */
  breakoutQuality: number;
  failedBreakout: boolean;
  /** Volatility percentile of the current regime in [0, 1]. */
  volatilityRegimeScore: number;
  /** Heuristic continuation probability in [0, 1]; UNCALIBRATED. */
  continuationProbability: number | null;
  /** Names of the features that were computable with real evidence. */
  availableFeatures: string[];
}

export interface ContinuationAnalysis {
  artifact: typeof CONTINUATION_INTELLIGENCE_ARTIFACT;
  side: ContinuationSide;
  features: ContinuationFeatures;
  /** Directional verdict from the feature bundle alone (not an order). */
  verdict:
    | 'CONTINUATION_SUPPORTED'
    | 'EXHAUSTION_WARNING'
    | 'PULLBACK_IN_PROGRESS'
    | 'INSUFFICIENT_EVIDENCE';
  reasons: string[];
}

export interface ContinuationPolicy {
  persistenceBars: number;
  accelerationFastBars: number;
  accelerationSlowBars: number;
  maxHealthyRetracement: number;
  maxHealthyPullbackAtr: number;
  /** Weight of each feature inside the heuristic probability (ablatable). */
  weights: {
    mtfAlignment: number;
    momentumPersistence: number;
    momentumAcceleration: number;
    breakoutQuality: number;
    pullbackHealth: number;
    volatilityRegime: number;
  };
}

export const CONTINUATION_POLICY_V1: Readonly<ContinuationPolicy> = Object.freeze({
  persistenceBars: 10,
  accelerationFastBars: 3,
  accelerationSlowBars: 10,
  maxHealthyRetracement: 0.62,
  maxHealthyPullbackAtr: 1.8,
  weights: Object.freeze({
    mtfAlignment: 0.24,
    momentumPersistence: 0.22,
    momentumAcceleration: 0.16,
    breakoutQuality: 0.14,
    pullbackHealth: 0.16,
    volatilityRegime: 0.08,
  }),
});

interface NumericCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  openMs: number;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function clampSigned(value: number): number {
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

function numericCandles(
  rows: readonly StructureCandleInput[],
  decisionMs: number,
): NumericCandle[] {
  const out: NumericCandle[] = [];
  for (const row of rows) {
    const openMs = new Date(row.timestamp).getTime();
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    if (
      !Number.isFinite(openMs) ||
      openMs > decisionMs ||
      ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) ||
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      high < low
    ) {
      continue;
    }
    out.push({ open, high, low, close, openMs });
  }
  return out;
}

function simpleAtr(candles: readonly NumericCandle[], period: number): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let i = 1; i <= period; i += 1) {
    const candle = candles[i]!;
    const previous = candles[i - 1]!;
    sum += Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previous.close),
      Math.abs(candle.low - previous.close),
    );
  }
  let value = sum / period;
  for (let i = period + 1; i < candles.length; i += 1) {
    const candle = candles[i]!;
    const previous = candles[i - 1]!;
    const tr = Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previous.close),
      Math.abs(candle.low - previous.close),
    );
    value = (value * (period - 1) + tr) / period;
  }
  return value > 0 ? value : null;
}

function weightedMtfAlignment(snapshot: CrossStrategySnapshot, side: ContinuationSide): number {
  const sign = side === 'BULLISH' ? 1 : -1;
  const alignment = snapshot.features?.alignment;
  if (!alignment) return 0;
  // Higher timeframes carry more weight: H4 > H1 > M15 > M5.
  const weights: Array<[keyof typeof alignment, number]> = [
    ['h4', 0.4],
    ['h1', 0.3],
    ['m15', 0.18],
    ['m5', 0.12],
  ];
  let weighted = 0;
  let total = 0;
  for (const [key, weight] of weights) {
    const value = alignment[key];
    if (Number.isFinite(value)) {
      weighted += weight * value * sign;
      total += weight;
    }
  }
  return total > 0 ? clampSigned(weighted / total) : 0;
}

interface PullbackMeasurement {
  depthAtr: number;
  durationBars: number;
  retracementRatio: number | null;
}

/**
 * Measure the ongoing pullback against the most recent with-trend impulse leg
 * using the snapshot's own (non-repainting) swing points.
 */
function measurePullback(
  snapshot: CrossStrategySnapshot,
  side: ContinuationSide,
  atr: number | null,
): PullbackMeasurement {
  const empty: PullbackMeasurement = { depthAtr: 0, durationBars: 0, retracementRatio: null };
  if (!atr || !(atr > 0)) return empty;
  const structure = snapshot.windows.find((w) => w.available && w.analysis)?.analysis ?? null;
  if (!structure || structure.swings.length < 2) return empty;

  const price = snapshot.features?.price;
  if (price == null || !Number.isFinite(price)) return empty;
  const closes = numericCandles(snapshot.m1.candles, snapshot.decisionTime.getTime());
  const lastIndex = closes.length - 1;
  if (lastIndex < 1) return empty;

  const sign = side === 'BULLISH' ? 1 : -1;
  const kind = side === 'BULLISH' ? 'HIGH' : 'LOW';
  const opposite = side === 'BULLISH' ? 'LOW' : 'HIGH';
  // Most recent with-trend extreme, then the opposing extreme before it.
  const withTrend = [...structure.swings].reverse().find((s) => s.kind === kind);
  if (!withTrend) return empty;
  const before = [...structure.swings]
    .filter((s) => s.kind === opposite && s.index < withTrend.index)
    .pop();
  if (!before) return empty;

  const impulse = Math.abs(withTrend.price - before.price);
  if (!(impulse > 0)) return empty;
  const retraced = Math.abs(withTrend.price - price);
  const depthAtr = retraced / atr;
  const durationBars = Math.max(0, lastIndex - withTrend.index);
  return {
    depthAtr,
    durationBars,
    retracementRatio: clamp01(retraced / impulse),
  };
  void sign;
}

function measureMomentum(
  candles: readonly NumericCandle[],
  side: ContinuationSide,
  atr: number | null,
  policy: ContinuationPolicy,
): { persistence: number; acceleration: number } {
  const sign = side === 'BULLISH' ? 1 : -1;
  const n = candles.length;
  if (n < 2) return { persistence: 0, acceleration: 0 };

  let aligned = 0;
  const persistenceWindow = Math.min(policy.persistenceBars, n - 1);
  for (let i = n - persistenceWindow; i < n; i += 1) {
    const change = candles[i]!.close - candles[i - 1]!.close;
    if (change * sign > 0) aligned += 1;
  }
  const persistence = persistenceWindow > 0 ? aligned / persistenceWindow : 0;

  const fast = Math.min(policy.accelerationFastBars, n - 1);
  const slow = Math.min(policy.accelerationSlowBars, n - 1);
  const fastMove = candles[n - 1]!.close - candles[n - 1 - fast]!.close;
  const slowMove = candles[n - 1]!.close - candles[n - 1 - slow]!.close;
  const acceleration =
    atr && atr > 0
      ? clampSigned(
          ((fastMove / Math.max(fast, 1)) * sign - (slowMove / Math.max(slow, 1)) * sign) / atr,
        )
      : 0;

  return { persistence, acceleration };
}

function measureBreakout(
  snapshot: CrossStrategySnapshot,
  side: ContinuationSide,
): { quality: number; failed: boolean } {
  const features = snapshot.features;
  if (!features) return { quality: 0, failed: false };
  const failed = side === 'BULLISH' ? features.failedBreakoutUp : features.failedBreakoutDown;
  const breakoutAtr = side === 'BULLISH' ? features.breakoutUpAtr : features.breakoutDownAtr;
  if (failed) return { quality: -1, failed: true };
  // Positive follow-through scaled by how far beyond the breakout level the
  // market is trading, capped at +1.
  const quality = clamp01(breakoutAtr / 0.5);
  return { quality, failed: false };
}

/** Heuristic continuation probability. UNCALIBRATED by construction. */
function heuristicContinuationProbability(
  features: Omit<ContinuationFeatures, 'continuationProbability' | 'availableFeatures'>,
  policy: ContinuationPolicy,
): number | null {
  const w = policy.weights;
  const pullbackHealth =
    features.retracementRatio == null
      ? 0.5
      : clamp01(1 - features.retracementRatio / policy.maxHealthyRetracement);
  let score = 0;
  let weight = 0;
  const add = (value: number, featureWeight: number): void => {
    if (!Number.isFinite(value)) return;
    score += value * featureWeight;
    weight += featureWeight;
  };
  add((features.mtfAlignment + 1) / 2, w.mtfAlignment);
  add(features.momentumPersistence, w.momentumPersistence);
  add((clampSigned(features.momentumAcceleration) + 1) / 2, w.momentumAcceleration);
  add((features.breakoutQuality + 1) / 2, w.breakoutQuality);
  add(pullbackHealth, w.pullbackHealth);
  add(features.volatilityRegimeScore, w.volatilityRegime);
  if (weight <= 0) return null;
  return clamp01(score / weight);
}

/**
 * Analyze continuation evidence for one side of one immutable snapshot.
 * Pure, deterministic and ablation-ready.
 */
export function analyzeContinuation(
  snapshot: CrossStrategySnapshot,
  side: ContinuationSide,
  regime: RegimeAssessment,
  policy: ContinuationPolicy = CONTINUATION_POLICY_V1,
): ContinuationAnalysis {
  const decisionMs = snapshot.decisionTime.getTime();
  const candles = numericCandles(snapshot.m1.candles, decisionMs);
  const available: string[] = [];
  const reasons: string[] = [];

  if (candles.length < 30) {
    return {
      artifact: CONTINUATION_INTELLIGENCE_ARTIFACT,
      side,
      features: {
        mtfAlignment: 0,
        pullbackDepthAtr: 0,
        pullbackDurationBars: 0,
        retracementRatio: null,
        momentumPersistence: 0,
        momentumAcceleration: 0,
        breakoutQuality: 0,
        failedBreakout: false,
        volatilityRegimeScore: 0,
        continuationProbability: null,
        availableFeatures: [],
      },
      verdict: 'INSUFFICIENT_EVIDENCE',
      reasons: ['INSUFFICIENT_COMPLETED_CANDLES'],
    };
  }

  const atr = simpleAtr(candles, 14);
  const mtfAlignment = weightedMtfAlignment(snapshot, side);
  if (snapshot.features?.alignment) available.push('mtfAlignment');

  const pullback = measurePullback(snapshot, side, atr);
  if (pullback.retracementRatio != null) available.push('pullbackDepthAtr', 'retracementRatio');

  const momentum = measureMomentum(candles, side, atr, policy);
  available.push('momentumPersistence', 'momentumAcceleration');

  const breakout = measureBreakout(snapshot, side);
  if (snapshot.features) available.push('breakoutQuality');

  const volatilityRegimeScore = clamp01(regime.volatilityPercentile ?? 0.5);
  if (regime.volatilityPercentile != null) available.push('volatilityRegimeScore');

  const partial = {
    mtfAlignment,
    pullbackDepthAtr: pullback.depthAtr,
    pullbackDurationBars: pullback.durationBars,
    retracementRatio: pullback.retracementRatio,
    momentumPersistence: momentum.persistence,
    momentumAcceleration: momentum.acceleration,
    breakoutQuality: breakout.quality,
    failedBreakout: breakout.failed,
    volatilityRegimeScore,
  };
  const continuationProbability = heuristicContinuationProbability(partial, policy);

  const features: ContinuationFeatures = {
    ...partial,
    continuationProbability,
    availableFeatures: available,
  };

  let verdict: ContinuationAnalysis['verdict'];
  if (mtfAlignment < -0.12) {
    verdict = 'INSUFFICIENT_EVIDENCE';
    reasons.push(`MTF alignment ${mtfAlignment.toFixed(2)} opposes the ${side} continuation`);
  } else if (breakout.failed) {
    verdict = 'EXHAUSTION_WARNING';
    reasons.push('Latest with-trend breakout failed (close back inside the range)');
  } else if (
    pullback.retracementRatio != null &&
    pullback.retracementRatio > policy.maxHealthyRetracement
  ) {
    verdict = 'PULLBACK_IN_PROGRESS';
    reasons.push(
      `Retracement ${pullback.retracementRatio.toFixed(2)} exceeds the healthy ${policy.maxHealthyRetracement}`,
    );
  } else if (pullback.depthAtr > policy.maxHealthyPullbackAtr && momentum.persistence < 0.5) {
    verdict = 'PULLBACK_IN_PROGRESS';
    reasons.push(
      `Pullback depth ${pullback.depthAtr.toFixed(2)} ATR with persistence ${momentum.persistence.toFixed(2)}`,
    );
  } else if (momentum.persistence < 0.35 && momentum.acceleration < 0) {
    verdict = 'EXHAUSTION_WARNING';
    reasons.push(
      `Momentum persistence ${momentum.persistence.toFixed(2)} and acceleration ${momentum.acceleration.toFixed(2)} faded`,
    );
  } else if (mtfAlignment >= 0.12 && momentum.persistence >= 0.5) {
    verdict = 'CONTINUATION_SUPPORTED';
    reasons.push(
      `MTF ${mtfAlignment.toFixed(2)}, persistence ${momentum.persistence.toFixed(2)}, retracement ${(pullback.retracementRatio ?? 0).toFixed(2)}`,
    );
  } else {
    verdict = 'INSUFFICIENT_EVIDENCE';
    reasons.push('No decisive continuation evidence bundle');
  }

  return { artifact: CONTINUATION_INTELLIGENCE_ARTIFACT, side, features, verdict, reasons };
}
