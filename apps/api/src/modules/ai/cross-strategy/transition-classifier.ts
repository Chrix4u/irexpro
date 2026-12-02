/**
 * Early-transition discrimination (2026-12-02 V2 challenger directive,
 * section 5).
 *
 * An "early transition" signal is not one thing. The same local impulse can be
 * a temporary retracement in a strong trend, the first leg of a genuine
 * reversal, a consolidation, a volatility expansion, or a continuation after a
 * pullback. Entering early on the wrong class is the classic false positive;
 * waiting for full confirmation is the classic missed move. This classifier
 * names the class explicitly so the evaluator and the arbiter can price the
 * trade-off instead of guessing.
 *
 * Classification (mutually exclusive, one per side):
 *   CONTINUATION_AFTER_PULLBACK  trend intact, pullback exhausted, trend resumes
 *   TEMPORARY_RETRACE            shallow counter-move inside an intact trend
 *   EMERGING_REVERSAL            structural break + displacement + corroboration
 *   CONSOLIDATION                compressed two-sided range, no directional edge
 *   VOLATILITY_EXPANSION         ATR expansion without directional efficiency
 *   UNCERTAIN                    evidence does not separate the hypotheses
 *
 * The classifier is pure over the same immutable snapshot; it cannot place,
 * size or modify orders. Probabilities are UNCALIBRATED heuristics until a
 * walk-forward calibration is fitted (see the comparative replay).
 */

import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import type { RegimeAssessment } from './market-regime';
import type { ContinuationFeatures } from './continuation-intelligence';

export const TRANSITION_CLASSIFIER_ARTIFACT = 'transition-classifier-v1';

export type TransitionClass =
  | 'CONTINUATION_AFTER_PULLBACK'
  | 'TEMPORARY_RETRACE'
  | 'EMERGING_REVERSAL'
  | 'CONSOLIDATION'
  | 'VOLATILITY_EXPANSION'
  | 'UNCERTAIN';

export type TransitionAction = 'ELIGIBLE_FOR_ENTRY' | 'WAIT_FOR_CONFIRMATION' | 'ABSTAIN';

export interface TransitionMeasurement {
  /** Local impulse in the transition direction, ATR-normalised. */
  localImpulseAtr: number;
  /** Higher-timeframe agreement with the transition direction, [-1, 1]. */
  htfAgreement: number;
  /** Retracement ratio of the move that produced the transition, [0, 1]. */
  retracementRatio: number | null;
  /** Old-trend exhaustion score in [0, 1]. */
  oldTrendExhaustion: number;
  /** True when a CHoCH in the transition direction is already present. */
  chochPresent: boolean;
  /** True when an RSI divergence in the transition direction is present. */
  divergencePresent: boolean;
  /** True when a failed breakout against the old trend is present. */
  failedBreakoutAgainstOldTrend: boolean;
  /** Regime volatility expansion (current ATR / slow ATR). */
  volatilityExpansion: number | null;
  /** Regime compression ratio (range width / ATR). */
  compressionRatio: number | null;
}

export interface TransitionClassification {
  artifact: typeof TRANSITION_CLASSIFIER_ARTIFACT;
  side: 'BULLISH' | 'BEARISH';
  classification: TransitionClass;
  action: TransitionAction;
  /** Heuristic class confidence in [0,1]; UNCALIBRATED. */
  confidence: number;
  measurement: TransitionMeasurement;
  /**
   * Estimated benefit of entering now instead of waiting for full
   * confirmation, in R units (positive = earlier entry is cheaper). This is an
   * estimate, not a promise, and is priced by the replay harness.
   */
  earlierEntryBenefitR: number;
  /** Heuristic false-positive risk in [0,1]; UNCALIBRATED. */
  falsePositiveRisk: number;
  reasons: string[];
  /** Explicit competing hypotheses that were considered and rejected. */
  rejectedHypotheses: Array<{ hypothesis: TransitionClass; reason: string }>;
}

export interface TransitionPolicy {
  minLocalImpulseAtr: number;
  minEmergingReversalImpulseAtr: number;
  maxTemporaryRetraceRatio: number;
  minEmergingReversalExhaustion: number;
  minVolatilityExpansion: number;
  maxCompressionRatio: number;
  /** Confidence weights (ablatable). */
  weights: {
    impulse: number;
    structure: number;
    htf: number;
    exhaustion: number;
  };
}

export const TRANSITION_POLICY_V1: Readonly<TransitionPolicy> = Object.freeze({
  minLocalImpulseAtr: 0.2,
  minEmergingReversalImpulseAtr: 0.35,
  maxTemporaryRetraceRatio: 0.5,
  minEmergingReversalExhaustion: 0.45,
  minVolatilityExpansion: 1.6,
  maxCompressionRatio: 2.6,
  weights: Object.freeze({
    impulse: 0.3,
    structure: 0.25,
    htf: 0.25,
    exhaustion: 0.2,
  }),
});

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/**
 * Classify one side of a potential transition. Pure and deterministic.
 */
export function classifyTransition(
  snapshot: CrossStrategySnapshot,
  side: 'BULLISH' | 'BEARISH',
  regime: RegimeAssessment,
  continuation: ContinuationFeatures | null,
  policy: TransitionPolicy = TRANSITION_POLICY_V1,
): TransitionClassification {
  const sign = side === 'BULLISH' ? 1 : -1;
  const features = snapshot.features;
  const structure = snapshot.windows.find((w) => w.available && w.analysis)?.analysis ?? null;

  const measurement: TransitionMeasurement = {
    localImpulseAtr: 0,
    htfAgreement: 0,
    retracementRatio: null,
    oldTrendExhaustion: structure?.exhaustion.score ?? 0,
    chochPresent: false,
    divergencePresent: false,
    failedBreakoutAgainstOldTrend: false,
    volatilityExpansion: regime.volatilityExpansion,
    compressionRatio: regime.compressionRatio,
  };

  if (!features || !structure) {
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'UNCERTAIN',
      action: 'ABSTAIN',
      confidence: 0,
      measurement,
      earlierEntryBenefitR: 0,
      falsePositiveRisk: 1,
      reasons: ['MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED'],
      rejectedHypotheses: [],
    };
  }

  const impulse1 = (features.momentum1Atr ?? 0) * sign;
  const impulse3 = (features.momentum3Atr ?? 0) * sign;
  const localImpulseAtr = Math.max(impulse1, impulse3);
  measurement.localImpulseAtr = localImpulseAtr;
  measurement.htfAgreement = (features.higherTimeframeAgreement ?? 0) * sign;
  measurement.chochPresent =
    structure.lastChoch?.type === (sign > 0 ? 'CHOCH_BULLISH' : 'CHOCH_BEARISH');
  measurement.divergencePresent =
    structure.divergence.type === (sign > 0 ? 'BULLISH_REGULAR' : 'BEARISH_REGULAR');
  measurement.failedBreakoutAgainstOldTrend =
    sign > 0 ? features.failedBreakoutDown : features.failedBreakoutUp;
  measurement.retracementRatio = continuation?.retracementRatio ?? null;

  const rejected: Array<{ hypothesis: TransitionClass; reason: string }> = [];
  const reasons: string[] = [];

  // --- VOLATILITY_EXPANSION: expansion without directional efficiency. -----
  if (
    regime.volatilityExpansion != null &&
    regime.volatilityExpansion >= policy.minVolatilityExpansion &&
    (regime.directionalEfficiency == null || regime.directionalEfficiency < 0.25)
  ) {
    rejected.push({
      hypothesis: 'EMERGING_REVERSAL',
      reason: 'Volatility expansion without directional efficiency is not a reversal break',
    });
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'VOLATILITY_EXPANSION',
      action: 'ABSTAIN',
      confidence: clamp01(regime.volatilityExpansion / (policy.minVolatilityExpansion * 2)),
      measurement,
      earlierEntryBenefitR: 0,
      falsePositiveRisk: 0.85,
      reasons: [
        `ATR expansion ${regime.volatilityExpansion.toFixed(2)}x with efficiency ${regime.directionalEfficiency?.toFixed(2) ?? 'na'}`,
      ],
      rejectedHypotheses: rejected,
    };
  }

  // --- CONSOLIDATION: compressed range, no directional edge. ---------------
  if (
    regime.compressionRatio != null &&
    regime.compressionRatio <= policy.maxCompressionRatio &&
    !measurement.chochPresent &&
    localImpulseAtr < policy.minEmergingReversalImpulseAtr
  ) {
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'CONSOLIDATION',
      action: 'ABSTAIN',
      confidence: clamp01(1 - regime.compressionRatio / policy.maxCompressionRatio),
      measurement,
      earlierEntryBenefitR: 0,
      falsePositiveRisk: 0.8,
      reasons: [`Compression ${regime.compressionRatio.toFixed(2)} ATR without a structural break`],
      rejectedHypotheses: [
        ...rejected,
        {
          hypothesis: 'EMERGING_REVERSAL',
          reason: 'No CHoCH and no displacement inside a compressed range',
        },
      ],
    };
  }

  // --- CONTINUATION_AFTER_PULLBACK: trend intact, pullback shallow. --------
  const trendWithSide = structure.trendState === (sign > 0 ? 'UPTREND' : 'DOWNTREND');
  const shallowRetrace =
    measurement.retracementRatio != null &&
    measurement.retracementRatio <= policy.maxTemporaryRetraceRatio;
  const continuationIntact =
    trendWithSide &&
    !measurement.chochPresent &&
    (shallowRetrace || measurement.retracementRatio == null) &&
    measurement.oldTrendExhaustion < policy.minEmergingReversalExhaustion;

  if (continuationIntact) {
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'CONTINUATION_AFTER_PULLBACK',
      action: 'ELIGIBLE_FOR_ENTRY',
      confidence: clamp01(
        0.4 +
          0.2 * (shallowRetrace ? 1 : 0) +
          0.2 * clamp01(measurement.htfAgreement + 0.5) +
          0.2 * (1 - measurement.oldTrendExhaustion),
      ),
      measurement,
      earlierEntryBenefitR: clamp01(localImpulseAtr) * 0.5,
      falsePositiveRisk: clamp01(0.55 - 0.3 * (shallowRetrace ? 1 : 0)),
      reasons: [
        `Trend ${structure.trendState} intact, retracement ${(measurement.retracementRatio ?? 0).toFixed(2)}, exhaustion ${measurement.oldTrendExhaustion.toFixed(2)}`,
      ],
      rejectedHypotheses: [
        ...rejected,
        {
          hypothesis: 'EMERGING_REVERSAL',
          reason: 'No structural break against the intact trend',
        },
      ],
    };
  }

  // --- EMERGING_REVERSAL: break + displacement + corroboration. -----------
  const corroborations = [
    measurement.chochPresent,
    measurement.divergencePresent,
    measurement.failedBreakoutAgainstOldTrend,
  ].filter(Boolean).length;
  const emergingReversal =
    measurement.chochPresent &&
    localImpulseAtr >= policy.minEmergingReversalImpulseAtr &&
    corroborations >= 2;

  if (emergingReversal) {
    const confidence = clamp01(
      policy.weights.impulse * clamp01(localImpulseAtr / 0.8) +
        policy.weights.structure * 1 +
        policy.weights.htf * clamp01((measurement.htfAgreement + 1) / 2) +
        policy.weights.exhaustion * measurement.oldTrendExhaustion,
    );
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'EMERGING_REVERSAL',
      action: 'ELIGIBLE_FOR_ENTRY',
      confidence,
      measurement,
      earlierEntryBenefitR: clamp01(localImpulseAtr) * 0.8,
      falsePositiveRisk: clamp01(1 - confidence),
      reasons: [
        `CHoCH with displacement ${localImpulseAtr.toFixed(2)} ATR and ${corroborations} corroboration(s)`,
      ],
      rejectedHypotheses: rejected,
    };
  }

  // --- TEMPORARY_RETRACE: impulse present but no structural break. --------
  if (localImpulseAtr >= policy.minLocalImpulseAtr && !measurement.chochPresent) {
    return {
      artifact: TRANSITION_CLASSIFIER_ARTIFACT,
      side,
      classification: 'TEMPORARY_RETRACE',
      action: 'WAIT_FOR_CONFIRMATION',
      confidence: clamp01(localImpulseAtr / policy.minEmergingReversalImpulseAtr),
      measurement,
      earlierEntryBenefitR: 0,
      falsePositiveRisk: clamp01(0.7 - 0.2 * clamp01(localImpulseAtr)),
      reasons: [`Local impulse ${localImpulseAtr.toFixed(2)} ATR without a structural break`],
      rejectedHypotheses: [
        ...rejected,
        {
          hypothesis: 'EMERGING_REVERSAL',
          reason: 'No CHoCH; an impulse alone is not a reversal',
        },
      ],
    };
  }

  return {
    artifact: TRANSITION_CLASSIFIER_ARTIFACT,
    side,
    classification: 'UNCERTAIN',
    action: 'ABSTAIN',
    confidence: 0,
    measurement,
    earlierEntryBenefitR: 0,
    falsePositiveRisk: 1,
    reasons: ['No hypothesis separates the evidence'],
    rejectedHypotheses: rejected,
  };
}
