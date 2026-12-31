/**
 * RSE feature engine — pure tick-level, sub-minute market analysis.
 *
 * Everything is computed over a chronological tick window (causal: only
 * past ticks — no look-ahead). The output feeds the entry policy and the
 * micro-horizon APG research candidate. A 30-second scalp can complete its
 * lifecycle inside ONE M1 candle, so NOTHING here waits for a closed M1
 * bar; M1/M5 context arrives separately as an optional gate only.
 */
import type { Tick } from './rse-tick-window';

export interface RseFeatures {
  sampleCount: number;
  /** Ticks per second over the window (liquidity proxy). */
  tickRate: number;
  /** Last mid price. */
  mid: number;
  /** Net mid move over the window, in micro-volatility units (t-stat-like). */
  momentum: number;
  /** Change of momentum between window halves, in micro-volatility units. */
  acceleration: number;
  /** Current spread / median window spread (>1 = spread expansion). */
  spreadRatio: number;
  /** Current spread in basis points of mid. */
  spreadBps: number;
  /** Per-tick mid-return standard deviation (micro-volatility). */
  microVolatility: number;
  /** Where the last mid sits in the window range [0..1]. */
  rangePosition: number;
  /** Window high/low of mid. */
  windowHigh: number;
  windowLow: number;
  /**
   * False-breakout (wick rejection) detections in the window:
   *   upsideRejected — pushed above the early-window high, closed back inside
   *   downsideRejected — pushed below the early-window low, closed back inside
   */
  upsideRejected: boolean;
  downsideRejected: boolean;
  /** Sign agreement of momentum and acceleration (+1/-1/0). */
  trendAlignment: 1 | -1 | 0;
}

export interface RseFeatureThresholds {
  /** Quantile of the early-window range used for breakout-rejection geometry. */
  breakoutQuantile?: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function computeRseFeatures(
  ticks: Tick[],
  windowMs: number,
  _thresholds: RseFeatureThresholds = {},
): RseFeatures | null {
  if (ticks.length < 3) return null;
  const lastTs = ticks[ticks.length - 1].tsMs;
  const inWindow = ticks.filter((t) => lastTs - t.tsMs <= windowMs);
  if (inWindow.length < 3) return null;

  const mids = inWindow.map((t) => (t.bid + t.ask) / 2);
  const spreads = inWindow.map((t) => t.ask - t.bid);
  const lastMid = mids[mids.length - 1];

  const durationSec = Math.max(
    (inWindow[inWindow.length - 1].tsMs - inWindow[0].tsMs) / 1000,
    0.001,
  );
  const tickRate = inWindow.length / durationSec;

  // Micro-volatility: per-tick mid change stdev.
  const deltas: number[] = [];
  for (let i = 1; i < mids.length; i += 1) deltas.push(mids[i] - mids[i - 1]);
  const microVol = stdev(deltas);

  const firstMid = mids[0];
  const netMove = lastMid - firstMid;
  const momentum = microVol > 0 ? netMove / (microVol * Math.sqrt(mids.length)) : 0;

  const half = Math.floor(mids.length / 2);
  const firstHalfMove = mids[half] - mids[0];
  const secondHalfMove = lastMid - mids[half];
  const rawAcceleration = secondHalfMove - firstHalfMove;
  const acceleration =
    microVol > 0 ? rawAcceleration / (microVol * Math.sqrt(Math.max(half, 1))) : 0;

  const medianSpread = median(spreads);
  const lastSpread = spreads[spreads.length - 1];
  const spreadRatio = medianSpread > 0 ? lastSpread / medianSpread : 1;
  const spreadBps = lastMid > 0 ? (lastSpread / lastMid) * 10_000 : 0;

  const windowHigh = Math.max(...mids);
  const windowLow = Math.min(...mids);
  const range = windowHigh - windowLow;
  const rangePosition = range > 0 ? (lastMid - windowLow) / range : 0.5;

  // False-breakout geometry: early-window range (first 60% of samples)
  // establishes the level; a later push beyond it that closes back inside
  // is a rejected breakout (wick rejection).
  const earlyCut = Math.max(2, Math.floor(inWindow.length * 0.6));
  const earlyMids = mids.slice(0, earlyCut);
  const earlyHigh = Math.max(...earlyMids);
  const earlyLow = Math.min(...earlyMids);
  const laterMids = mids.slice(earlyCut - 1);
  const laterHigh = Math.max(...laterMids);
  const laterLow = Math.min(...laterMids);
  const upsideRejected = laterHigh > earlyHigh && lastMid < earlyHigh;
  const downsideRejected = laterLow < earlyLow && lastMid > earlyLow;

  const trendAlignment: 1 | -1 | 0 =
    momentum > 0 && acceleration > 0 ? 1 : momentum < 0 && acceleration < 0 ? -1 : 0;

  return {
    sampleCount: inWindow.length,
    tickRate,
    mid: lastMid,
    momentum,
    acceleration,
    spreadRatio,
    spreadBps,
    microVolatility: microVol,
    rangePosition,
    windowHigh,
    windowLow,
    upsideRejected,
    downsideRejected,
    trendAlignment,
  };
}
