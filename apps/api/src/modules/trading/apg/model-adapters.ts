/**
 * IREX-APG-002 — Native model adapters for trained challenger artifacts.
 *
 * Trained models (Python pipeline: services/ai-engine/.../apg_train_v2.py)
 * are exported as PURE-JSON artifacts that this module evaluates natively in
 * the API runtime and the replay engine — zero cross-language drift, no
 * Python dependency at runtime, fully deterministic scoring.
 *
 * Supported artifact kinds:
 *   lgbm-recovery     LightGBM dump_model() trees + per-target calibration
 *   hazard-survival   discrete-time logistic hazard (monotone by construction)
 *   ensemble-hybrid   weighted blend of member models + calibration
 *   catboost-taxonomy CatBoost oblivious-tree classifier over the 6-class
 *                     taxonomy (feeds adverseEvidenceProbability)
 *
 * MONOTONICITY (§5): recovery probabilities must be non-decreasing in the
 * horizon. The hazard model is monotone by construction (cumulative product
 * of per-interval survival); tree models get a PAV (pool-adjacent-violators)
 * pass across horizons as a MODEL-LEVEL fix — the runtime clamp in
 * isMonotoneReprobabilityCurve stays only as a final assertion guard.
 */
import * as fs from 'fs';
import * as nodePath from 'path';
import {
  ApgFeatureVector,
  ApgRecoveryHorizonMinutes,
  APG_RECOVERY_HORIZONS,
} from './apg-contracts';

// ─── Canonical flat feature row (single source of truth) ───────────────────

/** The flat feature row every model consumes. The Python trainer trains on
 *  EXACTLY these names (its input is the TS feature dump), so a model file's
 *  featureNames always match this mapping. */
export function apgModelFeatureRow(
  features: ApgFeatureVector,
  distanceR: number,
  horizonMinutes: number,
): Record<string, number> {
  return {
    distanceR,
    logHorizon: Math.log(Math.max(1, horizonMinutes)),
    pnlR: features.pnlR ?? 0,
    peakR: features.peakR ?? 0,
    maeR: features.maeR ?? 0,
    givebackR: features.givebackR ?? 0,
    peakAgeMinutes: Math.min(120, features.peakAgeMinutes ?? 0),
    positionAgeMinutes: Math.min(480, features.positionAgeMinutes),
    recoveryAttempts: Math.min(10, features.recoveryAttempts),
    profitVelocityR: features.profitVelocityR ?? 0,
    profitVelocityPrevR: features.profitVelocityPrevR ?? 0,
    bodyPressure: features.m1.bodyPressure ?? 0,
    momentum3: features.m1.momentum3 ?? 0,
    momentum3Prev: features.m1.momentum3Prev ?? 0,
    adverseBars: features.m1.adverseBars ?? 0,
    rangeExpansion: features.m1.rangeExpansion ?? 0,
    closeVsMid: features.m1.closeVsMid ?? 0,
    adverseBarFraction8: features.m1.adverseBarFraction8 ?? 0,
    m5Slope: features.m5.emaSlope ?? 0,
    m5Pressure: features.m5.bodyPressure ?? 0,
    m15Slope: features.m15.emaSlope ?? 0,
    m15Pressure: features.m15.bodyPressure ?? 0,
    h1Slope: features.h1.emaSlope ?? 0,
    h4Slope: features.h4.emaSlope ?? 0,
    htfAlignment: features.htfAlignment ?? 0,
    atrR: features.volatility.atrR ?? 0,
    realizedVolR: features.volatility.realizedVolR ?? 0,
    spreadExpansionRatio: features.volatility.spreadExpansionRatio ?? 0,
    structureBreak: features.structure.structureBreak === true ? 1 : 0,
    pullbackDepthAtr: features.structure.pullbackDepthAtr ?? 0,
    consecutiveAdverseM1: features.structure.consecutiveAdverseM1 ?? 0,
    breakAgeBars: features.structure.breakAgeBars ?? 0,
    retraceDecelerating: features.structure.retraceDecelerating === true ? 1 : 0,
    momentumWindowComplete: features.availability.momentumWindowComplete ? 1 : 0,
    structureWindowComplete: features.availability.structureWindowComplete ? 1 : 0,
  };
}

// ─── Market regimes (IREX-APG-003) ─────────────────────────────────────────

/** Discrete market regime for regime-conditional calibration and adaptive
 * exit policy parameters. Thresholds are frozen on the TRAIN window only
 * (see docs/research/apg/07-*.md); classification is causal — it uses the
 * same decision-time feature vector the guardian already computes. */
export type ApgMarketRegime = 'STRESSED' | 'TRENDING' | 'RANGE' | 'INCOMPLETE';

export interface ApgRegimeThresholds {
  /** realizedVolR at-or-above which the market counts as STRESSED
   * (train-window 75th percentile of complete-window rows). */
  stressedVolR: number;
}

/** Regime classifier shared by the replay engine, the E2R per-regime
 * calibration maps, and the C15R adaptive trailing stop. Reproduces the
 * Python fit scripts (apg3-fit-e2r.py / apg3-fit-c15r.py) exactly:
 *   INCOMPLETE  momentum windows not complete yet or vol undefined
 *   STRESSED    realizedVolR >= stressedVolR
 *   TRENDING    otherwise, when the M15 EMA slope is non-zero
 *   RANGE       otherwise */
export function apgMarketRegime(
  features: ApgFeatureVector,
  thresholds: ApgRegimeThresholds,
): ApgMarketRegime {
  const realizedVolR = features.volatility.realizedVolR ?? 0;
  if (!features.availability.momentumWindowComplete || realizedVolR <= 0) {
    return 'INCOMPLETE';
  }
  if (realizedVolR >= thresholds.stressedVolR) return 'STRESSED';
  return (features.m15.emaSlope ?? 0) !== 0 ? 'TRENDING' : 'RANGE';
}

// ─── Isotonic calibration (step maps) ──────────────────────────────────────

export interface IsotonicStep {
  x: number;
  y: number;
}

export function applyIsotonic(steps: IsotonicStep[], value: number): number {
  if (steps.length === 0) return value;
  if (value <= steps[0].x) return steps[0].y;
  for (let i = 1; i < steps.length; i++) {
    if (value <= steps[i].x) return steps[i].y;
  }
  return steps[steps.length - 1].y;
}

// ─── LightGBM tree evaluation (dump_model JSON format) ─────────────────────

interface LgbmNode {
  split_feature?: number;
  split_gain?: number;
  threshold?: number;
  decision_type?: string;
  default_left?: boolean;
  missing_type?: string;
  value?: number;
  leaf_value?: number;
  left_child?: LgbmNode;
  right_child?: LgbmNode;
}

function evalLgbmNode(node: LgbmNode, row: number[]): number {
  if (node.left_child === undefined && node.right_child === undefined) {
    // LightGBM dump_model stores leaf outputs as `leaf_value` (verified
    // against artifacts 2026-12-22; `value` kept as a defensive fallback).
    return node.leaf_value ?? node.value ?? 0;
  }
  // LightGBM dump_model: `split_feature` is the FEATURE INDEX (verified
  // against model.predict 2026-12-22); `split_index` is an internal counter.
  const featureIdx = node.split_feature ?? 0;
  const threshold = node.threshold ?? 0;
  const value = row[featureIdx];
  // decision_type "<=" (numeric): go left when value <= threshold.
  const goLeft = value <= threshold;
  const child = goLeft ? node.left_child : node.right_child;
  if (!child) return node.value ?? 0;
  return evalLgbmNode(child, row);
}

// ─── CatBoost oblivious tree evaluation ────────────────────────────────────

interface CatboostJson {
  features_info?: { float_features?: Array<{ flat_feature_index?: number }> };
  oblivious_trees?: Array<{
    splits?: Array<{ float_feature_index?: number; border?: number }>;
    leaf_values?: number[];
  }>;
  scale_and_bias?: [number, number[]];
}

function evalCatboostTree(
  tree: NonNullable<CatboostJson['oblivious_trees']>[number],
  row: number[],
): number {
  const splits = tree.splits ?? [];
  let index = 0;
  // CatBoost oblivious-tree leaf indexing is LSB-FIRST (the FIRST split is
  // the least-significant bit) — verified against model.predict 2026-12-22.
  for (let depth = 0; depth < splits.length; depth++) {
    const split = splits[depth];
    const value = row[split.float_feature_index ?? 0];
    const bit = value > (split.border ?? 0) ? 1 : 0;
    index |= bit << depth;
  }
  return (tree.leaf_values ?? [0])[index] ?? 0;
}

// ─── Discrete-time hazard model (monotone by construction) ─────────────────

interface HazardSpec {
  /** Horizon bin boundaries in minutes: [0, 1, 3, 5, 10, 15, 30, 60, 120]. */
  boundaries: number[];
  /** Per-bin logistic hazards: coefficient dict + intercept. */
  bins: Array<{ intercept: number; weights: Record<string, number> }>;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))));
}

function hazardCumulative(spec: HazardSpec, row: Record<string, number>): Record<number, number> {
  const result: Record<number, number> = {};
  let survival = 1;
  for (let b = 0; b < spec.bins.length; b++) {
    const bin = spec.bins[b];
    let z = bin.intercept;
    for (const [name, weight] of Object.entries(bin.weights)) {
      z += weight * (row[name] ?? 0);
    }
    const hazard = sigmoid(z);
    survival *= 1 - hazard;
    const boundary = spec.boundaries[b + 1];
    if (boundary !== undefined) result[boundary] = 1 - survival;
  }
  return result;
}

// ─── PAV (pool-adjacent-violators) across horizons — model-level
//     monotonicity fix, applied BEFORE any runtime guard ────────────────────

export function pavAcrossHorizons(byHorizon: Record<number, number>): Record<number, number> {
  const values = APG_RECOVERY_HORIZONS.map((h) => ({ h, p: byHorizon[h] ?? 0 }));
  // Pool adjacent violators (isotonic regression, increasing). A block carries
  // {sum, remaining, size}: the average divides by the block's ORIGINAL size,
  // never the remaining count (distribution bug fixed 2026-12-22).
  const blocks: Array<{ sum: number; remaining: number; size: number }> = values.map((v) => ({
    sum: v.p,
    remaining: 1,
    size: 1,
  }));
  let i = 0;
  while (i < blocks.length - 1) {
    if (blocks[i].sum / blocks[i].size > blocks[i + 1].sum / blocks[i + 1].size + 1e-12) {
      blocks[i].sum += blocks[i + 1].sum;
      blocks[i].remaining += blocks[i + 1].remaining;
      blocks[i].size += blocks[i + 1].size;
      blocks.splice(i + 1, 1);
      if (i > 0) i -= 1;
    } else {
      i += 1;
    }
  }
  const out: Record<number, number> = {};
  let bi = 0;
  for (const v of values) {
    while (blocks[bi] && blocks[bi].remaining === 0) bi += 1;
    out[v.h] = blocks[bi].sum / blocks[bi].size;
    blocks[bi].remaining -= 1;
    if (blocks[bi].remaining === 0) bi += 1;
  }
  return out;
}

// ─── Artifact loading + the runtime model interfaces ───────────────────────

export interface ApgModelArtifact {
  kind: 'lgbm-recovery' | 'hazard-survival' | 'ensemble-hybrid' | 'catboost-taxonomy';
  version: string;
  trainedAt: string;
  trainWindow: { from: string; to: string };
  validationWindow: { from: string; to: string };
  featureNames: string[];
  objective?: string;
  // lgbm-recovery / ensemble members
  numTrees?: number;
  trees?: LgbmNode[];
  learningRate?: number;
  // hazard-survival
  hazard?: HazardSpec;
  // ensemble members
  members?: Array<{ kind: string; weight: number; path: string }>;
  // per-target calibration: target -> isotonic steps
  calibration?: Record<string, IsotonicStep[]>;
  // IREX-APG-003 regime-conditional calibration: regime -> target -> steps.
  // When present it SUPERSEDES `calibration` for regimes it defines; the
  // DEFAULT entry is the fallback for INCOMPLETE/unknown regimes and mirrors
  // the original map (the E2R artifacts keep `calibration` too, unchanged).
  calibrationByRegime?: Record<string, Record<string, IsotonicStep[]>>;
  regimeThresholds?: ApgRegimeThresholds;
  // catboost-taxonomy
  catboost?: CatboostJson;
  classNames?: string[];
  metrics?: Record<string, unknown>;
}

function rowValues(artifact: ApgModelArtifact, row: Record<string, number>): number[] {
  return artifact.featureNames.map((name) => row[name] ?? 0);
}

function rawLgbmPredict(artifact: ApgModelArtifact, row: Record<string, number>): number {
  const values = rowValues(artifact, row);
  const trees = artifact.trees ?? [];
  let sum = 0;
  for (const tree of trees) sum += evalLgbmNode(tree, values);
  // dump_model leaf values ALREADY include the learning-rate shrinkage —
  // verified sigmoid(sum) === model.predict exactly (2026-12-22). Do NOT
  // multiply by learningRate again (the double-shrinkage bug squashed every
  // prediction toward 0.5).
  return sigmoid(sum);
}

/** Loads a model artifact and exposes it as a recovery-probability model for
 *  the guardian/replay pipeline (the ApgRecoveryModel contract). */
export function loadRecoveryModelArtifact(path: string): {
  version: string;
  kind: ApgModelArtifact['kind'];
  /** target -> horizon map (already calibrated + PAV-monotone). */
  predictTarget: (
    target: string,
    features: ApgFeatureVector,
    distanceR: number,
  ) => Record<number, number>;
  predictProbability: (input: {
    distanceR: number;
    horizonMinutes: number;
    features: ApgFeatureVector;
  }) => number | null;
  uncertainty: number;
  artifact: ApgModelArtifact;
} {
  const artifact = JSON.parse(fs.readFileSync(path, 'utf-8')) as ApgModelArtifact;
  if (
    artifact.kind !== 'lgbm-recovery' &&
    artifact.kind !== 'hazard-survival' &&
    artifact.kind !== 'ensemble-hybrid'
  ) {
    throw new Error(`not a recovery artifact: ${artifact.kind}`);
  }
  const memberArtifacts: Array<{ weight: number; artifact: ApgModelArtifact | null }> = [];
  if (artifact.kind === 'ensemble-hybrid' && artifact.members) {
    for (const member of artifact.members) {
      try {
        const memberPath = nodePath.resolve(nodePath.dirname(path), member.path);
        memberArtifacts.push({
          weight: member.weight,
          artifact: JSON.parse(fs.readFileSync(memberPath, 'utf-8')) as ApgModelArtifact,
        });
      } catch {
        memberArtifacts.push({ weight: member.weight, artifact: null });
      }
    }
  }

  const predictTargetOnce = (
    art: ApgModelArtifact,
    target: string,
    features: ApgFeatureVector,
    distanceR: number,
  ): Record<number, number> => {
    if (art.kind === 'hazard-survival' && art.hazard) {
      return hazardCumulative(art.hazard, apgModelFeatureRow(features, distanceR, 30));
    }
    // Tree model: single model per target trained with horizon as a feature.
    const out: Record<number, number> = {};
    for (const h of APG_RECOVERY_HORIZONS) {
      const row = apgModelFeatureRow(features, distanceR, h);
      out[h] = rawLgbmPredict(art, row);
    }
    // Isotonic calibration per target (trained on the validation window).
    // IREX-APG-003: regime-conditional maps take precedence when present; the
    // regime is classified from the SAME decision-time feature vector (causal)
    // and falls back DEFAULT -> legacy `calibration`.
    let steps = art.calibration?.[target];
    if (art.calibrationByRegime && art.regimeThresholds) {
      const regime = apgMarketRegime(features, art.regimeThresholds);
      steps =
        art.calibrationByRegime[regime]?.[target] ??
        art.calibrationByRegime.DEFAULT?.[target] ??
        steps;
    }
    if (steps) {
      for (const h of APG_RECOVERY_HORIZONS) out[h] = applyIsotonic(steps, out[h]);
    }
    return out;
  };

  const predictTarget = (
    target: string,
    features: ApgFeatureVector,
    distanceR: number,
  ): Record<number, number> => {
    if (artifact.kind === 'ensemble-hybrid' && memberArtifacts.length > 0) {
      const out: Record<number, number> = {};
      let wsum = 0;
      for (const member of memberArtifacts) {
        if (!member.artifact) continue;
        const memberOut = predictTargetOnce(member.artifact, target, features, distanceR);
        for (const h of APG_RECOVERY_HORIZONS)
          out[h] = (out[h] ?? 0) + member.weight * (memberOut[h] ?? 0);
        wsum += member.weight;
      }
      if (wsum > 0) for (const h of APG_RECOVERY_HORIZONS) out[h] /= wsum;
      // Ensemble-level calibration (stacking isotonic).
      const steps = artifact.calibration?.[target];
      if (steps) for (const h of APG_RECOVERY_HORIZONS) out[h] = applyIsotonic(steps, out[h]);
      return pavAcrossHorizons(out);
    }
    const raw = predictTargetOnce(artifact, target, features, distanceR);
    return pavAcrossHorizons(raw);
  };

  return {
    version: artifact.version,
    kind: artifact.kind,
    predictTarget,
    predictProbability: ({ distanceR, horizonMinutes, features }) =>
      predictTarget('PEAK', features, distanceR)[horizonMinutes] ?? null,
    uncertainty: 0.12,
    artifact,
  };
}

/** Loads a CatBoost taxonomy artifact as an adverse-evidence provider. */
export function loadTaxonomyModelArtifact(path: string): {
  version: string;
  /** P(class) over the six-class taxonomy; null when the artifact is absent. */
  predictClasses: (features: ApgFeatureVector) => Record<string, number> | null;
  /** P(adverse evidence family) — sum of the two EVIDENCE-grade classes. */
  adverseEvidenceProbability: (features: ApgFeatureVector) => number;
  artifact: ApgModelArtifact;
} {
  const artifact = JSON.parse(fs.readFileSync(path, 'utf-8')) as ApgModelArtifact;
  if (artifact.kind !== 'catboost-taxonomy' || !artifact.catboost) {
    throw new Error(`not a taxonomy artifact: ${artifact.kind}`);
  }
  const trees = artifact.catboost.oblivious_trees ?? [];
  const classNames = artifact.classNames ?? [];

  const predictClasses = (features: ApgFeatureVector): Record<string, number> | null => {
    if (trees.length === 0) return null;
    // distanceR convention MUST match training (distance to the lifecycle
    // peak in R) — the APG-002 train/serve skew fix.
    const peakDistance = Math.max(0.01, (features.peakR ?? 0) - (features.pnlR ?? 0));
    const row = apgModelFeatureRow(features, peakDistance, 30);
    const values = rowValues(artifact, row);
    let score = 0;
    for (const tree of trees) {
      score += evalCatboostTree(tree, values);
    }
    // scale_and_bias: [scale, [bias]] (CatBoost json contract).
    const snb = artifact.catboost?.scale_and_bias;
    if (Array.isArray(snb) && snb.length === 2 && Array.isArray(snb[1])) {
      score = score * (snb[0] ?? 1) + (snb[1][0] ?? 0);
    }
    const p = sigmoid(score);
    const out: Record<string, number> = {};
    if (classNames.length === 2) {
      out[classNames[0]] = p;
      out[classNames[1]] = 1 - p;
    } else {
      out.ADVERSE = p;
      out.NOT_ADVERSE = 1 - p;
    }
    return out;
  };

  return {
    version: artifact.version,
    predictClasses,
    adverseEvidenceProbability: (features: ApgFeatureVector): number => {
      const classes = predictClasses(features);
      if (!classes) return 0;
      const adverseKey = classNames[0] ?? 'ADVERSE';
      return Math.max(0, Math.min(1, classes[adverseKey] ?? 0));
    },
    artifact,
  };
}

export type { ApgRecoveryHorizonMinutes };
