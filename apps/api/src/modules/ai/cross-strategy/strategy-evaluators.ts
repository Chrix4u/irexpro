/**
 * Six independent strategy evaluators (2026-12-02 directive, section 3):
 * Bullish/Bearish Trend Continuation, Bullish/Bearish Confirmed Reversal,
 * Bullish/Bearish Early Transition.
 *
 * Contract:
 *   - Every evaluator is a PURE function over the SAME immutable
 *     `CrossStrategySnapshot`; none of them can submit, size or influence a
 *     broker order directly. Execution authority is granted exclusively by
 *     the cross-strategy arbiter plus the unchanged downstream gates.
 *   - Each evaluator returns: direction, strategy-specific score, calibrated
 *     probability (only where evidence supports calibration), market
 *     structure, trend strength and exhaustion, entry-confirmation status,
 *     expected gross and after-cost return, supporting AND contradicting
 *     evidence, invalidation conditions, and a BUY / SELL / ABSTAIN
 *     recommendation scoped to its own side.
 *   - A bullish evaluator can only recommend BUY or ABSTAIN; a bearish one
 *     only SELL or ABSTAIN. Rejection of one direction is NEVER an approval
 *     of the opposite direction (arbiter rule 8).
 */

import type { M1TacticalFeatureSnapshot } from '../m1-tactical-features';
import { M1_TACTICAL_POLICY_V2 } from '../m1-tactical-candidate';
import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import { primaryStructure } from './cross-strategy-snapshot';
import { estimateCosts, type CostModelResult } from './cross-strategy-cost-model';
import type { StructureAnalysis, StructureClassification } from './market-structure';
import {
  analyzeContinuation,
  CONTINUATION_POLICY_V1,
  type ContinuationAnalysis,
  type ContinuationPolicy,
} from './continuation-intelligence';
import { assessMarketRegime, type RegimeAssessment } from './market-regime';
import { scoreDirectionalModel, type DirectionalModelScore } from './directional-model';
import {
  classifyTransition,
  TRANSITION_POLICY_V1,
  type TransitionClassification,
} from './transition-classifier';

export const STRATEGY_EVALUATOR_VERSION = 'strategy-evaluators-v1';

export type StrategyFamily = 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION';
export type EvaluatorSide = 'BULLISH' | 'BEARISH';
export type TradeRecommendation = 'BUY' | 'SELL' | 'ABSTAIN';
export type EntryConfirmationStatus = 'CONFIRMED' | 'PENDING' | 'REJECTED';

export type StrategyId =
  | 'BULLISH_TREND_CONTINUATION'
  | 'BEARISH_TREND_CONTINUATION'
  | 'BULLISH_CONFIRMED_REVERSAL'
  | 'BEARISH_CONFIRMED_REVERSAL'
  | 'BULLISH_EARLY_TRANSITION'
  | 'BEARISH_EARLY_TRANSITION';

export interface EvidenceItem {
  code: string;
  detail: string;
  /** Independent evidence family, used by the arbiter's agreement rule. */
  family: 'STRUCTURE' | 'MOMENTUM' | 'HTF' | 'COST' | 'EXPERT';
}

export interface StrategyAssessment {
  strategyId: StrategyId;
  family: StrategyFamily;
  side: EvaluatorSide;
  /** LONG for bullish evaluators, SHORT for bearish evaluators. */
  direction: 'LONG' | 'SHORT';
  recommendation: TradeRecommendation;
  /** Strategy-specific score in [0, 1]. */
  score: number;
  /** Calibrated probability of a positive after-cost outcome, or null when
   *  no calibrated evidence exists. Never fabricated. */
  calibratedProbability: number | null;
  calibrationBasis: 'UNCALIBRATED' | 'HISTORICAL_COHORT';
  marketStructure: {
    classification: StructureClassification | 'UNAVAILABLE';
    direction: 'LONG' | 'SHORT' | 'NEUTRAL';
    trendState: string;
    reasons: string[];
    window: number | null;
  };
  trendStrength: number;
  trendExhaustion: number;
  entryConfirmation: {
    status: EntryConfirmationStatus;
    evidence: string[];
  };
  expectedReturns: {
    grossExpectedR: number | null;
    afterCostExpectedR: number | null;
    probabilityAdjustedR: number | null;
    cost: CostModelResult | null;
  };
  supportingEvidence: EvidenceItem[];
  contradictingEvidence: EvidenceItem[];
  invalidationConditions: string[];
  windowsAnalyzed: { window: number; bars: number; available: boolean }[];
  snapshotFingerprint: string;
  evaluatorVersion: typeof STRATEGY_EVALUATOR_VERSION;
  /** Regime and liquidity context the evaluator read (never null once the
   *  snapshot carries candles; null only for a candle-less snapshot). */
  marketRegime?: RegimeAssessment | null;
  /** Trained-model provenance behind calibratedProbability (when present). */
  directionalModel?: { modelVersion: string; pDirection: number } | null;
  /** Continuation feature bundle (trend-continuation evaluators only). */
  continuation?: ContinuationAnalysis | null;
  /** Transition classification (early-transition evaluators only). */
  transition?: TransitionClassification | null;
}

export interface EvaluatorPolicy {
  /** Score at which a continuation is "strong" for arbitration. */
  strongContinuationScore: number;
  strongReversalScore: number;
  strongEarlyTransitionScore: number;
  minReversalDirectionQuality: number;
  minReversalImpulseAtr: number;
  minContinuationDirectionQuality: number;
  minContinuationMomentumAtr: number;
  minEarlyTransitionImpulseAtr: number;
  maxExhaustionForContinuation: number;
  targetR: number;
  stopAtrMultiplier: number;
  minStopPips: number;
}

export const EVALUATOR_POLICY_V1: Readonly<EvaluatorPolicy> = Object.freeze({
  strongContinuationScore: 0.62,
  strongReversalScore: 0.6,
  strongEarlyTransitionScore: 0.66,
  minReversalDirectionQuality: 0.6,
  minReversalImpulseAtr: 0.25,
  minContinuationDirectionQuality: 0.58,
  minContinuationMomentumAtr: 0.12,
  minEarlyTransitionImpulseAtr: 0.2,
  maxExhaustionForContinuation: 0.5,
  targetR: M1_TACTICAL_POLICY_V2.targetR,
  stopAtrMultiplier: M1_TACTICAL_POLICY_V2.stopAtrMultiplier,
  minStopPips: M1_TACTICAL_POLICY_V2.minStopPips,
});

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function signOf(side: EvaluatorSide): number {
  return side === 'BULLISH' ? 1 : -1;
}

function directionWords(side: EvaluatorSide): 'BUY' | 'SELL' {
  return side === 'BULLISH' ? 'BUY' : 'SELL';
}

interface EvaluatorContext {
  snapshot: CrossStrategySnapshot;
  policy: EvaluatorPolicy;
  side: EvaluatorSide;
  features: M1TacticalFeatureSnapshot | null;
  structure: StructureAnalysis | null;
  sign: number;
  costs: CostModelResult | null;
}

function buildContext(
  snapshot: CrossStrategySnapshot,
  policy: EvaluatorPolicy,
  side: EvaluatorSide,
): EvaluatorContext {
  const features = snapshot.features;
  const structure = primaryStructure(snapshot);
  let costs: CostModelResult | null = null;
  if (features) {
    const stopDistance = Math.max(
      features.atr14 * policy.stopAtrMultiplier,
      pipSizeOf(snapshot.instrument) * policy.minStopPips,
    );
    costs = estimateCosts(
      {
        instrument: snapshot.instrument,
        stopDistancePrice: stopDistance,
        targetR: policy.targetR,
        spreadPrice: snapshot.spreadEvidence?.spreadPrice ?? null,
        rate: features.price,
      },
      'MIDPOINT',
    );
  }
  return { snapshot, policy, side, features, structure, sign: signOf(side), costs };
}

function pipSizeOf(instrument: string): number {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

function windowsAnalyzed(snapshot: CrossStrategySnapshot): StrategyAssessment['windowsAnalyzed'] {
  return snapshot.windows.map((w) => ({
    window: w.window,
    bars: w.bars,
    available: w.available,
  }));
}

function baseAssessment(
  context: EvaluatorContext,
  family: StrategyFamily,
  strategyId: StrategyId,
): Omit<
  StrategyAssessment,
  | 'score'
  | 'recommendation'
  | 'marketStructure'
  | 'trendStrength'
  | 'trendExhaustion'
  | 'entryConfirmation'
  | 'expectedReturns'
  | 'supportingEvidence'
  | 'contradictingEvidence'
  | 'invalidationConditions'
> & {
  score: number;
  recommendation: TradeRecommendation;
  marketStructure: StrategyAssessment['marketStructure'];
  trendStrength: number;
  trendExhaustion: number;
  entryConfirmation: StrategyAssessment['entryConfirmation'];
  expectedReturns: StrategyAssessment['expectedReturns'];
  supportingEvidence: EvidenceItem[];
  contradictingEvidence: EvidenceItem[];
  invalidationConditions: string[];
} {
  const { snapshot, structure, costs } = context;
  return {
    strategyId,
    family,
    side: context.side,
    direction: context.side === 'BULLISH' ? 'LONG' : 'SHORT',
    recommendation: 'ABSTAIN',
    score: 0,
    calibratedProbability: null,
    calibrationBasis: 'UNCALIBRATED',
    marketStructure: {
      classification: structure?.classification ?? 'UNAVAILABLE',
      direction: structure?.classificationDirection ?? 'NEUTRAL',
      trendState: structure?.trendState ?? 'UNAVAILABLE',
      reasons: structure?.classificationReasons ?? [],
      window: structure?.windowBars ?? null,
    },
    trendStrength: 0,
    trendExhaustion: structure?.exhaustion.score ?? 0,
    entryConfirmation: { status: 'REJECTED', evidence: [] },
    expectedReturns: {
      grossExpectedR: costs ? costs.grossExpectedR : null,
      afterCostExpectedR: costs ? costs.afterCostExpectedR : null,
      probabilityAdjustedR: null,
      cost: costs,
    },
    supportingEvidence: [],
    contradictingEvidence: [],
    invalidationConditions: [],
    windowsAnalyzed: windowsAnalyzed(snapshot),
    snapshotFingerprint: snapshot.fingerprint,
    evaluatorVersion: STRATEGY_EVALUATOR_VERSION,
    marketRegime: snapshot.m1.candles.length > 0 ? assessMarketRegime(snapshot) : null,
  };
}

function aligned(value: number | undefined | null, sign: number): number {
  if (value == null || !Number.isFinite(value)) return 0;
  return value * sign;
}

// ---------------------------------------------------------------------------
// Trend Continuation evaluators
// ---------------------------------------------------------------------------

export function evaluateTrendContinuation(
  snapshot: CrossStrategySnapshot,
  policy: EvaluatorPolicy = EVALUATOR_POLICY_V1,
  side: EvaluatorSide,
  continuationPolicy: ContinuationPolicy = CONTINUATION_POLICY_V1,
): StrategyAssessment {
  const context = buildContext(snapshot, policy, side);
  const assessment = baseAssessment(
    context,
    'TREND_CONTINUATION',
    side === 'BULLISH' ? 'BULLISH_TREND_CONTINUATION' : 'BEARISH_TREND_CONTINUATION',
  );
  const { features, structure, sign } = context;
  if (!features || !structure) {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: ['MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED'],
    };
    assessment.contradictingEvidence.push({
      code: 'EVIDENCE_UNAVAILABLE',
      detail: 'Feature snapshot or structural analysis missing; fail closed.',
      family: 'STRUCTURE',
    });
    return assessment;
  }

  const directionQuality = clamp01(0.5 + aligned(features.higherTimeframeAgreement, sign) / 2);
  const momentum3 = aligned(features.momentum3Atr, sign);
  const momentum5 = aligned(features.momentum5Atr, sign);
  const emaSeparation = aligned(features.emaSeparationAtr, sign);
  const emaSlope = aligned(features.emaSlopeAtr, sign);
  const m5BodyPressure3 = aligned(features.m5BodyPressure3, sign);
  const failedBreakoutWithDirection =
    sign > 0 ? features.failedBreakoutUp : features.failedBreakoutDown;
  const trendAligned = structure.trendState === (sign > 0 ? 'UPTREND' : 'DOWNTREND');
  const exhaustion = structure.exhaustion.score;

  // Continuation intelligence (multi-timeframe, pullback health, momentum
  // persistence/acceleration, breakout quality, volatility regime). It never
  // authorizes anything on its own: it can CONFIRM the shape, or DOWNGRADE a
  // confirmation to PENDING when the continuation is exhausted or the pullback
  // is already too deep.
  const continuation = analyzeContinuation(
    snapshot,
    side,
    assessment.marketRegime ?? assessMarketRegime(snapshot),
    continuationPolicy,
  );
  assessment.continuation = continuation;

  // Trend strength: structural trend + EMA geometry + HTF agreement + M5 body.
  assessment.trendStrength = clamp01(
    0.3 * (trendAligned ? 1 : structure.trendState === 'RANGE' ? 0.3 : 0) +
      0.2 * clamp01(emaSeparation / 1.5) +
      0.2 * clamp01(0.5 + directionQuality - 0.5) +
      0.15 * clamp01(momentum5 / 1.5) +
      0.15 * clamp01(Math.abs(m5BodyPressure3)),
  );
  assessment.trendExhaustion = exhaustion;

  const supporting: EvidenceItem[] = [];
  const contradicting: EvidenceItem[] = [];
  if (trendAligned) {
    supporting.push({
      code: `STRUCTURE_TREND_${structure.trendState}`,
      detail: `Swing sequence ${structure.swingLabels.map((l) => l.kind).join(',')} over ${structure.windowBars} bars.`,
      family: 'STRUCTURE',
    });
  } else {
    contradicting.push({
      code: 'STRUCTURE_TREND_NOT_ALIGNED',
      detail: `Structure trend state ${structure.trendState} does not support ${assessment.direction}.`,
      family: 'STRUCTURE',
    });
  }
  if (emaSeparation > 0 && emaSlope > 0) {
    supporting.push({
      code: 'EMA_GEOMETRY_ALIGNED',
      detail: `EMA separation ${emaSeparation.toFixed(2)} ATR, slope ${emaSlope.toFixed(2)} ATR.`,
      family: 'MOMENTUM',
    });
  } else {
    contradicting.push({
      code: 'EMA_GEOMETRY_NOT_ALIGNED',
      detail: `EMA separation ${emaSeparation.toFixed(2)} ATR, slope ${emaSlope.toFixed(2)} ATR.`,
      family: 'MOMENTUM',
    });
  }
  if (momentum3 >= policy.minContinuationMomentumAtr) {
    supporting.push({
      code: 'M1_MOMENTUM_ALIGNED',
      detail: `3-bar momentum ${momentum3.toFixed(2)} ATR in direction.`,
      family: 'MOMENTUM',
    });
  }
  if (aligned(features.higherTimeframeAgreement, sign) >= 0.12) {
    supporting.push({
      code: 'HTF_AGREEMENT',
      detail: `Higher-timeframe agreement ${aligned(features.higherTimeframeAgreement, sign).toFixed(2)}.`,
      family: 'HTF',
    });
  } else if (aligned(features.higherTimeframeAgreement, sign) <= -0.12) {
    contradicting.push({
      code: 'HTF_CONFLICT',
      detail: `Higher-timeframe agreement ${aligned(features.higherTimeframeAgreement, sign).toFixed(2)} conflicts.`,
      family: 'HTF',
    });
  }
  if (failedBreakoutWithDirection) {
    contradicting.push({
      code: 'FAILED_BREAKOUT_WITH_DIRECTION',
      detail: 'Latest candle broke out in this direction and closed back inside.',
      family: 'STRUCTURE',
    });
  }
  if (exhaustion >= policy.maxExhaustionForContinuation) {
    contradicting.push({
      code: 'TREND_EXHAUSTED',
      detail: `Exhaustion score ${exhaustion.toFixed(2)} (${structure.exhaustion.factors.join(',')}).`,
      family: 'STRUCTURE',
    });
  }
  if (context.costs && context.costs.afterCostExpectedR <= 0) {
    contradicting.push({
      code: 'COST_FLOOR_NOT_MET',
      detail: `After-cost expected R ${context.costs.afterCostExpectedR.toFixed(3)} at target geometry.`,
      family: 'COST',
    });
  }

  // Continuation-intelligence evidence (independent of the impulse gates).
  const cf = continuation.features;
  if (cf.availableFeatures.includes('mtfAlignment')) {
    const item: EvidenceItem = {
      code: cf.mtfAlignment >= 0.12 ? 'MTF_ALIGNMENT_SUPPORTIVE' : 'MTF_ALIGNMENT_NOT_SUPPORTIVE',
      detail: `Weighted M5/M15/H1/H4 alignment ${cf.mtfAlignment.toFixed(2)} for ${assessment.direction}.`,
      family: 'HTF',
    };
    if (cf.mtfAlignment >= 0.12) supporting.push(item);
    else if (cf.mtfAlignment <= -0.12) contradicting.push(item);
  }
  if (cf.availableFeatures.includes('momentumPersistence')) {
    const item: EvidenceItem = {
      code:
        cf.momentumPersistence >= 0.5
          ? 'MOMENTUM_PERSISTENCE_SUPPORTIVE'
          : 'MOMENTUM_PERSISTENCE_WEAK',
      detail: `${(cf.momentumPersistence * 100).toFixed(0)}% of the last ${CONTINUATION_POLICY_V1.persistenceBars} bars closed with the trend; acceleration ${cf.momentumAcceleration.toFixed(2)} ATR.`,
      family: 'MOMENTUM',
    };
    if (cf.momentumPersistence >= 0.5) supporting.push(item);
    else contradicting.push(item);
  }
  if (cf.availableFeatures.includes('breakoutQuality')) {
    if (cf.failedBreakout) {
      contradicting.push({
        code: 'BREAKOUT_FAILED',
        detail: 'The latest with-trend breakout closed back inside the range.',
        family: 'STRUCTURE',
      });
    } else if (cf.breakoutQuality > 0.2) {
      supporting.push({
        code: 'BREAKOUT_FOLLOW_THROUGH',
        detail: `Breakout follow-through quality ${cf.breakoutQuality.toFixed(2)}.`,
        family: 'STRUCTURE',
      });
    }
  }
  if (cf.retracementRatio != null) {
    const healthy = cf.retracementRatio <= continuationPolicy.maxHealthyRetracement;
    const item: EvidenceItem = {
      code: healthy ? 'PULLBACK_HEALTHY' : 'PULLBACK_TOO_DEEP',
      detail: `Pullback retracement ${(cf.retracementRatio * 100).toFixed(0)}% of the impulse (${cf.pullbackDepthAtr.toFixed(2)} ATR over ${cf.pullbackDurationBars} bars).`,
      family: 'STRUCTURE',
    };
    if (healthy) supporting.push(item);
    else contradicting.push(item);
  }

  const continuationDowngraded =
    continuation.verdict === 'PULLBACK_IN_PROGRESS' ||
    continuation.verdict === 'EXHAUSTION_WARNING';

  const structuralContinuation =
    structure.classification === 'TREND_CONTINUATION' &&
    structure.classificationDirection === assessment.direction;
  const featureShape =
    directionQuality >= policy.minContinuationDirectionQuality &&
    momentum3 >= policy.minContinuationMomentumAtr &&
    emaSeparation > 0 &&
    !failedBreakoutWithDirection;

  if (
    structuralContinuation &&
    featureShape &&
    exhaustion < policy.maxExhaustionForContinuation &&
    !continuationDowngraded
  ) {
    assessment.entryConfirmation = {
      status: 'CONFIRMED',
      evidence: [
        'STRUCTURE_TREND_CONTINUATION_ALIGNED',
        'FEATURE_CONTINUATION_SHAPE',
        'EXHAUSTION_BELOW_FLOOR',
        ...(continuation.verdict === 'CONTINUATION_SUPPORTED'
          ? ['CONTINUATION_INTELLIGENCE_SUPPORTED']
          : []),
      ],
    };
    assessment.recommendation = directionWords(context.side);
  } else if (structuralContinuation && featureShape) {
    assessment.entryConfirmation = {
      status: 'PENDING',
      evidence: [
        continuationDowngraded
          ? `CONTINUATION_INTELLIGENCE_${continuation.verdict}`
          : 'CONTINUATION_SHAPE_BUT_EXHAUSTED',
        `EXHAUSTION_${exhaustion.toFixed(2)}`,
      ],
    };
  } else {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: [
        structuralContinuation ? 'FEATURE_SHAPE_MISSING' : 'STRUCTURE_NOT_CONTINUATION_ALIGNED',
      ],
    };
  }

  const continuationSupport =
    continuation.verdict === 'CONTINUATION_SUPPORTED'
      ? 1
      : continuation.verdict === 'PULLBACK_IN_PROGRESS' ||
          continuation.verdict === 'EXHAUSTION_WARNING'
        ? 0.2
        : 0.5;
  assessment.score = clamp01(
    0.45 * assessment.trendStrength +
      0.25 * (structuralContinuation ? 1 : 0) +
      0.15 * (featureShape ? 1 : 0) +
      0.1 * (1 - exhaustion) +
      0.05 * continuationSupport,
  );
  if (assessment.recommendation === 'ABSTAIN') assessment.score = Math.min(assessment.score, 0.58);

  assessment.supportingEvidence = supporting;
  assessment.contradictingEvidence = contradicting;
  assessment.invalidationConditions = [
    `M1 close beyond ${assessment.direction === 'LONG' ? 'stop below' : 'stop above'} 1.1x ATR invalidates the continuation entry`,
    'A confirmed counter-direction structure break (CHoCH) invalidates the trend thesis',
    'Exhaustion rising above 0.6 while holding converts the entry to exit review',
  ];
  return assessment;
}

// ---------------------------------------------------------------------------
// Confirmed Reversal evaluators
// ---------------------------------------------------------------------------

export function evaluateConfirmedReversal(
  snapshot: CrossStrategySnapshot,
  policy: EvaluatorPolicy = EVALUATOR_POLICY_V1,
  side: EvaluatorSide,
): StrategyAssessment {
  const context = buildContext(snapshot, policy, side);
  const assessment = baseAssessment(
    context,
    'CONFIRMED_REVERSAL',
    side === 'BULLISH' ? 'BULLISH_CONFIRMED_REVERSAL' : 'BEARISH_CONFIRMED_REVERSAL',
  );
  const { features, structure, sign } = context;
  if (!features || !structure) {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: ['MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED'],
    };
    return assessment;
  }

  // Production-parity reversal impulse gates (m1-tactical-route.ts).
  const failedBreakoutAgainstOldTrend =
    sign > 0 ? features.failedBreakoutDown : features.failedBreakoutUp;
  const momentum1 = aligned(features.momentum1Atr, sign);
  const momentum3 = aligned(features.momentum3Atr, sign);
  const momentum5 = aligned(features.momentum5Atr, sign);
  const emaSlope = aligned(features.emaSlopeAtr, sign);
  const m5Momentum1 = aligned(features.m5Momentum1Atr, sign);
  const m5Momentum3 = aligned(features.m5Momentum3Atr, sign);
  const m5BodyPressure3 = aligned(features.m5BodyPressure3, sign);
  const m5LatestBodyPressure = aligned(features.m5LatestBodyPressure ?? 0, sign);

  const supporting: EvidenceItem[] = [];
  const contradicting: EvidenceItem[] = [];

  const structuralReversal =
    structure.classification === 'REVERSAL_CONFIRMED' &&
    structure.classificationDirection === assessment.direction;
  if (structuralReversal) {
    supporting.push({
      code: 'STRUCTURE_REVERSAL_CONFIRMED',
      detail: structure.classificationReasons.join(','),
      family: 'STRUCTURE',
    });
  } else if (structure.classification === 'PULLBACK_IN_TREND') {
    contradicting.push({
      code: 'ONLY_PULLBACK_NOT_REVERSAL',
      detail: 'Trend intact without a confirmed counter-trend structural break.',
      family: 'STRUCTURE',
    });
  } else if (
    structure.classification === 'TREND_CONTINUATION' &&
    structure.classificationDirection !== assessment.direction
  ) {
    contradicting.push({
      code: 'TREND_CONTINUATION_OPPOSITE_DIRECTION',
      detail: `Structure continues ${structure.classificationDirection} against this reversal.`,
      family: 'STRUCTURE',
    });
  } else if (structure.classification === 'CONSOLIDATION') {
    contradicting.push({
      code: 'CONSOLIDATION_NO_DIRECTION',
      detail: 'Compressed range; no confirmed reversal.',
      family: 'STRUCTURE',
    });
  } else if (structure.classification === 'LIQUIDITY_SWEEP') {
    supporting.push({
      code: 'LIQUIDITY_SWEEP_PRESENT',
      detail: 'Sweep detected, but a sweep alone is not a confirmed reversal.',
      family: 'STRUCTURE',
    });
  }

  if (structure.divergence.type === (sign > 0 ? 'BULLISH_REGULAR' : 'BEARISH_REGULAR')) {
    supporting.push({
      code: 'RSI_DIVERGENCE',
      detail: `${structure.divergence.type} RSI delta ${structure.divergence.rsiDelta.toFixed(1)}.`,
      family: 'MOMENTUM',
    });
  }
  if (failedBreakoutAgainstOldTrend) {
    supporting.push({
      code: 'FAILED_BREAKOUT_AGAINST_OLD_TREND',
      detail: 'The prior extreme was swept and rejected.',
      family: 'STRUCTURE',
    });
  }
  const oldTrendStillIntact =
    structure.trendState === (sign > 0 ? 'DOWNTREND' : 'UPTREND') &&
    !structuralReversal &&
    structure.exhaustion.score < 0.5;
  if (oldTrendStillIntact) {
    contradicting.push({
      code: 'OLD_TREND_NOT_EXHAUSTED',
      detail: `Old trend ${structure.trendState} with low exhaustion ${structure.exhaustion.score.toFixed(2)}; a weak opposing trend alone is not a reversal.`,
      family: 'STRUCTURE',
    });
  }

  const featureImpulse =
    failedBreakoutAgainstOldTrend &&
    momentum1 >= policy.minReversalImpulseAtr &&
    momentum3 >= policy.minReversalImpulseAtr &&
    momentum5 >= policy.minReversalImpulseAtr * 0.5 &&
    emaSlope > 0;
  const m5Confirmed =
    (m5BodyPressure3 >= 0.08 && m5Momentum3 >= 0.08 && m5Momentum1 >= -0.1) ||
    (m5LatestBodyPressure >= 0.6 && m5Momentum1 >= 0.3 && m5Momentum3 >= -0.1);

  if (structuralReversal && featureImpulse && m5Confirmed) {
    assessment.entryConfirmation = {
      status: 'CONFIRMED',
      evidence: ['STRUCTURE_REVERSAL_CONFIRMED', 'REVERSAL_IMPULSE', 'M5_COMPLETED_CONFIRMATION'],
    };
    assessment.recommendation = directionWords(context.side);
  } else if (structuralReversal && (featureImpulse || m5Confirmed)) {
    assessment.entryConfirmation = {
      status: 'PENDING',
      evidence: ['STRUCTURE_CONFIRMED_BUT_M1_IMPULSE_OR_M5_CONFIRMATION_INCOMPLETE'],
    };
  } else {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: [
        structuralReversal ? 'REVERSAL_IMPULSE_NOT_PRESENT' : 'NO_CONFIRMED_REVERSAL_STRUCTURE',
        ...(m5Confirmed ? [] : ['M5_CONFIRMATION_MISSING']),
      ],
    };
  }

  assessment.trendStrength = clamp01(0.5 + aligned(features.higherTimeframeAgreement, sign) / 2);
  assessment.score = clamp01(
    0.4 * (structuralReversal ? 1 : 0) +
      0.2 * (featureImpulse ? 1 : 0) +
      0.2 * (m5Confirmed ? 1 : 0) +
      0.2 * structure.exhaustion.score,
  );
  if (assessment.recommendation === 'ABSTAIN') assessment.score = Math.min(assessment.score, 0.55);

  assessment.supportingEvidence = supporting;
  assessment.contradictingEvidence = contradicting;
  assessment.invalidationConditions = [
    'Close back beyond the broken structure level invalidates the reversal',
    'Failure to hold above (below) the sweep extreme within 3 completed M5 bars downgrades to PENDING',
    'A fresh with-old-trend BOS invalidates the reversal thesis',
  ];
  return assessment;
}

// ---------------------------------------------------------------------------
// Early Transition evaluators
// ---------------------------------------------------------------------------

export function evaluateEarlyTransition(
  snapshot: CrossStrategySnapshot,
  policy: EvaluatorPolicy = EVALUATOR_POLICY_V1,
  side: EvaluatorSide,
  continuationPolicy: ContinuationPolicy = CONTINUATION_POLICY_V1,
): StrategyAssessment {
  const context = buildContext(snapshot, policy, side);
  const assessment = baseAssessment(
    context,
    'EARLY_TRANSITION',
    side === 'BULLISH' ? 'BULLISH_EARLY_TRANSITION' : 'BEARISH_EARLY_TRANSITION',
  );
  const { features, structure, sign } = context;
  if (!features || !structure) {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: ['MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED'],
    };
    return assessment;
  }

  const momentum1 = aligned(features.momentum1Atr, sign);
  const momentum3 = aligned(features.momentum3Atr, sign);
  const momentum5 = aligned(features.momentum5Atr, sign);
  const emaSlope = aligned(features.emaSlopeAtr, sign);
  const emaSeparation = aligned(features.emaSeparationAtr, sign);
  const htf = aligned(features.higherTimeframeAgreement, sign);
  const failedBreakoutWithDirection =
    sign > 0 ? features.failedBreakoutUp : features.failedBreakoutDown;

  // Transition discrimination (section 5): name the class of counter-move so
  // the evaluator can wait for confirmation instead of entering on a lone
  // impulse inside an intact trend.
  const transition = classifyTransition(
    snapshot,
    side,
    assessment.marketRegime ?? assessMarketRegime(snapshot),
    analyzeContinuation(
      snapshot,
      side,
      assessment.marketRegime ?? assessMarketRegime(snapshot),
      continuationPolicy,
    ).features,
    TRANSITION_POLICY_V1,
  );
  assessment.transition = transition;

  const supporting: EvidenceItem[] = [];
  const contradicting: EvidenceItem[] = [];

  // Production-parity local impulse against the HTF (localImpulseAgainstHtf).
  const localImpulseAgainstHtf =
    momentum1 >= policy.minEarlyTransitionImpulseAtr &&
    momentum3 >= 0.5 &&
    momentum5 >= 0.5 &&
    emaSlope > 0 &&
    emaSeparation > 0 &&
    htf >= -0.5 &&
    htf < -0.12 &&
    !failedBreakoutWithDirection;

  const earlyStructure =
    structure.lastChoch?.type === (sign > 0 ? 'CHOCH_BULLISH' : 'CHOCH_BEARISH');
  const divergenceAligned =
    structure.divergence.type === (sign > 0 ? 'BULLISH_REGULAR' : 'BEARISH_REGULAR');

  if (localImpulseAgainstHtf) {
    supporting.push({
      code: 'LOCAL_IMPULSE_AGAINST_HTF',
      detail: `Local momentum ${momentum1.toFixed(2)}/${momentum3.toFixed(2)} ATR against HTF ${htf.toFixed(2)}.`,
      family: 'MOMENTUM',
    });
  }
  if (earlyStructure) {
    supporting.push({
      code: 'EARLY_CHOX',
      detail: `CHoCH ${structure.lastChoch?.type} at bar ${structure.lastChoch?.index}; displacement may still be partial.`,
      family: 'STRUCTURE',
    });
  }
  if (divergenceAligned) {
    supporting.push({
      code: 'EARLY_RSI_DIVERGENCE',
      detail: 'Divergence present before full structural confirmation.',
      family: 'MOMENTUM',
    });
  }
  if (structure.exhaustion.score >= 0.5) {
    supporting.push({
      code: 'OLD_TREND_EXHAUSTION',
      detail: `Old-trend exhaustion ${structure.exhaustion.score.toFixed(2)} (${structure.exhaustion.factors.join(',')}).`,
      family: 'STRUCTURE',
    });
  }
  if (Math.abs(htf) <= 0.12) {
    supporting.push({
      code: 'HTF_NEUTRAL',
      detail: 'Higher timeframes neutral; transition has room to develop.',
      family: 'HTF',
    });
  } else if (htf < -0.12 && !localImpulseAgainstHtf) {
    contradicting.push({
      code: 'HTF_CONFLICT_WITHOUT_LOCAL_IMPULSE',
      detail: `HTF ${htf.toFixed(2)} conflicts and local impulse is insufficient.`,
      family: 'HTF',
    });
  }
  if (failedBreakoutWithDirection) {
    contradicting.push({
      code: 'FAILED_BREAKOUT_WITH_DIRECTION',
      detail: 'Breakout in this direction already failed once.',
      family: 'STRUCTURE',
    });
  }

  const confirmedEarlyStructure =
    earlyStructure &&
    structure.classification === 'REVERSAL_CONFIRMED' &&
    structure.classificationDirection === assessment.direction;

  if (transition.classification === 'EMERGING_REVERSAL') {
    supporting.push({
      code: 'TRANSITION_EMERGING_REVERSAL',
      detail: transition.reasons.join(', '),
      family: 'STRUCTURE',
    });
  } else if (transition.classification === 'TEMPORARY_RETRACE') {
    contradicting.push({
      code: 'TRANSITION_TEMPORARY_RETRACE',
      detail: transition.reasons.join(', '),
      family: 'STRUCTURE',
    });
  } else if (transition.classification === 'CONSOLIDATION') {
    contradicting.push({
      code: 'TRANSITION_CONSOLIDATION',
      detail: transition.reasons.join(', '),
      family: 'STRUCTURE',
    });
  } else if (transition.classification === 'VOLATILITY_EXPANSION') {
    contradicting.push({
      code: 'TRANSITION_VOLATILITY_EXPANSION',
      detail: transition.reasons.join(', '),
      family: 'MOMENTUM',
    });
  } else if (transition.classification === 'CONTINUATION_AFTER_PULLBACK') {
    contradicting.push({
      code: 'TRANSITION_IS_CONTINUATION_NOT_REVERSAL',
      detail: transition.reasons.join(', '),
      family: 'STRUCTURE',
    });
  }

  if (
    transition.action === 'ABSTAIN' &&
    (transition.classification === 'CONSOLIDATION' ||
      transition.classification === 'VOLATILITY_EXPANSION' ||
      transition.classification === 'UNCERTAIN')
  ) {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: [`TRANSITION_${transition.classification}`],
    };
  } else if (
    confirmedEarlyStructure &&
    localImpulseAgainstHtf &&
    transition.classification === 'EMERGING_REVERSAL'
  ) {
    assessment.entryConfirmation = {
      status: 'CONFIRMED',
      evidence: [
        'CHOCH_WITH_CONFIRMED_CLASSIFICATION',
        'LOCAL_IMPULSE_AGAINST_HTF',
        'TRANSITION_EMERGING_REVERSAL',
      ],
    };
    assessment.recommendation = directionWords(context.side);
  } else if (
    transition.classification === 'TEMPORARY_RETRACE' ||
    transition.classification === 'CONTINUATION_AFTER_PULLBACK'
  ) {
    // The counter-move is not a reversal: wait for confirmation instead of
    // entering early on a lone impulse.
    assessment.entryConfirmation = {
      status: 'PENDING',
      evidence: [`TRANSITION_${transition.classification}`, 'WAIT_FOR_CONFIRMATION'],
    };
  } else if (localImpulseAgainstHtf || (earlyStructure && divergenceAligned)) {
    assessment.entryConfirmation = {
      status: 'PENDING',
      evidence: [localImpulseAgainstHtf ? 'LOCAL_IMPULSE_ONLY' : 'EARLY_STRUCTURE_WITHOUT_IMPULSE'],
    };
  } else {
    assessment.entryConfirmation = {
      status: 'REJECTED',
      evidence: ['NO_TRANSITION_EVIDENCE'],
    };
  }

  assessment.trendStrength = clamp01(0.5 + htf / 2);
  assessment.score = clamp01(
    0.3 * (localImpulseAgainstHtf ? 1 : 0) +
      0.25 * (earlyStructure ? 1 : 0) +
      0.2 * (divergenceAligned ? 1 : 0) +
      0.25 * structure.exhaustion.score,
  );
  if (assessment.recommendation === 'ABSTAIN') assessment.score = Math.min(assessment.score, 0.6);

  assessment.supportingEvidence = supporting;
  assessment.contradictingEvidence = contradicting;
  assessment.invalidationConditions = [
    'Loss of the local impulse (1-bar momentum back below 0 ATR) downgrades to PENDING',
    'Old-trend BOS continuation invalidates the transition',
    'Two consecutive completed M5 bars against the direction invalidate the entry',
  ];
  return assessment;
}

/** All six evaluators over one shared immutable snapshot. */
export interface CrossStrategyAssessments {
  bullishTrendContinuation: StrategyAssessment;
  bearishTrendContinuation: StrategyAssessment;
  bullishConfirmedReversal: StrategyAssessment;
  bearishConfirmedReversal: StrategyAssessment;
  bullishEarlyTransition: StrategyAssessment;
  bearishEarlyTransition: StrategyAssessment;
  snapshotFingerprint: string;
}

export function evaluateAllStrategies(
  snapshot: CrossStrategySnapshot,
  policy: EvaluatorPolicy = EVALUATOR_POLICY_V1,
  continuationPolicy: ContinuationPolicy = CONTINUATION_POLICY_V1,
  directionalModel: DirectionalModelScore | null | undefined = undefined,
): CrossStrategyAssessments {
  // ONE model score per snapshot, shared by all six evaluators. `undefined`
  // means "score it here"; an explicit null (e.g. from a harness that wants
  // ungated behaviour) disables model calibration.
  const model = directionalModel === undefined ? scoreDirectionalModel(snapshot) : directionalModel;
  const applyModel = (assessment: StrategyAssessment, side: EvaluatorSide): StrategyAssessment => {
    if (!model) return assessment;
    const pDirection = side === 'BULLISH' ? model.pUp : 1 - model.pUp;
    return {
      ...assessment,
      // The model IS historically calibrated (holdout-validated; see the
      // frozen artifact), so the probability is reported instead of null.
      // HONEST LIMITATION: the model's after-cost edge at production trade
      // geometry is below the cost hurdle — see the arbiter's
      // MODEL_EDGE_VS_HURDLE rule before treating this as tradable.
      calibratedProbability: pDirection,
      calibrationBasis: 'HISTORICAL_COHORT',
      directionalModel: { modelVersion: model.modelVersion, pDirection },
    };
  };
  return {
    bullishTrendContinuation: applyModel(
      evaluateTrendContinuation(snapshot, policy, 'BULLISH', continuationPolicy),
      'BULLISH',
    ),
    bearishTrendContinuation: applyModel(
      evaluateTrendContinuation(snapshot, policy, 'BEARISH', continuationPolicy),
      'BEARISH',
    ),
    bullishConfirmedReversal: applyModel(
      evaluateConfirmedReversal(snapshot, policy, 'BULLISH'),
      'BULLISH',
    ),
    bearishConfirmedReversal: applyModel(
      evaluateConfirmedReversal(snapshot, policy, 'BEARISH'),
      'BEARISH',
    ),
    bullishEarlyTransition: applyModel(
      evaluateEarlyTransition(snapshot, policy, 'BULLISH', continuationPolicy),
      'BULLISH',
    ),
    bearishEarlyTransition: applyModel(
      evaluateEarlyTransition(snapshot, policy, 'BEARISH', continuationPolicy),
      'BEARISH',
    ),
    snapshotFingerprint: snapshot.fingerprint,
  };
}
