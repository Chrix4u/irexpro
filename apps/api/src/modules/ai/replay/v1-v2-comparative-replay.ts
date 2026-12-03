/**
 * V1 vs V2 matched historical comparative replay (2026-12-02 V2 challenger
 * directive, sections 7 and 9).
 *
 * Purpose: an independently reproducible comparison between the V1 production
 * tactical route and the V2 cross-strategy arbiter on IDENTICAL market inputs,
 * with realistic costs, chronological walk-forward folds and an untouched
 * holdout period.
 *
 * Fairness contract:
 *   - Both engines consume the SAME immutable snapshot at the SAME decision
 *     time. V1 = `buildM1TacticalCandidates` + `classifyM1TacticalRoute`
 *     (the production route classifier). V2 = `evaluateAllStrategies` +
 *     `arbitrateCrossStrategy` (the challenger).
 *   - Every authorized decision is simulated with the SAME execution model:
 *     entry at the next bar's executable side, ATR stop, R target, SL-first
 *     conservative fills, spread + commission + slippage. Swap is NOT modelled
 *     and is reported as missing evidence.
 *   - No future candle is ever visible to a decision: the snapshot builder
 *     admits only candles that closed at or before the decision time, and the
 *     outcome walk starts at the NEXT bar.
 *
 * Honesty contract:
 *   - Every simulated figure is labelled SIMULATED, never broker performance.
 *   - The observed DEMO cohort is reported separately and is never mixed with
 *     simulated counterfactuals.
 *   - Missing evidence (swap, tick data, private ledger) is reported, not
 *     imputed.
 */

import { replayPairedDirection, type PairedDirectionOutcome } from './paired-direction-replay';
import { buildCrossStrategySnapshot } from '../cross-strategy/cross-strategy-snapshot';
import { evaluateAllStrategies, EVALUATOR_POLICY_V1 } from '../cross-strategy/strategy-evaluators';
import {
  CONTINUATION_POLICY_V1,
  type ContinuationPolicy,
  type ContinuationFeatures,
} from '../cross-strategy/continuation-intelligence';
import {
  arbitrateCrossStrategy,
  CROSS_STRATEGY_ARBITER_VERSION,
} from '../cross-strategy/cross-strategy-arbiter';
import { assessMarketRegime, REGIME_POLICY_V1 } from '../cross-strategy/market-regime';
import { scoreDirectionalModel } from '../cross-strategy/directional-model';
import { buildM1TacticalCandidates, M1_TACTICAL_POLICY_V2 } from '../m1-tactical-candidate';
import { classifyM1TacticalRoute } from '../m1-tactical-route';
import type { StructureCandleInput } from '../cross-strategy/market-structure';
import type { AdaptiveMarketSession } from '../adaptive-market-state';

export const COMPARATIVE_REPLAY_VERSION = 'v1-v2-comparative-replay-v1';

export type EngineId =
  | 'V1_PRODUCTION_ROUTE'
  | 'V2_CROSS_STRATEGY_ARBITER'
  | 'V2_TRAINED_MODEL_GATE';

export type ReplayPhase = 'WALK_FORWARD_FOLD' | 'UNTOUCHED_HOLDOUT';

export interface ComparativeSeries {
  instrument: string;
  /** M1 candles, ascending, completed. */
  m1: StructureCandleInput[];
  /** Observed spread in price units (median of the source window). */
  spreadPrice: number;
}

export interface ComparativeReplayInput {
  series: ComparativeSeries[];
  /** Decision grid spacing in minutes (independent samples, not every bar). */
  decisionStepMinutes: number;
  /** Maximum bars an outcome is walked before a time exit. */
  horizonBars: number;
  commissionPerLotRoundTurnUsd: number;
  /** Slippage in pips applied on each side. */
  slippagePips: number;
  /** Fixed notional in standard lots for every simulated trade. */
  lots: number;
  walkForward: {
    folds: Array<{ label: string; from: string; to: string }>;
    holdout: { label: string; from: string; to: string };
  };
  provenance: 'BROKER_NATIVE' | 'VERIFIED_THIRD_PARTY' | 'SYNTHETIC';
  /** Ablation: zero-weight a named continuation feature for V2. */
  ablationFeature?: string | null;
}
export interface SimulatedTrade {
  engine: EngineId;
  instrument: string;
  decisionTime: string;
  direction: 'BUY' | 'SELL';
  family: string | null;
  phase: ReplayPhase;
  fold: string;
  session: AdaptiveMarketSession | null;
  regime: string | null;
  confidence: number | null;
  entryPrice: number;
  exitPrice: number;
  exitReason: 'STOP' | 'TARGET' | 'TIME';
  barsHeld: number;
  lots: number;
  grossPnlUsd: number;
  commissionUsd: number;
  slippageUsd: number;
  /** Spread paid on the round turn, in USD. */
  spreadCostUsd: number;
  netPnlUsd: number;
  /** Maximum favourable excursion in R. */
  mfeR: number;
  /** Maximum adverse excursion in R. */
  maeR: number;
  /** Profit giveback: MFE minus realised R (>= 0). */
  givebackR: number;
  /** Realised R multiple. */
  realizedR: number;
}

export interface DecisionAudit {
  engine: EngineId;
  instrument: string;
  decisionTime: string;
  decision: string;
  outcome: string | null;
  family: string | null;
  confidence: number | null;
  phase: ReplayPhase;
  fold: string;
  regime: string | null;
  session: AdaptiveMarketSession | null;
  /** Direction matched the forward move over the accuracy horizon. */
  directionCorrect: boolean | null;
}

export interface EngineMetrics {
  engine: EngineId;
  phase: ReplayPhase;
  opportunities: number;
  simulatedTrades: number;
  abstentions: number;
  waits: number;
  wins: number;
  losses: number;
  grossPnlUsd: number;
  netPnlUsd: number;
  commissionUsd: number;
  slippageUsd: number;
  spreadCostUsd: number;
  profitFactor: number | null;
  /** Per-trade Sharpe (mean / standard deviation of net P&L). */
  sharpePerTrade: number | null;
  /** Annualised from the study window's actual duration. */
  sharpeAnnualized: number | null;
  maxDrawdownUsd: number;
  expectancyUsd: number | null;
  expectancyR: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  avgGivebackR: number | null;
  winRate: number | null;
  /** Weighted share of trades where the realised direction matched the move. */
  balancedAccuracy: number | null;
  /** Per-strategy (family/route) breakdown. */
  byFamily: Array<{
    family: string;
    trades: number;
    netPnlUsd: number;
    profitFactor: number | null;
  }>;
  byInstrument: Array<{
    instrument: string;
    trades: number;
    netPnlUsd: number;
    profitFactor: number | null;
  }>;
  byRegime: Array<{
    regime: string;
    trades: number;
    netPnlUsd: number;
    profitFactor: number | null;
  }>;
  bySession: Array<{
    session: string;
    trades: number;
    netPnlUsd: number;
    profitFactor: number | null;
  }>;
  byFold: Array<{ fold: string; trades: number; netPnlUsd: number; positive: boolean }>;
  calibration: Array<{ bucket: string; trades: number; meanConfidence: number; winRate: number }>;
}

export interface ComparativeReplayReport {
  artifact: typeof COMPARATIVE_REPLAY_VERSION;
  generatedAt: string;
  engineVersions: {
    arbiter: typeof CROSS_STRATEGY_ARBITER_VERSION;
    snapshot: string;
    evaluatorPolicy: string;
    v1Policy: string;
  };
  parameters: {
    decisionStepMinutes: number;
    horizonBars: number;
    commissionPerLotRoundTurnUsd: number;
    slippagePips: number;
    lots: number;
    instruments: string[];
    folds: string[];
    holdout: string;
    ablationFeature: string | null;
  };
  provenance: ComparativeReplayInput['provenance'];
  metrics: Record<EngineId, Record<ReplayPhase, EngineMetrics>>;
  decisionCounts: Record<EngineId, Record<string, number>>;
  /**
   * The ACTUAL DEMO cohort (verified Pepperstone statement deals, Nov 2026)
   * for context. It is NOT matched to the simulated grid: different period,
   * different decision process, includes swap. Never subtract it from a
   * simulated figure.
   */
  observedDemoCohortReference: {
    source: string;
    deals: number;
    netPnlUsd: number;
    profitFactorNet: number;
    profitFactorGross: number;
    comparability: 'NOT_MATCHED';
  };
  /** Optional offline comparison; never used by execution authority. */
  pairedDirectionStudy?: {
    quoteBasis: 'ASSUMED_MIDPOINT_FIXED_SPREAD';
    groups: Record<string, PairedDirectionSummary>;
  };
  /** Why decision points were skipped (diagnostics; never silent). */
  skipCounts: Record<string, number>;
  caveats: string[];
  missingEvidence: string[];
}

const MINUTE_MS = 60_000;

/**
 * Build a continuation policy with one feature's weight zeroed. Used only by
 * the ablation harness to measure incremental predictive value; the production
 * policy is never mutated.
 */
export function ablatedContinuationPolicy(
  feature: keyof ContinuationFeatures | null,
): ContinuationPolicy {
  if (!feature) return CONTINUATION_POLICY_V1;
  const weightKeys: Array<keyof ContinuationPolicy['weights']> = [
    'mtfAlignment',
    'momentumPersistence',
    'momentumAcceleration',
    'breakoutQuality',
    'pullbackHealth',
    'volatilityRegime',
  ];
  const weightKey = weightKeys.find((key) => key.toLowerCase() === String(feature).toLowerCase());
  if (!weightKey) return CONTINUATION_POLICY_V1;
  return {
    ...CONTINUATION_POLICY_V1,
    weights: { ...CONTINUATION_POLICY_V1.weights, [weightKey]: 0 },
  };
}

function pipSize(instrument: string): number {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

/** USD value of one pip for one standard lot. */
function pipValueUsd(instrument: string, price: number): number {
  const u = instrument.trim().toUpperCase();
  if (u.endsWith('USD')) return 10;
  // Quote currency is not USD (USDJPY, USDCHF, USDCAD): pip value is
  // pipSize x 100000 units of the quote currency converted at price. JPY's
  // pip is 0.01, so 0.01 x 100000 = 1000 JPY -> 1000/price USD (NOT 10/price,
  // which understates it 100x and inflates commission-in-R 100x).
  const pip = u.endsWith('JPY') ? 0.01 : 0.0001;
  return price > 0 ? (pip * 100000) / price : 10;
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function standardDeviation(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const avg = mean(values)!;
  const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function profitFactorOf(trades: readonly SimulatedTrade[]): number | null {
  const grossWin = trades.reduce((sum, t) => sum + Math.max(0, t.netPnlUsd), 0);
  const grossLoss = trades.reduce((sum, t) => sum + Math.min(0, t.netPnlUsd), 0);
  return grossLoss < 0 ? round(grossWin / -grossLoss, 4) : null;
}

function maxDrawdown(trades: readonly SimulatedTrade[]): number {
  let equity = 0;
  let peak = 0;
  let drawdown = 0;
  for (const trade of trades) {
    equity += trade.netPnlUsd;
    if (equity > peak) peak = equity;
    const current = peak - equity;
    if (current > drawdown) drawdown = current;
  }
  return round(drawdown, 2);
}

function groupMetrics(
  trades: readonly SimulatedTrade[],
  keyOf: (trade: SimulatedTrade) => string | null,
): Array<{ key: string; trades: number; netPnlUsd: number; profitFactor: number | null }> {
  const groups = new Map<string, SimulatedTrade[]>();
  for (const trade of trades) {
    const key = keyOf(trade) ?? 'UNKNOWN';
    const list = groups.get(key) ?? [];
    list.push(trade);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => ({
      key,
      trades: list.length,
      netPnlUsd: round(list.reduce((sum, t) => sum + t.netPnlUsd, 0)),
      profitFactor: profitFactorOf(list),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function aggregateMetrics(
  engine: EngineId,
  phase: ReplayPhase,
  trades: readonly SimulatedTrade[],
  audits: readonly DecisionAudit[],
  windowDays: number,
): EngineMetrics {
  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd < 0);
  const netValues = trades.map((t) => t.netPnlUsd);
  const avg = mean(netValues);
  const sd = standardDeviation(netValues);
  const sharpePerTrade = avg != null && sd != null && sd > 0 ? round(avg / sd, 4) : null;
  const tradesPerYear = windowDays > 0 ? (trades.length / windowDays) * 365.25 : 0;
  const sharpeAnnualized =
    sharpePerTrade != null && tradesPerYear > 0
      ? round(sharpePerTrade * Math.sqrt(tradesPerYear), 4)
      : null;

  // Balanced accuracy over the AUDITED decision grid: recall of up-moves
  // labelled BUY plus recall of down-moves labelled SELL, halved. Directional
  // correctness is measured against the forward price move, NOT against the
  // trade's P&L, so the metric is a directional-accuracy measure.
  let upCorrect = 0;
  let upTotal = 0;
  let downCorrect = 0;
  let downTotal = 0;
  for (const audit of audits) {
    if (audit.directionCorrect == null) continue;
    if (audit.decision === 'BUY') {
      upTotal += 1;
      if (audit.directionCorrect) upCorrect += 1;
    } else if (audit.decision === 'SELL') {
      downTotal += 1;
      if (audit.directionCorrect) downCorrect += 1;
    }
  }
  const recallUp = upTotal > 0 ? upCorrect / upTotal : null;
  const recallDown = downTotal > 0 ? downCorrect / downTotal : null;
  const balancedAccuracy =
    recallUp != null && recallDown != null ? round((recallUp + recallDown) / 2, 4) : null;

  const calibration = [0.5, 0.6, 0.7, 0.8, 0.9, 1.01]
    .map((upper, index) => {
      const lower = index === 0 ? 0 : [0.5, 0.6, 0.7, 0.8, 0.9][index - 1]!;
      const bucket = trades.filter(
        (t) => t.confidence != null && t.confidence >= lower && t.confidence < upper,
      );
      return {
        bucket: `${lower.toFixed(1)}-${upper >= 1 ? '1.0' : upper.toFixed(1)}`,
        trades: bucket.length,
        meanConfidence: bucket.length > 0 ? round(mean(bucket.map((t) => t.confidence!))!, 4) : 0,
        winRate:
          bucket.length > 0
            ? round(bucket.filter((t) => t.netPnlUsd > 0).length / bucket.length, 4)
            : 0,
      };
    })
    .filter((row) => row.trades > 0);

  return {
    engine,
    phase,
    opportunities: audits.length,
    simulatedTrades: trades.length,
    abstentions: audits.filter((a) => a.decision === 'ABSTAIN').length,
    waits: audits.filter((a) => a.decision === 'WAIT_FOR_CONFIRMATION').length,
    wins: wins.length,
    losses: losses.length,
    grossPnlUsd: round(trades.reduce((sum, t) => sum + t.grossPnlUsd, 0)),
    netPnlUsd: round(trades.reduce((sum, t) => sum + t.netPnlUsd, 0)),
    commissionUsd: round(trades.reduce((sum, t) => sum + t.commissionUsd, 0)),
    slippageUsd: round(trades.reduce((sum, t) => sum + t.slippageUsd, 0)),
    spreadCostUsd: round(trades.reduce((sum, t) => sum + t.spreadCostUsd, 0)),
    profitFactor: profitFactorOf(trades),
    sharpePerTrade,
    sharpeAnnualized,
    maxDrawdownUsd: maxDrawdown(trades),
    expectancyUsd: avg != null ? round(avg, 4) : null,
    expectancyR: (() => {
      const rValues = trades.map((t) => t.realizedR);
      const rMean = mean(rValues);
      return rMean != null ? round(rMean, 4) : null;
    })(),
    avgMfeR: (() => {
      const value = mean(trades.map((t) => t.mfeR));
      return value != null ? round(value, 4) : null;
    })(),
    avgMaeR: (() => {
      const value = mean(trades.map((t) => t.maeR));
      return value != null ? round(value, 4) : null;
    })(),
    avgGivebackR: (() => {
      const value = mean(trades.map((t) => t.givebackR));
      return value != null ? round(value, 4) : null;
    })(),
    winRate: trades.length > 0 ? round(wins.length / trades.length, 4) : null,
    balancedAccuracy,
    byFamily: groupMetrics(trades, (t) => t.family).map((row) => ({
      family: row.key,
      trades: row.trades,
      netPnlUsd: row.netPnlUsd,
      profitFactor: row.profitFactor,
    })),
    byInstrument: groupMetrics(trades, (t) => t.instrument).map((row) => ({
      instrument: row.key,
      trades: row.trades,
      netPnlUsd: row.netPnlUsd,
      profitFactor: row.profitFactor,
    })),
    byRegime: groupMetrics(trades, (t) => t.regime).map((row) => ({
      regime: row.key,
      trades: row.trades,
      netPnlUsd: row.netPnlUsd,
      profitFactor: row.profitFactor,
    })),
    bySession: groupMetrics(trades, (t) => t.session).map((row) => ({
      session: row.key,
      trades: row.trades,
      netPnlUsd: row.netPnlUsd,
      profitFactor: row.profitFactor,
    })),
    byFold: [...new Set(trades.map((t) => t.fold))].sort().map((fold) => {
      const foldTrades = trades.filter((t) => t.fold === fold);
      const net = foldTrades.reduce((sum, t) => sum + t.netPnlUsd, 0);
      return {
        fold,
        trades: foldTrades.length,
        netPnlUsd: round(net),
        positive: net > 0,
      };
    }),
    calibration,
  };
}

function phaseOf(
  decisionTime: Date,
  walkForward: ComparativeReplayInput['walkForward'],
): { phase: ReplayPhase; fold: string } | null {
  const ms = decisionTime.getTime();
  for (const fold of walkForward.folds) {
    if (ms >= Date.parse(fold.from) && ms < Date.parse(fold.to)) {
      return { phase: 'WALK_FORWARD_FOLD', fold: fold.label };
    }
  }
  const holdout = walkForward.holdout;
  if (ms >= Date.parse(holdout.from) && ms < Date.parse(holdout.to)) {
    return { phase: 'UNTOUCHED_HOLDOUT', fold: holdout.label };
  }
  return null;
}

function aggregateM1(m1: readonly StructureCandleInput[], minutes: number): StructureCandleInput[] {
  const stepMs = minutes * MINUTE_MS;
  const buckets = new Map<number, { open: number; high: number; low: number; close: number }>();
  for (const row of m1) {
    const openMs = new Date(row.timestamp).getTime();
    if (!Number.isFinite(openMs)) continue;
    const bucket = Math.floor(openMs / stepMs) * stepMs;
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, { open, high, low, close });
    } else {
      existing.high = Math.max(existing.high, high);
      existing.low = Math.min(existing.low, low);
      existing.close = close;
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([openMs, candle]) => ({
      timestamp: new Date(openMs),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    }));
}

/**
 * Last `count` aggregated buckets at or before the decision time. Uses a
 * binary search so a decision early in a long series never receives future
 * buckets (which would be filtered out and leave the series empty).
 */
function tailBefore(
  rows: readonly StructureCandleInput[],
  decisionMs: number,
  count: number,
): StructureCandleInput[] {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const openMs = new Date(rows[mid]!.timestamp).getTime();
    if (openMs <= decisionMs) low = mid + 1;
    else high = mid;
  }
  return rows.slice(Math.max(0, low - count), low);
}

function sessionOf(
  decisionTime: Date,
  features: { session?: AdaptiveMarketSession } | null,
): AdaptiveMarketSession | null {
  if (features?.session) return features.session;
  const hours = decisionTime.getUTCHours();
  if (hours >= 22 || hours < 6) return 'ASIA';
  if (hours >= 6 && hours < 12) return 'LONDON';
  if (hours >= 12 && hours < 21) return 'NEW_YORK';
  return 'ROLLOVER';
}

interface SimulationInput {
  instrument: string;
  direction: 'BUY' | 'SELL';
  decisionIndex: number;
  m1: readonly StructureCandleInput[];
  atr: number;
  spreadPrice: number;
  horizonBars: number;
  commissionPerLotRoundTurnUsd: number;
  slippagePips: number;
  lots: number;
}

function simulate(input: SimulationInput): SimulatedTrade | null {
  const { instrument, direction, m1, atr } = input;
  const pip = pipSize(instrument);
  if (!(atr > 0)) return null;
  const entryIndex = input.decisionIndex + 1;
  if (entryIndex >= m1.length) return null;

  const stopDistance = Math.max(
    atr * M1_TACTICAL_POLICY_V2.stopAtrMultiplier,
    pip * M1_TACTICAL_POLICY_V2.minStopPips,
  );
  const targetDistance = stopDistance * M1_TACTICAL_POLICY_V2.targetR;
  const halfSpread = input.spreadPrice / 2;
  const slippagePrice = input.slippagePips * pip;

  const entryBar = m1[entryIndex]!;
  const entryRaw = Number(entryBar.open);
  const entryPrice =
    direction === 'BUY'
      ? entryRaw + halfSpread + slippagePrice
      : entryRaw - halfSpread - slippagePrice;

  const stopPrice = direction === 'BUY' ? entryPrice - stopDistance : entryPrice + stopDistance;
  const targetPrice =
    direction === 'BUY' ? entryPrice + targetDistance : entryPrice - targetDistance;

  const pipValue = pipValueUsd(instrument, entryPrice) * input.lots;
  const commission = input.commissionPerLotRoundTurnUsd * input.lots;
  const slippageUsd = slippagePrice * 2 * (1 / pip) * pipValue;
  const spreadCostUsd = (input.spreadPrice / pip) * pipValue;

  let mfeR = 0;
  let maeR = 0;
  let exitPrice: number | null = null;
  let exitReason: SimulatedTrade['exitReason'] | null = null;
  let barsHeld = 0;

  for (
    let index = entryIndex;
    index < Math.min(m1.length, entryIndex + input.horizonBars);
    index += 1
  ) {
    const bar = m1[index]!;
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    barsHeld = index - entryIndex + 1;

    const favourable = direction === 'BUY' ? high - entryPrice : entryPrice - low;
    const adverse = direction === 'BUY' ? entryPrice - low : high - entryPrice;
    mfeR = Math.max(mfeR, favourable / stopDistance);
    maeR = Math.max(maeR, adverse / stopDistance);

    // SL-first conservative fill when both levels sit inside one bar.
    const stopHit = direction === 'BUY' ? low <= stopPrice : high >= stopPrice;
    const targetHit = direction === 'BUY' ? high >= targetPrice : low <= targetPrice;
    if (stopHit) {
      exitPrice = stopPrice;
      exitReason = 'STOP';
      break;
    }
    if (targetHit) {
      exitPrice = targetPrice;
      exitReason = 'TARGET';
      break;
    }
    if (index === Math.min(m1.length, entryIndex + input.horizonBars) - 1) {
      exitPrice =
        direction === 'BUY'
          ? close - halfSpread - slippagePrice
          : close + halfSpread + slippagePrice;
      exitReason = 'TIME';
    }
  }

  if (exitPrice == null || exitReason == null) return null;

  const gross = (((exitPrice - entryPrice) * (direction === 'BUY' ? 1 : -1)) / pip) * pipValue;
  const realizedR = ((exitPrice - entryPrice) * (direction === 'BUY' ? 1 : -1)) / stopDistance;
  const givebackR = Math.max(0, mfeR - realizedR);

  return {
    engine: 'V1_PRODUCTION_ROUTE',
    instrument,
    decisionTime: new Date(m1[input.decisionIndex]!.timestamp).toISOString(),
    direction,
    family: null,
    phase: 'WALK_FORWARD_FOLD',
    fold: '',
    session: null,
    regime: null,
    confidence: null,
    entryPrice,
    exitPrice,
    exitReason,
    barsHeld,
    lots: input.lots,
    grossPnlUsd: round(gross),
    commissionUsd: round(commission),
    slippageUsd: round(slippageUsd),
    spreadCostUsd: round(spreadCostUsd),
    netPnlUsd: round(gross - commission - slippageUsd),
    mfeR: round(mfeR, 4),
    maeR: round(maeR, 4),
    givebackR: round(givebackR, 4),
    realizedR: round(realizedR, 4),
  };
}

interface PairedDirectionSummary {
  attempted: number;
  excluded: number;
  matched: number;
  originalBuys: number;
  originalSells: number;
  originalWins: number;
  reversedWins: number;
  originalNetUsd: number;
  reversedNetUsd: number;
  originalNetR: number;
  reversedNetR: number;
  originalWinningUsd: number;
  originalLosingUsd: number;
  reversedWinningUsd: number;
  reversedLosingUsd: number;
}

function addPairedDirection(
  groups: Record<string, PairedDirectionSummary>,
  key: string,
  pair: PairedDirectionOutcome | null,
): void {
  const g = (groups[key] ??= {
    attempted: 0,
    excluded: 0,
    matched: 0,
    originalBuys: 0,
    originalSells: 0,
    originalWins: 0,
    reversedWins: 0,
    originalNetUsd: 0,
    reversedNetUsd: 0,
    originalNetR: 0,
    reversedNetR: 0,
    originalWinningUsd: 0,
    originalLosingUsd: 0,
    reversedWinningUsd: 0,
    reversedLosingUsd: 0,
  });
  g.attempted += 1;
  if (!pair) {
    g.excluded += 1;
    return;
  }
  g.matched += 1;
  if (pair.original.direction === 'BUY') g.originalBuys += 1;
  else g.originalSells += 1;
  g.originalNetUsd += pair.original.netUsd;
  g.reversedNetUsd += pair.reversed.netUsd;
  g.originalNetR += pair.original.netR;
  g.reversedNetR += pair.reversed.netR;
  if (pair.original.netUsd > 0) {
    g.originalWins += 1;
    g.originalWinningUsd += pair.original.netUsd;
  } else g.originalLosingUsd += Math.max(0, -pair.original.netUsd);
  if (pair.reversed.netUsd > 0) {
    g.reversedWins += 1;
    g.reversedWinningUsd += pair.reversed.netUsd;
  } else g.reversedLosingUsd += Math.max(0, -pair.reversed.netUsd);
}

export interface ComparativeRunOptions {
  /** Explicitly opt in to the independent, research-only matched inversion. */
  pairedDirectionStudy?: boolean;
  /** Hard cap on decisions per instrument (runtime guard for research runs). */
  maxDecisionsPerInstrument?: number;
  onProgress?: (processed: number, total: number) => void;
}

/**
 * Run the matched comparison. Deterministic for the same input: no clock reads
 * other than the report timestamp, no randomness, no I/O.
 */
export function runComparativeReplay(
  input: ComparativeReplayInput,
  options: ComparativeRunOptions = {},
): ComparativeReplayReport {
  const trades: SimulatedTrade[] = [];
  const pairedGroups: Record<string, PairedDirectionSummary> = {};
  const audits: DecisionAudit[] = [];
  const decisionCounts: Record<EngineId, Record<string, number>> = {
    V1_PRODUCTION_ROUTE: {},
    V2_CROSS_STRATEGY_ARBITER: {},
    V2_TRAINED_MODEL_GATE: {},
  };
  const skipCounts: Record<string, number> = {};
  const skip = (reason: string): void => {
    skipCounts[reason] = (skipCounts[reason] ?? 0) + 1;
  };

  const researchRegimePolicy = {
    ...REGIME_POLICY_V1,
    allowMissingSpreadEvidence: true,
  };

  let processed = 0;
  const total = input.series.reduce(
    (sum, series) => sum + Math.ceil(series.m1.length / input.decisionStepMinutes),
    0,
  );

  for (const series of input.series) {
    const { instrument } = series;
    const m1 = series.m1;
    // Aggregate the FULL causal history once per instrument; the snapshot
    // builder filters any bucket that had not completed at the decision time.
    const m5All = aggregateM1(m1, 5);
    const m15All = aggregateM1(m1, 15);
    const h1All = aggregateM1(m1, 60);
    const h4All = aggregateM1(m1, 240);
    let decisionsForInstrument = 0;
    for (
      let index = 480;
      index < m1.length - input.horizonBars;
      index += input.decisionStepMinutes
    ) {
      if (
        options.maxDecisionsPerInstrument != null &&
        decisionsForInstrument >= options.maxDecisionsPerInstrument
      ) {
        break;
      }
      const decisionTime = new Date(new Date(m1[index]!.timestamp).getTime() + MINUTE_MS);
      const placement = phaseOf(decisionTime, input.walkForward);
      if (!placement) {
        skip('OUTSIDE_STUDY_WINDOW');
        processed += 1;
        continue;
      }
      const window = m1.slice(Math.max(0, index - 480), index + 1);
      if (window.length < 480) {
        skip('INSUFFICIENT_WINDOW');
        processed += 1;
        continue;
      }
      const decisionMs = decisionTime.getTime();
      const m5 = tailBefore(m5All, decisionMs, 160);
      const m15 = tailBefore(m15All, decisionMs, 120);
      const h1 = tailBefore(h1All, decisionMs, 120);
      const h4 = tailBefore(h4All, decisionMs, 120);

      const snapshot = buildCrossStrategySnapshot({
        instrument,
        decisionTime,
        m1: window,
        m5,
        m15,
        h1,
        h4,
        provenance: input.provenance,
        spreadEvidence: { spreadPrice: series.spreadPrice, sampleCount: 30 },
      });
      if (!snapshot.features) {
        skip(`NO_FEATURES:${snapshot.stalenessReasons.join(',') || 'INCOMPLETE_SERIES'}`);
        processed += 1;
        continue;
      }
      const regime = assessMarketRegime(snapshot, researchRegimePolicy);
      const session = sessionOf(decisionTime, snapshot.features);
      decisionsForInstrument += 1;
      processed += 1;

      // --- V1: the production tactical route classifier. ------------------
      const [v1Buy, v1Sell] = buildM1TacticalCandidates(snapshot.features, M1_TACTICAL_POLICY_V2);
      const v1BuyRoute = classifyM1TacticalRoute(
        v1Buy,
        v1Sell,
        snapshot.features,
        M1_TACTICAL_POLICY_V2,
      );
      const v1SellRoute = classifyM1TacticalRoute(
        v1Sell,
        v1Buy,
        snapshot.features,
        M1_TACTICAL_POLICY_V2,
      );
      let v1Direction: 'BUY' | 'SELL' | null = null;
      let v1Family: string | null = null;
      if (v1BuyRoute.eligible && v1BuyRoute.route !== 'ABSTAIN') {
        v1Direction = 'BUY';
        v1Family = v1BuyRoute.route;
      } else if (v1SellRoute.eligible && v1SellRoute.route !== 'ABSTAIN') {
        v1Direction = 'SELL';
        v1Family = v1SellRoute.route;
      }
      decisionCounts.V1_PRODUCTION_ROUTE[v1Direction ?? 'ABSTAIN'] =
        (decisionCounts.V1_PRODUCTION_ROUTE[v1Direction ?? 'ABSTAIN'] ?? 0) + 1;

      // --- V2: the challenger arbiter. -------------------------------------
      // The UNGATED V2 engine passes an explicit null: no model calibration,
      // so the arbiter's MODEL_EDGE_VS_HURDLE rule does not apply to it and
      // the comparison isolates the gate's effect.
      const assessments = evaluateAllStrategies(
        snapshot,
        EVALUATOR_POLICY_V1,
        ablatedContinuationPolicy(
          input.ablationFeature == null
            ? null
            : (input.ablationFeature as keyof ContinuationFeatures),
        ),
        null,
      );
      const decision = arbitrateCrossStrategy({
        snapshot,
        assessments,
        regime,
      });
      const v2Direction =
        decision.decision === 'BUY' || decision.decision === 'SELL' ? decision.decision : null;
      decisionCounts.V2_CROSS_STRATEGY_ARBITER[decision.decision] =
        (decisionCounts.V2_CROSS_STRATEGY_ARBITER[decision.decision] ?? 0) + 1;

      // Directional correctness against the forward move (fixed 60-bar
      // horizon), independent of the simulated trade's P&L.
      const accuracyHorizon = Math.min(60, input.horizonBars);
      const forwardIndex = index + accuracyHorizon;
      const forwardCorrect =
        forwardIndex < m1.length
          ? (Number(m1[forwardIndex]!.close) - snapshot.features!.price) * 1 > 0
          : null;

      const evaluateEngine = (
        engine: EngineId,
        direction: 'BUY' | 'SELL' | null,
        family: string | null,
        confidence: number | null,
        decisionLabel: string,
      ): void => {
        const directionCorrect =
          direction == null || forwardCorrect == null
            ? null
            : direction === 'BUY'
              ? forwardCorrect
              : !forwardCorrect;
        if (!direction) {
          audits.push({
            engine,
            instrument,
            decisionTime: decisionTime.toISOString(),
            decision: decisionLabel,
            outcome: null,
            family,
            confidence,
            phase: placement.phase,
            fold: placement.fold,
            regime: regime.regime,
            session,
            directionCorrect,
          });
          return;
        }
        const trade = simulate({
          instrument,
          direction,
          decisionIndex: index,
          m1,
          atr: snapshot.features!.atr14,
          spreadPrice: series.spreadPrice,
          horizonBars: input.horizonBars,
          commissionPerLotRoundTurnUsd: input.commissionPerLotRoundTurnUsd,
          slippagePips: input.slippagePips,
          lots: input.lots,
        });
        if (!trade) {
          audits.push({
            engine,
            instrument,
            decisionTime: decisionTime.toISOString(),
            decision: decisionLabel,
            outcome: 'NO_SIMULATION',
            family,
            confidence,
            phase: placement.phase,
            fold: placement.fold,
            regime: regime.regime,
            session,
            directionCorrect,
          });
          return;
        }
        const enriched: SimulatedTrade = {
          ...trade,
          engine,
          family,
          phase: placement.phase,
          fold: placement.fold,
          session,
          regime: regime.regime,
          confidence,
        };
        trades.push(enriched);
        if (options.pairedDirectionStudy && engine !== 'V2_TRAINED_MODEL_GATE') {
          const stopDistance = Math.max(
            snapshot.features!.atr14 * M1_TACTICAL_POLICY_V2.stopAtrMultiplier,
            pipSize(instrument) * M1_TACTICAL_POLICY_V2.minStopPips,
          );
          const pair = replayPairedDirection({
            instrument,
            direction,
            decisionIndex: index,
            m1,
            stopDistance,
            targetDistance: stopDistance * M1_TACTICAL_POLICY_V2.targetR,
            spreadPrice: series.spreadPrice,
            horizonBars: input.horizonBars,
            commissionPerLotRoundTurnUsd: input.commissionPerLotRoundTurnUsd,
            slippagePips: input.slippagePips,
            lots: input.lots,
          });
          for (const key of [
            engine,
            `${engine}|${placement.phase}`,
            `${engine}|instrument|${instrument}`,
            `${engine}|route|${family ?? 'UNKNOWN'}`,
            `${engine}|side|${direction}`,
            `${engine}|fold|${placement.fold}`,
          ]) {
            addPairedDirection(pairedGroups, key, pair);
          }
        }
        audits.push({
          engine,
          instrument,
          decisionTime: decisionTime.toISOString(),
          decision: decisionLabel,
          outcome: trade.netPnlUsd > 0 ? 'WIN' : 'LOSS',
          family,
          confidence,
          phase: placement.phase,
          fold: placement.fold,
          regime: regime.regime,
          session,
          directionCorrect,
        });
      };

      evaluateEngine(
        'V1_PRODUCTION_ROUTE',
        v1Direction,
        v1Family,
        v1Direction ? Math.max(v1BuyRoute.scoreEdge, v1SellRoute.scoreEdge) || null : null,
        v1Direction ?? 'ABSTAIN',
      );
      evaluateEngine(
        'V2_CROSS_STRATEGY_ARBITER',
        v2Direction,
        decision.selectedFamily,
        decision.authorized ? decision.confidence : null,
        decision.decision,
      );

      // V2 + trained-model gate: the challenger WITH the cost-hurdle rule that
      // refuses model-informed candidates until a measured positive after-cost
      // edge is verified. evaluateAllStrategies embeds the model score, so the
      // gate sees calibrationBasis = HISTORICAL_COHORT on every candidate.
      const gatedAssessments = evaluateAllStrategies(
        snapshot,
        EVALUATOR_POLICY_V1,
        ablatedContinuationPolicy(
          input.ablationFeature == null
            ? null
            : (input.ablationFeature as keyof ContinuationFeatures),
        ),
        scoreDirectionalModel(snapshot),
      );
      const gatedDecision = arbitrateCrossStrategy({
        snapshot,
        assessments: gatedAssessments,
        regime,
      });
      const gatedDirection =
        gatedDecision.decision === 'BUY' || gatedDecision.decision === 'SELL'
          ? gatedDecision.decision
          : null;
      decisionCounts.V2_TRAINED_MODEL_GATE[gatedDecision.decision] =
        (decisionCounts.V2_TRAINED_MODEL_GATE[gatedDecision.decision] ?? 0) + 1;
      evaluateEngine(
        'V2_TRAINED_MODEL_GATE',
        gatedDirection,
        gatedDecision.selectedFamily,
        gatedDecision.authorized ? gatedDecision.confidence : null,
        gatedDecision.decision,
      );

      if (options.onProgress && processed % 500 === 0) options.onProgress(processed, total);
    }
  }

  const foldLabels = input.walkForward.folds.map((fold) => fold.label);
  const windowsDays = (from: string, to: string): number =>
    Math.max(1, (Date.parse(to) - Date.parse(from)) / 86_400_000);

  const metrics = {} as Record<EngineId, Record<ReplayPhase, EngineMetrics>>;
  for (const engine of [
    'V1_PRODUCTION_ROUTE',
    'V2_CROSS_STRATEGY_ARBITER',
    'V2_TRAINED_MODEL_GATE',
  ] as const) {
    metrics[engine] = {
      WALK_FORWARD_FOLD: aggregateMetrics(
        engine,
        'WALK_FORWARD_FOLD',
        trades.filter((t) => t.engine === engine && t.phase === 'WALK_FORWARD_FOLD'),
        audits.filter((a) => a.engine === engine && a.phase === 'WALK_FORWARD_FOLD'),
        windowsDays(input.walkForward.folds[0]!.from, input.walkForward.folds.at(-1)!.to),
      ),
      UNTOUCHED_HOLDOUT: aggregateMetrics(
        engine,
        'UNTOUCHED_HOLDOUT',
        trades.filter((t) => t.engine === engine && t.phase === 'UNTOUCHED_HOLDOUT'),
        audits.filter((a) => a.engine === engine && a.phase === 'UNTOUCHED_HOLDOUT'),
        windowsDays(input.walkForward.holdout.from, input.walkForward.holdout.to),
      ),
    };
  }

  return {
    artifact: COMPARATIVE_REPLAY_VERSION,
    generatedAt: new Date().toISOString(),
    engineVersions: {
      arbiter: CROSS_STRATEGY_ARBITER_VERSION,
      snapshot: 'cross-strategy-snapshot-v2',
      evaluatorPolicy: 'EVALUATOR_POLICY_V1',
      v1Policy: M1_TACTICAL_POLICY_V2.version,
    },
    parameters: {
      decisionStepMinutes: input.decisionStepMinutes,
      horizonBars: input.horizonBars,
      commissionPerLotRoundTurnUsd: input.commissionPerLotRoundTurnUsd,
      slippagePips: input.slippagePips,
      lots: input.lots,
      instruments: input.series.map((s) => s.instrument),
      folds: foldLabels,
      holdout: input.walkForward.holdout.label,
      ablationFeature: input.ablationFeature ?? null,
    },
    provenance: input.provenance,
    metrics,
    decisionCounts,
    ...(options.pairedDirectionStudy
      ? {
          pairedDirectionStudy: {
            quoteBasis: 'ASSUMED_MIDPOINT_FIXED_SPREAD' as const,
            groups: pairedGroups,
          },
        }
      : {}),
    observedDemoCohortReference: {
      source:
        'apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv (verified statement deals, 2026-11-10..23)',
      deals: 424,
      netPnlUsd: -7045.21,
      profitFactorNet: 0.6348,
      profitFactorGross: 0.9577,
      comparability: 'NOT_MATCHED',
    },
    skipCounts,
    caveats: [
      'SIMULATED_NOT_BROKER_PERFORMANCE: every V1/V2 outcome here is a candle-level simulation; no order was placed, filled or settled.',
      'IDENTICAL_INPUTS: both engines consume the same immutable snapshot at the same decision time.',
      'NO_SWAP_MODELED: swap/financing is excluded from both engines; observed broker cohorts include it.',
      'NO_TICK_DATA: entry uses the next bar open plus half spread and fixed slippage; tick-level queue position is not modeled.',
      'NO_PORTFOLIO_EFFECTS: each decision is evaluated independently; margin, exposure and overlapping positions are not modeled.',
      'HORIZON_TRUNCATION: outcomes open at the horizon are closed at the last bar, not at an actual exit.',
    ],
    missingEvidence: [
      'Streaming tick data (queue position, partial fills, quote freshness at the microsecond level).',
      'Swap/financing charges per instrument and session.',
      'Private owner cohort (282 trades) for a matched actual-broker comparison.',
    ],
  };
}

/**
 * Qualification gates (directive section 9). Minimum research thresholds, not
 * proof of future profitability. Every gate reports pass/fail and its inputs.
 */
export interface QualificationGateResult {
  gate: string;
  threshold: string;
  value: number | null;
  pass: boolean | null;
  detail: string;
}

export function evaluateQualificationGates(input: {
  metrics: EngineMetrics;
  positiveFoldRatio: number;
  positiveInstrumentRatio: number;
  calibratedConfidenceShare: number | null;
}): QualificationGateResult[] {
  const { metrics } = input;
  return [
    {
      gate: 'BALANCED_ACCURACY',
      threshold: '>= 0.52',
      value: metrics.balancedAccuracy,
      pass: metrics.balancedAccuracy == null ? null : metrics.balancedAccuracy >= 0.52,
      detail: 'Recall of up-moves labelled BUY and down-moves labelled SELL, averaged.',
    },
    {
      gate: 'SHARPE_RATIO',
      threshold: '>= 1.0',
      value: metrics.sharpeAnnualized,
      pass: metrics.sharpeAnnualized == null ? null : metrics.sharpeAnnualized >= 1.0,
      detail: 'Annualised from the per-trade Sharpe and the observed trade rate.',
    },
    {
      gate: 'PROFIT_FACTOR',
      threshold: '>= 1.15',
      value: metrics.profitFactor,
      pass: metrics.profitFactor == null ? null : metrics.profitFactor >= 1.15,
      detail: 'Net-basis profit factor after spread, commission and slippage.',
    },
    {
      gate: 'MAX_DRAWDOWN',
      threshold: '<= 12%',
      value: metrics.maxDrawdownUsd,
      pass: metrics.maxDrawdownUsd == null ? null : metrics.maxDrawdownUsd <= 0.12 * 10000,
      detail: 'Drawdown in USD against a 10,000 USD reference equity (12% = 1,200 USD).',
    },
    {
      gate: 'POSITIVE_WALK_FORWARD_FOLDS',
      threshold: '>= 60%',
      value: round(input.positiveFoldRatio, 4),
      pass: input.positiveFoldRatio >= 0.6,
      detail: 'Share of chronological folds with positive net P&L.',
    },
    {
      gate: 'POSITIVE_INSTRUMENTS',
      threshold: '>= 67%',
      value: round(input.positiveInstrumentRatio, 4),
      pass: input.positiveInstrumentRatio >= 0.67,
      detail: 'Share of instruments with positive net P&L.',
    },
    {
      gate: 'CALIBRATED_DECISION_CONFIDENCE',
      threshold: '>= 60%',
      value: input.calibratedConfidenceShare,
      pass: input.calibratedConfidenceShare == null ? null : input.calibratedConfidenceShare >= 0.6,
      detail:
        'Share of authorised decisions carrying a confidence figure (calibration quality is reported separately).',
    },
  ];
}
