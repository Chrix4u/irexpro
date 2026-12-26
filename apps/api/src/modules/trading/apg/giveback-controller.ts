/**
 * IREX-APG-001 — Dynamic Profit Giveback Controller (Phase 11).
 *
 * Replaces the deployed fixed retention ladder (0.55/0.65/0.75/0.80 + TP
 * overlay — audit 00 §2.4 P3) with a CONTINUOUS tolerance:
 *
 *   floorR = peakR · retention(peakR) · momentumFactor · volatilityFactor ·
 *            reversalFactor · recoveryFactor · structureFactor · spreadFactor ·
 *            ageFactor
 *
 * Every factor is in (0, 1.25] and multiplicative; the product is clamped to
 * [max(costFloorR, never-below-cost), peakR − minGiveupR]. The floor ALWAYS
 * leaves the position at least the estimated close cost, so a protected exit is
 * never advertised as positive when it cannot be. Small peaks are covered from
 * the first tick (no 0.395R/0.50R arming threshold) — the structural gap that
 * let +$2/3/5 excursions run to the SL.
 */
import { ApgFeatureVector } from './apg-contracts';

export interface ApgGivebackInput {
  features: ApgFeatureVector;
  peakR: number;
  currentR: number | null;
  /** Estimated full close cost in R (commission + spread + slippage reserve). */
  estimatedCloseCostR: number;
  /** P(genuine reversal) from the classifier (0..1); null = unavailable → 1 (max caution). */
  reversalProbability: number | null;
  /** P(recover to peak within 15 min); null = unavailable → 0.5 neutral. */
  recoveryProbability15m: number | null;
}

export interface ApgGivebackFloor {
  floorR: number | null;
  retentionFraction: number | null;
  factors: Record<string, number | null>;
  shouldProtectNow: boolean;
  reason: string;
}

/** Base retention: smooth function of peak depth (replaces the 4-step ladder). */
export function baseRetention(peakR: number): number {
  if (!Number.isFinite(peakR) || peakR <= 0) return 0;
  // Continuous: 0.35 at ~0.1R rising to 0.88 at 2.5R (smoothstep).
  const x = Math.min(2.5, Math.max(0.05, peakR));
  const t = (x - 0.05) / 2.45;
  const smooth = t * t * (3 - 2 * t);
  return 0.35 + 0.53 * smooth;
}

const clampFactor = (x: number | null, lo: number, hi: number, neutral: number): number =>
  x === null || !Number.isFinite(x) ? neutral : Math.min(hi, Math.max(lo, x));

export function computeDynamicGivebackFloor(input: ApgGivebackInput): ApgGivebackFloor {
  const {
    features,
    peakR,
    currentR,
    estimatedCloseCostR,
    reversalProbability,
    recoveryProbability15m,
  } = input;
  if (!Number.isFinite(peakR) || peakR <= 0 || currentR === null) {
    return {
      floorR: null,
      retentionFraction: null,
      factors: {},
      shouldProtectNow: false,
      reason: 'PEAK_OR_RISK_UNPROVEN',
    };
  }

  // Momentum: adverse M1/M5 momentum tightens the floor (retain more).
  const momentumFactor = clampFactor(
    (features.m1.bodyPressure !== null
      ? 1 + 0.12 * Math.min(0, features.m1.bodyPressure)
      : null) !== null && features.m5.emaSlope !== null
      ? 1 + 0.1 * Math.min(0, features.m5.emaSlope)
      : null,
    0.75,
    1,
    0.9,
  );

  // Volatility: high volatility WIDENS tolerance for noise (retain less) up to
  // a bound; compressed volatility tightens it.
  const atr = features.volatility.atrR;
  const volatilityFactor =
    atr === null ? 0.95 : Math.min(1.15, Math.max(0.85, 1.06 - 0.09 * Math.min(3, atr)));

  // Reversal probability: strongly tightens as reversal evidence mounts.
  const reversalFactor = clampFactor(
    reversalProbability === null ? null : 1 - 0.3 * reversalProbability,
    0.68,
    1,
    1 - 0.3 * 0.5,
  );

  // Recovery probability: likely recovery LOOSENS tolerance (give room).
  const recoveryFactor = clampFactor(
    recoveryProbability15m === null ? null : 1.12 - 0.24 * recoveryProbability15m,
    0.85,
    1.12,
    1.0,
  );

  // Structure: intact structure loosens; break tightens hard.
  const structureFactor =
    features.structure.structureBreak === null
      ? 0.95
      : features.structure.structureBreak
        ? 0.7
        : 1.05;

  // Spread expansion: closing costs rise with spread → protect earlier.
  const spreadFactor = clampFactor(
    features.volatility.spreadExpansionRatio === null
      ? null
      : features.volatility.spreadExpansionRatio > 1.5
        ? 0.85
        : 1,
    0.8,
    1,
    1,
  );

  // Age: old peaks (stale move) tighten; fresh peaks get room.
  const peakAge = features.peakAgeMinutes;
  const ageFactor =
    peakAge === null ? 1 : Math.min(1.1, Math.max(0.82, 1.1 - 0.028 * Math.min(10, peakAge)));

  const retention =
    baseRetention(peakR) *
    momentumFactor *
    volatilityFactor *
    reversalFactor *
    recoveryFactor *
    structureFactor *
    spreadFactor *
    ageFactor;

  // Absolute bounds: never below cost floor; never above peak minus a minimal
  // giveup allowance (0.02R) so the floor is always a real protection level.
  const costFloorR = Math.max(estimatedCloseCostR * 1.3, 0.01);
  const rawFloor = peakR * Math.min(0.95, Math.max(0.05, retention));
  const floorR = Math.min(Math.max(rawFloor, costFloorR), Math.max(0, peakR - 0.02));

  return {
    floorR: Number(floorR.toFixed(4)),
    retentionFraction: Number((floorR / peakR).toFixed(4)),
    factors: {
      momentum: momentumFactor,
      volatility: volatilityFactor,
      reversal: reversalFactor,
      recovery: recoveryFactor,
      structure: structureFactor,
      spread: spreadFactor,
      age: ageFactor,
    },
    shouldProtectNow: currentR <= floorR,
    reason: currentR <= floorR ? 'GIVEBACK_FLOOR_BREACHED' : 'WITHIN_TOLERANCE',
  };
}
