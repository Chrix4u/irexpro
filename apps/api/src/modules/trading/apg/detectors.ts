/**
 * IREX-APG-001 — Deterministic detectors (Phases 7–9).
 *
 * Momentum Exhaustion Detector + Pullback/Reversal Classifier. Pure functions
 * over the causal feature vector. No model, no training data required; the ML
 * overlay may later refine confidence but never bypasses these verdicts'
 * fail-closed semantics.
 */
import {
  ApgDetectorVerdict,
  ApgFeatureVector,
  ApgSituationClass,
} from './apg-contracts';

export interface ApgDetectorInput {
  features: ApgFeatureVector;
  peakR: number;
  currentR: number | null;
  givebackR: number | null;
}

const hold = (reason: string, confidence = 0): ApgDetectorVerdict => ({
  situationClass: 'INDETERMINATE',
  confidence,
  reasonCodes: [reason],
});

/**
 * MOMENTUM EXHAUSTION: the move that produced the peak has stalled —
 * direction-corrected momentum is fading across M1 and M5 while the position
 * still holds profit. Exhaustion precedes reversal; harvesting here locks the
 * bulk of the excursion without waiting for a full reversal confirmation.
 */
export function detectMomentumExhaustion(input: ApgDetectorInput): ApgDetectorVerdict | null {
  const f = input.features;
  if (
    !f.availability.m1Candles ||
    !f.availability.momentumWindowComplete ||
    f.m1.bodyPressure === null ||
    f.m1.momentum3 === null ||
    f.m5.emaSlope === null
  ) {
    return null; // evidence unavailable — fail closed upstream
  }
  const reasons: string[] = [];
  let score = 0;
  if (f.m1.bodyPressure < -0.1) score += 1, reasons.push('M1_BODY_PRESSURE_FADED');
  if (f.m1.momentum3 < -0.1) score += 1, reasons.push('M1_MOMENTUM3_NEGATIVE');
  if (f.m5.emaSlope < -0.15) score += 1, reasons.push('M5_EMA_SLOPE_ROLLED');
  if (f.m15.emaSlope !== null && f.m15.emaSlope < -0.1) score += 1, reasons.push('M15_SLOPE_NEGATIVE');
  if (f.profitVelocityR !== null && f.profitVelocityR < 0) score += 1, reasons.push('PROFIT_VELOCITY_NEGATIVE');
  if (f.m1.rangeExpansion !== null && f.m1.rangeExpansion > 1.5 && f.m1.closeVsMid !== null && f.m1.closeVsMid < -0.3) {
    score += 1, reasons.push('EXPANSION_BAR_CLOSED_ADVERSE');
  }
  // Exhaustion is only meaningful with something to protect.
  const peakMaterial = input.peakR >= 0.15;
  if (!peakMaterial) return null;
  if (score >= 3) {
    return { situationClass: 'MOMENTUM_EXHAUSTION', confidence: Math.min(0.9, 0.45 + 0.09 * score), reasonCodes: reasons };
  }
  return null;
}

/**
 * PULLBACK vs REVERSAL classification — the core taxonomy:
 *   RECOVERABLE_PULLBACK: shallow (< 1.2 ATR), momentum intact, no structure break.
 *   GENUINE_REVERSAL: structure break + multi-bar adverse momentum + depth.
 *   CONTINUATION_LIKELY: at/near peak with supportive momentum.
 */
export function classifyPullbackVersusReversal(input: ApgDetectorInput): ApgDetectorVerdict {
  const f = input.features;
  if (
    input.currentR === null ||
    !f.availability.m1Candles ||
    f.m1.bodyPressure === null ||
    f.m1.momentum3 === null
  ) {
    return hold('VETO_DATA_UNAVAILABLE');
  }
  const peak = input.peakR;
  const current = input.currentR;
  const pullbackR = Math.max(0, peak - current);

  // CONTINUATION: near peak, momentum supportive.
  if (
    pullbackR < 0.1 * Math.max(0.2, peak) &&
    f.m1.bodyPressure > 0.05 &&
    f.m1.momentum3 > 0
  ) {
    return {
      situationClass: 'CONTINUATION_LIKELY',
      confidence: 0.6 + (f.m5.emaSlope !== null && f.m5.emaSlope > 0 ? 0.15 : 0),
      reasonCodes: ['OK_HOLD_CONTINUATION'],
    };
  }

  // No pullback to classify.
  if (pullbackR <= 0.02) {
    return hold('NO_PULLBACK', 0.2);
  }

  const depthAtr = f.structure.pullbackDepthAtr;
  const structureBreak = f.structure.structureBreak === true;
  const adverseStreak = f.structure.consecutiveAdverseM1 ?? 0;
  const momentumAdverse = f.m1.bodyPressure < -0.25 && f.m1.momentum3 < -0.1;

  // GENUINE REVERSAL: rare and strict — replay-calibrated (2026-12-22
  // qualification round 1 showed 3/5 votes fired on ordinary pullbacks and
  // destroyed continuation winners; see docs/research/apg/03-replay-study.md).
  // Now: structure break is MANDATORY, depth >= 1.8 ATR, and 4 of 5 votes.
  const reversalVotes =
    (structureBreak ? 1 : 0) +
    (momentumAdverse ? 1 : 0) +
    (depthAtr !== null && depthAtr > 1.8 ? 1 : 0) +
    (adverseStreak >= 3 ? 1 : 0) +
    (f.m15.bodyPressure !== null && f.m15.bodyPressure < -0.2 ? 1 : 0);
  if (structureBreak && reversalVotes >= 4) {
    return {
      situationClass: 'GENUINE_REVERSAL',
      confidence: Math.min(0.95, 0.5 + 0.09 * reversalVotes),
      reasonCodes: [
        'STRUCTURE_BREAK_' + String(structureBreak).toUpperCase(),
        'MOMENTUM_ADVERSE_' + String(momentumAdverse).toUpperCase(),
        `DEPTH_ATR_${depthAtr === null ? 'NA' : depthAtr.toFixed(2)}`,
        `ADVERSE_STREAK_${adverseStreak}`,
      ],
    };
  }

  // RECOVERABLE PULLBACK: shallow in ATR terms, momentum not broadly adverse,
  // higher-TF trend not rolled over.
  const shallow = depthAtr === null ? pullbackR < 0.25 : depthAtr < 1.8;
  const m5Intact = f.m5.emaSlope === null || f.m5.emaSlope > -0.25;
  const recoveryForming = f.m1.bodyPressure > 0.15 || f.m1.momentum3 > 0.05;
  if (shallow && m5Intact) {
    return {
      situationClass: 'RECOVERABLE_PULLBACK',
      confidence: recoveryForming ? 0.7 : 0.5,
      reasonCodes: [
        recoveryForming ? 'RECOVERY_FORMING' : 'PULLBACK_SHALLOW',
        `DEPTH_ATR_${depthAtr === null ? 'NA' : depthAtr.toFixed(2)}`,
      ],
    };
  }

  // Deep pullback without full reversal evidence: deteriorating.
  if (!shallow && (momentumAdverse || !m5Intact)) {
    return {
      situationClass: 'OPPORTUNITY_DETERIORATED',
      confidence: 0.55,
      reasonCodes: ['DEEP_PULLBACK_MOMENTUM_MIXED', `DEPTH_ATR_${depthAtr === null ? 'NA' : depthAtr.toFixed(2)}`],
    };
  }

  return hold('PULLBACK_UNRESOLVED', 0.35);
}

/**
 * Combined deterministic verdict used by the ensemble: the strongest
 * action-implying class wins; ties break toward the more conservative HOLD.
 */
export function runDeterministicDetectors(input: ApgDetectorInput): ApgDetectorVerdict {
  const reversal = classifyPullbackVersusReversal(input);
  const exhaustion = detectMomentumExhaustion(input);
  const candidates: ApgDetectorVerdict[] = [reversal, ...(exhaustion ? [exhaustion] : [])];
  const actionable = candidates.filter((c) =>
    ['GENUINE_REVERSAL', 'MOMENTUM_EXHAUSTION', 'OPPORTUNITY_DETERIORATED'].includes(c.situationClass),
  );
  if (actionable.length === 0) {
    // HOLD-family verdicts: continuation/recoverable win over indeterminate.
    const holdFamily = candidates.filter((c) =>
      ['CONTINUATION_LIKELY', 'RECOVERABLE_PULLBACK'].includes(c.situationClass),
    );
    if (holdFamily.length > 0) {
      return holdFamily.sort((a, b) => b.confidence - a.confidence)[0];
    }
    return reversal;
  }
  return actionable.sort((a, b) => b.confidence - a.confidence)[0];
}
