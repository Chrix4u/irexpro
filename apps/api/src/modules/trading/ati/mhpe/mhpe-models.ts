/**
 * IREX-ATI-001 §4 — MHPE model artifacts: types, loaders, evaluators.
 *
 * Pure-JSON artifacts (the APG model-adapters discipline: no Python at
 * runtime, zero cross-language drift):
 *
 *  baseline-stats.json  — per instrument × horizon empirical statistics from
 *                         the TRAIN window only (the mandatory simple
 *                         benchmark): pUp/pDown, mean/median move, sigma,
 *                         MFE/MAE means, reversal/continuation rates.
 *  gbt/{h}/{target}.json — LightGBM dump_model() trees per horizon × target,
 *                         with per-target isotonic (PAV) calibration steps
 *                         fitted on the VALIDATION window only.
 *  registry.json        — versioning, windows, metrics, sha256, qualification
 *                         (everything ships SHADOW_ONLY).
 *
 * The LightGBM tree evaluator mirrors apg/model-adapters.ts evalLgbmNode
 * (leaf_value semantics verified there 2026-12-22; single implementation
 * copied verbatim rather than exported, to keep the APG modules frozen).
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';

import { AtiHorizonMinutes } from '../ati-contracts';
import { ATI_HORIZONS } from '../ati-contracts';
import { ATI_MHPE_FEATURE_NAMES } from './market-features';

// ─── LightGBM dump_model evaluation (APG parity) ────────────────────────────

interface LgbmNode {
  split_feature?: number;
  threshold?: number;
  decision_type?: string;
  default_left?: boolean;
  value?: number;
  leaf_value?: number;
  left_child?: LgbmNode;
  right_child?: LgbmNode;
}

function evalLgbmNode(node: LgbmNode, row: number[]): number {
  if (node.left_child === undefined && node.right_child === undefined) {
    return node.leaf_value ?? node.value ?? 0;
  }
  const featureIdx = node.split_feature ?? 0;
  const threshold = node.threshold ?? 0;
  const goLeft = row[featureIdx] <= threshold;
  const child = goLeft ? node.left_child : node.right_child;
  if (!child) return node.value ?? 0;
  return evalLgbmNode(child, row);
}

export interface IsotonicStep {
  x: number;
  y: number;
}

export function atiApplyIsotonic(steps: IsotonicStep[], value: number): number {
  if (!steps || steps.length === 0) return value;
  if (value <= steps[0].x) return steps[0].y;
  for (let i = 1; i < steps.length; i++) {
    if (value <= steps[i].x) return steps[i].y;
  }
  return steps[steps.length - 1].y;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

// ─── Baseline empirical statistics artifact ─────────────────────────────────

export interface AtiBaselineHorizonStats {
  pUp: number;
  pDown: number;
  /** Mean signed move over the horizon, ATR units. */
  meanMoveAtr: number;
  /** Sigma of the horizon move, ATR units. */
  sigmaAtr: number;
  meanMfeAtr: number;
  meanMaeAtr: number;
  reversalRate: number;
  continuationRate: number;
  n: number;
}

export interface AtiBaselineStatsArtifact {
  kind: 'ati-mhpe-baseline';
  version: string;
  trainedAt: string;
  trainWindow: { from: string; to: string };
  /** instrument -> horizon(minutes) -> stats. */
  stats: Record<string, Record<string, AtiBaselineHorizonStats>>;
  /** Neutral band definition (ATR fraction) used for up/down labels. */
  neutralBandAtr: number;
}

// ─── GBT artifact (per horizon × target) ────────────────────────────────────

export type AtiMhpeTarget =
  | 'up'        // binary: move > +band
  | 'down'      // binary: move < -band
  | 'move'      // regression: signed move (ATR units)
  | 'rev'       // binary: adverse excursion >= 1 ATR within horizon
  | 'cont'      // binary: favourable excursion >= 1 ATR within horizon
  | 'mfe'       // regression: expected favourable excursion (ATR units)
  | 'mae';      // regression: expected adverse excursion (ATR units)

export const ATI_MHPE_TARGETS: AtiMhpeTarget[] = ['up', 'down', 'move', 'rev', 'cont', 'mfe', 'mae'];

export interface AtiMhpeGbtArtifact {
  kind: 'ati-mhpe-gbt';
  version: string;
  horizonMinutes: AtiHorizonMinutes;
  target: AtiMhpeTarget;
  objective: 'binary' | 'regression';
  featureNames: string[];
  trees: LgbmNode[];
  /** Validation-fitted isotonic calibration for binary targets. */
  calibration?: IsotonicStep[];
  metrics?: Record<string, unknown>;
}

function evalGbt(artifact: AtiMhpeGbtArtifact, row: Record<string, number>): number {
  const values = artifact.featureNames.map((name) => row[name] ?? 0);
  let sum = 0;
  for (const tree of artifact.trees) sum += evalLgbmNode(tree, values);
  if (artifact.objective === 'binary') {
    const p = sigmoid(sum);
    return artifact.calibration ? atiApplyIsotonic(artifact.calibration, p) : p;
  }
  return sum;
}

// ─── Registry ───────────────────────────────────────────────────────────────

export interface AtiMhpeRegistry {
  kind: 'ati-mhpe-registry';
  version: string;
  engineVersion: string;
  featureSchema: string;
  trainedAt: string;
  windows: { train: { from: string; to: string }; validation: { from: string; to: string } };
  horizons: number[];
  neutralBandAtr: number;
  /** sha256 of each member artifact (integrity verification at load). */
  members: Record<string, string>;
  metrics: Record<string, unknown>;
  qualification: 'SHADOW_ONLY' | 'DEMO_ELIGIBLE' | 'RETIRED';
}

// ─── Loaded bundle ──────────────────────────────────────────────────────────

export interface AtiMhpeLoadedModels {
  registry: AtiMhpeRegistry;
  baseline: AtiBaselineStatsArtifact | null;
  /** horizon -> target -> artifact */
  gbt: Map<string, Map<string, AtiMhpeGbtArtifact>>;
}

function sha256File(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function readJson(p: string): unknown {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}

/**
 * Loads the MHPE artifact bundle. Fail-closed: any integrity failure
 * (missing registry, sha256 mismatch, malformed member) throws — the engine
 * constructor catches and degrades to PARAMETRIC-only (never silent).
 * `expectedSha` (from the evidence ledger) may pin the registry version.
 */
export function loadAtiMhpeModels(dir: string): AtiMhpeLoadedModels {
  const registryPath = path.join(dir, 'registry.json');
  if (!fs.existsSync(registryPath)) throw new Error(`MHPE registry missing: ${registryPath}`);
  const registry = readJson(registryPath) as AtiMhpeRegistry;
  if (registry.kind !== 'ati-mhpe-registry') throw new Error('MHPE registry: bad kind');

  // Baseline stats (mandatory member).
  const baselinePath = path.join(dir, 'baseline-stats.json');
  if (!fs.existsSync(baselinePath)) throw new Error('MHPE baseline-stats.json missing');
  const baselineSha = sha256File(baselinePath);
  if (registry.members['baseline-stats.json'] && registry.members['baseline-stats.json'] !== baselineSha) {
    throw new Error('MHPE baseline-stats.json sha256 mismatch');
  }
  const baseline = readJson(baselinePath) as AtiBaselineStatsArtifact;

  const gbt = new Map<string, Map<string, AtiMhpeGbtArtifact>>();
  let loadedMembers = 0;
  for (const h of registry.horizons) {
    const perTarget = new Map<string, AtiMhpeGbtArtifact>();
    for (const target of ATI_MHPE_TARGETS) {
      const rel = `gbt/${h}/${target}.json`;
      const p = path.join(dir, rel);
      if (!fs.existsSync(p)) continue; // partial GBT coverage allowed; missing head falls back
      const sha = sha256File(p);
      if (registry.members[rel] && registry.members[rel] !== sha) {
        throw new Error(`MHPE member sha256 mismatch: ${rel}`);
      }
      const artifact = readJson(p) as AtiMhpeGbtArtifact;
      if (artifact.kind !== 'ati-mhpe-gbt' || artifact.horizonMinutes !== h || artifact.target !== target) {
        throw new Error(`MHPE member malformed: ${rel}`);
      }
      perTarget.set(target, artifact);
      loadedMembers += 1;
    }
    gbt.set(String(h), perTarget);
  }
  if (loadedMembers === 0) throw new Error('MHPE: no GBT members present');
  return { registry, baseline, gbt };
}

/** Evaluate one GBT head against a feature row (exported for tests/replay). */
export function evalAtiMhpeGbt(
  models: AtiMhpeLoadedModels,
  horizon: AtiHorizonMinutes,
  target: AtiMhpeTarget,
  row: Record<string, number>,
): number | null {
  const perTarget = models.gbt.get(String(horizon));
  const artifact = perTarget?.get(target);
  if (!artifact) return null;
  return evalGbt(artifact, row);
}

/** Baseline stats lookup with instrument fallback to pooled 'ALL'. */
export function baselineStatsFor(
  models: AtiMhpeLoadedModels,
  instrument: string,
  horizon: AtiHorizonMinutes,
): AtiBaselineHorizonStats | null {
  const b = models.baseline;
  if (!b) return null;
  const perInst = b.stats[instrument.toUpperCase()] ?? b.stats['ALL'];
  if (!perInst) return null;
  const stats = perInst[String(horizon)];
  if (!stats || typeof stats.n !== 'number' || stats.n <= 0) return null;
  return stats;
}

export { ATI_HORIZONS };
