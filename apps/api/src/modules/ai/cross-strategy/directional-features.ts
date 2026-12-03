/**
 * Directional feature extraction for the trained V2 challenger model
 * (2026-12-03 continuation of the V2 challenger workstream).
 *
 * ONE extractor, used by BOTH the offline trainer and the runtime scorer —
 * train/serve parity is a structural guarantee, not a convention. The trainer
 * (`scripts/research/cross-strategy/train-directional-model.cjs`) requires this
 * module through ts-node; the runtime (`directional-model.ts`) imports it
 * directly.
 *
 * Contract:
 *   - Completed candles only: every statistic uses candles whose close time is
 *     at or before the decision time. The caller filters; this module
 *     additionally refuses any candle whose OPEN time is after the decision.
 *   - No look-ahead: features are a pure function of the supplied history.
 *   - Fixed feature order, exported by DIRECTIONAL_FEATURE_NAMES; the frozen
 *     model artifact pins the same list and refuses to score on mismatch.
 *   - Every feature is scale-normalized (ATR units, [0,1] ranks, or trig
 *     encodings) so the logistic model is dimensionally stable.
 */

import type { StructureCandleInput } from './market-structure';

export const DIRECTIONAL_FEATURE_ARTIFACT = 'directional-features-v1';

export const DIRECTIONAL_FEATURE_NAMES = Object.freeze([
  'ret1Atr',
  'ret5Atr',
  'ret15Atr',
  'ret60Atr',
  'rsi14',
  'atrPercentile',
  'atrExpansion',
  'emaSepAtr',
  'emaSlopeAtr',
  'bodyPressure1',
  'bodyPressure5',
  'm5BodyPressure3',
  'distHigh20Atr',
  'distLow20Atr',
  'efficiency30',
  'm5MomentumAtr',
  'ema60DistAtr',
  'sessionSin',
  'sessionCos',
  'dowSin',
  'dowCos',
  'wickBalance5',
] as const);

export type DirectionalFeatureName = (typeof DIRECTIONAL_FEATURE_NAMES)[number];
export const DIRECTIONAL_FEATURE_COUNT = DIRECTIONAL_FEATURE_NAMES.length;

export interface DirectionalFeatureInput {
  instrument: string;
  decisionTime: Date;
  /** Ascending COMPLETED M1 candles (>= 481 recommended). */
  m1: readonly StructureCandleInput[];
  /** Ascending COMPLETED M5 candles (>= 60 recommended). */
  m5: readonly StructureCandleInput[];
}

export interface DirectionalFeatureResult {
  artifact: typeof DIRECTIONAL_FEATURE_ARTIFACT;
  features: readonly number[];
  names: readonly DirectionalFeatureName[];
  /** Decision price used (last completed M1 close). */
  price: number;
  atr14: number;
}

interface Num {
  openMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const MINUTE_MS = 60_000;

function numeric(
  rows: readonly StructureCandleInput[],
  minutes: number,
  decisionMs: number,
): Num[] {
  const durationMs = minutes * MINUTE_MS;
  const out: Num[] = [];
  for (const row of rows) {
    const openMs = new Date(row.timestamp).getTime();
    if (!Number.isFinite(openMs) || openMs + durationMs > decisionMs) continue;
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
    if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) continue;
    out.push({ openMs, open, high, low, close });
  }
  return out;
}

function trueRange(prev: number, c: Num): number {
  return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
}

/** Wilder ATR(14) over the last `period` candles ending at `end` (inclusive). */
function atr(candles: readonly Num[], period: number, end: number): number | null {
  if (end < period || end >= candles.length) return null;
  let sum = 0;
  for (let i = end - period + 1; i <= end; i += 1) {
    sum += trueRange(candles[i - 1]!.close, candles[i]!);
  }
  let value = sum / period;
  for (let i = end + 1; i < candles.length && i <= end + period * 4; i += 1) {
    value = (value * (period - 1) + trueRange(candles[i - 1]!.close, candles[i]!)) / period;
  }
  return value > 0 ? value : null;
}

function ema(closes: readonly number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let e = closes.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < closes.length; i += 1) e = closes[i]! * k + e * (1 - k);
  return e;
}

function rsi(closes: readonly number[], period: number): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const d = closes[i]! - closes[i - 1]!;
    avgGain = (avgGain * (period - 1) + Math.max(0, d)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(0, -d)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 0.5 : 1;
  const rs = avgGain / avgLoss;
  return 1 - 1 / (1 + rs);
}

function clampFinite(v: number, limit = 10): number {
  return Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0;
}

/**
 * Extract the directional feature vector at one decision time.
 * Returns null when the history is insufficient for a full vector — the
 * trainer skips such samples and the runtime reports "no model evidence"
 * (which fails closed in the arbiter's model gate).
 */
export function extractDirectionalFeatures(
  input: DirectionalFeatureInput,
): DirectionalFeatureResult | null {
  const decisionMs = input.decisionTime.getTime();
  if (!Number.isFinite(decisionMs)) return null;
  const m1 = numeric(input.m1, 1, decisionMs);
  const m5 = numeric(input.m5, 5, decisionMs);
  // Warmup: 480 M1 bars for the ATR percentile baseline, 60 M5 bars.
  if (m1.length < 481 || m5.length < 60) return null;

  const last = m1.length - 1;
  const price = m1[last]!.close;
  const atr14 = atr(m1, 14, last);
  if (!atr14 || !(atr14 > 0)) return null;

  const closes = m1.map((c) => c.close);
  const close = (back: number): number => closes[last - back]!;

  // Log returns in ATR units.
  const retAtr = (back: number): number => Math.log(close(0) / close(back)) / atr14!;

  const rsi14 = rsi(closes.slice(-200), 14);

  // ATR percentile: rank of the current ATR14 among the last 32 monthly-ish
  // samples (every 15 bars over 480 bars) — cheap, stable, no lookahead.
  let below = 0;
  let samples = 0;
  for (let start = 15; start + 14 <= last; start += 15) {
    const sample = atr(m1, 14, start + 14 - 1);
    if (sample != null) {
      samples += 1;
      if (sample <= atr14) below += 1;
    }
  }
  const atrPercentile = samples >= 8 ? below / samples : 0.5;

  const atr60 = atr(m1, 14, last - 60);
  const atrExpansion = atr60 && atr60 > 0 ? atr14 / atr60 : 1;

  const ema9 = ema(closes.slice(-60), 9);
  const ema21 = ema(closes.slice(-120), 21);
  const ema9Prev = ema(closes.slice(-70, -10), 9);
  const emaSepAtr = ema9 != null && ema21 != null ? (ema9 - ema21) / atr14 : 0;
  const emaSlopeAtr = ema9 != null && ema9Prev != null ? (ema9 - ema9Prev) / atr14 : 0;

  const bodyPressure = (c: Num): number => (c.close - c.open) / atr14!;
  const bodyPressure1 = bodyPressure(m1[last]!);
  let bp5 = 0;
  for (let i = last - 4; i <= last; i += 1) bp5 += bodyPressure(m1[i]!);
  const bodyPressure5 = bp5 / 5;

  const m5Last = m5.length - 1;
  const m5Atr = atr(m5, 14, m5Last);
  let m5bp = 0;
  for (let i = m5Last - 2; i <= m5Last; i += 1) {
    m5bp += m5Atr && m5Atr > 0 ? (m5[i]!.close - m5[i]!.open) / m5Atr : 0;
  }
  const m5BodyPressure3 = m5bp / 3;

  let high20 = Number.NEGATIVE_INFINITY;
  let low20 = Number.POSITIVE_INFINITY;
  for (let i = last - 19; i <= last; i += 1) {
    if (m1[i]!.high > high20) high20 = m1[i]!.high;
    if (m1[i]!.low < low20) low20 = m1[i]!.low;
  }
  const distHigh20Atr = (price - high20) / atr14;
  const distLow20Atr = (price - low20) / atr14;

  let path = 0;
  for (let i = last - 29; i <= last; i += 1) path += Math.abs(m1[i]!.close - m1[i - 1]!.close);
  const efficiency30 = path > 0 ? Math.abs(price - m1[last - 30]!.close) / path : 0;

  const m5MomentumAtr =
    m5Atr && m5Atr > 0 ? (m5[m5Last]!.close - m5[m5Last - 6]!.close) / m5Atr : 0;

  const ema60 = ema(closes.slice(-240), 60);
  const ema60DistAtr = ema60 != null ? (price - ema60) / atr14 : 0;

  const hour = input.decisionTime.getUTCHours() + input.decisionTime.getUTCMinutes() / 60;
  const sessionSin = Math.sin((2 * Math.PI * hour) / 24);
  const sessionCos = Math.cos((2 * Math.PI * hour) / 24);
  const dow = input.decisionTime.getUTCDay();
  const dowSin = Math.sin((2 * Math.PI * dow) / 7);
  const dowCos = Math.cos((2 * Math.PI * dow) / 7);

  let wickBalance = 0;
  for (let i = last - 4; i <= last; i += 1) {
    const c = m1[i]!;
    const upper = c.high - Math.max(c.open, c.close);
    const lower = Math.min(c.open, c.close) - c.low;
    wickBalance += (upper - lower) / atr14!;
  }
  const wickBalance5 = wickBalance / 5;

  const features = [
    clampFinite(retAtr(1)),
    clampFinite(retAtr(5)),
    clampFinite(retAtr(15)),
    clampFinite(retAtr(60)),
    rsi14 != null ? rsi14 : 0.5,
    atrPercentile,
    clampFinite(atrExpansion, 5),
    clampFinite(emaSepAtr, 8),
    clampFinite(emaSlopeAtr, 8),
    clampFinite(bodyPressure1, 5),
    clampFinite(bodyPressure5, 5),
    clampFinite(m5BodyPressure3, 5),
    clampFinite(distHigh20Atr, 8),
    clampFinite(distLow20Atr, 8),
    clampFinite(efficiency30),
    clampFinite(m5MomentumAtr, 8),
    clampFinite(ema60DistAtr, 10),
    sessionSin,
    sessionCos,
    dowSin,
    dowCos,
    clampFinite(wickBalance5, 5),
  ];
  if (features.length !== DIRECTIONAL_FEATURE_COUNT || features.some((v) => !Number.isFinite(v))) {
    return null;
  }
  return {
    artifact: DIRECTIONAL_FEATURE_ARTIFACT,
    features,
    names: DIRECTIONAL_FEATURE_NAMES,
    price,
    atr14,
  };
}
