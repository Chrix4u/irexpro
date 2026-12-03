/**
 * Market regime and liquidity context (2026-12-02 V2 challenger directive,
 * sections 2, 4 and 6).
 *
 * A strategy evaluator must not read a directional signal without reading the
 * MARKET STATE that produced it: the same candle sequence means different
 * things in a fresh trend, a compressed range, a volatility expansion or an
 * illiquid spread. This module produces that context as a PURE function of the
 * SAME immutable `CrossStrategySnapshot` consumed by every evaluator and by the
 * arbiter, so all of them reason about one market state.
 *
 * Guarantees:
 *   - Completed candles only (the snapshot already excludes unfinished bars;
 *     this module additionally refuses any candle whose close time exceeds the
 *     decision time).
 *   - No look-ahead: every statistic uses only candles at or before the
 *     decision time; appending future candles cannot change the output.
 *   - Spread and quote freshness are first-class: an illiquid or stale quote
 *     is a hard gate, not a penalty that a strong directional score can
 *     outvote.
 *   - Every classification carries its measured drivers and explicit reasons,
 *     so an arbitration rejection can be explained and audited.
 */

import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import type { StructureCandleInput } from './market-structure';

export const MARKET_REGIME_ARTIFACT = 'market-regime-v1';

export type MarketRegime =
  | 'TRENDING'
  | 'RANGING'
  | 'COMPRESSION'
  | 'VOLATILE_EXPANSION'
  | 'ILLIQUID'
  | 'UNAVAILABLE';

export type LiquidityClass = 'TIGHT' | 'NORMAL' | 'WIDE' | 'EXTREME' | 'UNKNOWN';

export interface LiquidityAssessment {
  /** Spread expressed in ATR units (spread / ATR14), or null when unknown. */
  spreadAtrRatio: number | null;
  /** Spread in pips, or null when unknown. */
  spreadPips: number | null;
  /** Number of spread samples behind the figure (0 = no evidence). */
  sampleCount: number;
  /** True when the latest completed candle is inside the freshness budget. */
  quoteFresh: boolean;
  /** Age of the latest completed candle relative to the decision time, ms. */
  quoteAgeMs: number | null;
  classification: LiquidityClass;
  /** Hard gate: false means the instrument must not be traded now. */
  tradeable: boolean;
  reasons: string[];
}

export interface RegimeAssessment {
  artifact: typeof MARKET_REGIME_ARTIFACT;
  regime: MarketRegime;
  /** Directional trend quality in [0,1] (efficiency + structure agreement). */
  trendQuality: number;
  /** Current ATR14 percentile inside its own trailing history, in [0,1]. */
  volatilityPercentile: number | null;
  /** Current ATR14 divided by the slower ATR baseline (expansion > 1). */
  volatilityExpansion: number | null;
  /** Recent range width divided by ATR14 (small = compression). */
  compressionRatio: number | null;
  /** Recent range width over 60 bars divided by ATR14 (large = trending). */
  rangeWidthAtr: number | null;
  /** Path efficiency over the directional window, in [0,1]. */
  directionalEfficiency: number | null;
  liquidity: LiquidityAssessment;
  session: string | null;
  reasons: string[];
  /** Regime + liquidity gate: false means the arbiter must not authorize. */
  tradeable: boolean;
}

export interface RegimePolicy {
  atrPeriod: number;
  /** Bars used for the volatility percentile baseline. */
  volatilityBaselineBars: number;
  /** Bars in the compression window. */
  compressionBars: number;
  /** Bars in the directional-efficiency window. */
  efficiencyBars: number;
  /** Bars in the trending range-width window. */
  rangeBars: number;
  /** Efficiency at or above which the market is considered directional. */
  directionalEfficiencyFloor: number;
  /** Range width (ATR) at or above which a directional move is a trend. */
  trendingRangeWidthAtrFloor: number;
  /** Range width (ATR) at or below which the market is compressed. */
  compressionRangeWidthAtrCeiling: number;
  /** ATR expansion at or above which the market is a volatility expansion. */
  volatilityExpansionFloor: number;
  /** Maximum spread/ATR ratio that still counts as tradeable. */
  maxTradeableSpreadAtr: number;
  /** Maximum quote age for a fresh quote, in milliseconds. */
  maxQuoteAgeMs: number;
  /**
   * Research-only: allow a missing spread observation instead of failing
   * closed. NEVER enable for LIVE decisions — an unknown spread is an
   * unpriceable cost. The replay harness enables it only because its BID-basis
   * mode explicitly reports the missing-spread bias.
   */
  allowMissingSpreadEvidence?: boolean;
}

export const REGIME_POLICY_V1: Readonly<RegimePolicy> = Object.freeze({
  atrPeriod: 14,
  volatilityBaselineBars: 480,
  compressionBars: 20,
  efficiencyBars: 30,
  rangeBars: 60,
  directionalEfficiencyFloor: 0.32,
  trendingRangeWidthAtrFloor: 4,
  compressionRangeWidthAtrCeiling: 2.6,
  volatilityExpansionFloor: 1.8,
  maxTradeableSpreadAtr: 0.35,
  maxQuoteAgeMs: 120_000,
});

interface CandleNumber {
  open: number;
  high: number;
  low: number;
  close: number;
  openMs: number;
}

function pipSize(instrument: string): number {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

function toNumbers(rows: readonly StructureCandleInput[], decisionMs: number): CandleNumber[] {
  const out: CandleNumber[] = [];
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

/** True range of one candle given the previous close. */
function trueRange(prevClose: number, candle: CandleNumber): number {
  const highLow = candle.high - candle.low;
  const highClose = Math.abs(candle.high - prevClose);
  const lowClose = Math.abs(candle.low - prevClose);
  return Math.max(highLow, highClose, lowClose);
}

/** Simple ATR over the last `period` completed candles (Wilder-smoothed). */
function atr(candles: readonly CandleNumber[], period: number): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let i = 1; i <= period; i += 1) {
    sum += trueRange(candles[i - 1].close, candles[i]);
  }
  let value = sum / period;
  for (let i = period + 1; i < candles.length; i += 1) {
    value = (value * (period - 1) + trueRange(candles[i - 1].close, candles[i])) / period;
  }
  return value;
}

/** ATR series sampled every `step` bars, used for the volatility percentile. */
function atrSeries(
  candles: readonly CandleNumber[],
  period: number,
  baselineBars: number,
  step = 5,
): number[] {
  const out: number[] = [];
  const start = Math.max(period + 1, candles.length - baselineBars);
  for (let end = start; end <= candles.length; end += step) {
    const value = atr(candles.slice(0, end), period);
    if (value != null) out.push(value);
  }
  return out;
}

function percentileOf(value: number, series: readonly number[]): number | null {
  if (!Number.isFinite(value) || series.length < 8) return null;
  let below = 0;
  for (const item of series) {
    if (item <= value) below += 1;
  }
  return below / series.length;
}

function rangeWidth(candles: readonly CandleNumber[], bars: number): { width: number } | null {
  if (candles.length < bars || bars < 2) return null;
  const window = candles.slice(-bars);
  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  for (const candle of window) {
    if (candle.high > high) high = candle.high;
    if (candle.low < low) low = candle.low;
  }
  return { width: high - low };
}

function directionalEfficiency(candles: readonly CandleNumber[], bars: number): number | null {
  if (candles.length < bars + 1 || bars < 2) return null;
  const window = candles.slice(-(bars + 1));
  const net = Math.abs(window[window.length - 1].close - window[0].close);
  let path = 0;
  for (let i = 1; i < window.length; i += 1) {
    path += Math.abs(window[i].close - window[i - 1].close);
  }
  if (!(path > 0)) return null;
  return Math.max(0, Math.min(1, net / path));
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function liquidityOf(
  snapshot: CrossStrategySnapshot,
  policy: RegimePolicy,
  currentAtr: number | null,
  decisionMs: number,
): LiquidityAssessment {
  const evidence = snapshot.spreadEvidence;
  const lastClosed = snapshot.m1.lastClosedAt ? new Date(snapshot.m1.lastClosedAt).getTime() : null;
  const quoteAgeMs =
    lastClosed != null && Number.isFinite(lastClosed) ? Math.max(0, decisionMs - lastClosed) : null;
  const quoteFresh = quoteAgeMs != null && quoteAgeMs <= policy.maxQuoteAgeMs;

  const reasons: string[] = [];
  let spreadAtrRatio: number | null = null;
  let spreadPips: number | null = null;
  let classification: LiquidityClass = 'UNKNOWN';

  if (evidence && Number.isFinite(evidence.spreadPrice) && evidence.spreadPrice > 0) {
    spreadPips = evidence.spreadPrice / pipSize(snapshot.instrument);
    if (currentAtr != null && currentAtr > 0) {
      spreadAtrRatio = evidence.spreadPrice / currentAtr;
    }
    if (spreadAtrRatio != null) {
      if (spreadAtrRatio <= 0.08) classification = 'TIGHT';
      else if (spreadAtrRatio <= 0.15) classification = 'NORMAL';
      else if (spreadAtrRatio <= policy.maxTradeableSpreadAtr) classification = 'WIDE';
      else classification = 'EXTREME';
    }
    reasons.push(
      `spread=${evidence.spreadPrice} (${spreadPips.toFixed(1)} pips) over ${evidence.sampleCount} sample(s)`,
    );
  } else {
    reasons.push('NO_SPREAD_EVIDENCE');
  }

  let tradeable = true;
  if (!evidence) {
    if (policy.allowMissingSpreadEvidence === true) {
      reasons.push('SPREAD_EVIDENCE_MISSING_RESEARCH_MODE');
    } else {
      tradeable = false;
      reasons.push('SPREAD_EVIDENCE_MISSING');
    }
  }
  if (spreadAtrRatio != null && spreadAtrRatio > policy.maxTradeableSpreadAtr) {
    tradeable = false;
    reasons.push(
      `SPREAD_EXCEEDS_TRADEABLE_ATR_RATIO(${spreadAtrRatio.toFixed(3)}>${policy.maxTradeableSpreadAtr})`,
    );
  }
  if (classification === 'EXTREME') {
    tradeable = false;
    reasons.push('SPREAD_CLASSIFICATION_EXTREME');
  }
  if (!quoteFresh) {
    tradeable = false;
    reasons.push(
      quoteAgeMs == null
        ? 'QUOTE_FRESHNESS_UNKNOWN'
        : `QUOTE_STALE(${quoteAgeMs}ms>${policy.maxQuoteAgeMs}ms)`,
    );
  }

  return {
    spreadAtrRatio,
    spreadPips,
    sampleCount: evidence?.sampleCount ?? 0,
    quoteFresh,
    quoteAgeMs,
    classification,
    tradeable,
    reasons,
  };
}

/**
 * Classify the market regime and liquidity state of one immutable snapshot.
 * Pure and deterministic: no clock reads, no randomness, no I/O.
 */
export function assessMarketRegime(
  snapshot: CrossStrategySnapshot,
  policy: RegimePolicy = REGIME_POLICY_V1,
): RegimeAssessment {
  const decisionMs = snapshot.decisionTime.getTime();
  const candles = toNumbers(snapshot.m1.candles, decisionMs);
  const liquidity = liquidityOf(snapshot, policy, null, decisionMs);

  if (candles.length < policy.atrPeriod + 2) {
    return {
      artifact: MARKET_REGIME_ARTIFACT,
      regime: 'UNAVAILABLE',
      trendQuality: 0,
      volatilityPercentile: null,
      volatilityExpansion: null,
      compressionRatio: null,
      rangeWidthAtr: null,
      directionalEfficiency: null,
      liquidity,
      session: snapshot.features?.session ?? null,
      reasons: ['INSUFFICIENT_COMPLETED_CANDLES'],
      tradeable: false,
    };
  }

  const currentAtr = atr(candles, policy.atrPeriod);
  const liquidityFull = liquidityOf(snapshot, policy, currentAtr, decisionMs);

  const compression = rangeWidth(candles, policy.compressionBars);
  const range = rangeWidth(candles, policy.rangeBars);
  const efficiency = directionalEfficiency(candles, policy.efficiencyBars);
  const series = atrSeries(candles, policy.atrPeriod, policy.volatilityBaselineBars);
  const slowAtr = series.length > 0 ? series[0] : null;

  const compressionRatio =
    compression && currentAtr != null && currentAtr > 0 ? compression.width / currentAtr : null;
  const rangeWidthAtr =
    range && currentAtr != null && currentAtr > 0 ? range.width / currentAtr : null;
  const volatilityPercentile = currentAtr != null ? percentileOf(currentAtr, series) : null;
  const volatilityExpansion =
    currentAtr != null && slowAtr != null && slowAtr > 0 ? currentAtr / slowAtr : null;

  // Structural agreement: the snapshot's own structure classification is an
  // independent input, not derived from the efficiency statistic.
  const structure = snapshot.windows.find((w) => w.available && w.analysis)?.analysis ?? null;
  const structureTrend =
    structure?.trendState === 'UPTREND' || structure?.trendState === 'DOWNTREND';

  const reasons: string[] = [];
  let regime: MarketRegime;
  if (!liquidityFull.tradeable) {
    regime = 'ILLIQUID';
    reasons.push(...liquidityFull.reasons);
  } else if (
    volatilityExpansion != null &&
    volatilityExpansion >= policy.volatilityExpansionFloor &&
    (efficiency == null || efficiency < policy.directionalEfficiencyFloor)
  ) {
    regime = 'VOLATILE_EXPANSION';
    reasons.push(
      `ATR expansion ${volatilityExpansion.toFixed(2)}x with efficiency ${efficiency?.toFixed(2) ?? 'na'}`,
    );
  } else if (
    compressionRatio != null &&
    compressionRatio <= policy.compressionRangeWidthAtrCeiling
  ) {
    regime = 'COMPRESSION';
    reasons.push(`compression ratio ${compressionRatio.toFixed(2)} ATR`);
  } else if (
    efficiency != null &&
    efficiency >= policy.directionalEfficiencyFloor &&
    rangeWidthAtr != null &&
    rangeWidthAtr >= policy.trendingRangeWidthAtrFloor &&
    structureTrend
  ) {
    regime = 'TRENDING';
    reasons.push(
      `efficiency ${efficiency.toFixed(2)}, range ${rangeWidthAtr.toFixed(2)} ATR, structure ${structure?.trendState}`,
    );
  } else if (
    efficiency != null &&
    efficiency >= policy.directionalEfficiencyFloor &&
    rangeWidthAtr != null &&
    rangeWidthAtr >= policy.trendingRangeWidthAtrFloor
  ) {
    regime = 'TRENDING';
    reasons.push(
      `efficiency ${efficiency.toFixed(2)}, range ${rangeWidthAtr.toFixed(2)} ATR (structure not aligned)`,
    );
  } else {
    regime = 'RANGING';
    reasons.push(
      `efficiency ${efficiency?.toFixed(2) ?? 'na'}, range ${rangeWidthAtr?.toFixed(2) ?? 'na'} ATR`,
    );
  }

  const trendQuality = clamp01(
    0.6 * (efficiency ?? 0) +
      0.25 * clamp01((rangeWidthAtr ?? 0) / 8) +
      0.15 * (structureTrend ? 1 : 0),
  );

  return {
    artifact: MARKET_REGIME_ARTIFACT,
    regime,
    trendQuality,
    volatilityPercentile,
    volatilityExpansion,
    compressionRatio,
    rangeWidthAtr,
    directionalEfficiency: efficiency,
    liquidity: liquidityFull,
    session: snapshot.features?.session ?? null,
    reasons,
    tradeable: liquidityFull.tradeable,
  };
}

/**
 * Regime-aware directional permission. A continuation family may only act in a
 * regime that actually supports directional persistence; a reversal family may
 * only act when the prior trend is exhausted or the regime is rotating.
 * Returns explicit reasons so the arbiter can record a rejection.
 */
export function regimeDirectionalPermission(
  regime: RegimeAssessment,
  family: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION',
): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!regime.tradeable) {
    reasons.push(...regime.liquidity.reasons, 'REGIME_NOT_TRADEABLE');
    return { allowed: false, reasons };
  }
  if (regime.regime === 'ILLIQUID' || regime.regime === 'UNAVAILABLE') {
    reasons.push(`REGIME_${regime.regime}`);
    return { allowed: false, reasons };
  }
  if (family === 'TREND_CONTINUATION') {
    if (regime.regime === 'TRENDING') return { allowed: true, reasons };
    if (regime.regime === 'VOLATILE_EXPANSION') {
      reasons.push('CONTINUATION_REQUIRES_STABLE_DIRECTIONAL_REGIME');
      return { allowed: false, reasons };
    }
    if (regime.regime === 'COMPRESSION') {
      reasons.push('CONTINUATION_REQUIRES_RANGE_EXPANSION');
      return { allowed: false, reasons };
    }
    // RANGING: continuation needs additional structural confirmation, allowed
    // only with a high trend quality; the arbiter still applies its own rules.
    if (regime.trendQuality < 0.45) {
      reasons.push('RANGING_REGIME_TREND_QUALITY_BELOW_FLOOR');
      return { allowed: false, reasons };
    }
    return { allowed: true, reasons };
  }
  if (family === 'CONFIRMED_REVERSAL' || family === 'EARLY_TRANSITION') {
    if (regime.regime === 'COMPRESSION') {
      reasons.push('REVERSAL_REQUIRES_EXPANSION_OR_EXHAUSTION');
      return { allowed: false, reasons };
    }
    return { allowed: true, reasons };
  }
  return { allowed: false, reasons: ['UNKNOWN_FAMILY'] };
}
