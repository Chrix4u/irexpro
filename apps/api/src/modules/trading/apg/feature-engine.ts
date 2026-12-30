/**
 * IREX-APG-001 — Real-Time Feature Engine (Phase 6).
 *
 * Computes the decision-time feature vector from:
 *  - completed M1 candles ONLY (bucket_time + 1 minute <= observedAt — the
 *    deployed causal rule; evolving bars are never used),
 *  - higher timeframes composed from the same M1 stream (no second source),
 *  - the verified broker mark and the deployed 5s path telemetry.
 *
 * Every quantity carries availability; unavailable inputs are null — never 0,
 * never interpolated. Direction corrections align everything with the trade
 * direction so BUY/SELL are symmetric.
 */
import {
  ApgBrokerMark,
  ApgFeatureVector,
  ApgM1Candle,
  ApgPathTelemetry,
  ApgPositionFacts,
} from './apg-contracts';
import type { ApgLifecycleSnapshot } from './position-lifecycle';

const M1 = 60_000;

export interface ApgFeatureInput {
  facts: ApgPositionFacts;
  mark: ApgBrokerMark;
  lifecycle: ApgLifecycleSnapshot;
  telemetry: ApgPathTelemetry;
  /** Most recent first (index 0 = latest completed bar). >= 260 bars preferred. */
  m1Candles: ApgM1Candle[];
  observedAt: Date;
}

/** A composed higher-timeframe bar built only from COMPLETED M1 bars. */
interface ComposedBar {
  open: number;
  high: number;
  low: number;
  close: number;
  bars: number;
}

export function isCompletedM1(candle: ApgM1Candle, observedAt: Date): boolean {
  const bucket = candle.bucketTime instanceof Date ? candle.bucketTime.getTime() : NaN;
  return (
    Number.isFinite(bucket) &&
    bucket + M1 <= observedAt.getTime() &&
    candle.sampleCount > 0 &&
    candle.source === 'ctrader-broker-native'
  );
}

/**
 * Freshness of the LATEST closed bar only (architect review of PR #1105,
 * P0 finding 4 / APG candle-freshness defect). Production evidence:
 * 3,150 of 6,018 observations were vetoed because BOTH completed bars were
 * filtered against a 90-second close age and two fresh bars were required —
 * which necessarily rejects the previous contiguous bar in the latter half
 * of every minute (its close is 90–120s old at second :30–:59). The freshness
 * budget now applies to the latest closed bar alone; the predecessor is
 * validated for continuity and validity instead (see m1EvidenceIsFresh).
 */
export function latestClosedM1IsFresh(candle: ApgM1Candle, observedAt: Date): boolean {
  const bucket = candle.bucketTime.getTime();
  const age = observedAt.getTime() - (bucket + M1);
  return age >= 0 && age <= 90_000;
}

/**
 * Continuity + validity of the predecessor: the bar immediately before the
 * latest closed bar must exist, be the exactly contiguous bucket, and pass
 * the same completed-bar validity check. No age bound — a 91–120s-old
 * predecessor is the normal state in the second half of a minute.
 */
export function m1PredecessorIsValid(
  latest: ApgM1Candle,
  predecessor: ApgM1Candle | undefined,
  observedAt: Date,
): boolean {
  if (!predecessor || !isCompletedM1(predecessor, observedAt)) return false;
  return predecessor.bucketTime.getTime() === latest.bucketTime.getTime() - M1;
}

/**
 * Composite M1 evidence gate: latest closed bar fresh + predecessor
 * contiguous and valid. Accepts the raw candle list (any ordering of
 * completed/incomplete bars) and selects the completed bars itself, so the
 * forming minute at the head of a newest-first stream can never fail the
 * gate. The independent broker-mark freshness gate in buildApgFeatureVector
 * (≤ 10s) is unchanged and remains the separate execution-safety control.
 */
export function m1EvidenceIsFresh(m1Candles: ApgM1Candle[], observedAt: Date): boolean {
  const completed = m1Candles.filter((c) => isCompletedM1(c, observedAt));
  const latest = completed[0];
  if (!latest) return false;
  if (!latestClosedM1IsFresh(latest, observedAt)) return false;
  return m1PredecessorIsValid(latest, completed[1], observedAt);
}

/**
 * Backward-compatible export preserved for existing call sites: freshness of
 * a single completed bar's close (the 90s cap). The composite decision gate
 * is m1EvidenceIsFresh.
 */
export function isFreshM1Evidence(candle: ApgM1Candle, observedAt: Date): boolean {
  if (!isCompletedM1(candle, observedAt)) return false;
  return latestClosedM1IsFresh(candle, observedAt);
}

function directionSign(direction: 'BUY' | 'SELL'): number {
  return direction === 'BUY' ? 1 : -1;
}

/** Compose as-of higher-TF bars from completed M1 bars only (closed-boundary). */
export function composeHigherTimeframe(
  candles: ApgM1Candle[],
  observedAt: Date,
  timeframeMinutes: number,
): ComposedBar[] {
  const tfMs = timeframeMinutes * M1;
  const buckets = new Map<number, { o: number; h: number; l: number; c: number; n: number }>();
  for (const candle of candles) {
    if (!isCompletedM1(candle, observedAt)) continue;
    const bucketStart = Math.floor(candle.bucketTime.getTime() / tfMs) * tfMs;
    // Only include a TF bucket when it is fully complete as-of observedAt.
    if (bucketStart + tfMs > observedAt.getTime()) continue;
    const existing = buckets.get(bucketStart);
    if (existing) {
      existing.h = Math.max(existing.h, candle.high);
      existing.l = Math.min(existing.l, candle.low);
      existing.c = candle.close;
      existing.n += 1;
    } else {
      buckets.set(bucketStart, {
        o: candle.open,
        h: candle.high,
        l: candle.low,
        c: candle.close,
        n: 1,
      });
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, v]) => ({ open: v.o, high: v.h, low: v.l, close: v.c, bars: v.n }));
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let acc = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

/** EMA slope over the last `slopeBars` composed bars, normalized by bar range. */
function emaSlope(bars: ComposedBar[], period: number, slopeBars: number): number | null {
  if (bars.length < period + slopeBars) return null;
  const closes = bars.map((b) => b.close).reverse(); // oldest first
  const emas: number[] = [];
  for (let end = closes.length; emas.length < slopeBars + 1; end--) {
    const window = closes.slice(0, end);
    const value = ema(window, period);
    if (value === null) return null;
    emas.unshift(value);
    if (emas.length > slopeBars + 1) break;
  }
  const slope = emas[emas.length - 1] - emas[emas.length - 1 - slopeBars];
  const avgRange =
    bars.slice(0, slopeBars + 1).reduce((a, b) => a + (b.high - b.low), 0) / (slopeBars + 1);
  if (avgRange <= 0) return null;
  return slope / avgRange;
}

function atrR(
  candles: ApgM1Candle[],
  period: number,
  riskPriceDistance: number | null,
): number | null {
  if (candles.length < period || riskPriceDistance === null || riskPriceDistance <= 0) return null;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += candles[i].high - candles[i].low;
  return sum / period / riskPriceDistance;
}

function realizedVolR(
  candles: ApgM1Candle[],
  period: number,
  sign: number,
  riskPriceDistance: number | null,
): number | null {
  if (candles.length < period + 1 || riskPriceDistance === null || riskPriceDistance <= 0) {
    return null;
  }
  const closes = candles
    .slice(0, period + 1)
    .map((c) => c.close)
    .reverse();
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) returns.push(sign * (closes[i] - closes[i - 1]));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance) / riskPriceDistance;
}

/** Direction-corrected body pressure of one bar: close-vs-open / range. */
function bodyPressure(candle: ApgM1Candle, sign: number): number | null {
  const range = candle.high - candle.low;
  if (range <= 0) return null;
  return (sign * (candle.close - candle.open)) / range;
}

/** Detect same-side structure break on the composed bars (HH/HL for BUY). */
function structureBreak(bars: ComposedBar[], sign: number, lookback: number): boolean | null {
  if (bars.length < lookback + 2) return null;
  return barBreaksStructure(bars, sign, lookback);
}

/** Structure-break test for the newest bar of a window (v2 helper: also used
 * to measure break age — how many completed M5 bars ago the break happened). */
function barBreaksStructure(bars: ComposedBar[], sign: number, lookback: number): boolean | null {
  if (bars.length < lookback + 2) return null;
  const window = bars.slice(0, lookback + 2); // newest first
  const pivot = (bar: ComposedBar) => (sign > 0 ? bar.low : bar.high);
  const peak = (bar: ComposedBar) => (sign > 0 ? bar.high : bar.low);
  let lastPivot = pivot(window[1]);
  let lastPeak = peak(window[1]);
  for (let i = 2; i < window.length; i++) {
    lastPivot =
      sign > 0 ? Math.max(lastPivot, pivot(window[i])) : Math.min(lastPivot, pivot(window[i]));
    lastPeak = sign > 0 ? Math.max(lastPeak, peak(window[i])) : Math.min(lastPeak, peak(window[i]));
  }
  const latest = window[0];
  // Structure break: latest bar closed beyond the prior same-side pivot AND
  // beyond the prior extreme against the trade direction.
  if (sign > 0) return latest.close < lastPivot && latest.close < lastPeak;
  return latest.close > lastPivot && latest.close > lastPeak;
}

/** v2: completed M5 bars since the most recent structure break (null when the
 *  window is too short or no break is present in it). Fresh breaks (age 0–1)
 *  are unconfirmed; aged breaks that persisted are stronger evidence. */
function breakAgeBars(
  bars: ComposedBar[],
  sign: number,
  lookback: number,
  maxScan: number,
): number | null {
  if (bars.length < lookback + 2) return null;
  for (let offset = 0; offset < Math.min(maxScan, bars.length - lookback - 2); offset++) {
    const broke = barBreaksStructure(bars.slice(offset), sign, lookback);
    if (broke === null) return null;
    if (broke) return offset;
  }
  return null;
}

function sessionPhase(utcHour: number): string {
  if (utcHour >= 0 && utcHour < 7) return 'ASIA';
  if (utcHour >= 7 && utcHour < 12) return 'LONDON';
  if (utcHour >= 12 && utcHour < 16) return 'LONDON_NY_OVERLAP';
  if (utcHour >= 16 && utcHour < 21) return 'NEW_YORK';
  return 'OFF_HOURS';
}

const RISK_DISTANCE_FALLBACK = (facts: ApgPositionFacts): number | null => {
  const distance = Math.abs(facts.entryPrice - facts.originalStopLoss);
  return distance > 0 ? distance : null;
};

export function buildApgFeatureVector(input: ApgFeatureInput): ApgFeatureVector {
  const { facts, mark, lifecycle, telemetry, m1Candles, observedAt } = input;
  const sign = directionSign(facts.direction);
  const risk =
    facts.initialRiskPnl !== null && facts.initialRiskPnl > 0 ? facts.initialRiskPnl : null;
  const riskPriceDistance = RISK_DISTANCE_FALLBACK(facts);

  const completed = m1Candles.filter((c) => isCompletedM1(c, observedAt));
  // P0 finding 4 correction: freshness applies to the LATEST closed bar;
  // the predecessor is validated for contiguity/validity, not age. This
  // removes the systematic latter-half-of-minute veto (3,150/6,018 rejected
  // observations) while still failing closed when the feed is stale, gapped
  // or provisional-only.
  const fresh = completed.filter((c) => isFreshM1Evidence(c, observedAt));
  const m1Available = completed.length >= 3;
  const m1Fresh = m1EvidenceIsFresh(completed, observedAt);

  const brokerMarkFresh =
    !mark.markIsStale &&
    mark.markObservedAt !== null &&
    observedAt.getTime() - mark.markObservedAt.getTime() <= 10_000;

  const spreads = completed
    .slice(0, 60)
    .map((c) => c.spreadClose ?? null)
    .filter((s): s is number => s !== null && s > 0);
  const currentSpread = fresh[0]?.spreadClose ?? null;
  const spreadObserved = spreads.length >= 10 && currentSpread !== null && currentSpread > 0;
  const medianSpread =
    spreads.length > 0 ? [...spreads].sort((a, b) => a - b)[Math.floor(spreads.length / 2)] : null;
  const spreadExpansionRatio =
    spreadObserved && medianSpread !== null && medianSpread > 0
      ? currentSpread! / medianSpread
      : null;

  // M1 momentum (latest completed bar evidence).
  const latest = completed[0] ?? null;
  const prior = completed.slice(1, 4);
  const bodyPressureLatest = latest ? bodyPressure(latest, sign) : null;
  const momentum3 =
    prior.length === 3 && latest
      ? (sign * (latest.close - prior[prior.length - 1].close)) /
        Math.max(1e-9, Math.max(...completed.slice(0, 4).map((c) => c.high - c.low)))
      : null;
  const adverseBars = completed
    .slice(0, 3)
    .filter(
      (c) => bodyPressure(c, sign) !== null && (bodyPressure(c, sign) as number) < -0.2,
    ).length;
  const recentRanges = completed.slice(0, 20).map((c) => c.high - c.low);
  const avgRange =
    recentRanges.length >= 10
      ? recentRanges.reduce((a, b) => a + b, 0) / recentRanges.length
      : null;
  const rangeExpansion =
    latest && avgRange !== null && avgRange > 0 ? (latest.high - latest.low) / avgRange : null;
  const closeVsMid = latest
    ? ((2 * latest.close - latest.high - latest.low) / Math.max(1e-9, latest.high - latest.low)) *
      sign
    : null;

  // Composed higher timeframes from the same M1 stream.
  const m5Bars = composeHigherTimeframe(completed, observedAt, 5);
  const m15Bars = composeHigherTimeframe(completed, observedAt, 15);
  const h1Bars = composeHigherTimeframe(completed, observedAt, 60);
  const h4Bars = composeHigherTimeframe(completed, observedAt, 240);
  const higherTimeframeComposition = m5Bars.length >= 4 && m15Bars.length >= 4;

  const m5Slope = emaSlope(m5Bars, 8, 2);
  const m15Slope = emaSlope(m15Bars, 8, 2);
  const h1Slope = emaSlope(h1Bars, 8, 2);
  const h4Slope = emaSlope(h4Bars, 8, 1);
  const m5Pressure = m5Bars[0]
    ? (sign * (m5Bars[0].close - m5Bars[0].open)) / Math.max(1e-9, m5Bars[0].high - m5Bars[0].low)
    : null;
  const m15Pressure = m15Bars[0]
    ? (sign * (m15Bars[0].close - m15Bars[0].open)) /
      Math.max(1e-9, m15Bars[0].high - m15Bars[0].low)
    : null;

  // Volatility.
  const atr = atrR(completed, 14, riskPriceDistance);
  const realizedVol = realizedVolR(completed, 20, sign, riskPriceDistance);

  // v2: higher-timeframe alignment — blends M15/H1/H4 EMA slopes into one
  // signed quantity in [-1, +1]: positive = aligned with the trade.
  const htfAlignment = (() => {
    const weights: Array<[number | null, number]> = [
      [m15Slope, 0.4],
      [h1Slope, 0.4],
      [h4Slope, 0.2],
    ];
    let acc = 0;
    let wsum = 0;
    for (const [slope, weight] of weights) {
      if (slope === null || !Number.isFinite(slope)) continue;
      acc += weight * Math.max(-1, Math.min(1, slope / 0.3));
      wsum += weight;
    }
    return wsum > 0 ? acc / wsum : null;
  })();

  // Structure (v2: + break age and retrace deceleration).
  const structure = structureBreak(m5Bars, sign, 12);
  const breakAge = structure === true ? breakAgeBars(m5Bars, sign, 12, 12) : null;
  const pullbackDepthAtr =
    atr !== null && atr > 0 && risk !== null
      ? Math.max(0, lifecycle.peakR - lifecycle.currentR) / atr
      : null;
  const consecutiveAdverseM1 = (() => {
    let count = 0;
    for (const candle of completed) {
      const pressure = bodyPressure(candle, sign);
      if (pressure !== null && pressure < -0.2) count += 1;
      else break;
    }
    return count;
  })();

  // Profit velocity over the last 5 minutes, R/minute (v2: also the PRIOR
  // 5-minute window, for deceleration detection).
  const velocityOf = (fromOffset: number, toOffset: number): number | null => {
    if (
      risk === null ||
      completed.length <= Math.max(fromOffset, toOffset) ||
      riskPriceDistance === null
    )
      return null;
    const p1 = completed[toOffset].close;
    const p0 = completed[fromOffset].close;
    return (sign * (p1 - p0)) / riskPriceDistance / Math.max(1, fromOffset - toOffset);
  };
  const profitVelocityR = velocityOf(5, 0);
  const profitVelocityPrevR = velocityOf(10, 5);

  const retraceDecelerating = (() => {
    if (profitVelocityR === null || profitVelocityPrevR === null) return null;
    // MATERIAL deceleration only: the current window turned up, or the
    // adverse speed shrank by at least 30% — epsilon differences on a steady
    // decline are noise, not a V-signature (scenario E evidence, 2026-12-22).
    if (profitVelocityR >= 0) return profitVelocityPrevR < 0;
    return profitVelocityPrevR < 0 && profitVelocityR > 0.7 * profitVelocityPrevR;
  })();

  // v2: adverse persistence — fraction of the last 8 completed bars with
  // adverse body pressure (smoother than the 3-bar streak).
  const adverseBarFraction8 =
    completed.length >= 8
      ? completed.slice(0, 8).filter((c) => {
          const pressure = bodyPressure(c, sign);
          return pressure !== null && pressure < -0.2;
        }).length / 8
      : null;

  // v2: momentum3 as of the previous completed bar (deceleration signal).
  const momentum3Prev =
    completed.length >= 5
      ? (sign * (completed[1].close - completed[4].close)) /
        Math.max(1e-9, Math.max(...completed.slice(1, 5).map((c) => c.high - c.low)))
      : null;

  return {
    schemaVersion: 'apg-features-v2',
    availability: {
      m1Candles: m1Available,
      m1Fresh,
      brokerMarkFresh,
      initialRiskProven: risk !== null,
      spreadObserved,
      higherTimeframeComposition,
      momentumWindowComplete: completed.length >= 20,
      structureWindowComplete: m5Bars.length >= 14,
      volatilityWindowComplete: completed.length >= 14,
    },
    pnlR: risk !== null ? mark.netPnl / risk : null,
    peakR: risk !== null ? lifecycle.peakR : null,
    maeR: risk !== null ? telemetry.maxAdversePnl / risk : null,
    givebackR: risk !== null ? telemetry.profitGiveback / risk : null,
    peakAgeMinutes: lifecycle.peakObservedAt
      ? (observedAt.getTime() - lifecycle.peakObservedAt.getTime()) / 60_000
      : null,
    positionAgeMinutes: lifecycle.positionAgeMinutes,
    recoveryAttempts: lifecycle.recoveryAttempts.filter((a) => !a.resolved).length,
    profitVelocityR,
    profitVelocityPrevR,
    m1: {
      bodyPressure: bodyPressureLatest,
      momentum3,
      momentum3Prev,
      adverseBars,
      completedBars: completed.length,
      rangeExpansion,
      closeVsMid,
      adverseBarFraction8,
    },
    m5: { emaSlope: m5Slope, bodyPressure: m5Pressure, completedBars: m5Bars.length },
    m15: { emaSlope: m15Slope, bodyPressure: m15Pressure, completedBars: m15Bars.length },
    h1: { emaSlope: h1Slope, completedBars: h1Bars.length },
    h4: { emaSlope: h4Slope, completedBars: h4Bars.length },
    htfAlignment,
    volatility: { atrR: atr, realizedVolR: realizedVol, spreadExpansionRatio },
    structure: {
      structureBreak: structure,
      pullbackDepthAtr,
      consecutiveAdverseM1,
      breakAgeBars: breakAge,
      retraceDecelerating,
    },
    session: {
      phase: sessionPhase(observedAt.getUTCHours()),
      utcHour: observedAt.getUTCHours(),
    },
  };
}

/** R horizons actually used by the EV engine. */
export const APG_FEATURE_M1_LOOKBACK: Record<string, number> = {
  momentum: 4,
  volatility: 20,
  spreadBaseline: 60,
  structureM5: 14,
};

export type { ComposedBar };
