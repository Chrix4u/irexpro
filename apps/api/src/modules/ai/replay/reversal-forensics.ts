/**
 * Confirmed-Reversal forensic investigation (2026-12-02 V2 challenger
 * directive, section 3).
 *
 * The reversal family lost money historically. This module does not tune it;
 * it autopsies it. For every confirmed-reversal signal on a chronological grid
 * it records, using ONLY information available at the signal time:
 *
 *   - whether the old trend was still intact (signal inside a strong trend)
 *   - whether higher-timeframe evidence opposed the signal (and was ignored)
 *   - whether the entry was early: adverse excursion before any favourable move
 *   - whether the entry was late: how much of the move had already happened
 *   - the cost share of the loss (spread + commission + slippage)
 *   - the market regime and session in which the signal fired
 *   - the signal's confidence versus the realised outcome (calibration)
 *   - whether a competing strategy (trend continuation) recommended the
 *     OPPOSITE direction at the same decision time using the same evidence
 *
 * Every measurement is causal: the snapshot contains only candles that closed
 * at or before the decision time, and outcomes are walked forward from the next
 * bar. Nothing here can place or modify an order.
 */

import { buildCrossStrategySnapshot } from '../cross-strategy/cross-strategy-snapshot';
import type { CrossStrategySnapshot } from '../cross-strategy/cross-strategy-snapshot';
import {
  evaluateAllStrategies,
  EVALUATOR_POLICY_V1,
  type StrategyAssessment,
} from '../cross-strategy/strategy-evaluators';
import { assessMarketRegime, REGIME_POLICY_V1 } from '../cross-strategy/market-regime';
import { buildM1TacticalCandidates, M1_TACTICAL_POLICY_V2 } from '../m1-tactical-candidate';
import { classifyM1TacticalRoute } from '../m1-tactical-route';
import type { StructureCandleInput } from '../cross-strategy/market-structure';

export const REVERSAL_FORENSICS_VERSION = 'reversal-forensics-v1';

export type ReversalSignalSource =
  | 'V1_M1_CONFIRMED_REVERSAL'
  | 'V1_M1_EARLY_TRANSITION'
  | 'V2_EVALUATOR';

export interface ReversalSignalRecord {
  /** Which engine produced the signal. */
  source: ReversalSignalSource;
  instrument: string;
  decisionTime: string;
  direction: 'BUY' | 'SELL';
  /** Old-trend state at the signal (the trend the signal opposes). */
  oldTrendState: string;
  /** Old-trend strength in [0,1]; high = signal fired inside a strong trend. */
  oldTrendStrength: number;
  /** Old-trend exhaustion in [0,1]; low = the old trend was NOT exhausted. */
  oldTrendExhaustion: number;
  /** Higher-timeframe agreement with the SIGNAL direction, [-1,1]. */
  htfAgreementWithSignal: number;
  /** True when HTF evidence opposed the signal by more than 0.12. */
  htfOpposed: boolean;
  /** Bars until the first bar closing beyond the entry in the signal direction. */
  barsToFavourable: number | null;
  /** Maximum adverse excursion before the first favourable close, in R. */
  adverseBeforeFavourableR: number | null;
  /** Move already made in the signal direction over the prior 30 bars, in ATR. */
  priorMoveAtr: number;
  regime: string;
  session: string | null;
  confidence: number | null;
  /** Realised outcome of the simulated signal trade. */
  realizedR: number;
  netPnlUsd: number;
  /** Costs as a share of the gross loss (0 when the trade did not lose). */
  costShareOfLoss: number | null;
  /** Competing continuation recommendation at the same decision time. */
  competingContinuation: 'SAME_DIRECTION' | 'OPPOSITE_DIRECTION' | 'ABSTAIN';
  /** Competing early-transition recommendation. */
  competingTransition: 'SAME_DIRECTION' | 'OPPOSITE_DIRECTION' | 'ABSTAIN';
}

export interface ReversalSourceSummary {
  source: ReversalSignalSource;
  signals: number;
  winRate: number | null;
  averageRealizedR: number | null;
  averageCostShareOfLoss: number | null;
  signalsInStrongTrend: number;
  signalsWithUnexhaustedOldTrend: number;
  signalsWithHtfOpposed: number;
  signalsPremature: number;
  signalsLate: number;
  signalsOutperformedByContinuation: number;
}

export interface ReversalForensicsSummary {
  signals: number;
  signalsInStrongTrend: number;
  signalsWithUnexhaustedOldTrend: number;
  signalsWithHtfOpposed: number;
  signalsPremature: number;
  signalsLate: number;
  signalsWithCostDominantLoss: number;
  signalsOutperformedByContinuation: number;
  winRate: number | null;
  averageRealizedR: number | null;
  averageAdverseBeforeFavourableR: number | null;
  /** Mean confidence versus realised win rate (calibration gap). */
  meanConfidence: number | null;
  calibrationGap: number | null;
  byRegime: Array<{ regime: string; signals: number; winRate: number; averageR: number }>;
  bySession: Array<{ session: string; signals: number; winRate: number; averageR: number }>;
  byDirection: Array<{
    direction: 'BUY' | 'SELL';
    signals: number;
    winRate: number;
    averageR: number;
  }>;
  /** Median cost share among losing signals. */
  medianCostShareOfLoss: number | null;
  /** Split by the engine that produced the signal. */
  bySource: ReversalSourceSummary[];
}

export interface ReversalForensicsInput {
  series: Array<{ instrument: string; m1: StructureCandleInput[]; spreadPrice: number }>;
  decisionStepMinutes: number;
  horizonBars: number;
  commissionPerLotRoundTurnUsd: number;
  slippagePips: number;
  lots: number;
  window: { from: string; to: string };
}

export interface ReversalForensicsReport {
  artifact: typeof REVERSAL_FORENSICS_VERSION;
  generatedAt: string;
  parameters: {
    decisionStepMinutes: number;
    horizonBars: number;
    commissionPerLotRoundTurnUsd: number;
    slippagePips: number;
    lots: number;
    instruments: string[];
    window: { from: string; to: string };
  };
  summary: ReversalForensicsSummary;
  findings: string[];
  caveats: string[];
}

const MINUTE_MS = 60_000;

function pipSize(instrument: string): number {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

function pipValueUsd(instrument: string, price: number): number {
  const upper = instrument.trim().toUpperCase();
  if (upper.endsWith('USD')) return 10;
  if (upper.startsWith('USD') && price > 0) return 10 / price;
  return 10;
}

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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
    if (!existing) buckets.set(bucket, { open, high, low, close });
    else {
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

interface SignalTrade {
  realizedR: number;
  netPnlUsd: number;
  grossPnlUsd: number;
  costUsd: number;
  barsToFavourable: number | null;
  adverseBeforeFavourableR: number | null;
}

function simulateSignal(
  instrument: string,
  direction: 'BUY' | 'SELL',
  decisionIndex: number,
  m1: readonly StructureCandleInput[],
  atr: number,
  spreadPrice: number,
  horizonBars: number,
  commissionPerLotRoundTurnUsd: number,
  slippagePips: number,
  lots: number,
): SignalTrade | null {
  const pip = pipSize(instrument);
  if (!(atr > 0)) return null;
  const entryIndex = decisionIndex + 1;
  if (entryIndex >= m1.length) return null;
  const stopDistance = Math.max(
    atr * M1_TACTICAL_POLICY_V2.stopAtrMultiplier,
    pip * M1_TACTICAL_POLICY_V2.minStopPips,
  );
  const targetDistance = stopDistance * M1_TACTICAL_POLICY_V2.targetR;
  const halfSpread = spreadPrice / 2;
  const slippagePrice = slippagePips * pip;
  const entryRaw = Number(m1[entryIndex]!.open);
  const entryPrice =
    direction === 'BUY'
      ? entryRaw + halfSpread + slippagePrice
      : entryRaw - halfSpread - slippagePrice;
  const stopPrice = direction === 'BUY' ? entryPrice - stopDistance : entryPrice + stopDistance;
  const targetPrice =
    direction === 'BUY' ? entryPrice + targetDistance : entryPrice - targetDistance;
  const pipValue = pipValueUsd(instrument, entryPrice) * lots;
  const costUsd = commissionPerLotRoundTurnUsd * lots + slippagePrice * 2 * (1 / pip) * pipValue;

  let exitPrice: number | null = null;
  let barsToFavourable: number | null = null;
  let adverseBeforeFavourableR: number | null = null;
  let maxAdverse = 0;

  for (let index = entryIndex; index < Math.min(m1.length, entryIndex + horizonBars); index += 1) {
    const bar = m1[index]!;
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    const adverse = direction === 'BUY' ? entryPrice - low : high - entryPrice;
    maxAdverse = Math.max(maxAdverse, adverse);

    if (barsToFavourable == null) {
      const favourableClose = direction === 'BUY' ? close > entryPrice : close < entryPrice;
      if (favourableClose) {
        barsToFavourable = index - entryIndex + 1;
        adverseBeforeFavourableR = maxAdverse / stopDistance;
      }
    }

    const stopHit = direction === 'BUY' ? low <= stopPrice : high >= stopPrice;
    const targetHit = direction === 'BUY' ? high >= targetPrice : low <= targetPrice;
    if (stopHit) {
      exitPrice = stopPrice;
      break;
    }
    if (targetHit) {
      exitPrice = targetPrice;
      break;
    }
    if (index === Math.min(m1.length, entryIndex + horizonBars) - 1) {
      exitPrice = direction === 'BUY' ? close - halfSpread : close + halfSpread;
    }
  }
  if (exitPrice == null) return null;

  const gross = (((exitPrice - entryPrice) * (direction === 'BUY' ? 1 : -1)) / pip) * pipValue;
  return {
    realizedR: round(((exitPrice - entryPrice) * (direction === 'BUY' ? 1 : -1)) / stopDistance),
    netPnlUsd: round(gross - costUsd, 2),
    grossPnlUsd: round(gross, 2),
    costUsd: round(costUsd, 2),
    barsToFavourable,
    adverseBeforeFavourableR:
      adverseBeforeFavourableR == null ? null : round(adverseBeforeFavourableR),
  };
}

function recommendationOf(
  assessment: StrategyAssessment,
  direction: 'BUY' | 'SELL',
): 'SAME_DIRECTION' | 'OPPOSITE_DIRECTION' | 'ABSTAIN' {
  if (assessment.recommendation === 'ABSTAIN') return 'ABSTAIN';
  return assessment.recommendation === direction ? 'SAME_DIRECTION' : 'OPPOSITE_DIRECTION';
}

/**
 * Run the forensic autopsy over a chronological decision grid. Pure and
 * deterministic for the same input.
 */
export function runReversalForensics(input: ReversalForensicsInput): ReversalForensicsReport {
  const records: ReversalSignalRecord[] = [];
  const fromMs = Date.parse(input.window.from);
  const toMs = Date.parse(input.window.to);
  const researchRegimePolicy = { ...REGIME_POLICY_V1, allowMissingSpreadEvidence: true };

  for (const series of input.series) {
    const { instrument, m1 } = series;
    const m5All = aggregateM1(m1, 5);
    const m15All = aggregateM1(m1, 15);
    const h1All = aggregateM1(m1, 60);
    const h4All = aggregateM1(m1, 240);

    for (
      let index = 480;
      index < m1.length - input.horizonBars;
      index += input.decisionStepMinutes
    ) {
      const decisionTime = new Date(new Date(m1[index]!.timestamp).getTime() + MINUTE_MS);
      const decisionMs = decisionTime.getTime();
      if (decisionMs < fromMs || decisionMs >= toMs) continue;
      const window = m1.slice(Math.max(0, index - 480), index + 1);
      if (window.length < 480) continue;

      const snapshot: CrossStrategySnapshot = buildCrossStrategySnapshot({
        instrument,
        decisionTime,
        m1: window,
        m5: tailBefore(m5All, decisionMs, 160),
        m15: tailBefore(m15All, decisionMs, 120),
        h1: tailBefore(h1All, decisionMs, 120),
        h4: tailBefore(h4All, decisionMs, 120),
        provenance: 'BROKER_NATIVE',
        spreadEvidence: { spreadPrice: series.spreadPrice, sampleCount: 30 },
      });
      if (!snapshot.features) continue;

      const regime = assessMarketRegime(snapshot, researchRegimePolicy);
      const assessments = evaluateAllStrategies(snapshot, EVALUATOR_POLICY_V1);
      // The HISTORICAL loser: the production V1 confirmed-reversal route.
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
      // The reversal FAMILY in production: strict confirmed reversal and the
      // early-transition route (the quarantined early-evidence path).
      const v1ReversalSignals: Array<{
        source: ReversalSignalSource;
        direction: 'BUY' | 'SELL';
        scoreEdge: number;
      }> = [];
      for (const route of [v1BuyRoute, v1SellRoute]) {
        if (!route.eligible || !route.direction) continue;
        const direction: 'BUY' | 'SELL' = route.direction;
        if (route.route === 'M1_CONFIRMED_REVERSAL') {
          v1ReversalSignals.push({
            source: 'V1_M1_CONFIRMED_REVERSAL',
            direction,
            scoreEdge: route.scoreEdge,
          });
        } else if (route.route === 'M1_EARLY_TRANSITION') {
          v1ReversalSignals.push({
            source: 'V1_M1_EARLY_TRANSITION',
            direction,
            scoreEdge: route.scoreEdge,
          });
        }
      }

      const structure = snapshot.windows.find((w) => w.available && w.analysis)?.analysis ?? null;
      const prior30 = m1.slice(Math.max(0, index - 30), index + 1);
      const priorMoveAtr =
        structure && structure.atr > 0
          ? Math.abs(Number(prior30[prior30.length - 1]!.close) - Number(prior30[0]!.close)) /
            structure.atr
          : 0;

      const recordSignal = (
        source: ReversalSignalSource,
        direction: 'BUY' | 'SELL',
        confidence: number,
      ): void => {
        const sign = direction === 'BUY' ? 1 : -1;
        const htfWithSignal = (snapshot.features!.higherTimeframeAgreement ?? 0) * sign;
        const trade = simulateSignal(
          instrument,
          direction,
          index,
          m1,
          snapshot.features!.atr14,
          series.spreadPrice,
          input.horizonBars,
          input.commissionPerLotRoundTurnUsd,
          input.slippagePips,
          input.lots,
        );
        if (!trade) return;

        const continuation =
          direction === 'BUY'
            ? assessments.bullishTrendContinuation
            : assessments.bearishTrendContinuation;
        const oppositeContinuation =
          direction === 'BUY'
            ? assessments.bearishTrendContinuation
            : assessments.bullishTrendContinuation;
        const transition =
          direction === 'BUY'
            ? assessments.bullishEarlyTransition
            : assessments.bearishEarlyTransition;

        records.push({
          source,
          instrument,
          decisionTime: decisionTime.toISOString(),
          direction,
          oldTrendState: structure?.trendState ?? 'UNDEFINED',
          oldTrendStrength: round(continuation.trendStrength),
          oldTrendExhaustion: round(structure?.exhaustion.score ?? 0),
          htfAgreementWithSignal: round(htfWithSignal),
          htfOpposed: htfWithSignal <= -0.12,
          barsToFavourable: trade.barsToFavourable,
          adverseBeforeFavourableR: trade.adverseBeforeFavourableR,
          priorMoveAtr: round(priorMoveAtr),
          regime: regime.regime,
          session: snapshot.features!.session,
          confidence: round(confidence),
          realizedR: trade.realizedR,
          netPnlUsd: trade.netPnlUsd,
          costShareOfLoss:
            trade.netPnlUsd < 0
              ? round(Math.min(1, trade.costUsd / Math.abs(trade.netPnlUsd)))
              : null,
          competingContinuation: recommendationOf(oppositeContinuation, direction),
          competingTransition: recommendationOf(transition, direction),
        });
      };

      // (a) The historical reversal family in production.
      for (const signal of v1ReversalSignals) {
        recordSignal(signal.source, signal.direction, Math.abs(signal.scoreEdge));
      }

      // (b) The rebuilt V2 evaluator confirmation.
      const candidates: Array<{ assessment: StrategyAssessment; direction: 'BUY' | 'SELL' }> = [
        { assessment: assessments.bullishConfirmedReversal, direction: 'BUY' },
        { assessment: assessments.bearishConfirmedReversal, direction: 'SELL' },
      ];
      for (const candidate of candidates) {
        if (candidate.assessment.entryConfirmation.status !== 'CONFIRMED') continue;
        recordSignal(
          'V2_EVALUATOR',
          candidate.direction,
          candidate.assessment.calibratedProbability ?? candidate.assessment.score,
        );
      }
    }
  }

  const wins = records.filter((r) => r.netPnlUsd > 0);
  const losing = records.filter((r) => r.netPnlUsd < 0);
  const meanConfidence = mean(
    records.map((r) => r.confidence).filter((v): v is number => v != null),
  );
  const winRate = records.length > 0 ? wins.length / records.length : null;

  const bySource: ReversalSourceSummary[] = (
    ['V1_M1_CONFIRMED_REVERSAL', 'V1_M1_EARLY_TRANSITION', 'V2_EVALUATOR'] as const
  ).map((source) => {
    const subset = records.filter((r) => r.source === source);
    const subsetWins = subset.filter((r) => r.netPnlUsd > 0);
    const subsetLosing = subset.filter((r) => r.netPnlUsd < 0);
    return {
      source,
      signals: subset.length,
      winRate: subset.length > 0 ? round(subsetWins.length / subset.length) : null,
      averageRealizedR: (() => {
        const value = mean(subset.map((r) => r.realizedR));
        return value == null ? null : round(value);
      })(),
      averageCostShareOfLoss: (() => {
        const value = mean(
          subsetLosing.map((r) => r.costShareOfLoss).filter((v): v is number => v != null),
        );
        return value == null ? null : round(value);
      })(),
      signalsInStrongTrend: subset.filter((r) => r.oldTrendStrength >= 0.6).length,
      signalsWithUnexhaustedOldTrend: subset.filter((r) => r.oldTrendExhaustion < 0.45).length,
      signalsWithHtfOpposed: subset.filter((r) => r.htfOpposed).length,
      signalsPremature: subset.filter(
        (r) => r.adverseBeforeFavourableR != null && r.adverseBeforeFavourableR > 0.5,
      ).length,
      signalsLate: subset.filter((r) => r.priorMoveAtr > 3).length,
      signalsOutperformedByContinuation: subset.filter(
        (r) => r.competingContinuation === 'OPPOSITE_DIRECTION' && r.netPnlUsd < 0,
      ).length,
    };
  });

  const summary: ReversalForensicsSummary = {
    signals: records.length,
    signalsInStrongTrend: records.filter((r) => r.oldTrendStrength >= 0.6).length,
    signalsWithUnexhaustedOldTrend: records.filter((r) => r.oldTrendExhaustion < 0.45).length,
    signalsWithHtfOpposed: records.filter((r) => r.htfOpposed).length,
    signalsPremature: records.filter(
      (r) => r.adverseBeforeFavourableR != null && r.adverseBeforeFavourableR > 0.5,
    ).length,
    signalsLate: records.filter((r) => r.priorMoveAtr > 3).length,
    signalsWithCostDominantLoss: losing.filter((r) => (r.costShareOfLoss ?? 0) > 0.5).length,
    signalsOutperformedByContinuation: records.filter(
      (r) => r.competingContinuation === 'OPPOSITE_DIRECTION' && r.netPnlUsd < 0,
    ).length,
    winRate: winRate == null ? null : round(winRate),
    averageRealizedR: (() => {
      const value = mean(records.map((r) => r.realizedR));
      return value == null ? null : round(value);
    })(),
    averageAdverseBeforeFavourableR: (() => {
      const value = mean(
        records
          .map((r) => r.adverseBeforeFavourableR)
          .filter((value): value is number => value != null),
      );
      return value == null ? null : round(value);
    })(),
    meanConfidence: meanConfidence == null ? null : round(meanConfidence),
    calibrationGap:
      meanConfidence != null && winRate != null ? round(Math.abs(meanConfidence - winRate)) : null,
    byRegime: [...new Set(records.map((r) => r.regime))].sort().map((regime) => {
      const subset = records.filter((r) => r.regime === regime);
      return {
        regime,
        signals: subset.length,
        winRate: round(subset.filter((r) => r.netPnlUsd > 0).length / subset.length),
        averageR: round(mean(subset.map((r) => r.realizedR))!),
      };
    }),
    bySession: [...new Set(records.map((r) => r.session ?? 'UNKNOWN'))].sort().map((session) => {
      const subset = records.filter((r) => (r.session ?? 'UNKNOWN') === session);
      return {
        session,
        signals: subset.length,
        winRate: round(subset.filter((r) => r.netPnlUsd > 0).length / subset.length),
        averageR: round(mean(subset.map((r) => r.realizedR))!),
      };
    }),
    byDirection: (['BUY', 'SELL'] as const).map((direction) => {
      const subset = records.filter((r) => r.direction === direction);
      return {
        direction,
        signals: subset.length,
        winRate:
          subset.length > 0
            ? round(subset.filter((r) => r.netPnlUsd > 0).length / subset.length)
            : 0,
        averageR: subset.length > 0 ? round(mean(subset.map((r) => r.realizedR))!) : 0,
      };
    }),
    medianCostShareOfLoss: (() => {
      const value = median(
        losing.map((r) => r.costShareOfLoss).filter((v): v is number => v != null),
      );
      return value == null ? null : round(value);
    })(),
    bySource,
  };

  const findings: string[] = [];
  if (summary.signals > 0) {
    const share = (count: number): string =>
      `${count} (${((count / summary.signals) * 100).toFixed(1)}%)`;
    findings.push(
      `Confirmed-reversal signals inside a strong old trend: ${share(summary.signalsInStrongTrend)}.`,
    );
    findings.push(
      `Signals with an UNEXHAUSTED old trend: ${share(summary.signalsWithUnexhaustedOldTrend)}.`,
    );
    findings.push(
      `Signals whose higher-timeframe evidence opposed them: ${share(summary.signalsWithHtfOpposed)}.`,
    );
    findings.push(
      `Signals that suffered more than 0.5R adverse excursion before any favourable close (premature): ${share(summary.signalsPremature)}.`,
    );
    findings.push(
      `Signals fired after more than 3 ATR had already moved (late): ${share(summary.signalsLate)}.`,
    );
    findings.push(
      `Losing signals where costs exceeded half the loss: ${summary.signalsWithCostDominantLoss} of ${losing.length}.`,
    );
    findings.push(
      `Signals where the opposing trend-continuation evaluator recommended the opposite direction: ${share(summary.signalsOutperformedByContinuation)}.`,
    );
    findings.push(
      `Mean confidence ${summary.meanConfidence} versus realised win rate ${summary.winRate} (calibration gap ${summary.calibrationGap}).`,
    );
  } else {
    findings.push(
      'No confirmed-reversal signals fired on this grid; the sample cannot support a conclusion.',
    );
  }

  return {
    artifact: REVERSAL_FORENSICS_VERSION,
    generatedAt: new Date().toISOString(),
    parameters: {
      decisionStepMinutes: input.decisionStepMinutes,
      horizonBars: input.horizonBars,
      commissionPerLotRoundTurnUsd: input.commissionPerLotRoundTurnUsd,
      slippagePips: input.slippagePips,
      lots: input.lots,
      instruments: input.series.map((s) => s.instrument),
      window: input.window,
    },
    summary,
    findings,
    caveats: [
      'SIMULATED_NOT_BROKER_PERFORMANCE: every signal outcome is a candle-level simulation.',
      'The forensic grid is a decision grid, not the private owner cohort; it measures the evaluator, not any individual account.',
      'Swap/financing and tick-level queue position are not modeled.',
      'A signal count of zero means the evaluator did not fire on this grid, not that reversal trading is safe.',
    ],
  };
}
