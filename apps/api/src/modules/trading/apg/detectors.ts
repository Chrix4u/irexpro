/**
 * IREX-APG-002 — Corrected adverse-excursion discrimination (remediation §1).
 *
 * APG-001 root cause (replay r1): the 3/5-vote reversal rule fired on 73.9% of
 * exits with only 53% would-SL precision, and even the tightened r4 rule kept
 * 25% precision — ordinary pullbacks in a tight-stop momentum population were
 * indistinguishable from reversals by thresholds alone. This module replaces
 * threshold voting with an evidence-graded six-class taxonomy:
 *
 *   NORMAL_VOLATILITY            noise-band fluctuation around the peak
 *   HEALTHY_PULLBACK             shallow ATR-normalized retrace, momentum intact
 *   DEEP_RECOVERABLE_RETRACE     deep in R but structure intact / HTF aligned /
 *                                adverse move decelerating
 *   TEMPORARY (MOMENTUM_EXHAUSTION)  momentum faded, no confirmed adverse structure
 *   ADVERSE_STRUCTURAL_CHANGE    confirmed break + adverse persistence (EVIDENCE)
 *   PERSISTENT_REVERSAL          structure + persistence + multi-TF (EVIDENCE)
 *
 * Discrimination mechanics (per IREX-APG-002 §1 — NOT threshold inflation):
 *  - volatility normalization: depth is scored in ATR units with REGIME-
 *    conditional thresholds (ATR-in-R defines the regime: a 1.8 ATR pullback
 *    with a 1.2 ATR stop is noise; the same depth with a 0.4 ATR stop is not);
 *  - feature interactions: depth × persistence × structure × HTF-alignment are
 *    multiplied as graded evidence, never OR-voted;
 *  - confirmation requirements: a structure break is only STRUCTURAL evidence
 *    when it PERSISTED (break age >= 1 completed M5 bar) and the adverse move
 *    is not decelerating; fresh breaks are explicitly unconfirmed;
 *  - predictive uncertainty: every classification carries an uncertainty that
 *    rises with missing evidence and ambiguous (mid-range) scores; high
 *    uncertainty defers authority to the EV arbitration (§2).
 *
 * NO verdict in this module is an action. EVIDENCE-grade classes inform the
 * EV engine and the giveback floor; only thesis HARD invalidation (a different
 * module) can bypass EV arbitration.
 */
import { ApgDetectorVerdict, ApgFeatureVector } from './apg-contracts';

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
  grade: 'NOISE',
  uncertainty: 0.5,
});

/** Volatility regime from ATR measured in R units (ATR / initial stop distance).
 *  REGIME fixes the depth-attribution threshold: when the stop is narrower
 *  than typical noise, R-deep pullbacks are expected; when the stop is wide,
 *  even moderate ATR pullbacks threaten it. */
export type ApgVolatilityRegime = 'TIGHT_STOP' | 'BALANCED' | 'WIDE_NOISE';

export function classifyVolatilityRegime(atrR: number | null): ApgVolatilityRegime {
  if (atrR === null || !Number.isFinite(atrR)) return 'BALANCED';
  if (atrR >= 1.0) return 'WIDE_NOISE'; // noise is bigger than the stop
  if (atrR <= 0.5) return 'TIGHT_STOP'; // stop is 2+ ATR — deep pullbacks rare
  return 'BALANCED';
}

/** Regime-conditional depth threshold in ATR units: the depth beyond which an
 *  excursion starts counting as STRUCTURAL evidence rather than noise. */
function regimeDepthThresholdAtr(regime: ApgVolatilityRegime): number {
  switch (regime) {
    case 'WIDE_NOISE':
      return 2.4; // deep excursions are the population norm — demand more
    case 'TIGHT_STOP':
      return 1.6; // each ATR costs more R — evidence accumulates faster
    default:
      return 1.9;
  }
}

/** Smooth 0..1 evidence transfer for a quantity against its threshold. */
function evidence(value: number, threshold: number, softness: number): number {
  return 1 / (1 + Math.exp(-(value - threshold) / softness));
}

export interface ApgAdverseEvidenceScores {
  depth: number;
  persistence: number;
  structure: number;
  htfAdverse: number;
  decelerationDiscount: number;
  regime: ApgVolatilityRegime;
}

/** Graded evidence scores for an adverse excursion (0..1 each). Exported for
 *  tests, the EV engine's evidence adjustment, and evidence rows. */
export function scoreAdverseEvidence(
  f: ApgFeatureVector,
  _peakR: number,
  _currentR: number,
): ApgAdverseEvidenceScores | null {
  const atr = f.volatility.atrR;
  const depthAtr = f.structure.pullbackDepthAtr;
  if (atr === null || depthAtr === null) return null;

  const regime = classifyVolatilityRegime(atr);
  const depthThreshold = regimeDepthThresholdAtr(regime);

  // Depth evidence: ATR-normalized, regime-conditional. A wide-noise regime
  // needs materially deeper excursions before depth counts as evidence.
  const depth = evidence(depthAtr, depthThreshold, 0.45);

  // Persistence evidence: adverse-bar fraction over 8 bars (smooth) blended
  // with the consecutive streak (sharp). Single-bar spikes do not persist.
  const frac8 = f.m1.adverseBarFraction8;
  const streak = f.structure.consecutiveAdverseM1 ?? 0;
  const persistence =
    frac8 === null
      ? evidence(streak, 3, 1.2)
      : 0.65 * evidence(frac8, 0.5, 0.16) + 0.35 * evidence(streak, 3, 1.2);

  // Structure evidence: a break counts only when CONFIRMED — it persisted at
  // least one further completed M5 bar (breakAge >= 1). A fresh break (age 0)
  // is explicitly unconfirmed and contributes almost nothing.
  const structureBreak = f.structure.structureBreak === true;
  const breakAge = f.structure.breakAgeBars;
  const confirmed = structureBreak && breakAge !== null && breakAge >= 1;
  const structure = confirmed ? (breakAge >= 3 ? 1.0 : 0.75) : structureBreak ? 0.25 : 0;

  // Higher-timeframe adverse alignment.
  const htf = f.htfAlignment;
  const htfAdverse = htf === null ? 0.4 : evidence(-htf, 0.25, 0.2);

  // Deceleration discount: an adverse excursion that is slowing (or already
  // turning) is weaker reversal evidence — classic V-bottom signature.
  const decel = f.structure.retraceDecelerating === true;
  const decelerationDiscount = decel ? 0.6 : 1.0;

  return { depth, persistence, structure, htfAdverse, decelerationDiscount, regime };
}

/**
 * SIX-CLASS adverse-excursion classification (IREX-APG-002 §1).
 * Returns a graded verdict; EVIDENCE grades feed EV arbitration (§2) and can
 * never force an exit by themselves.
 */
export function classifyAdverseExcursion(input: ApgDetectorInput): ApgDetectorVerdict {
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

  // CONTINUATION: near peak, momentum supportive (unchanged semantics).
  if (pullbackR < 0.1 * Math.max(0.2, peak) && f.m1.bodyPressure > 0.05 && f.m1.momentum3 > 0) {
    return {
      situationClass: 'CONTINUATION_LIKELY',
      confidence: 0.6 + (f.m5.emaSlope !== null && f.m5.emaSlope > 0 ? 0.15 : 0),
      reasonCodes: ['OK_HOLD_CONTINUATION'],
      grade: 'HOLD_FAMILY',
      uncertainty: 0.15,
    };
  }

  // No adverse excursion to classify.
  if (pullbackR <= 0.02) {
    return {
      situationClass: 'NORMAL_VOLATILITY',
      confidence: 0.55,
      reasonCodes: ['OK_HOLD_NOISE'],
      grade: 'NOISE',
      uncertainty: 0.2,
    };
  }

  const scores = scoreAdverseEvidence(f, peak, current);
  if (scores === null) {
    return hold('VETO_DATA_UNAVAILABLE');
  }
  const { depth, persistence, structure, htfAdverse, decelerationDiscount, regime } = scores;

  // Composite adverse-evidence score: interaction-weighted product of graded
  // channels (NOT an OR-vote). Structure and persistence must CO-OCCUR with
  // depth for the strong classes; each alone stays in the hold family.
  const composite =
    decelerationDiscount *
    (0.32 * depth + 0.22 * persistence + 0.3 * structure + 0.16 * htfAdverse);

  // Uncertainty: highest when evidence channels disagree or inputs are
  // missing; also raised when the composite sits in the ambiguous mid-band.
  const spread =
    Math.max(depth, persistence, structure, htfAdverse) -
    Math.min(depth, persistence, structure, htfAdverse);
  const midBand = 1 - Math.abs(composite - 0.45) / 0.45; // 1 at the ambiguous middle
  const uncertainty = Math.min(0.85, Math.max(0.1, 0.25 * spread + 0.35 * midBand));

  // Deep-but-recoverable: depth alone (no confirmed structure, HTF not fully
  // adverse, or decelerating) — the class APG-001 destroyed en masse.
  const structureConfirmed = structure >= 0.75;
  const htfSupportive = f.htfAlignment !== null && f.htfAlignment > 0.05;
  const decelerating = f.structure.retraceDecelerating === true;
  const deepButRecoverable =
    (depth >= 0.5 && !structureConfirmed && (htfSupportive || decelerating)) ||
    (decelerating && composite < 0.5);

  // ── Strongest evidence class: PERSISTENT_REVERSAL — requires confirmed
  // structure AND adverse persistence AND depth AND multi-TF agreement, with
  // the deceleration discount applied. Thresholds are deliberately high; the
  // class is EVIDENCE grade regardless.
  if (structureConfirmed && persistence >= 0.6 && composite >= 0.62 && htfAdverse >= 0.5) {
    return {
      situationClass: 'PERSISTENT_REVERSAL',
      confidence: Math.min(0.95, composite + 0.2),
      reasonCodes: [
        `DEPTH_ATR_${(f.structure.pullbackDepthAtr ?? 0).toFixed(2)}`,
        `PERSISTENCE_${persistence.toFixed(2)}`,
        `STRUCTURE_CONFIRMED_AGE_${f.structure.breakAgeBars ?? 'NA'}`,
        `HTF_ADVERSE_${htfAdverse.toFixed(2)}`,
        `REGIME_${regime}`,
      ],
      grade: 'EVIDENCE',
      uncertainty,
    };
  }

  // ── ADVERSE_STRUCTURAL_CHANGE: confirmed structure with meaningful
  // composite evidence, but persistence/HTF not yet at reversal strength.
  if (structureConfirmed && composite >= 0.45) {
    return {
      situationClass: 'ADVERSE_STRUCTURAL_CHANGE',
      confidence: Math.min(0.9, composite + 0.15),
      reasonCodes: [
        `STRUCTURE_CONFIRMED_AGE_${f.structure.breakAgeBars ?? 'NA'}`,
        `DEPTH_ATR_${(f.structure.pullbackDepthAtr ?? 0).toFixed(2)}`,
        `COMPOSITE_${composite.toFixed(2)}`,
        `REGIME_${regime}`,
      ],
      grade: 'EVIDENCE',
      uncertainty,
    };
  }

  // ── DEEP_RECOVERABLE_RETRACE: deep in ATR/R terms but the discrimination
  // signals (structure intact, HTF aligned, deceleration) say recoverable.
  if (deepButRecoverable) {
    return {
      situationClass: 'DEEP_RECOVERABLE_RETRACE',
      confidence: 0.6,
      reasonCodes: [
        decelerating ? 'RETRACE_DECELERATING' : 'HTF_ALIGNED',
        `DEPTH_ATR_${(f.structure.pullbackDepthAtr ?? 0).toFixed(2)}`,
        `STRUCTURE_${structureConfirmed ? 'CONFIRMED' : 'INTACT'}`,
        `REGIME_${regime}`,
      ],
      grade: 'HOLD_FAMILY',
      uncertainty,
    };
  }

  // ── HEALTHY_PULLBACK: shallow, structure intact.
  if (depth < 0.5 && !structureConfirmed) {
    return {
      situationClass: 'HEALTHY_PULLBACK',
      confidence: 0.65,
      reasonCodes: [
        'PULLBACK_SHALLOW',
        `DEPTH_ATR_${(f.structure.pullbackDepthAtr ?? 0).toFixed(2)}`,
      ],
      grade: 'HOLD_FAMILY',
      uncertainty: Math.min(0.5, uncertainty),
    };
  }

  // ── Unresolved middle: deep-ish, unconfirmed structure, no clear recovery
  // signature. Explicitly INDETERMINATE with elevated uncertainty — the EV
  // engine decides; the classifier does not guess.
  return {
    situationClass: 'INDETERMINATE',
    confidence: composite,
    reasonCodes: [
      'PULLBACK_UNRESOLVED',
      `DEPTH_ATR_${(f.structure.pullbackDepthAtr ?? 0).toFixed(2)}`,
      `COMPOSITE_${composite.toFixed(2)}`,
      `REGIME_${regime}`,
    ],
    grade: 'NOISE',
    uncertainty: Math.max(0.45, uncertainty),
  };
}

/**
 * TEMPORARY momentum exhaustion (six-class member 4): the producing move has
 * stalled across M1/M5 while profit remains — a warning to TIGHTEN, not to
 * close. v2 refinement: decelerating adverse momentum (momentum3Prev more
 * adverse than momentum3) lowers the evidence weight because exhaustion that
 * is already easing frequently resolves into consolidation.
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
  if (f.m1.bodyPressure < -0.1) {
    score += 1;
    reasons.push('M1_BODY_PRESSURE_FADED');
  }
  if (f.m1.momentum3 < -0.1) {
    score += 1;
    reasons.push('M1_MOMENTUM3_NEGATIVE');
  }
  if (f.m5.emaSlope < -0.15) {
    score += 1;
    reasons.push('M5_EMA_SLOPE_ROLLED');
  }
  if (f.m15.emaSlope !== null && f.m15.emaSlope < -0.1) {
    score += 1;
    reasons.push('M15_SLOPE_NEGATIVE');
  }
  if (f.profitVelocityR !== null && f.profitVelocityR < 0) {
    score += 1;
    reasons.push('PROFIT_VELOCITY_NEGATIVE');
  }
  if (
    f.m1.rangeExpansion !== null &&
    f.m1.rangeExpansion > 1.5 &&
    f.m1.closeVsMid !== null &&
    f.m1.closeVsMid < -0.3
  ) {
    {
      score += 1;
      reasons.push('EXPANSION_BAR_CLOSED_ADVERSE');
    }
  }
  const peakMaterial = input.peakR >= 0.15;
  if (!peakMaterial || score < 3) return null;

  // v2: easing adverse momentum reduces confidence (temporary vs building).
  const easing =
    (f.m1.momentum3Prev !== null && f.m1.momentum3Prev < f.m1.momentum3) ||
    f.structure.retraceDecelerating === true;
  return {
    situationClass: 'MOMENTUM_EXHAUSTION',
    confidence: Math.min(0.9, 0.45 + 0.09 * score) * (easing ? 0.8 : 1),
    reasonCodes: easing ? [...reasons, 'EXHAUSTION_EASING'] : reasons,
    grade: 'EVIDENCE',
    uncertainty: easing ? 0.5 : 0.3,
  };
}

/**
 * Combined deterministic verdict. EVIDENCE-grade classes outrank HOLD-family
 * ones for EV attention, but neither can dispatch an action by itself (§2
 * arbitration lives in decision-ensemble.ts). Tie-break toward the class with
 * the higher confidence × (1 − uncertainty).
 */
export function runDeterministicDetectors(input: ApgDetectorInput): ApgDetectorVerdict {
  const excursion = classifyAdverseExcursion(input);
  const exhaustion = detectMomentumExhaustion(input);
  const candidates: ApgDetectorVerdict[] = [excursion, ...(exhaustion ? [exhaustion] : [])];

  const evidenceGrade = candidates.filter((c) => c.grade === 'EVIDENCE');
  const strength = (c: ApgDetectorVerdict): number => c.confidence * (1 - (c.uncertainty ?? 0.3));
  if (evidenceGrade.length > 0) {
    return evidenceGrade.sort((a, b) => strength(b) - strength(a))[0];
  }
  const holdFamily = candidates.filter((c) => c.grade === 'HOLD_FAMILY');
  if (holdFamily.length > 0) {
    return holdFamily.sort((a, b) => strength(b) - strength(a))[0];
  }
  return candidates.sort((a, b) => strength(b) - strength(a))[0];
}

/** APG-002: adverse-evidence probability for the giveback controller and the
 *  EV engine — the classifier's graded confidence, discounted by its
 *  uncertainty. EVIDENCE-grade only; hold-family and noise contribute 0. */
export function adverseEvidenceProbability(verdict: ApgDetectorVerdict): number {
  if (verdict.grade !== 'EVIDENCE') return 0;
  return Math.max(0, Math.min(1, verdict.confidence * (1 - 0.5 * (verdict.uncertainty ?? 0.3))));
}

/** Legacy alias retained for APG-001 call sites and tests. */
export const classifyPullbackVersusReversal = classifyAdverseExcursion;
