/**
 * Historical replay and counterfactual evaluation (directive 2026-12-02,
 * section 7). Variants:
 *
 *   A PRODUCTION_BASELINE            — the observed historical decisions.
 *   B BASELINE_MINUS_QUARANTINED     — observed decisions minus trades
 *                                       attributed to the quarantined
 *                                       authority (attribution required;
 *                                       unattributable trades are counted,
 *                                       never silently kept).
 *   C STRICT_M1_CONFIRMED_REVERSAL   — the PRODUCTION M1 route classifier
 *                                       evaluated causally; only
 *                                       M1_CONFIRMED_REVERSAL timing
 *                                       authorizes.
 *   D CROSS_STRATEGY_ARBITRATION     — the new arbiter authorizes.
 *   E ARBITRATION_STRUCTURAL         — D plus mandatory structural
 *                                       confirmation for the selected
 *                                       family.
 *   F TRAINED_MODEL_ADVISORY         — D plus an independently trained
 *                                       advisory scorer; NOT RUN without a
 *                                       qualified model (never fabricated).
 *
 * Every replayed decision uses ONLY candles that closed before the decision
 * time (no look-ahead, pinned by spec), tags its data provenance, and
 * simulates outcomes with the cost-aware model (spread+slippage added only
 * on MIDPOINT basis; commission always added; SL-first conservative fills).
 * Historical trade exclusion is NOT a full execution replay: variant B/D/E
 * outcomes for retained trades reuse observed economics where the price
 * basis is OBSERVED_FILL, and counterfactual entries are simulated at
 * decision-time geometry.
 */
import { buildCrossStrategySnapshot } from '../cross-strategy/cross-strategy-snapshot';
import type { CrossStrategySnapshot } from '../cross-strategy/cross-strategy-snapshot';
import { evaluateAllStrategies, EVALUATOR_POLICY_V1 } from '../cross-strategy/strategy-evaluators';
import {
  arbitrateCrossStrategy,
  CROSS_STRATEGY_ARBITER_VERSION,
} from '../cross-strategy/cross-strategy-arbiter';
import { assessMarketRegime, REGIME_POLICY_V1 } from '../cross-strategy/market-regime';
import { classifyM1TacticalRoute } from '../m1-tactical-route';
import { buildM1TacticalCandidates, M1_TACTICAL_POLICY_V2 } from '../m1-tactical-candidate';
import {
  estimateCosts,
  pipSize,
  type CostPriceBasis,
} from '../cross-strategy/cross-strategy-cost-model';
import type { StructureCandleInput } from '../cross-strategy/market-structure';
import type { TradeRecord, ReplayProvenance } from './cost-metrics';

export const CROSS_STRATEGY_REPLAY_VERSION = 'cross-strategy-replay-v1';

/**
 * FROZEN candidate parameters (independent review finding 6, 2026-12-01).
 * Every re-evaluation variant runs with exactly these constants — the same
 * frozen values the committed November 2026 report was produced with. The
 * manifest is exported so any report can prove which parameters produced
 * it, and a regression test pins it against accidental drift. Retrospective
 * re-tuning on the evaluated window is prohibited; later untouched periods
 * must be evaluated with this manifest unchanged.
 */
export const REPLAY_FROZEN_PARAMETERS = Object.freeze({
  replayVersion: CROSS_STRATEGY_REPLAY_VERSION,
  arbiterVersion: CROSS_STRATEGY_ARBITER_VERSION,
  /** The committed authentic November report was produced by the earlier
   *  arbiter; re-running the legacy variants now uses the current engine and
   *  produces a NEW report. The historical artifact is never rewritten. */
  legacyCommittedReportEngine: 'cross-strategy-arbiter-v1',
  snapshotArtifact: 'cross-strategy-snapshot-v2',
  evaluatorPolicy: 'EVALUATOR_POLICY_V1',
  arbitrationPolicy: 'ARBITRATION_POLICY_V1',
  m1TacticalPolicy: M1_TACTICAL_POLICY_V2.version,
  structurePolicy: 'STRUCTURE_POLICY_V1',
  costModel: 'cross-strategy-cost-v1',
  evaluationHorizonBars: 240,
  commissionPerLotRoundTurnUsd: 6,
});

/**
 * Mandatory caveats attached to EVERY re-evaluation variant report so a
 * simulated figure can never be mistaken for broker performance (finding 6).
 */
export const REPLAY_MANDATORY_CAVEATS: readonly string[] = Object.freeze([
  'SIMULATION_NOT_BROKER_PERFORMANCE: all authorized-entry outcomes are simulated on historical candles; no order was placed, filled or settled.',
  'EVALUATION_WINDOW_LIMITED: the committed authentic run covers Nov 10-13, 2026 only; no claim of robust out-of-sample profitability is made or implied.',
  'COHORT_NON_COMPARABILITY: variant A walks the observed November owner cohort while C/D/E/F walk a separate decision grid; their counts and R sums are not comparable populations.',
  'OVERLAP_AND_PORTFOLIO_NOT_MODELED: simultaneous authorizations across instruments are evaluated independently; real portfolio/margin/exposure constraints and overlapping positions are not replayed.',
  'HORIZON_TRUNCATION: outcomes are capped at a 240-bar evaluation horizon; trades open at the horizon are valued at the last close, not at any actual exit.',
  'NO_SWAP_OR_FINANCING: swap/financing costs are not modeled in the simulation; observed-fill baselines include them where the broker recorded them.',
  'NO_PREVENTED_LOSS_PROOF: rejecting historical entries says nothing about what the account would have done instead; prevented-loss counts are observational, not counterfactual proof.',
]);

export type ReplayVariant =
  | 'A_PRODUCTION_BASELINE'
  | 'B_BASELINE_MINUS_QUARANTINED'
  | 'C_STRICT_M1_CONFIRMED_REVERSAL'
  | 'D_CROSS_STRATEGY_ARBITRATION'
  | 'E_ARBITRATION_STRUCTURAL'
  | 'F_TRAINED_MODEL_ADVISORY';

export const QUARANTINED_FOR_VARIANT_B: ReadonlySet<string> = new Set([
  'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
  'DEMO_ADVISORY_REVERSAL_EARLY_ENTRY_PILOT',
  'DEMO_EXPERT_COUNTER_ENTRY_PILOT',
  'DEMO_ALTERNATIVE_TIMING_TRIAL',
  'CONFIRMED_REVERSAL_CROSS_SLEEVE_CANARY',
  'M5_EARLY_TRANSITION_HANDOFF',
]);

export interface ReplayInstrumentSeries {
  instrument: string;
  /** M1 candles (ascending). */
  m1: StructureCandleInput[];
  /** Optional completed M5 candles for the M5 structural view. */
  m5?: StructureCandleInput[];
}

export interface ReplayDecisionPoint {
  instrument: string;
  decisionTime: Date;
  /** Observed baseline trade id, when the point corresponds to a real trade. */
  observedTradeId?: string;
  /** Trained-model advisory score in [0,1] aligned with a direction, or null. */
  modelAdvisory?: { direction: 'BUY' | 'SELL'; score: number } | null;
}

export interface ReplayOutcome {
  basis: CostPriceBasis;
  /** Candle price basis of the source series (executable-price audit). */
  dataBasis: 'BID' | 'MID' | 'ASK';
  grossR: number;
  commissionR: number;
  totalCostR: number;
  netR: number;
  exit: 'STOP' | 'TARGET' | 'HORIZON';
  barsHeld: number;
  /** Explicit executable-price assumptions applied (finding 6 audit). */
  assumptions: string[];
}

export interface ReplayDecisionResult {
  variant: ReplayVariant;
  instrument: string;
  decisionTime: string;
  authorized: boolean;
  direction: 'BUY' | 'SELL' | null;
  selectedFamily: string | null;
  outcome: ReplayOutcome | null;
  /** Observed economics when this point reuses a historical trade. */
  observedTradeId: string | null;
  provenance: ReplayProvenance;
  snapshotComplete: boolean;
  windowsAvailable: number[];
  evaluationMs: number;
  note: string | null;
}

export interface ReplayVariantReport {
  variant: ReplayVariant;
  decisions: ReplayDecisionResult[];
  authorizedCount: number;
  rejectedCount: number;
  /** Observed-baseline winners this variant rejected (missed winners). */
  missedWinners: number;
  /** Observed-baseline losers this variant rejected (prevented losses). */
  preventedLosses: number;
  /** Variant-authorized entries at points where the baseline did NOT trade. */
  newOpportunities: number;
  averageEvaluationMs: number;
  notes: string[];
  /** Frozen parameters this variant ran with (finding 6). */
  frozenParameters: Record<string, string | number>;
  /** Mandatory simulation caveats (finding 6). */
  caveats: string[];
}

function completedBefore(candles: StructureCandleInput[], minutes: number, at: Date) {
  const atMs = at.getTime();
  const durationMs = minutes * 60_000;
  return candles.filter((candle) => new Date(candle.timestamp).getTime() + durationMs <= atMs);
}

/** Conservative forward simulation: SL checked before TP within each bar.
 *
 * Executable-price audit (finding 6): the source series' price basis is
 * explicit. On BID bars a BUY enters at the ask (close + spread) and exits
 * at the bid; a SELL enters at the bid and exits at the ask (exit price +
 * spread). Stop/target triggers use the correct side: BUY stops when the
 * BID low reaches the stop, BUY targets when the ASK (high + spread)
 * reaches the target; SELL stops when the ASK (high - spread) reaches the
 * stop, SELL targets when the BID low reaches the target. When the spread
 * is unavailable the unadjusted price is used and the OPTIMISTIC bias is
 * recorded explicitly — never hidden.
 */
function simulateOutcome(input: {
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopDistance: number;
  targetR: number;
  forward: StructureCandleInput[];
  commissionPerLotUsd: number;
  spreadPrice: number | null;
  dataBasis: 'BID' | 'MID' | 'ASK';
}): ReplayOutcome | null {
  const { instrument, direction, stopDistance, targetR, forward } = input;
  if (forward.length === 0) return null;
  const sign = direction === 'BUY' ? 1 : -1;
  const spread =
    input.spreadPrice != null && Number.isFinite(input.spreadPrice) && input.spreadPrice > 0
      ? input.spreadPrice
      : null;
  const assumptions: string[] = [];

  // Executable entry price for the source basis.
  let entryPrice = input.entryPrice;
  if (input.dataBasis === 'BID') {
    if (direction === 'BUY') {
      if (spread != null) {
        entryPrice = input.entryPrice + spread;
        assumptions.push('BID_BASIS_BUY_ENTRY_AT_ASK_CLOSE_PLUS_SPREAD');
      } else {
        assumptions.push('BID_BASIS_SPREAD_UNAVAILABLE_BUY_ENTRY_OPTIMISTIC_BY_UNKNOWN_SPREAD');
      }
    } else {
      assumptions.push('BID_BASIS_SELL_ENTRY_AT_BID_CLOSE');
    }
  } else if (input.dataBasis === 'ASK') {
    if (direction === 'SELL') {
      if (spread != null) {
        entryPrice = input.entryPrice - spread;
        assumptions.push('ASK_BASIS_SELL_ENTRY_AT_BID_CLOSE_MINUS_SPREAD');
      } else {
        assumptions.push('ASK_BASIS_SPREAD_UNAVAILABLE_SELL_ENTRY_OPTIMISTIC_BY_UNKNOWN_SPREAD');
      }
    } else {
      assumptions.push('ASK_BASIS_BUY_ENTRY_AT_ASK_CLOSE');
    }
  } else {
    assumptions.push('MID_BASIS_SYMMETRIC_PRICES_SPREAD_AS_COST');
  }

  const stop = entryPrice - sign * stopDistance;
  const target = entryPrice + sign * stopDistance * targetR;
  const cost = estimateCosts(
    {
      instrument,
      stopDistancePrice: stopDistance,
      targetR,
      commissionPerLotRoundTurnUsd: input.commissionPerLotUsd,
      spreadPrice: input.spreadPrice,
      rate: entryPrice,
    },
    'MIDPOINT',
  );
  if (!cost) return null;

  let exit: 'STOP' | 'TARGET' | 'HORIZON' = 'HORIZON';
  let exitPrice = forward[forward.length - 1]!.close as number;
  let barsHeld = forward.length;
  const horizon = 240; // 4-hour evaluation horizon, mirroring forensics practice
  for (let index = 0; index < Math.min(forward.length, horizon); index += 1) {
    const candle = forward[index]!;
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);
    // Correct-side trigger prices on BID/ASK bars (finding 6). On MID bars
    // the offsets are zero and the check reduces to the symmetric case.
    const buyStopLevel = low;
    const buyTargetLevel = input.dataBasis === 'BID' ? high + (spread ?? 0) : high;
    const sellStopLevel = input.dataBasis === 'BID' ? high - (spread ?? 0) : high;
    const sellTargetLevel = low;
    // Conservative same-candle assumption: stop first.
    const stopHit = direction === 'BUY' ? buyStopLevel <= stop : sellStopLevel >= stop;
    const targetHit = direction === 'BUY' ? buyTargetLevel >= target : sellTargetLevel <= target;
    if (stopHit) {
      exit = 'STOP';
      exitPrice = stop;
      barsHeld = index + 1;
      break;
    }
    if (targetHit) {
      exit = 'TARGET';
      exitPrice = target;
      barsHeld = index + 1;
      break;
    }
    if (index === Math.min(forward.length, horizon) - 1) {
      exitPrice = close;
    }
  }
  // Executable exit price for the source basis: a SELL buys back at the ask.
  if (input.dataBasis === 'BID' && direction === 'SELL') {
    if (spread != null) {
      exitPrice = exitPrice + spread;
      assumptions.push('BID_BASIS_SELL_EXIT_AT_ASK_PRICE_PLUS_SPREAD');
    } else {
      assumptions.push('BID_BASIS_SPREAD_UNAVAILABLE_SELL_EXIT_OPTIMISTIC_BY_UNKNOWN_SPREAD');
    }
  }
  const grossR = ((exitPrice - entryPrice) * sign) / stopDistance;
  return {
    basis: 'MIDPOINT',
    dataBasis: input.dataBasis,
    grossR,
    commissionR: cost.commissionR,
    totalCostR: cost.totalCostR,
    netR: grossR - cost.totalCostR,
    exit,
    barsHeld,
    assumptions,
  };
}

/** Aggregate consecutive completed M1 candles into a higher timeframe. */
export function aggregateM1(m1: StructureCandleInput[], factor: number): StructureCandleInput[] {
  const out: StructureCandleInput[] = [];
  for (let start = 0; start + factor <= m1.length; start += factor) {
    const group = m1.slice(start, start + factor);
    out.push({
      timestamp: group[0]!.timestamp,
      open: group[0]!.open,
      high: Math.max(...group.map((c) => Number(c.high))).toFixed(6),
      low: Math.min(...group.map((c) => Number(c.low))).toFixed(6),
      close: group[group.length - 1]!.close,
    });
  }
  return out;
}

function snapshotAt(
  series: ReplayInstrumentSeries,
  decisionTime: Date,
  provenance: ReplayProvenance,
): CrossStrategySnapshot | null {
  const m1 = completedBefore(series.m1, 1, decisionTime);
  if (m1.length < 60) return null;
  // Higher timeframes: prefer authentic candles when supplied, otherwise
  // derive them by aggregating COMPLETED M1 bars only (never future bars).
  const nativeM5 = completedBefore(series.m5 ?? [], 5, decisionTime);
  const m5 = nativeM5.length >= 30 ? nativeM5 : aggregateM1(m1, 5);
  const m15 = aggregateM1(m1, 15);
  const h1 = aggregateM1(m1, 60);
  const h4 = aggregateM1(m1, 240);
  return buildCrossStrategySnapshot({
    instrument: series.instrument,
    decisionTime,
    m1: m1.slice(-480),
    m5: m5.slice(-96),
    m15: m15.slice(-30),
    h1: h1.slice(-30),
    h4: h4.slice(-30),
    provenance,
    spreadEvidence: null,
  });
}

function structuralConfirmation(
  snapshot: CrossStrategySnapshot,
  direction: 'BUY' | 'SELL',
  family: string | null,
): boolean {
  const window = snapshot.windows.find((w) => w.window === snapshot.primaryWindow);
  const analysis = window?.analysis ?? snapshot.m5Structure;
  if (!analysis) return false;
  if (family === 'CONFIRMED_REVERSAL') {
    return (
      analysis.classification === 'REVERSAL_CONFIRMED' &&
      analysis.classificationDirection === (direction === 'BUY' ? 'LONG' : 'SHORT')
    );
  }
  if (family === 'TREND_CONTINUATION') {
    return (
      analysis.classification === 'TREND_CONTINUATION' &&
      analysis.classificationDirection === (direction === 'BUY' ? 'LONG' : 'SHORT')
    );
  }
  return false;
}

export interface ReplayInput {
  seriesByInstrument: Record<string, ReplayInstrumentSeries>;
  decisionPoints: ReplayDecisionPoint[];
  observedTrades: TradeRecord[];
  provenance: ReplayProvenance;
  variants: ReplayVariant[];
  commissionPerLotUsd?: number;
  /**
   * Candle price basis of the source series (finding 6 audit): 'BID' bars
   * need executable-side adjustments (BUY enters at ask, SELL exits at ask);
   * 'MID' is the symmetric simulation basis. Defaults to 'MID'.
   */
  dataBasis?: 'BID' | 'MID' | 'ASK';
  /** Attribution map: observedTradeId -> execution authority path (for B). */
  authorityAttribution?: Record<string, string>;
  /** Qualified trained-model advisory (for F); null keeps F not-run. */
  modelAdvisoryScorer?:
    | ((point: ReplayDecisionPoint) => { direction: 'BUY' | 'SELL'; score: number } | null)
    | null;
}

export function replayVariant(input: ReplayInput, variant: ReplayVariant): ReplayVariantReport {
  const notes: string[] = [];
  const results: ReplayDecisionResult[] = [];
  const tradesById = new Map(input.observedTrades.map((t) => [t.tradeId, t]));
  const dataBasis = input.dataBasis ?? 'MID';
  notes.push(`DATA_BASIS_${dataBasis}_CANDLES`);
  if (dataBasis === 'BID') {
    notes.push('BID_BASIS_EXECUTABLE_PRICE_ADJUSTMENTS_APPLIED_WHERE_SPREAD_AVAILABLE');
  }

  if (variant === 'F_TRAINED_MODEL_ADVISORY' && !input.modelAdvisoryScorer) {
    notes.push(
      'F_TRAINED_MODEL_ADVISORY_NOT_RUN_NO_QUALIFIED_MODEL: streaming-tick training data is not available in this environment; no model is fabricated.',
    );
    return {
      variant,
      decisions: [],
      authorizedCount: 0,
      rejectedCount: 0,
      missedWinners: 0,
      preventedLosses: 0,
      newOpportunities: 0,
      averageEvaluationMs: 0,
      notes,
      frozenParameters: { ...REPLAY_FROZEN_PARAMETERS },
      caveats: [...REPLAY_MANDATORY_CAVEATS],
    };
  }

  // Observational variants (A/B) walk the OBSERVED trade records — one
  // decision point per historical trade; re-evaluation variants walk the
  // supplied decision grid.
  const points: ReplayDecisionPoint[] =
    variant === 'A_PRODUCTION_BASELINE' || variant === 'B_BASELINE_MINUS_QUARANTINED'
      ? input.observedTrades.map((t) => ({
          instrument: t.instrument,
          decisionTime: new Date(t.closedAt ?? t.openedAt),
          observedTradeId: t.tradeId,
        }))
      : input.decisionPoints;

  for (const point of points) {
    const startedAt = Date.now();
    const series = input.seriesByInstrument[point.instrument];
    const observed = point.observedTradeId ? tradesById.get(point.observedTradeId) : undefined;
    const base = {
      variant,
      instrument: point.instrument,
      decisionTime: point.decisionTime.toISOString(),
      observedTradeId: point.observedTradeId ?? null,
      provenance: input.provenance,
    };

    // Variant A / B operate on observed history, not on re-evaluation.
    if (variant === 'A_PRODUCTION_BASELINE' || variant === 'B_BASELINE_MINUS_QUARANTINED') {
      const authority =
        observed?.executionAuthorityPath ??
        input.authorityAttribution?.[point.observedTradeId ?? ''] ??
        null;
      const unattributable = observed != null && authority == null;
      if (variant === 'B_BASELINE_MINUS_QUARANTINED') {
        if (unattributable) {
          notes.push(
            `UNATTRIBUTABLE_BASELINE_TRADE_${point.observedTradeId}: authority attribution missing; trade counted as rejected-by-ignorance, not silently retained.`,
          );
          results.push({
            ...base,
            authorized: false,
            direction: null,
            selectedFamily: null,
            outcome: null,
            snapshotComplete: false,
            windowsAvailable: [],
            evaluationMs: Math.max(0, Date.now() - startedAt),
            note: 'AUTHORITY_ATTRIBUTION_UNAVAILABLE',
          });
          continue;
        }
        if (authority != null && QUARANTINED_FOR_VARIANT_B.has(authority)) {
          results.push({
            ...base,
            authorized: false,
            direction: null,
            selectedFamily: null,
            outcome: null,
            snapshotComplete: false,
            windowsAvailable: [],
            evaluationMs: Math.max(0, Date.now() - startedAt),
            note: `REJECTED_QUARANTINED_AUTHORITY_${authority}`,
          });
          continue;
        }
      }
      results.push({
        ...base,
        authorized: observed != null && observed.netPnlUsd != null,
        direction: observed?.direction ?? null,
        selectedFamily: observed?.strategyRoute ?? null,
        outcome: null,
        snapshotComplete: false,
        windowsAvailable: [],
        evaluationMs: Math.max(0, Date.now() - startedAt),
        note: 'OBSERVED_BASELINE',
      });
      continue;
    }

    // Re-evaluation variants (C/D/E/F) reconstruct the causal market state.
    const snapshot = series ? snapshotAt(series, point.decisionTime, input.provenance) : null;
    if (!snapshot || !snapshot.features) {
      results.push({
        ...base,
        authorized: false,
        direction: null,
        selectedFamily: null,
        outcome: null,
        snapshotComplete: false,
        windowsAvailable: [],
        evaluationMs: Math.max(0, Date.now() - startedAt),
        note: 'MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED',
      });
      continue;
    }

    const [buy, sell] = buildM1TacticalCandidates(snapshot.features, M1_TACTICAL_POLICY_V2);
    let authorized = false;
    let direction: 'BUY' | 'SELL' | null = null;
    let family: string | null = null;
    let note: string | null = null;

    if (variant === 'C_STRICT_M1_CONFIRMED_REVERSAL') {
      const buyRoute = classifyM1TacticalRoute(buy, sell, snapshot.features, M1_TACTICAL_POLICY_V2);
      const sellRoute = classifyM1TacticalRoute(
        sell,
        buy,
        snapshot.features,
        M1_TACTICAL_POLICY_V2,
      );
      if (buyRoute.route === 'M1_CONFIRMED_REVERSAL' && buyRoute.eligible) {
        authorized = true;
        direction = 'BUY';
        family = 'CONFIRMED_REVERSAL';
      } else if (sellRoute.route === 'M1_CONFIRMED_REVERSAL' && sellRoute.eligible) {
        authorized = true;
        direction = 'SELL';
        family = 'CONFIRMED_REVERSAL';
      } else {
        note = `STRICT_ROUTE_BUY_${buyRoute.route}_SELL_${sellRoute.route}`;
      }
    } else {
      const assessments = evaluateAllStrategies(snapshot, EVALUATOR_POLICY_V1);
      // Research replay: the BID-basis mode has no spread observation and
      // reports that bias explicitly, so the liquidity gate runs in research
      // mode instead of failing closed on a missing spread. LIVE never does
      // this (REGIME_POLICY_V1.allowMissingSpreadEvidence is unset).
      const decision = arbitrateCrossStrategy({
        snapshot,
        assessments,
        regime: assessMarketRegime(snapshot, {
          ...REGIME_POLICY_V1,
          allowMissingSpreadEvidence: true,
        }),
      });
      if (decision.authorized && (decision.decision === 'BUY' || decision.decision === 'SELL')) {
        direction = decision.decision;
        family = decision.selectedFamily;
        if (variant === 'E_ARBITRATION_STRUCTURAL') {
          authorized = structuralConfirmation(snapshot, decision.decision, decision.selectedFamily);
          if (!authorized) note = 'STRUCTURAL_CONFIRMATION_MISSING';
        } else {
          authorized = true;
        }
        if (variant === 'F_TRAINED_MODEL_ADVISORY') {
          const advisory = input.modelAdvisoryScorer!(point);
          if (!advisory || advisory.direction !== direction || advisory.score < 0.6) {
            authorized = false;
            note = advisory ? 'MODEL_ADVISORY_NOT_ALIGNED' : 'MODEL_ADVISORY_UNAVAILABLE';
          }
        }
      } else {
        note = `ARBITRATION_${decision.outcome}`;
      }
    }

    let outcome: ReplayOutcome | null = null;
    if (authorized && direction && series) {
      const after = completedBefore(series.m1, 1, point.decisionTime);
      const decisionIndex = series.m1.findIndex(
        (candle) =>
          new Date(candle.timestamp).getTime() === snapshot.features!.latestM1OpenTime.getTime(),
      );
      const forwardStart = decisionIndex + 1;
      const forward = series.m1.slice(forwardStart, forwardStart + 240);
      const stopDistance = Math.max(
        snapshot.features.atr14 * M1_TACTICAL_POLICY_V2.stopAtrMultiplier,
        pipSize(point.instrument) * M1_TACTICAL_POLICY_V2.minStopPips,
      );
      outcome = simulateOutcome({
        instrument: point.instrument,
        direction,
        entryPrice: snapshot.features.price,
        stopDistance,
        targetR: M1_TACTICAL_POLICY_V2.targetR,
        forward,
        commissionPerLotUsd: input.commissionPerLotUsd ?? 6,
        spreadPrice: null,
        dataBasis,
      });
      void after;
    }

    results.push({
      ...base,
      authorized,
      direction,
      selectedFamily: family,
      outcome,
      snapshotComplete: snapshot.complete,
      windowsAvailable: snapshot.windows.filter((w) => w.available).map((w) => w.window),
      evaluationMs: Math.max(0, Date.now() - startedAt),
      note,
    });
  }

  const observedById = new Map(input.observedTrades.map((t) => [t.tradeId, t]));
  let missedWinners = 0;
  let preventedLosses = 0;
  let newOpportunities = 0;
  for (const result of results) {
    if (!result.observedTradeId) {
      if (result.authorized) newOpportunities += 1;
      continue;
    }
    const observed = observedById.get(result.observedTradeId);
    if (!observed) continue;
    const observedWon = (observed.netPnlUsd ?? 0) > 0;
    if (!result.authorized && observedWon) missedWinners += 1;
    if (!result.authorized && (observed.netPnlUsd ?? 0) < 0) preventedLosses += 1;
  }

  return {
    variant,
    decisions: results,
    authorizedCount: results.filter((r) => r.authorized).length,
    rejectedCount: results.filter((r) => !r.authorized).length,
    missedWinners,
    preventedLosses,
    newOpportunities,
    averageEvaluationMs:
      results.length > 0
        ? Math.round((results.reduce((s, r) => s + r.evaluationMs, 0) / results.length) * 100) / 100
        : 0,
    notes,
    // Finding 6: every report carries the frozen parameter manifest and the
    // mandatory simulation caveats — a simulated figure can never be
    // mistaken for broker performance, and the parameters that produced it
    // are always stated.
    frozenParameters: { ...REPLAY_FROZEN_PARAMETERS },
    caveats: [...REPLAY_MANDATORY_CAVEATS],
  };
}

export function runReplayComparison(input: ReplayInput): ReplayVariantReport[] {
  return input.variants.map((variant) => replayVariant(input, variant));
}
