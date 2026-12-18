// Offline causal replay for the Plan B structure-aware extended-trend admission
// policy (docs/proposals/20261216-planb-extended-trend-admission-policy.md).
//
// This module reproduces the production decision surface over historical
// broker-native candles by calling the ACTUAL production feature builders,
// candidate builders, M1 route classifier and Plan B ensemble scorer. It never
// imports a scheduler, never touches a database or broker, and every output
// carries executionAuthority 'NONE'. A simulated admission under any arm is a
// study observation, never an authorization and never promotion evidence.
//
// Causality guarantees (mirroring research-rejected-opportunity-replay.cjs):
//   - Decision-time features are computed ONLY from candles that closed at or
//     before the decision time; the outcome path is used solely to resolve the
//     result, never to modify the decision.
//   - Outcome candles must open strictly after the decision time; a record
//     whose path starts at or before the decision is excluded and COUNTED.
//   - When a single candle touches both stop and target, the STOP fills first.
//   - Records are processed in strict chronological order; drawdown never sees
//     the future.
//   - Costs are charged per record: (1.25 x decision-time spread)/stopDistance
//     in R (the production cost model) plus a predeclared commission scenario
//     derived from the repository's own realized Pepperstone commission audit
//     (P50 0.202R, P90 0.284R over 157 complete trades).

import { LivePaperCandleInput } from '../broker/services/live-paper-market-data.service';
import { evaluateM1CausalOutcome15m } from './m1-causal-outcome';
import {
  buildM1TacticalCandidates,
  M1_TACTICAL_POLICY_V2,
  M1TacticalCandidate,
} from './m1-tactical-candidate';
import { buildM1TacticalFeatures } from './m1-tactical-features';
import { classifyM1TacticalRoute } from './m1-tactical-route';
import { m1CandidateToPlanBInput } from './multimodel-authority';
import {
  assessExtendedTrendExhaustion,
  PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR,
  PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR,
  PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR,
  PLAN_B_TREND_WEAK_EMA_SEPARATION,
  PLAN_B_TREND_WEAK_MTF_STRENGTH,
  scorePlanBMultimodelShadow,
} from './plan-b-multimodel-shadow';
import type { V8ShadowMetaInput } from './v8-shadow-meta-scorer';

export const EXTENDED_TREND_CAUSAL_REPLAY_ARTIFACT = 'planb-extended-trend-causal-replay-v1';
/** Production shadow-outcome convention: 15-minute resolution window. */
export const EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES = 15;
/** Realized Pepperstone commission audit (157 complete trades), in R units. */
export const EXTENDED_TREND_REPLAY_COMMISSION_R_P50 = 0.202;
export const EXTENDED_TREND_REPLAY_COMMISSION_R_P90 = 0.284;

export type ExtendedTrendReplayArm =
  | 'ARM_A_PRODUCTION_THRESHOLD'
  | 'ARM_B_STRUCTURE_AWARE'
  | 'ARM_C_EXHAUSTION_EVIDENCE'
  | 'DEPLOYED_STRUCTURE_AWARE_POLICY';

export interface ExtendedTrendReplayCandle {
  openTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ExtendedTrendReplayInstrumentData {
  instrument: string;
  /** Full M1 candle history for the window (warmup + decisions + outcomes). */
  m1: ExtendedTrendReplayCandle[];
  /** Optional per-minute executable spread samples (bid/ask) keyed by M1 open time. */
  spreadByMinute?: Record<string, number>;
}

export interface ExtendedTrendReplayConfig {
  /** First decision time (inclusive, UTC ISO). Records before it are warmup only. */
  decisionStartTime: string;
  /** Last decision time (inclusive, UTC ISO). */
  decisionEndTime: string;
  /** Chronological holdout split: decisions at/after this time are holdout. */
  holdoutStartTime: string | null;
  /** Fixed fallback spread (price units) when no spread sample exists. */
  fallbackSpreadPrice: number;
  /** Per-instrument fallback spreads (price units), mirroring the production
   *  PAPER_MARKET_SPECS conservative cost assumptions when no broker-native
   *  bid/ask evidence is available for a record. */
  fallbackSpreadByInstrument?: Record<string, number>;
  /** Evaluate every Nth minute (1 = every completed M1 bar). */
  decisionStrideMinutes?: number;
}

export interface ExtendedTrendReplayRecordOutcome {
  status: 'TP' | 'SL' | 'MTM' | 'AMBIGUOUS' | 'UNOBSERVABLE_DATA_GAP';
  /** Production-convention gross R (null for AMBIGUOUS/unobservable). */
  grossR: number | null;
  /** Conservative stop-first sensitivity gross R (both-touch = stop). */
  conservativeGrossR: number | null;
  /** Directional pips at the end of the outcome window (signed, favourable > 0). */
  directionalPipsAtWindowEnd: number | null;
  /** Maximum favourable excursion in directional pips within the window. */
  mfePips: number | null;
  /** Maximum adverse excursion in directional pips within the window. */
  maePips: number | null;
  resolvedBars: number | null;
}

export interface ExtendedTrendReplayRecord {
  instrument: string;
  direction: 'BUY' | 'SELL';
  decisionTime: string;
  m1Route: string;
  m1TimingReason: string;
  planBRegime: string;
  extensionAtr: number;
  emaSeparation: number;
  mtfStrength: number;
  rsi14: number;
  shortHorizonMomentumAtr: number | null;
  confidence: number;
  exhaustionVotes: number;
  exhausted: boolean;
  coreAdmissionPassed: boolean;
  /** Arm A (deployed pre-change classifier) would paper-admit this record. */
  armAWouldAdmit: boolean;
  armBWouldAdmit: boolean;
  armCWouldAdmit: boolean;
  deployedWouldAdmit: boolean;
  admissionUnderArm: Record<ExtendedTrendReplayArm, boolean>;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  stopDistance: number;
  spreadPrice: number;
  spreadCostR: number;
  outcome: ExtendedTrendReplayRecordOutcome;
  session: string;
  holdout: boolean;
}

export interface ExtendedTrendReplayArmSummary {
  decisions: number;
  admitted: number;
  admittedNonOverlapping: number;
  wins: number;
  losses: number;
  unobservable: number;
  winRate: number | null;
  netRCommissionP50: number;
  netRCommissionP90: number;
  netRGrossOfCommission: number;
  expectancyRCommissionP50: number | null;
  profitFactorCommissionP50: number | null;
  maxDrawdownRCommissionP50: number | null;
  avgDirectionalPips: number | null;
  favourableMovements: number | null;
}

export interface ExtendedTrendReplayReport {
  artifact: typeof EXTENDED_TREND_CAUSAL_REPLAY_ARTIFACT;
  researchOnly: true;
  executionAuthority: 'NONE';
  modifiesExecution: false;
  config: ExtendedTrendReplayConfig & {
    commissionRP50: number;
    commissionRP90: number;
    outcomeWindowMinutes: number;
  };
  instruments: string[];
  evaluatedDecisionSlots: number;
  featureReadySlots: number;
  m1TimingEligibleSlots: number;
  excludedCounts: {
    featuresUnavailable: number;
    m1TimingNotContinuation: number;
    outcomeUnobservable: number;
    coreAdmissionFailed: number;
    regimeBlockedUnderArmA: number;
  };
  /** Records that passed every non-regime gate and were rejected by Arm A
   * solely on the extension threshold (the false-rejection cohort). */
  armAFalseRejections: ExtendedTrendReplayRecord[];
  /** All band-admissible records under the deployed policy (paper sleeve cohort). */
  deployedBandCohort: ExtendedTrendReplayRecord[];
  arms: Record<ExtendedTrendReplayArm, ExtendedTrendReplayArmSummary>;
  armsHoldout: Record<ExtendedTrendReplayArm, ExtendedTrendReplayArmSummary>;
  byInstrument: Record<string, ExtendedTrendReplayArmSummary>;
  byDirection: Record<string, ExtendedTrendReplayArmSummary>;
  bySession: Record<string, ExtendedTrendReplayArmSummary>;
  byStrategyTiming: Record<string, ExtendedTrendReplayArmSummary>;
}

function pipSizeOf(instrument: string): number {
  return instrument.toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

function toCandleInput(candle: ExtendedTrendReplayCandle): LivePaperCandleInput {
  return {
    timestamp: new Date(candle.openTime),
    open: String(candle.open),
    high: String(candle.high),
    low: String(candle.low),
    close: String(candle.close),
  };
}

/** Aggregate M1 candles into N-minute candles aligned to UTC boundaries. */
function aggregateM1(
  m1: ExtendedTrendReplayCandle[],
  minutes: number,
): ExtendedTrendReplayCandle[] {
  const bucketMs = minutes * 60_000;
  const buckets = new Map<number, ExtendedTrendReplayCandle>();
  for (const candle of m1) {
    const openMs = new Date(candle.openTime).getTime();
    if (!Number.isFinite(openMs)) continue;
    const bucketOpenMs = Math.floor(openMs / bucketMs) * bucketMs;
    const key = bucketOpenMs;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        openTime: new Date(bucketOpenMs).toISOString(),
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
      });
    } else {
      existing.high = Math.max(existing.high, candle.high);
      existing.low = Math.min(existing.low, candle.low);
      existing.close = candle.close;
    }
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, candle]) => candle);
}

function sessionOfUtcHour(hour: number): string {
  if (hour >= 7 && hour < 12) return 'LONDON';
  if (hour >= 12 && hour < 16) return 'LONDON_NEWYORK_OVERLAP';
  if (hour >= 16 && hour < 20) return 'NEWYORK';
  return 'ASIA_OFFPEAK';
}

/**
 * Arm A: exact mirror of the pre-change production classifier (single static
 * threshold, extension checked BEFORE weakness), so the study's baseline is
 * the deployed status quo, not an approximation of it.
 */
function armAWouldAdmit(planBInput: V8ShadowMetaInput): boolean {
  const newYorkHour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(planBInput.scanTime),
  );
  if (newYorkHour === 17) return false;
  if (planBInput.volatilityScore >= 0.65) return false;
  if (planBInput.extensionAtr > PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR) return false;
  if (
    planBInput.emaSeparation < PLAN_B_TREND_WEAK_EMA_SEPARATION ||
    planBInput.mtfStrength < PLAN_B_TREND_WEAK_MTF_STRENGTH
  ) {
    return false;
  }
  return true;
}

/** Arm B: (1.15, 1.4] blocked only with multi-factor exhaustion evidence. */
function armBWouldAdmit(planBInput: V8ShadowMetaInput): boolean {
  if (!armAWouldAdmit(planBInput)) {
    if (planBInput.extensionAtr > PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR) return false;
    if (planBInput.extensionAtr > PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR) return false;
    const evidence = assessExtendedTrendExhaustion(planBInput);
    return !evidence.exhausted;
  }
  return true;
}

/** Arm C: block only on explicit exhaustion evidence with the 2.0 ATR hard cap. */
function armCWouldAdmit(planBInput: V8ShadowMetaInput): boolean {
  if (planBInput.extensionAtr > PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR) return false;
  const evidence = assessExtendedTrendExhaustion(planBInput);
  if (evidence.exhausted) return false;
  if (
    planBInput.emaSeparation < PLAN_B_TREND_WEAK_EMA_SEPARATION ||
    planBInput.mtfStrength < PLAN_B_TREND_WEAK_MTF_STRENGTH
  ) {
    return false;
  }
  return true;
}

interface OutcomeResolution {
  outcome: ExtendedTrendReplayRecordOutcome;
}

/**
 * Resolve the outcome of one admitted record using the ACTUAL production
 * 15-minute causal outcome evaluator (m1-causal-outcome.ts): the entry is the
 * open of the first bar starting one minute after the decision, the window is
 * the next 15 consecutive M1 bars, a candle touching both stop and target is
 * AMBIGUOUS (excluded from economics), and an incomplete window is
 * unobservable. A conservative stop-first sensitivity gross R is additionally
 * computed over the same window, and directional movement (pips at window
 * end, MFE, MAE) is observed for every record independently of the fill
 * simulation.
 */
export function resolveExtendedTrendOutcome(input: {
  instrument: string;
  direction: 'BUY' | 'SELL';
  decisionTimeMs: number;
  stopDistance: number;
  targetDistance: number;
  executionCostR: number;
  subsequentM1: ExtendedTrendReplayCandle[];
  maxBars: number;
}): OutcomeResolution {
  const unobservable = (): ExtendedTrendReplayRecordOutcome => ({
    status: 'UNOBSERVABLE_DATA_GAP',
    grossR: null,
    conservativeGrossR: null,
    directionalPipsAtWindowEnd: null,
    mfePips: null,
    maePips: null,
    resolvedBars: null,
  });
  if (input.subsequentM1.length === 0) return { outcome: unobservable() };

  // Production evaluator: bars are matched against the exact 15-minute grid
  // starting one minute after the decision time.
  const bars: LivePaperCandleInput[] = input.subsequentM1.map((candle) => ({
    timestamp: new Date(candle.openTime),
    open: String(candle.open),
    high: String(candle.high),
    low: String(candle.low),
    close: String(candle.close),
  }));
  const production = evaluateM1CausalOutcome15m({
    direction: input.direction,
    evaluatedAt: new Date(input.decisionTimeMs),
    stopDistance: input.stopDistance,
    targetDistance: input.targetDistance,
    executionCostR: input.executionCostR,
    bars,
  });
  if (!production) return { outcome: unobservable() };

  // Conservative stop-first sensitivity over the same production window.
  const windowStartMs = input.decisionTimeMs + 60_000;
  const windowBars = input.subsequentM1.filter((candle) => {
    const openMs = new Date(candle.openTime).getTime();
    return (
      Number.isFinite(openMs) &&
      openMs >= windowStartMs &&
      openMs < windowStartMs + input.maxBars * 60_000
    );
  });
  const entryPrice = Number(production.entryPrice);
  const stopLoss = Number(production.stopLoss);
  const takeProfit = Number(production.takeProfit);
  const sign = input.direction === 'BUY' ? 1 : -1;
  let conservativeGrossR: number | null = null;
  let mfe = Number.NEGATIVE_INFINITY;
  let mae = Number.NEGATIVE_INFINITY;
  let windowEndClose: number | null = null;
  for (const candle of windowBars) {
    const favourable = input.direction === 'BUY' ? candle.high : candle.low;
    const adverse = input.direction === 'BUY' ? candle.low : candle.high;
    mfe = Math.max(mfe, sign * (favourable - entryPrice));
    mae = Math.max(mae, sign * (entryPrice - adverse));
    windowEndClose = candle.close;
    const stopTouched =
      input.direction === 'BUY' ? candle.low <= stopLoss : candle.high >= stopLoss;
    const targetTouched =
      input.direction === 'BUY' ? candle.high >= takeProfit : candle.low <= takeProfit;
    if (conservativeGrossR === null && (stopTouched || targetTouched)) {
      conservativeGrossR = stopTouched ? -1 : input.targetDistance / input.stopDistance;
    }
  }
  if (windowBars.length < input.maxBars || windowEndClose == null) {
    // The production evaluator already validated the window; a mismatch here
    // means our own slice disagreed, which must stay unobservable.
    return { outcome: unobservable() };
  }
  if (conservativeGrossR === null) {
    conservativeGrossR = (sign * (windowEndClose - entryPrice)) / input.stopDistance;
  }

  return {
    outcome: {
      status: production.outcome,
      grossR: production.grossRMultiple,
      conservativeGrossR,
      directionalPipsAtWindowEnd: sign * (Number(production.terminalPrice) - entryPrice),
      mfePips: mfe === Number.NEGATIVE_INFINITY ? null : mfe,
      maePips: mae === Number.NEGATIVE_INFINITY ? null : mae,
      resolvedBars: windowBars.length,
    },
  };
}

function emptySummary(): ExtendedTrendReplayArmSummary {
  return {
    decisions: 0,
    admitted: 0,
    admittedNonOverlapping: 0,
    wins: 0,
    losses: 0,
    unobservable: 0,
    winRate: null,
    netRCommissionP50: 0,
    netRCommissionP90: 0,
    netRGrossOfCommission: 0,
    expectancyRCommissionP50: null,
    profitFactorCommissionP50: null,
    maxDrawdownRCommissionP50: null,
    avgDirectionalPips: null,
    favourableMovements: null,
  };
}

function summarizeAdmitted(
  records: ExtendedTrendReplayRecord[],
  commissionRP50: number,
  commissionRP90: number,
): ExtendedTrendReplayArmSummary {
  const summary = emptySummary();
  summary.decisions = records.length;
  const pipSizeCache = new Map<string, number>();
  const pipOf = (instrument: string) => {
    const cached = pipSizeCache.get(instrument);
    if (cached != null) return cached;
    const value = pipSizeOf(instrument);
    pipSizeCache.set(instrument, value);
    return value;
  };
  const netP50: number[] = [];
  const netP90: number[] = [];
  const netsForDrawdown: number[] = [];
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  const directional: number[] = [];
  const busyUntil = new Map<string, number>();
  for (const record of records) {
    if (record.coreAdmissionPassed && record.deployedWouldAdmit) {
      // Non-overlapping accounting: at most one open sleeve opportunity per
      // instrument+direction at a time; overlapping signals are counted.
      const key = `${record.instrument}|${record.direction}`;
      const busy = busyUntil.get(key) ?? 0;
      if (new Date(record.decisionTime).getTime() >= busy) {
        summary.admittedNonOverlapping += 1;
        busyUntil.set(
          key,
          new Date(record.decisionTime).getTime() +
            EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES * 60_000,
        );
      }
    }
    if (
      record.outcome.status === 'UNOBSERVABLE_DATA_GAP' ||
      record.outcome.status === 'AMBIGUOUS'
    ) {
      summary.unobservable += 1;
      continue;
    }
    const gross = record.outcome.grossR ?? 0;
    const netBase = gross - record.spreadCostR;
    const p50 = netBase - commissionRP50;
    const p90 = netBase - commissionRP90;
    netP50.push(p50);
    netP90.push(p90);
    netsForDrawdown.push(p50);
    summary.netRCommissionP50 += p50;
    summary.netRCommissionP90 += p90;
    summary.netRGrossOfCommission += netBase;
    if (p50 > 0) summary.wins += 1;
    else summary.losses += 1;
    equity += p50;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
    if (record.outcome.directionalPipsAtWindowEnd != null) {
      directional.push(record.outcome.directionalPipsAtWindowEnd / pipOf(record.instrument));
    }
  }
  summary.admitted = records.length;
  const observed = netP50.length;
  if (observed > 0) {
    summary.winRate = summary.wins / observed;
    summary.expectancyRCommissionP50 = summary.netRCommissionP50 / observed;
    const grossProfit = netP50.filter((r) => r > 0).reduce((sum, r) => sum + r, 0);
    const grossLoss = Math.abs(netP50.filter((r) => r < 0).reduce((sum, r) => sum + r, 0));
    summary.profitFactorCommissionP50 = grossLoss === 0 ? null : grossProfit / grossLoss;
    summary.maxDrawdownRCommissionP50 = maxDd;
  }
  if (directional.length > 0) {
    summary.avgDirectionalPips =
      directional.reduce((sum, value) => sum + value, 0) / directional.length;
    summary.favourableMovements = directional.filter((value) => value > 0).length;
  }
  void netP90;
  return summary;
}

function stratify(
  records: ExtendedTrendReplayRecord[],
  keyOf: (record: ExtendedTrendReplayRecord) => string,
  commissionRP50: number,
  commissionRP90: number,
): Record<string, ExtendedTrendReplayArmSummary> {
  const groups = new Map<string, ExtendedTrendReplayRecord[]>();
  for (const record of records) {
    const key = keyOf(record);
    const bucket = groups.get(key) ?? [];
    bucket.push(record);
    groups.set(key, bucket);
  }
  const out: Record<string, ExtendedTrendReplayArmSummary> = {};
  for (const [key, bucket] of groups.entries()) {
    out[key] = summarizeAdmitted(bucket, commissionRP50, commissionRP90);
  }
  return out;
}

export function runExtendedTrendCausalReplay(
  data: ExtendedTrendReplayInstrumentData[],
  config: ExtendedTrendReplayConfig,
): ExtendedTrendReplayReport {
  const commissionRP50 = EXTENDED_TREND_REPLAY_COMMISSION_R_P50;
  const commissionRP90 = EXTENDED_TREND_REPLAY_COMMISSION_R_P90;
  const stride = Math.max(1, config.decisionStrideMinutes ?? 1);
  const startMs = new Date(config.decisionStartTime).getTime();
  const endMs = new Date(config.decisionEndTime).getTime();
  const holdoutMs = config.holdoutStartTime ? new Date(config.holdoutStartTime).getTime() : null;

  const records: ExtendedTrendReplayRecord[] = [];
  const excluded = {
    featuresUnavailable: 0,
    m1TimingNotContinuation: 0,
    outcomeUnobservable: 0,
    coreAdmissionFailed: 0,
    regimeBlockedUnderArmA: 0,
  };
  let evaluatedSlots = 0;
  let featureReadySlots = 0;
  let timingEligibleSlots = 0;

  for (const instrumentData of data) {
    const instrument = instrumentData.instrument.trim().toUpperCase();
    const m1Sorted = [...instrumentData.m1].sort(
      (a, b) => new Date(a.openTime).getTime() - new Date(b.openTime).getTime(),
    );
    const m5 = aggregateM1(m1Sorted, 5);
    const m15 = aggregateM1(m1Sorted, 15);
    const h1 = aggregateM1(m1Sorted, 60);
    const h4 = aggregateM1(m1Sorted, 240);
    // Production history depth (m1-tactical-market-data.service.ts): the
    // scheduler computes features over the trailing M1_HISTORY_COUNT = 60 M1
    // bars and CONTEXT_HISTORY_COUNT = 30 bars per context timeframe. The
    // replay uses the exact same windows so decision-time features match the
    // production computation instead of an unbounded full-history variant.
    const M1_WINDOW = 60;
    const CONTEXT_WINDOW = 30;
    const m1Inputs = m1Sorted.map(toCandleInput);
    const m5Inputs = m5.map(toCandleInput);
    const m15Inputs = m15.map(toCandleInput);
    const h1Inputs = h1.map(toCandleInput);
    const h4Inputs = h4.map(toCandleInput);
    const m1Open = m1Sorted.map((candle) => new Date(candle.openTime).getTime());
    const m5Open = m5.map((candle) => new Date(candle.openTime).getTime());
    const m15Open = m15.map((candle) => new Date(candle.openTime).getTime());
    const h1Open = h1.map((candle) => new Date(candle.openTime).getTime());
    const h4Open = h4.map((candle) => new Date(candle.openTime).getTime());
    // Forward cursors: decision times are monotonically non-decreasing inside
    // the instrument loop, so each completed-bar boundary only ever advances.
    const cursors = { m1: 0, m5: 0, m15: 0, h1: 0, h4: 0 };
    const trailingWindow = (
      rows: LivePaperCandleInput[],
      opens: number[],
      durationMs: number,
      decisionMs: number,
      cursorKey: keyof typeof cursors,
    ): LivePaperCandleInput[] => {
      let hi = cursors[cursorKey];
      while (hi < opens.length && opens[hi]! + durationMs <= decisionMs) hi += 1;
      cursors[cursorKey] = hi;
      const windowSize = durationMs === 60_000 ? M1_WINDOW : CONTEXT_WINDOW;
      return rows.slice(Math.max(0, hi - windowSize), hi);
    };

    for (let index = 0; index < m1Sorted.length; index += 1) {
      const barOpenMs = m1Open[index]!;
      const decisionMs = barOpenMs + 60_000;
      if (decisionMs < startMs || decisionMs > endMs) continue;
      if ((decisionMs / 60_000) % stride !== 0) continue;
      evaluatedSlots += 1;

      const decisionTime = new Date(decisionMs);
      const features = buildM1TacticalFeatures({
        instrument,
        decisionTime,
        m1: trailingWindow(m1Inputs, m1Open, 60_000, decisionMs, 'm1'),
        m5: trailingWindow(m5Inputs, m5Open, 300_000, decisionMs, 'm5'),
        m15: trailingWindow(m15Inputs, m15Open, 900_000, decisionMs, 'm15'),
        h1: trailingWindow(h1Inputs, h1Open, 3_600_000, decisionMs, 'h1'),
        h4: trailingWindow(h4Inputs, h4Open, 14_400_000, decisionMs, 'h4'),
      });
      if (!features) {
        excluded.featuresUnavailable += 1;
        continue;
      }
      featureReadySlots += 1;

      const [buyCandidate, sellCandidate] = buildM1TacticalCandidates(
        features,
        M1_TACTICAL_POLICY_V2,
      );
      const candidates: Array<[M1TacticalCandidate, M1TacticalCandidate]> = [
        [buyCandidate!, sellCandidate!],
        [sellCandidate!, buyCandidate!],
      ];
      for (const [candidate, opposite] of candidates) {
        const routeDecision = classifyM1TacticalRoute(
          candidate,
          opposite,
          features,
          M1_TACTICAL_POLICY_V2,
        );
        if (routeDecision.route !== 'M1_TREND_CONTINUATION') continue;
        timingEligibleSlots += 1;

        const planBInput = m1CandidateToPlanBInput(candidate, features, decisionTime);
        const score = scorePlanBMultimodelShadow(planBInput, []);
        const evidence = assessExtendedTrendExhaustion(planBInput);
        const armA = armAWouldAdmit(planBInput);
        const armB = armBWouldAdmit(planBInput);
        const armC = armCWouldAdmit(planBInput);
        const deployed = score.regimeAllowed;

        // The study cohort: records that reached the Plan B stage with the M1
        // continuation timing gate passed. Core admission is read from the
        // production scorer itself (identical for every arm; only the regime
        // axis differs between arms).
        const corePassed = score.coreAdmissionPassed;

        // The production 15m evaluator needs the bars from one minute after
        // the decision through the end of its window; slice generously and
        // let the evaluator's strict grid validation do the selection.
        const subsequent = m1Sorted.slice(index + 1, index + 20);
        const spreadPrice =
          instrumentData.spreadByMinute?.[m1Sorted[index]!.openTime] ??
          config.fallbackSpreadByInstrument?.[instrument] ??
          config.fallbackSpreadPrice;
        const stopDistance = Math.abs(candidate.entry - candidate.stopLoss);
        const spreadCostR = (1.25 * spreadPrice) / stopDistance;
        const { outcome } = resolveExtendedTrendOutcome({
          instrument,
          direction: candidate.direction,
          decisionTimeMs: decisionMs,
          stopDistance,
          targetDistance: Math.abs(candidate.takeProfit - candidate.entry),
          executionCostR: spreadCostR,
          subsequentM1: subsequent,
          maxBars: EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES,
        });
        if (outcome.status === 'UNOBSERVABLE_DATA_GAP') excluded.outcomeUnobservable += 1;

        const record: ExtendedTrendReplayRecord = {
          instrument,
          direction: candidate.direction,
          decisionTime: decisionTime.toISOString(),
          m1Route: routeDecision.route,
          m1TimingReason: routeDecision.reason,
          planBRegime: score.regime,
          extensionAtr: planBInput.extensionAtr,
          emaSeparation: planBInput.emaSeparation,
          mtfStrength: planBInput.mtfStrength,
          rsi14: planBInput.rsi14,
          shortHorizonMomentumAtr:
            planBInput.shortHorizonMomentumAtr != null &&
            Number.isFinite(planBInput.shortHorizonMomentumAtr)
              ? planBInput.shortHorizonMomentumAtr
              : null,
          confidence: planBInput.confidence,
          exhaustionVotes: evidence.exhaustionVotes,
          exhausted: evidence.exhausted,
          coreAdmissionPassed: corePassed,
          armAWouldAdmit: armA,
          armBWouldAdmit: armB,
          armCWouldAdmit: armC,
          deployedWouldAdmit: deployed,
          admissionUnderArm: {
            ARM_A_PRODUCTION_THRESHOLD: armA,
            ARM_B_STRUCTURE_AWARE: armB,
            ARM_C_EXHAUSTION_EVIDENCE: armC,
            DEPLOYED_STRUCTURE_AWARE_POLICY: deployed,
          },
          entryPrice: candidate.entry,
          stopLoss: candidate.stopLoss,
          takeProfit: candidate.takeProfit,
          stopDistance,
          spreadPrice,
          spreadCostR,
          outcome,
          session: sessionOfUtcHour(decisionTime.getUTCHours()),
          holdout: holdoutMs != null && decisionMs >= holdoutMs,
        };
        records.push(record);
      }
    }
  }

  records.sort((a, b) => new Date(a.decisionTime).getTime() - new Date(b.decisionTime).getTime());

  const armRecordFilter: Record<
    ExtendedTrendReplayArm,
    (record: ExtendedTrendReplayRecord) => boolean
  > = {
    ARM_A_PRODUCTION_THRESHOLD: (record) => record.armAWouldAdmit && record.coreAdmissionPassed,
    ARM_B_STRUCTURE_AWARE: (record) => record.armBWouldAdmit && record.coreAdmissionPassed,
    ARM_C_EXHAUSTION_EVIDENCE: (record) => record.armCWouldAdmit && record.coreAdmissionPassed,
    DEPLOYED_STRUCTURE_AWARE_POLICY: (record) =>
      record.deployedWouldAdmit && record.coreAdmissionPassed,
  };

  const arms = {} as Record<ExtendedTrendReplayArm, ExtendedTrendReplayArmSummary>;
  const armsHoldout = {} as Record<ExtendedTrendReplayArm, ExtendedTrendReplayArmSummary>;
  for (const [arm, filter] of Object.entries(armRecordFilter) as Array<
    [ExtendedTrendReplayArm, (record: ExtendedTrendReplayRecord) => boolean]
  >) {
    const admitted = records.filter(filter);
    arms[arm] = summarizeAdmitted(admitted, commissionRP50, commissionRP90);
    armsHoldout[arm] = summarizeAdmitted(
      admitted.filter((record) => record.holdout),
      commissionRP50,
      commissionRP90,
    );
  }

  const deployedFilter = armRecordFilter.DEPLOYED_STRUCTURE_AWARE_POLICY;
  const deployedAdmitted = records.filter(deployedFilter);
  excluded.coreAdmissionFailed = records.filter((record) => !record.coreAdmissionPassed).length;
  excluded.regimeBlockedUnderArmA = records.filter(
    (record) => record.coreAdmissionPassed && !record.armAWouldAdmit,
  ).length;

  const falseRejections = records.filter(
    (record) =>
      record.coreAdmissionPassed &&
      !record.armAWouldAdmit &&
      record.extensionAtr > PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR,
  );

  return {
    artifact: EXTENDED_TREND_CAUSAL_REPLAY_ARTIFACT,
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    config: {
      ...config,
      commissionRP50,
      commissionRP90,
      outcomeWindowMinutes: EXTENDED_TREND_REPLAY_OUTCOME_WINDOW_MINUTES,
    },
    instruments: data.map((item) => item.instrument.trim().toUpperCase()),
    evaluatedDecisionSlots: evaluatedSlots,
    featureReadySlots,
    m1TimingEligibleSlots: timingEligibleSlots,
    excludedCounts: excluded,
    armAFalseRejections: falseRejections,
    deployedBandCohort: deployedAdmitted,
    arms,
    armsHoldout,
    byInstrument: stratify(
      deployedAdmitted,
      (record) => record.instrument,
      commissionRP50,
      commissionRP90,
    ),
    byDirection: stratify(
      deployedAdmitted,
      (record) => record.direction,
      commissionRP50,
      commissionRP90,
    ),
    bySession: stratify(
      deployedAdmitted,
      (record) => record.session,
      commissionRP50,
      commissionRP90,
    ),
    byStrategyTiming: stratify(
      deployedAdmitted,
      (record) => record.m1TimingReason,
      commissionRP50,
      commissionRP90,
    ),
  };
}
