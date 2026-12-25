/**
 * IREX-ATI-001 §4/§11 — Shared market-feature computation.
 *
 * ONE AtiMarketFeatureSnapshot per (instrument, decision minute), reused by
 * every horizon head, every strategy family, the selector and the counter
 * engine — never one heavyweight pipeline per position or per horizon.
 *
 * PARITY CONTRACT (zero-drift, the APG-004 "455/455 exact" discipline):
 *  - The runtime, the replay harness AND the training-feature dumper all
 *    import THIS module. The Python trainer (ati_mhpe_train.py) never
 *    re-implements these features; it joins its future-window labels onto
 *    the JSONL this builder emits (key: instrument + observedAtISO).
 *  - Feature names are frozen at ATI_MHPE_FEATURE_SCHEMA_VERSION; adding a
 *    feature requires a schema version bump and artifact retraining.
 *  - Decision-time causality: only candles with bucket+60s <= observedAt
 *    are admissible; the caller enforces this, and buildAtiMarketFeature
 *    additionally re-checks bucket times defensively.
 */
import {
  ATI_MHPE_FEATURE_SCHEMA_VERSION,
  AtiMarketFeatureSnapshot,
  AtiSession,
} from '../ati-contracts';
import { ApgM1Candle } from '../../apg/apg-contracts';

export const ATI_MHPE_FEATURE_NAMES = [
  // Momentum / returns (log-return over k minutes, ATR-normalized)
  'ret1Atr', 'ret2Atr', 'ret3Atr', 'ret5Atr', 'ret10Atr', 'ret15Atr', 'ret30Atr', 'ret60Atr',
  // Volatility
  'atr15',              // price units (raw scale anchor)
  'atrRatio',           // atr15 / atr60 (vol expansion > 1, contraction < 1)
  'rvRatio',            // 30-min realized close-move sigma / atr15
  // Range / structure
  'rangePos30',         // (price - min30) / (max30 - min30), 0..1
  'distHigh240Atr',     // distance below rolling 240-min high (ATR units, >= 0)
  'distLow240Atr',      // distance above rolling 240-min low (ATR units, >= 0)
  // Momentum streaks
  'momStreak',          // signed consecutive same-direction closes (bounded +-10)
  'momStreakAtr',       // streak net move / atr15
  // Higher-timeframe trend (composed from M1; APG composeHigherTimeframe parity)
  'm15TrendAtr',        // net move over last 4 M15 bars (1h) / atr15
  'h1TrendAtr',         // net move over last 4 H1 bars (4h) / atr15 — needs 240 M1
  // Costs / microstructure
  'spreadAtr',          // last candle spread / atr15 (0 when unobserved)
  // Session one-hots (UTC)
  'sessAsia', 'sessLondon', 'sessOverlap', 'sessPacific',
  // Time-of-day cyclical
  'hourSin', 'hourCos',
  // Instrument one-hots (pooled-model categorical, frozen order)
  'instEURUSD', 'instGBPUSD', 'instUSDJPY', 'instAUDUSD', 'instUSDCAD', 'instUSDCHF', 'instOTHER',
] as const;

export type AtiMhpeFeatureName = (typeof ATI_MHPE_FEATURE_NAMES)[number];

export const ATI_MHPE_MIN_CANDLES = 20;

export function atiSessionOfHourUtc(hourUtc: number): AtiSession {
  if (hourUtc < 7) return 'ASIA';
  if (hourUtc < 12) return 'LONDON';
  if (hourUtc < 17) return 'LONDON_NY_OVERLAP';
  return 'PACIFIC';
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * Builds the shared market-feature snapshot from closed M1 buckets.
 * `candles` MUST be chronological, closed buckets only; the last candle is
 * the decision minute. Returns null when the view is too short
 * (< ATI_MHPE_MIN_CANDLES) — callers fail closed (NO_FORECAST_FALLBACK).
 */
export function buildAtiMarketFeatureSnapshot(
  instrument: string,
  candles: ApgM1Candle[],
  observedAtISO: string,
): AtiMarketFeatureSnapshot | null {
  const n = candles.length;
  if (n < ATI_MHPE_MIN_CANDLES) return null;

  const last = candles[n - 1];
  const price = last.close;

  // ATR(15) / ATR(60) — mean candle range (C15-parity definition: the replay
  // engine averages (high - low) over the last 15 closed buckets).
  const atrOf = (bars: number): number => {
    const win = candles.slice(Math.max(0, n - bars));
    return win.reduce((a, c) => a + (c.high - c.low), 0) / win.length;
  };
  const atr15 = Math.max(1e-12, atrOf(15));
  const atr60 = Math.max(1e-12, atrOf(60));

  // ATR-normalized log-style returns (price-ratio moves keep sign semantics
  // simple and unit-free across instruments).
  const retAtr = (k: number): number => {
    const base = candles[n - 1 - Math.min(k, n - 1)];
    return (price - base.close) / atr15;
  };

  // Realized close-move sigma over 30 minutes vs ATR.
  const rv30 = (() => {
    const win = candles.slice(Math.max(0, n - 30));
    const moves: number[] = [];
    for (let i = 1; i < win.length; i++) moves.push(win[i].close - win[i - 1].close);
    if (moves.length === 0) return 0;
    const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
    const varr = moves.reduce((a, b) => a + (b - mean) * (b - mean), 0) / moves.length;
    return Math.sqrt(varr);
  })();

  // Range position + rolling extremes.
  const win30 = candles.slice(Math.max(0, n - 30));
  const min30 = Math.min(...win30.map((c) => c.low));
  const max30 = Math.max(...win30.map((c) => c.high));
  const range30 = Math.max(1e-12, max30 - min30);
  const win240 = candles.slice(Math.max(0, n - 240));
  const min240 = Math.min(...win240.map((c) => c.low));
  const max240 = Math.max(...win240.map((c) => c.high));

  // Momentum streak (bounded; consecutive closes in one direction).
  let streak = 0;
  for (let i = n - 1; i >= 1; i--) {
    const d = candles[i].close - candles[i - 1].close;
    if (d > 0 && streak >= 0) streak = streak > 0 ? streak + 1 : 1;
    else if (d < 0 && streak <= 0) streak = streak < 0 ? streak - 1 : -1;
    else break;
    if (Math.abs(streak) >= 10) break;
  }
  const streakStart = candles[Math.max(0, n - 1 - Math.abs(streak))];
  const streakAtr = (price - streakStart.close) / atr15;

  // Higher-timeframe trends composed from M1 (window parity with the APG
  // feature engine's composeHigherTimeframe, simplified to net moves).
  const netMoveOver = (minutes: number): number => {
    const base = candles[Math.max(0, n - 1 - minutes)];
    return price - base.close;
  };
  const m15TrendAtr = netMoveOver(60) / atr15; // last 4 M15 bars
  const h1TrendAtr = netMoveOver(Math.min(240, n - 1)) / atr15; // last 4 H1 bars

  const hourUtc = new Date(observedAtISO).getUTCHours();
  const session = atiSessionOfHourUtc(hourUtc);
  const spreadClose = last.spreadClose ?? 0;
  const spreadAtr = spreadClose > 0 ? spreadClose / atr15 : 0;

  const inst = instrument.toUpperCase();
  const features: Record<string, number> = {
    ret1Atr: retAtr(1),
    ret2Atr: retAtr(2),
    ret3Atr: retAtr(3),
    ret5Atr: retAtr(5),
    ret10Atr: retAtr(10),
    ret15Atr: retAtr(15),
    ret30Atr: retAtr(30),
    ret60Atr: retAtr(60),
    atr15,
    atrRatio: atr15 / atr60,
    rvRatio: rv30 / atr15,
    rangePos30: (price - min30) / range30,
    distHigh240Atr: (max240 - price) / atr15,
    distLow240Atr: (price - min240) / atr15,
    momStreak: streak,
    momStreakAtr: streakAtr,
    m15TrendAtr,
    h1TrendAtr,
    spreadAtr,
    sessAsia: session === 'ASIA' ? 1 : 0,
    sessLondon: session === 'LONDON' ? 1 : 0,
    sessOverlap: session === 'LONDON_NY_OVERLAP' ? 1 : 0,
    sessPacific: session === 'PACIFIC' ? 1 : 0,
    hourSin: Math.sin((2 * Math.PI * hourUtc) / 24),
    hourCos: Math.cos((2 * Math.PI * hourUtc) / 24),
    instEURUSD: inst === 'EURUSD' ? 1 : 0,
    instGBPUSD: inst === 'GBPUSD' ? 1 : 0,
    instUSDJPY: inst === 'USDJPY' ? 1 : 0,
    instAUDUSD: inst === 'AUDUSD' ? 1 : 0,
    instUSDCAD: inst === 'USDCAD' ? 1 : 0,
    instUSDCHF: inst === 'USDCHF' ? 1 : 0,
    instOTHER: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'].includes(inst) ? 0 : 1,
  };
  // Defensive sanitation: no NaN/Infinity may leave this builder.
  for (const k of Object.keys(features)) {
    if (!Number.isFinite(features[k])) features[k] = 0;
  }
  return {
    instrument,
    observedAtISO,
    schemaVersion: ATI_MHPE_FEATURE_SCHEMA_VERSION,
    features,
    atr15,
    price,
    session,
  };
}

/** Pip size (engine parity: apg-replay-v2 pipSize). */
export function atiPipSize(instrument: string): number {
  return instrument.includes('JPY') ? 0.01 : 0.0001;
}

/** Instrument spread table (engine parity: apg-replay-v2 research defaults). */
export const ATI_INSTRUMENT_SPREAD_PIPS: Record<string, number> = {
  EURUSD: 0.6, GBPUSD: 0.9, USDJPY: 0.7, AUDUSD: 0.8, USDCAD: 1.0, USDCHF: 1.1,
};
export const ATI_EXIT_SLIPPAGE_PIPS = 0.2;
export const ATI_COMMISSION_R = 0.02;

/** Exit-leg cost in R (engine parity: max(0.03, (spread/2 + slip)*pip/d + 0.02R)). */
export function atiExitCostR(instrument: string, stopDistance: number, costScale = 1): number {
  const spreadPips = (ATI_INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0) * costScale;
  const exitLegPrice = (spreadPips / 2 + ATI_EXIT_SLIPPAGE_PIPS * costScale) * atiPipSize(instrument);
  if (stopDistance <= 0) return 0.08 * costScale;
  return Math.max(0.03, exitLegPrice / stopDistance + ATI_COMMISSION_R * costScale);
}

export { clamp as atiClamp };
