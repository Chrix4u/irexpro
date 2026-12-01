/**
 * Market-structure analysis for the cross-strategy intelligence engine
 * (2026-12-02). Pure, deterministic functions over COMPLETED candles only.
 *
 * Design invariants (each is pinned by cross-strategy.market-structure.spec.ts):
 *   1. NO LOOK-AHEAD: every function consumes the window exactly as supplied;
 *      tests append arbitrary future candles and assert identical output for
 *      the unchanged prefix.
 *   2. NO REPAINTING: swing points are only reported once `rightBars` candles
 *      have CLOSED beyond the candidate pivot, so a swing can never appear
 *      and then disappear as later candles arrive.
 *   3. NO UNFINISHED-CANDLE LEAKAGE: callers must pass completed candles
 *      (close time <= decision time); `buildCrossStrategySnapshot` enforces
 *      this and tests pin the exclusion of in-progress bars.
 *   4. A WEAK OPPOSING TREND ALONE IS NEVER A CONFIRMED REVERSAL:
 *      `classifyStructure` requires a structural break (BOS/CHoCH) in the
 *      reversal direction plus ATR-normalised displacement plus at least one
 *      independent corroboration (divergence, failed breakout or liquidity
 *      sweep). Exhaustion evidence alone yields at most PULLBACK_IN_TREND.
 */

export interface StructureCandleInput {
  timestamp: string | Date;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
}

export interface NormalizedCandle {
  timestamp: number; // epoch ms of bar OPEN time
  open: number;
  high: number;
  low: number;
  close: number;
}

export type TrendState = 'UPTREND' | 'DOWNTREND' | 'RANGE' | 'UNDEFINED';

export type SwingKind = 'HIGH' | 'LOW';
export type SwingLabelKind = 'HH' | 'HL' | 'LH' | 'LL';

export interface SwingPoint {
  index: number;
  timestamp: number;
  kind: SwingKind;
  price: number;
}

export interface SwingLabel {
  kind: SwingLabelKind;
  point: SwingPoint;
  previous: SwingPoint;
}

export type StructureEventType = 'BOS_BULLISH' | 'BOS_BEARISH' | 'CHOCH_BULLISH' | 'CHOCH_BEARISH';

export interface StructureEvent {
  type: StructureEventType;
  index: number;
  brokenLevel: number;
  close: number;
}

export type StructureClassification =
  | 'TREND_CONTINUATION'
  | 'REVERSAL_CONFIRMED'
  | 'PULLBACK_IN_TREND'
  | 'CONSOLIDATION'
  | 'LIQUIDITY_SWEEP'
  | 'UNDEFINED';

export type StructureDirection = 'LONG' | 'SHORT' | 'NEUTRAL';

export interface RsiDivergence {
  type: 'BULLISH_REGULAR' | 'BEARISH_REGULAR' | 'NONE';
  firstSwingIndex: number;
  secondSwingIndex: number;
  priceDelta: number;
  rsiDelta: number;
}

export interface FailedBreakoutEvidence {
  side: 'UP' | 'DOWN';
  /** Wick excursion beyond the referenced extreme, in ATR units. */
  wickBeyondAtr: number;
  index: number;
}

export interface LiquiditySweepEvidence {
  side: 'UP' | 'DOWN';
  wickBeyondAtr: number;
  /** True when the candle CLOSED back inside the swept range. */
  closedBackInside: boolean;
  index: number;
}

export interface ExhaustionEvidence {
  /** 0 (fresh) .. 1 (fully exhausted), from independent factors. */
  score: number;
  factors: string[];
}

export interface StructureAnalysis {
  windowBars: number;
  atr: number;
  swings: SwingPoint[];
  swingLabels: SwingLabel[];
  trendState: TrendState;
  structureEvents: StructureEvent[];
  lastBos: StructureEvent | null;
  lastChoch: StructureEvent | null;
  displacementAtr: number;
  /** Signed path efficiency over the last ~30 candles. */
  efficiency: number;
  rangeCompression: number;
  supportLevels: number[];
  resistanceLevels: number[];
  retestDistanceAtr: number | null;
  failedBreakout: FailedBreakoutEvidence | null;
  liquiditySweep: LiquiditySweepEvidence | null;
  divergence: RsiDivergence;
  exhaustion: ExhaustionEvidence;
  classification: StructureClassification;
  classificationDirection: StructureDirection;
  classificationReasons: string[];
}

export interface StructurePolicy {
  swingLeftBars: number;
  swingRightBars: number;
  /** Minimum swing labels (HH/HL/LH/LL) before a trend state is declared. */
  minLabelsForTrend: number;
  /** ATR-normalised displacement required for a structural break to count. */
  minDisplacementAtr: number;
  /** How recent (in bars) a structural break must be to drive classification. */
  structureFreshnessBars: number;
  /** Recent-range / (ATR * sqrt(bars)) below which the window is a consolidation. */
  consolidationCompression: number;
  /** Minimum wick excursion (ATR) for a failed breakout / liquidity sweep. */
  minSweepWickAtr: number;
  /** Exhaustion factor thresholds. */
  exhaustionExtensionAtr: number;
  exhaustionRunBars: number;
}

export const STRUCTURE_POLICY_V1: Readonly<StructurePolicy> = Object.freeze({
  swingLeftBars: 2,
  swingRightBars: 2,
  minLabelsForTrend: 2,
  minDisplacementAtr: 0.35,
  structureFreshnessBars: 12,
  consolidationCompression: 0.55,
  minSweepWickAtr: 0.3,
  exhaustionExtensionAtr: 1.4,
  exhaustionRunBars: 5,
});

const RSI_PERIOD = 14;
const EFFICIENCY_LOOKBACK = 30;
const SUPPORT_RESISTANCE_LEVELS = 3;

function num(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

export function normalizeCandles(rows: readonly StructureCandleInput[]): NormalizedCandle[] | null {
  const out: NormalizedCandle[] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const timestamp = new Date(row.timestamp).getTime();
    const open = num(row.open);
    const high = num(row.high);
    const low = num(row.low);
    const close = num(row.close);
    if (
      !Number.isFinite(timestamp) ||
      timestamp <= previous ||
      ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0) ||
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      high < low
    ) {
      return null;
    }
    out.push({ timestamp, open, high, low, close });
    previous = timestamp;
  }
  return out;
}

function atr(candles: NormalizedCandle[], period = 14): number {
  if (candles.length <= period) return Number.NaN;
  let value = 0;
  for (let index = 1; index <= period; index += 1) {
    const c = candles[index]!;
    const p = candles[index - 1]!;
    value += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  }
  value /= period;
  for (let index = period + 1; index < candles.length; index += 1) {
    const c = candles[index]!;
    const p = candles[index - 1]!;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    value = (value * (period - 1) + tr) / period;
  }
  return value;
}

function rsiSeries(candles: NormalizedCandle[], period = RSI_PERIOD): number[] {
  const out = new Array<number>(candles.length).fill(Number.NaN);
  if (candles.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let index = 1; index <= period; index += 1) {
    const delta = candles[index]!.close - candles[index - 1]!.close;
    if (delta >= 0) gain += delta;
    else loss -= delta;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? (gain > 0 ? 100 : 50) : 100 - 100 / (1 + gain / loss);
  for (let index = period + 1; index < candles.length; index += 1) {
    const delta = candles[index]!.close - candles[index - 1]!.close;
    gain = (gain * (period - 1) + Math.max(0, delta)) / period;
    loss = (loss * (period - 1) + Math.max(0, -delta)) / period;
    out[index] = loss === 0 ? (gain > 0 ? 100 : 50) : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/**
 * Confirmed fractal swings. A swing high at index i requires `leftBars`
 * strictly-lower highs before it and `rightBars` lower-or-equal highs after
 * it (first-wins tie-break), so the swing is only knowable once the right
 * bars have closed — this is what makes the detector non-repainting.
 */
export function detectSwings(candles: NormalizedCandle[], policy: StructurePolicy): SwingPoint[] {
  const { swingLeftBars: left, swingRightBars: right } = policy;
  const swings: SwingPoint[] = [];
  for (let index = left; index + right < candles.length; index += 1) {
    const candle = candles[index]!;
    let isHigh = true;
    let isLow = true;
    for (let offset = 1; offset <= left && (isHigh || isLow); offset += 1) {
      const other = candles[index - offset]!;
      if (other.high >= candle.high) isHigh = false;
      if (other.low <= candle.low) isLow = false;
    }
    for (let offset = 1; offset <= right && (isHigh || isLow); offset += 1) {
      const other = candles[index + offset]!;
      if (other.high > candle.high) isHigh = false;
      if (other.low < candle.low) isLow = false;
    }
    if (isHigh && isLow) {
      // Doji-like pivot: report as the kind of the stronger wick.
      const upper = candle.high - Math.max(candle.open, candle.close);
      const lower = Math.min(candle.open, candle.close) - candle.low;
      swings.push({
        index,
        timestamp: candle.timestamp,
        kind: upper >= lower ? 'HIGH' : 'LOW',
        price: upper >= lower ? candle.high : candle.low,
      });
    } else if (isHigh) {
      swings.push({ index, timestamp: candle.timestamp, kind: 'HIGH', price: candle.high });
    } else if (isLow) {
      swings.push({ index, timestamp: candle.timestamp, kind: 'LOW', price: candle.low });
    }
  }
  return swings;
}

/** Label consecutive same-kind swings as HH/HL/LH/LL. */
export function labelSwings(swings: SwingPoint[]): SwingLabel[] {
  const labels: SwingLabel[] = [];
  let lastHigh: SwingPoint | null = null;
  let lastLow: SwingPoint | null = null;
  for (const swing of swings) {
    if (swing.kind === 'HIGH') {
      if (lastHigh) {
        labels.push({
          kind: swing.price > lastHigh.price ? 'HH' : 'LH',
          point: swing,
          previous: lastHigh,
        });
      }
      lastHigh = swing;
    } else {
      if (lastLow) {
        labels.push({
          kind: swing.price > lastLow.price ? 'HL' : 'LL',
          point: swing,
          previous: lastLow,
        });
      }
      lastLow = swing;
    }
  }
  return labels;
}

/**
 * Trend state from the PRICE DELTAS of the last two confirmed swing highs
 * and the last two confirmed swing lows. UPTREND = higher high AND higher
 * low; DOWNTREND = lower high AND lower low; equal or conflicting deltas are
 * a RANGE. Price deltas (not the HH/HL letters) make exactly-equal swing
 * prices a RANGE instead of a false trend.
 */
export function classifyTrendState(labels: SwingLabel[], policy: StructurePolicy): TrendState {
  const minPairs = Math.max(2, policy.minLabelsForTrend);
  const highLabels = labels.filter((l) => l.point.kind === 'HIGH').slice(-minPairs);
  const lowLabels = labels.filter((l) => l.point.kind === 'LOW').slice(-minPairs);
  if (highLabels.length < minPairs || lowLabels.length < minPairs) return 'UNDEFINED';
  const deltaHigh = highLabels[highLabels.length - 1]!.point.price - highLabels[0]!.point.price;
  const deltaLow = lowLabels[lowLabels.length - 1]!.point.price - lowLabels[0]!.point.price;
  if (deltaHigh > 0 && deltaLow > 0) return 'UPTREND';
  if (deltaHigh < 0 && deltaLow < 0) return 'DOWNTREND';
  return 'RANGE';
}

/**
 * Structural events: break of structure (close beyond the last same-side
 * confirmed swing) and change of character (close beyond the last swing that
 * DEFENDED the prevailing trend). Every event is discovered at the closing
 * candle that produced it, never before.
 */
export function detectStructureEvents(
  candles: NormalizedCandle[],
  swings: SwingPoint[],
): StructureEvent[] {
  const events: StructureEvent[] = [];
  let lastHigh: SwingPoint | null = null;
  let lastLow: SwingPoint | null = null;
  let trend: 'UP' | 'DOWN' | null = null;
  let swingCursor = 0;

  for (let index = 0; index < candles.length; index += 1) {
    // Swings become KNOWABLE only after their right bars close: admit a swing
    // into the reference set once the current index has passed it.
    while (swingCursor < swings.length && swings[swingCursor]!.index < index) {
      const swing = swings[swingCursor]!;
      if (swing.kind === 'HIGH') lastHigh = swing;
      else lastLow = swing;
      swingCursor += 1;
    }
    const close = candles[index]!.close;
    if (lastHigh && close > lastHigh.price) {
      const type = trend === 'DOWN' ? 'CHOCH_BULLISH' : 'BOS_BULLISH';
      events.push({ type, index, brokenLevel: lastHigh.price, close });
      trend = 'UP';
      // Consume the broken level so the same close cannot re-emit it.
      lastHigh = null;
    } else if (lastLow && close < lastLow.price) {
      const type = trend === 'UP' ? 'CHOCH_BEARISH' : 'BOS_BEARISH';
      events.push({ type, index, brokenLevel: lastLow.price, close });
      trend = 'DOWN';
      lastLow = null;
    }
  }
  return events;
}

export function detectDivergence(swings: SwingPoint[], rsi: number[]): RsiDivergence {
  const recent = swings.slice(-6);
  const lows = recent.filter((s) => s.kind === 'LOW').slice(-2);
  const highs = recent.filter((s) => s.kind === 'HIGH').slice(-2);
  if (lows.length === 2) {
    const [first, second] = lows as [SwingPoint, SwingPoint];
    const firstRsi = rsi[first.index] ?? Number.NaN;
    const secondRsi = rsi[second.index] ?? Number.NaN;
    if (Number.isFinite(firstRsi) && Number.isFinite(secondRsi)) {
      if (second.price < first.price && secondRsi > firstRsi) {
        return {
          type: 'BULLISH_REGULAR',
          firstSwingIndex: first.index,
          secondSwingIndex: second.index,
          priceDelta: second.price - first.price,
          rsiDelta: secondRsi - firstRsi,
        };
      }
    }
  }
  if (highs.length === 2) {
    const [first, second] = highs as [SwingPoint, SwingPoint];
    const firstRsi = rsi[first.index] ?? Number.NaN;
    const secondRsi = rsi[second.index] ?? Number.NaN;
    if (Number.isFinite(firstRsi) && Number.isFinite(secondRsi)) {
      if (second.price > first.price && secondRsi < firstRsi) {
        return {
          type: 'BEARISH_REGULAR',
          firstSwingIndex: first.index,
          secondSwingIndex: second.index,
          priceDelta: second.price - first.price,
          rsiDelta: secondRsi - firstRsi,
        };
      }
    }
  }
  return { type: 'NONE', firstSwingIndex: -1, secondSwingIndex: -1, priceDelta: 0, rsiDelta: 0 };
}

/**
 * Failed breakout and liquidity sweep detection on the most recent candle
 * against the prior-window extreme. A sweep requires the wick to exceed the
 * extreme by `minSweepWickAtr` ATR units; a failed breakout additionally
 * requires the candle to CLOSE back inside the swept level.
 */
function detectSweep(
  candles: NormalizedCandle[],
  policy: StructurePolicy,
  atrValue: number,
): { failedBreakout: FailedBreakoutEvidence | null; sweep: LiquiditySweepEvidence | null } {
  if (candles.length < 6 || !Number.isFinite(atrValue) || atrValue <= 0) {
    return { failedBreakout: null, sweep: null };
  }
  const lookback = candles.slice(0, -1).slice(-20);
  if (lookback.length < 5) return { failedBreakout: null, sweep: null };
  const priorHigh = Math.max(...lookback.map((c) => c.high));
  const priorLow = Math.min(...lookback.map((c) => c.low));
  const latest = candles[candles.length - 1]!;

  const upWick = latest.high - priorHigh;
  const downWick = priorLow - latest.low;
  // A wick beyond the extreme whose close STAYS beyond is a genuine
  // breakout, not a sweep: only a close back inside the swept level is a
  // liquidity rejection. Prefer the larger qualifying excursion.
  const upSweep = upWick >= policy.minSweepWickAtr * atrValue && latest.close < priorHigh;
  const downSweep = downWick >= policy.minSweepWickAtr * atrValue && latest.close > priorLow;
  if (upSweep && (!downSweep || upWick >= downWick)) {
    return {
      failedBreakout: { side: 'UP', wickBeyondAtr: upWick / atrValue, index: candles.length - 1 },
      sweep: {
        side: 'UP',
        wickBeyondAtr: upWick / atrValue,
        closedBackInside: true,
        index: candles.length - 1,
      },
    };
  }
  if (downSweep) {
    return {
      failedBreakout: {
        side: 'DOWN',
        wickBeyondAtr: downWick / atrValue,
        index: candles.length - 1,
      },
      sweep: {
        side: 'DOWN',
        wickBeyondAtr: downWick / atrValue,
        closedBackInside: true,
        index: candles.length - 1,
      },
    };
  }
  return { failedBreakout: null, sweep: null };
}

function directionalRun(candles: NormalizedCandle[]): number {
  let run = 0;
  for (let index = candles.length - 1; index > 0 && run < 12; index -= 1) {
    const delta = candles[index]!.close - candles[index - 1]!.close;
    if (delta === 0) break;
    const sign = delta > 0 ? 1 : -1;
    if (run === 0 || Math.sign(run) === sign) run += sign;
    else break;
  }
  return run;
}

function efficiency(candles: NormalizedCandle[]): number {
  const window = candles.slice(-(EFFICIENCY_LOOKBACK + 1));
  if (window.length < 2) return 0;
  let path = 0;
  for (let index = 1; index < window.length; index += 1) {
    path += Math.abs(window[index]!.close - window[index - 1]!.close);
  }
  if (path <= 0) return 0;
  return Math.max(-1, Math.min(1, (window[window.length - 1]!.close - window[0]!.close) / path));
}

function ema(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const alpha = 2 / (period + 1);
  const out = [values[0]!];
  for (let index = 1; index < values.length; index += 1) {
    out.push(values[index]! * alpha + out[index - 1]! * (1 - alpha));
  }
  return out;
}

function exhaustionEvidence(
  candles: NormalizedCandle[],
  atrValue: number,
  policy: StructurePolicy,
): ExhaustionEvidence {
  const factors: string[] = [];
  if (!Number.isFinite(atrValue) || atrValue <= 0 || candles.length < 8) {
    return { score: 0, factors };
  }
  const closes = candles.map((c) => c.close);
  const ema21 = ema(closes, 21).at(-1)!;
  const extension = Math.abs(closes.at(-1)! - ema21) / atrValue;
  const run = directionalRun(candles.slice(-Math.max(8, policy.exhaustionRunBars + 3)));
  const runLength = Math.abs(run);
  const recentBodies = candles.slice(-3);
  const priorBodies = candles.slice(-8, -3);
  const meanBody = (rows: NormalizedCandle[]) =>
    rows.reduce((sum, c) => sum + Math.abs(c.close - c.open), 0) / Math.max(1, rows.length);
  const bodyContraction =
    priorBodies.length > 0 && meanBody(priorBodies) > 0
      ? meanBody(recentBodies) / meanBody(priorBodies)
      : 1;
  const eff = efficiency(candles);

  let score = 0;
  if (extension >= policy.exhaustionExtensionAtr) {
    score += 0.35;
    factors.push(`EXTENSION_${extension.toFixed(2)}ATR`);
  }
  if (runLength >= policy.exhaustionRunBars) {
    score += 0.3;
    factors.push(`DIRECTIONAL_RUN_${runLength}`);
  }
  if (bodyContraction < 0.6) {
    score += 0.2;
    factors.push(`BODY_CONTRACTION_${bodyContraction.toFixed(2)}`);
  }
  if (Math.abs(eff) < 0.2) {
    score += 0.15;
    factors.push(`LOW_EFFICIENCY_${eff.toFixed(2)}`);
  }
  return { score: Math.max(0, Math.min(1, score)), factors };
}

function levelsFromSwings(swings: SwingPoint[], kind: SwingKind): number[] {
  return swings
    .filter((s) => s.kind === kind)
    .slice(-SUPPORT_RESISTANCE_LEVELS)
    .map((s) => s.price)
    .reverse();
}

function retestDistance(
  candles: NormalizedCandle[],
  events: StructureEvent[],
  atrValue: number,
): number | null {
  const lastEvent = events.at(-1);
  if (!lastEvent || !Number.isFinite(atrValue) || atrValue <= 0) return null;
  const close = candles.at(-1)!.close;
  return Math.abs(close - lastEvent.brokenLevel) / atrValue;
}

/**
 * Top-level classification. Reversal confirmation is deliberately the
 * STRICTEST label: structural break in the reversal direction (CHoCH or BOS
 * against the prior trend) + displacement + independent corroboration.
 * Weakness of the old trend alone can never produce REVERSAL_CONFIRMED.
 */
function classifyStructure(input: {
  candles: NormalizedCandle[];
  policy: StructurePolicy;
  trendState: TrendState;
  events: StructureEvent[];
  atrValue: number;
  displacementAtr: number;
  rangeCompression: number;
  failedBreakout: FailedBreakoutEvidence | null;
  sweep: LiquiditySweepEvidence | null;
  divergence: RsiDivergence;
  exhaustion: ExhaustionEvidence;
}): { classification: StructureClassification; direction: StructureDirection; reasons: string[] } {
  const {
    candles,
    policy,
    trendState,
    events,
    displacementAtr,
    rangeCompression,
    failedBreakout,
    sweep,
    divergence,
    exhaustion,
  } = input;
  const reasons: string[] = [];
  const lastIndex = candles.length - 1;
  const lastEvent = events.at(-1) ?? null;
  const freshEvent =
    lastEvent != null && lastIndex - lastEvent.index <= policy.structureFreshnessBars;
  const displacementFor = (direction: 'BULLISH' | 'BEARISH'): boolean => {
    const signed = displacementAtr * (direction === 'BULLISH' ? 1 : -1);
    return signed >= policy.minDisplacementAtr;
  };
  const corroborated = (direction: 'BULLISH' | 'BEARISH'): string[] => {
    const found: string[] = [];
    if (divergence.type === (direction === 'BULLISH' ? 'BULLISH_REGULAR' : 'BEARISH_REGULAR')) {
      found.push('RSI_DIVERGENCE');
    }
    if (failedBreakout && failedBreakout.side === (direction === 'BULLISH' ? 'DOWN' : 'UP')) {
      // A failed breakout of the prior extreme rejects the OLD move: a failed
      // DOWN-side breakout (sellers rejected the lows) corroborates BULLISH.
      found.push('FAILED_BREAKOUT');
    }
    if (
      sweep &&
      sweep.side === (direction === 'BULLISH' ? 'DOWN' : 'UP') &&
      sweep.closedBackInside
    ) {
      found.push('LIQUIDITY_SWEEP_REJECTION');
    }
    return found;
  };

  // 1. Liquidity sweep dominates when the wick excursion is decisive, the
  //    close returned inside and no fresh structural break followed it.
  if (
    sweep &&
    sweep.closedBackInside &&
    (!lastEvent || lastIndex - lastEvent.index > policy.structureFreshnessBars)
  ) {
    reasons.push(`SWEEP_${sweep.side}_WICK_${sweep.wickBeyondAtr.toFixed(2)}ATR_CLOSE_BACK_INSIDE`);
    return {
      classification: 'LIQUIDITY_SWEEP',
      direction: sweep.side === 'DOWN' ? 'LONG' : 'SHORT',
      reasons,
    };
  }

  // 2. Confirmed reversal: fresh structural break against the prior trend
  //    WITH displacement and independent corroboration.
  if (lastEvent && freshEvent) {
    const bullishReversalEvent =
      lastEvent.type === 'CHOCH_BULLISH' || lastEvent.type === 'BOS_BULLISH';
    const bearishReversalEvent =
      lastEvent.type === 'CHOCH_BEARISH' || lastEvent.type === 'BOS_BEARISH';
    if (
      bullishReversalEvent &&
      (trendState === 'DOWNTREND' || lastEvent.type === 'CHOCH_BULLISH')
    ) {
      const corroborations = corroborated('BULLISH');
      if (displacementFor('BULLISH') && corroborations.length > 0) {
        reasons.push(`STRUCTURE_BREAK_${lastEvent.type}`);
        reasons.push(`DISPLACEMENT_${displacementAtr.toFixed(2)}ATR`);
        reasons.push(...corroborations);
        return { classification: 'REVERSAL_CONFIRMED', direction: 'LONG', reasons };
      }
      if (displacementFor('BULLISH') && corroborations.length === 0) {
        reasons.push('STRUCTURE_BREAK_WITHOUT_CORROBORATION');
      }
    }
    if (bearishReversalEvent && (trendState === 'UPTREND' || lastEvent.type === 'CHOCH_BEARISH')) {
      const corroborations = corroborated('BEARISH');
      if (displacementFor('BEARISH') && corroborations.length > 0) {
        reasons.push(`STRUCTURE_BREAK_${lastEvent.type}`);
        reasons.push(`DISPLACEMENT_${(-displacementAtr).toFixed(2)}ATR`);
        reasons.push(...corroborations);
        return { classification: 'REVERSAL_CONFIRMED', direction: 'SHORT', reasons };
      }
      if (displacementFor('BEARISH') && corroborations.length === 0) {
        reasons.push('STRUCTURE_BREAK_WITHOUT_CORROBORATION');
      }
    }
  }

  // 3. Trend continuation: trend intact + fresh WITH-trend structural break
  //    and displacement, without exhaustion dominance.
  if (
    lastEvent &&
    freshEvent &&
    ((trendState === 'UPTREND' && lastEvent.type === 'BOS_BULLISH') ||
      (trendState === 'DOWNTREND' && lastEvent.type === 'BOS_BEARISH'))
  ) {
    const direction: StructureDirection = trendState === 'UPTREND' ? 'LONG' : 'SHORT';
    if (exhaustion.score < 0.6) {
      reasons.push(`TREND_${trendState}_BOS_FRESH`);
      reasons.push(`EXHAUSTION_${exhaustion.score.toFixed(2)}`);
      return { classification: 'TREND_CONTINUATION', direction, reasons };
    }
    reasons.push(`TREND_${trendState}_BOS_FRESH_BUT_EXHAUSTED_${exhaustion.score.toFixed(2)}`);
    return { classification: 'PULLBACK_IN_TREND', direction: 'NEUTRAL', reasons };
  }

  // 4. Pullback in trend: trend intact, counter-move present, but NO fresh
  //    structural break against the trend. Exhaustion alone (the "weak
  //    opposing trend" case) also lands here, never in REVERSAL_CONFIRMED.
  if (trendState === 'UPTREND' || trendState === 'DOWNTREND') {
    reasons.push(`TREND_${trendState}_INTACT_NO_FRESH_COUNTER_BREAK`);
    if (exhaustion.score >= 0.5) {
      reasons.push(`EXHAUSTION_${exhaustion.score.toFixed(2)}_SUPPORTIVE_NOT_SUFFICIENT`);
    }
    return { classification: 'PULLBACK_IN_TREND', direction: 'NEUTRAL', reasons };
  }

  // 5. Consolidation: compressed recent range relative to ATR diffusion.
  if (Number.isFinite(rangeCompression) && rangeCompression <= policy.consolidationCompression) {
    reasons.push(`RANGE_COMPRESSION_${rangeCompression.toFixed(2)}`);
    return { classification: 'CONSOLIDATION', direction: 'NEUTRAL', reasons };
  }

  reasons.push('NO_DOMINANT_STRUCTURE_EVIDENCE');
  return { classification: 'UNDEFINED', direction: 'NEUTRAL', reasons };
}

/** Full structural analysis of one completed-candle window. */
export function analyzeStructure(
  rows: readonly StructureCandleInput[],
  policy: StructurePolicy = STRUCTURE_POLICY_V1,
): StructureAnalysis | null {
  const candles = normalizeCandles(rows);
  if (!candles || candles.length < 12) return null;
  const atrValue = atr(candles);
  if (!Number.isFinite(atrValue) || atrValue <= 0) return null;

  const swings = detectSwings(candles, policy);
  const swingLabels = labelSwings(swings);
  const trendState = classifyTrendState(swingLabels, policy);
  const events = detectStructureEvents(candles, swings);
  const rsi = rsiSeries(candles);
  const divergence = detectDivergence(swings, rsi);
  const { failedBreakout, sweep } = detectSweep(candles, policy, atrValue);

  const latest = candles.at(-1)!;
  const displacementPrice = latest.close - candles.at(-2)!.close;
  const displacementAtr = displacementPrice / atrValue;
  const efficiencyValue = efficiency(candles);

  const recentWindow = candles.slice(-30);
  const recentHigh = Math.max(...recentWindow.map((c) => c.high));
  const recentLow = Math.min(...recentWindow.map((c) => c.low));
  const expectedDiffusion = atrValue * Math.sqrt(Math.max(1, recentWindow.length));
  const rangeCompression = expectedDiffusion > 0 ? (recentHigh - recentLow) / expectedDiffusion : 1;

  const exhaustion = exhaustionEvidence(candles, atrValue, policy);
  const classification = classifyStructure({
    candles,
    policy,
    trendState,
    events,
    atrValue,
    displacementAtr,
    rangeCompression,
    failedBreakout,
    sweep,
    divergence,
    exhaustion,
  });

  return {
    windowBars: candles.length,
    atr: atrValue,
    swings,
    swingLabels,
    trendState,
    structureEvents: events,
    lastBos: events.filter((e) => e.type.startsWith('BOS')).at(-1) ?? null,
    lastChoch: events.filter((e) => e.type.startsWith('CHOCH')).at(-1) ?? null,
    displacementAtr,
    efficiency: efficiencyValue,
    rangeCompression,
    supportLevels: levelsFromSwings(swings, 'LOW'),
    resistanceLevels: levelsFromSwings(swings, 'HIGH'),
    retestDistanceAtr: retestDistance(candles, events, atrValue),
    failedBreakout,
    liquiditySweep: sweep,
    divergence,
    exhaustion,
    classification: classification.classification,
    classificationDirection: classification.direction,
    classificationReasons: classification.reasons,
  };
}
