/**
 * Immutable, time-aligned market snapshot shared by every cross-strategy
 * evaluator (2026-12-02 directive, section 3): all six evaluators must
 * consume the SAME frozen market state before any execution is authorized.
 *
 * Guarantees:
 *   - Completed candles only: a candle is admitted when its close time is at
 *     or before the decision time (no unfinished-candle leakage).
 *   - Multi-window: M1 structure is analyzed at 60/120/240/480 bars where
 *     data availability permits, with per-window availability recorded so
 *     adaptive lookback decisions and fail-closed arbitration can reason
 *     about data completeness instead of silently degrading.
 *   - Contiguity (finding 5, 2026-12-01): a window is usable only when its
 *     bars are CONTIGUOUS completed candles (no missing minutes inside the
 *     window); a gap inside a window marks that window unavailable.
 *   - Immutable: the built snapshot is deep-frozen and every evaluator
 *     receives the same object reference.
 *   - Provenance-tagged: BROKER_NATIVE / VERIFIED_THIRD_PARTY / SYNTHETIC /
 *     PAPER so replay evidence can never masquerade as broker observation.
 *   - Complete fingerprint (finding 5): the snapshot fingerprint is a
 *     SHA-256 digest over EVERY candle of EVERY timeframe (OHLC + open
 *     time), the spread evidence, the provenance, the structure policy and
 *     the artifact version — not a few summary fields. Any change to the
 *     underlying market state produces a different fingerprint.
 */

import { createHash } from 'crypto';
import type { LivePaperCandleInput } from '../../broker/services/live-paper-market-data.service';
import type { M1TacticalFeatureSnapshot } from '../m1-tactical-features';
import { buildM1TacticalFeatures } from '../m1-tactical-features';
import {
  analyzeStructure,
  type StructureAnalysis,
  type StructureCandleInput,
  type StructurePolicy,
  STRUCTURE_POLICY_V1,
} from './market-structure';

export const CROSS_STRATEGY_SNAPSHOT_ARTIFACT = 'cross-strategy-snapshot-v2';
export const CROSS_STRATEGY_M1_WINDOWS = [60, 120, 240, 480] as const;
export type CrossStrategyM1Window = (typeof CROSS_STRATEGY_M1_WINDOWS)[number];

/** Minimum completed M1 bars for a window to be usable for structure. */
const MIN_WINDOW_BARS: Record<CrossStrategyM1Window, number> = {
  60: 40,
  120: 80,
  240: 160,
  480: 320,
};

const MIN_M5_STRUCTURE_BARS = 30;
const M1_STALENESS_MS = 90_000;
const M5_STALENESS_MS = 10 * 60_000;
const M15_STALENESS_MS = 20 * 60_000;
const H1_STALENESS_MS = 2 * 60 * 60_000;
const H4_STALENESS_MS = 8 * 60 * 60_000;

export type CrossStrategyDataProvenance =
  | 'BROKER_NATIVE'
  | 'VERIFIED_THIRD_PARTY'
  | 'SYNTHETIC'
  | 'PAPER_PROVIDER_SIMULATION';

export interface CrossStrategyCandleSeries {
  candles: readonly StructureCandleInput[];
  /** Requested vs available completed bars. */
  requested: number;
  available: number;
  lastClosedAt: Date | null;
  stale: boolean;
}

export interface CrossStrategyWindowAnalysis {
  window: CrossStrategyM1Window;
  available: boolean;
  bars: number;
  /** False when the window's bars are not contiguous completed candles. */
  contiguous: boolean;
  analysis: StructureAnalysis | null;
}

/** Honest provenance of the supplied candle history (finding 5). */
export interface CrossStrategyHistoryProvenance {
  deepHistoryRequested: number;
  deepHistoryAvailable: number;
  deepHistoryUsed: boolean;
  deepHistoryLoadMs: number;
  tacticalM1Bars: number;
}

export interface CrossStrategySnapshot {
  artifact: typeof CROSS_STRATEGY_SNAPSHOT_ARTIFACT;
  instrument: string;
  decisionTime: Date;
  /** Production-identical 60-bar feature view (same code path as the M1 engine). */
  features: M1TacticalFeatureSnapshot | null;
  m1: CrossStrategyCandleSeries;
  m5: CrossStrategyCandleSeries;
  m15: CrossStrategyCandleSeries;
  h1: CrossStrategyCandleSeries;
  h4: CrossStrategyCandleSeries;
  m5Structure: StructureAnalysis | null;
  windows: readonly CrossStrategyWindowAnalysis[];
  /** Window chosen for primary structural classification. */
  primaryWindow: CrossStrategyM1Window | null;
  provenance: CrossStrategyDataProvenance;
  spreadEvidence: { spreadPrice: number; sampleCount: number } | null;
  historyProvenance: CrossStrategyHistoryProvenance | null;
  /** Stable SHA-256 fingerprint binding every consumer to this exact market state. */
  fingerprint: string;
  complete: boolean;
  stalenessReasons: string[];
}

export interface CrossStrategySnapshotInput {
  instrument: string;
  decisionTime: Date;
  m1: readonly StructureCandleInput[];
  m5: readonly StructureCandleInput[];
  m15: readonly StructureCandleInput[];
  h1: readonly StructureCandleInput[];
  h4: readonly StructureCandleInput[];
  provenance: CrossStrategyDataProvenance;
  spreadEvidence?: { spreadPrice: number; sampleCount: number } | null;
  structurePolicy?: StructurePolicy;
  historyProvenance?: CrossStrategyHistoryProvenance | null;
}

function completedCandles(
  rows: readonly StructureCandleInput[],
  minutes: number,
  decisionTime: Date,
): StructureCandleInput[] {
  const decisionMs = decisionTime.getTime();
  const durationMs = minutes * 60_000;
  if (!Number.isFinite(decisionMs)) return [];
  return rows.filter((row) => {
    const openMs = new Date(row.timestamp).getTime();
    return Number.isFinite(openMs) && openMs + durationMs <= decisionMs;
  });
}

function lastClosedAt(rows: StructureCandleInput[], minutes: number): Date | null {
  const latest = rows.at(-1);
  if (!latest) return null;
  const closed = new Date(latest.timestamp).getTime() + minutes * 60_000;
  return Number.isFinite(closed) ? new Date(closed) : null;
}

function series(
  rows: readonly StructureCandleInput[],
  minutes: number,
  decisionTime: Date,
  requested: number,
  maxStalenessMs: number,
): CrossStrategyCandleSeries {
  // The series OWNS frozen copies of the admitted candles: the caller's
  // input rows are never mutated or frozen (no side effects on shared
  // fixtures/market objects), and the snapshot's copies are immutable.
  const completed = completedCandles(rows, minutes, decisionTime).map((row) =>
    Object.freeze({ ...row }),
  );
  const closed = lastClosedAt(completed, minutes);
  const stale = closed == null || decisionTime.getTime() - closed.getTime() > maxStalenessMs;
  return Object.freeze({
    candles: Object.freeze(completed),
    requested,
    available: completed.length,
    lastClosedAt: closed,
    stale,
  });
}

/**
 * Contiguity check (finding 5): every adjacent pair of candles in the window
 * must be exactly `minutes` apart. A gap inside the window means the window
 * is NOT usable for structure analysis — absent bars are never interpolated.
 */
function isContiguous(rows: readonly StructureCandleInput[], minutes: number): boolean {
  const expectedDeltaMs = minutes * 60_000;
  for (let index = 1; index < rows.length; index += 1) {
    const currentMs = new Date(rows[index]!.timestamp).getTime();
    const previousMs = new Date(rows[index - 1]!.timestamp).getTime();
    if (!Number.isFinite(currentMs) || !Number.isFinite(previousMs)) return false;
    if (currentMs - previousMs !== expectedDeltaMs) return false;
  }
  return true;
}

/** Canonical numeric form for the digest: fixed 8-decimal, fail-closed. */
function canonicalPrice(value: string | number | null | undefined): string {
  const parsed = Number(value);
  if (value == null || !Number.isFinite(parsed)) return 'na';
  return parsed.toFixed(8);
}

function canonicalTimestamp(value: string | Date): string {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : 'na';
}

function canonicalCandles(rows: readonly StructureCandleInput[], minutes: number): string {
  const parts: string[] = [`${rows.length}`];
  for (const row of rows) {
    parts.push(
      [
        canonicalTimestamp(row.timestamp),
        canonicalPrice(row.open),
        canonicalPrice(row.high),
        canonicalPrice(row.low),
        canonicalPrice(row.close),
      ].join(':'),
    );
  }
  void minutes;
  return parts.join('|');
}

function canonicalPolicy(policy: StructurePolicy): string {
  return [
    policy.swingLeftBars,
    policy.swingRightBars,
    policy.minLabelsForTrend,
    policy.minDisplacementAtr,
    policy.structureFreshnessBars,
    policy.consolidationCompression,
    policy.minSweepWickAtr,
  ]
    .map((value) => canonicalPrice(value))
    .join(':');
}

/**
 * Complete stable digest (finding 5): SHA-256 over the artifact, instrument,
 * decision time, EVERY candle of EVERY timeframe (OHLC + open time), the
 * spread evidence, the data provenance, the structure policy and the history
 * provenance. Two snapshots with identical fingerprints have byte-identical
 * market state on every timeframe — not merely the same last close.
 */
function fingerprintOf(input: {
  instrument: string;
  decisionTime: Date;
  m1: readonly StructureCandleInput[];
  m5: readonly StructureCandleInput[];
  m15: readonly StructureCandleInput[];
  h1: readonly StructureCandleInput[];
  h4: readonly StructureCandleInput[];
  provenance: CrossStrategyDataProvenance;
  spreadEvidence: { spreadPrice: number; sampleCount: number } | null;
  policy: StructurePolicy;
  historyProvenance: CrossStrategyHistoryProvenance | null;
}): string {
  const digest = createHash('sha256');
  digest.update(CROSS_STRATEGY_SNAPSHOT_ARTIFACT);
  digest.update(`|instrument=${input.instrument}`);
  digest.update(`|decisionTime=${canonicalTimestamp(input.decisionTime)}`);
  digest.update(`|provenance=${input.provenance}`);
  digest.update(`|m1=${canonicalCandles(input.m1, 1)}`);
  digest.update(`|m5=${canonicalCandles(input.m5, 5)}`);
  digest.update(`|m15=${canonicalCandles(input.m15, 15)}`);
  digest.update(`|h1=${canonicalCandles(input.h1, 60)}`);
  digest.update(`|h4=${canonicalCandles(input.h4, 240)}`);
  digest.update(
    `|spread=${
      input.spreadEvidence
        ? `${canonicalPrice(input.spreadEvidence.spreadPrice)}:${input.spreadEvidence.sampleCount}`
        : 'none'
    }`,
  );
  digest.update(`|policy=${canonicalPolicy(input.policy)}`);
  digest.update(
    `|historyProvenance=${
      input.historyProvenance
        ? [
            input.historyProvenance.deepHistoryRequested,
            input.historyProvenance.deepHistoryAvailable,
            input.historyProvenance.deepHistoryUsed ? 1 : 0,
            input.historyProvenance.deepHistoryLoadMs,
            input.historyProvenance.tacticalM1Bars,
          ].join(':')
        : 'none'
    }`,
  );
  return `css-${digest.digest('hex')}`;
}

/**
 * Deep freeze that ALWAYS recurses into children, even through objects that
 * were already frozen by an inner constructor (finding 5: immutability must
 * hold for every candle row, not just the containers).
 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    if (!Object.isFrozen(value)) Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function toFeatureCandles(rows: readonly StructureCandleInput[]): LivePaperCandleInput[] {
  return rows.map((row) => ({
    timestamp: new Date(row.timestamp),
    open: String(row.open),
    high: String(row.high),
    low: String(row.low),
    close: String(row.close),
  }));
}

export function buildCrossStrategySnapshot(
  input: CrossStrategySnapshotInput,
): CrossStrategySnapshot {
  const instrument = input.instrument.trim().toUpperCase();
  const decisionTime = new Date(input.decisionTime);
  const policy = input.structurePolicy ?? STRUCTURE_POLICY_V1;
  const historyProvenance = input.historyProvenance ?? null;

  const m1 = series(
    input.m1,
    1,
    decisionTime,
    Math.max(...CROSS_STRATEGY_M1_WINDOWS),
    M1_STALENESS_MS,
  );
  const m5 = series(input.m5, 5, decisionTime, MIN_M5_STRUCTURE_BARS, M5_STALENESS_MS);
  const m15 = series(input.m15, 15, decisionTime, 30, M15_STALENESS_MS);
  const h1 = series(input.h1, 60, decisionTime, 30, H1_STALENESS_MS);
  const h4 = series(input.h4, 240, decisionTime, 30, H4_STALENESS_MS);

  // Production-identical feature view: the last 60 completed M1 bars plus
  // the same context windows the tactical engine consumes.
  const features = buildM1TacticalFeatures({
    instrument,
    decisionTime,
    m1: toFeatureCandles(m1.candles.slice(-60)),
    m5: toFeatureCandles(m5.candles.slice(-30)),
    m15: toFeatureCandles(m15.candles.slice(-30)),
    h1: toFeatureCandles(h1.candles.slice(-30)),
    h4: toFeatureCandles(h4.candles.slice(-30)),
  });

  const windows: CrossStrategyWindowAnalysis[] = CROSS_STRATEGY_M1_WINDOWS.map((window) => {
    const bars = m1.candles.slice(-window);
    const usable = bars.length >= MIN_WINDOW_BARS[window];
    const contiguous = usable ? isContiguous(bars, 1) : false;
    return {
      window,
      available: usable && contiguous,
      bars: bars.length,
      contiguous,
      analysis: usable && contiguous ? analyzeStructure(bars, policy) : null,
    };
  });

  // Adaptive primary window: the LARGEST structurally usable window whose
  // analysis is non-null, so regime context is preferred over myopia without
  // arbitrarily demanding every window (or every indicator) to agree.
  let primaryWindow: CrossStrategyM1Window | null = null;
  for (const entry of windows) {
    if (entry.available && entry.analysis) primaryWindow = entry.window;
  }

  const m5Structure =
    m5.candles.length >= MIN_M5_STRUCTURE_BARS && isContiguous(m5.candles, 5)
      ? analyzeStructure(m5.candles, policy)
      : null;

  const stalenessReasons: string[] = [];
  if (m1.stale) stalenessReasons.push('M1_STALE');
  if (m5.stale) stalenessReasons.push('M5_STALE');
  if (m15.stale) stalenessReasons.push('M15_STALE');
  if (h1.stale) stalenessReasons.push('H1_STALE');
  if (h4.stale) stalenessReasons.push('H4_STALE');
  if (!features) stalenessReasons.push('FEATURE_CONTEXT_UNAVAILABLE');
  if (primaryWindow == null) stalenessReasons.push('NO_USABLE_M1_STRUCTURE_WINDOW');

  const snapshot: CrossStrategySnapshot = {
    artifact: CROSS_STRATEGY_SNAPSHOT_ARTIFACT,
    instrument,
    decisionTime,
    features,
    m1,
    m5,
    m15,
    h1,
    h4,
    m5Structure,
    windows: Object.freeze(windows),
    primaryWindow,
    provenance: input.provenance,
    spreadEvidence: input.spreadEvidence ?? null,
    historyProvenance,
    fingerprint: fingerprintOf({
      instrument,
      decisionTime,
      m1: m1.candles,
      m5: m5.candles,
      m15: m15.candles,
      h1: h1.candles,
      h4: h4.candles,
      provenance: input.provenance,
      spreadEvidence: input.spreadEvidence ?? null,
      policy,
      historyProvenance,
    }),
    complete: features != null && primaryWindow != null && stalenessReasons.length === 0,
    stalenessReasons,
  };

  return deepFreeze(snapshot);
}

/** Convenience: primary-window structure or the M5 fallback, else null. */
export function primaryStructure(snapshot: CrossStrategySnapshot): StructureAnalysis | null {
  const primary = snapshot.windows.find((w) => w.window === snapshot.primaryWindow);
  return primary?.analysis ?? snapshot.m5Structure;
}
