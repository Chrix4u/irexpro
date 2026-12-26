/**
 * IREX-APG-002 — Entry Thesis Invalidation Engine v2 (remediation §1/§2).
 *
 * APG-001 root cause: `MAE_BUDGET_EXCEEDED` was the DOMINANT exit destroyer
 * (155/293 closes; only 54% would-SL precision, 10 future TP-hitters killed).
 * A tight-stop momentum population routinely prints excursions beyond any
 * fixed R budget and recovers. The v2 fix is NOT a bigger budget — it is
 * CONFIRMATION: the excursion beyond budget only invalidates the thesis when
 * the adverse move is PERSISTING (adverse momentum, no deceleration, or
 * confirmed structure). A V-shaped spike through the budget that is already
 * decelerating/turning is a SOFT signal that feeds the EV evaluation instead.
 *
 * Mandatory-safety preservation (§2): HARD invalidation remains a MANDATORY
 * exit class that may bypass EV arbitration — but only with confirmation.
 * The original stop loss (never widened, execution-invariant) stays the
 * ultimate protection for anything the confirmation window misses.
 */
import { ApgFeatureVector, ApgPositionFacts } from './apg-contracts';

export type ApgThesisVerdict =
  | {
      invalid: false;
      reason: 'NO_EVIDENCE' | 'THESIS_INTACT' | 'WITHIN_ROUTE_BUDGET' | 'MAE_BREACH_UNCONFIRMED';
    }
  | {
      invalid: true;
      reason:
        | 'MAE_BUDGET_EXCEEDED'
        | 'STRUCTURE_INVALIDATED'
        | 'TIME_BUDGET_EXCEEDED_MOMENTUM_ABSENT';
      severity: 'HARD' | 'SOFT';
    };

export interface ApgThesisInput {
  facts: ApgPositionFacts;
  features: ApgFeatureVector;
  currentR: number | null;
  maeR: number | null;
}

/**
 * Volatility-scaled MAE budget (unchanged from APG-001 r4: a fixed R budget
 * is too tight for entries whose stop is narrower than one ATR; widened with
 * ATR/stop-distance, capped at the original hard stop 1R).
 */
export function effectiveMaeBudget(
  route: ApgPositionFacts['strategyRoute'],
  isM1: boolean,
  atrR: number | null,
): number {
  const base = routeMaeBudget(route, isM1);
  if (atrR === null || !Number.isFinite(atrR) || atrR <= 0) return base;
  return Math.min(1.0, Math.max(base, 1.25 * atrR));
}

/** Route-specific adverse excursion budgets before entry thesis failure (R). */
export function routeMaeBudget(route: ApgPositionFacts['strategyRoute'], isM1: boolean): number {
  if (route === 'TREND_CONTINUATION') return isM1 ? 0.8 : 0.9;
  if (route === 'CONFIRMED_REVERSAL') return 0.6;
  if (route === 'EARLY_TRANSITION') return 0.65;
  return 0.75;
}

/** Max minutes a reversal/transition entry may spend under water without
 *  direction-corrected momentum before the thesis is stale. */
export function routeTimeBudgetMinutes(route: ApgPositionFacts['strategyRoute']): number {
  if (route === 'CONFIRMED_REVERSAL' || route === 'EARLY_TRANSITION') return 20;
  return 60;
}

/** Adverse excursion evidence used by the confirmation logic. Exported for
 *  tests and evidence rows. */
export interface ApgMaeConfirmation {
  beyondBudget: boolean;
  /** Adverse momentum still pressing (bodyPressure + momentum3 both adverse). */
  adversePersisting: boolean;
  /** The adverse move is decelerating or already turning (V-signature). */
  recovering: boolean;
  /** Structure break confirmed (persisted >= 1 further M5 bar). */
  structureConfirmed: boolean;
  confirmed: boolean;
}

export function assessMaeConfirmation(
  features: ApgFeatureVector,
  currentR: number,
  maeR: number | null,
  budget: number,
): ApgMaeConfirmation {
  const bodyPressure = features.m1.bodyPressure;
  const momentum3 = features.m1.momentum3;
  const momentum3Prev = features.m1.momentum3Prev;
  const beyondBudget = maeR !== null && maeR <= -budget && currentR < 0;

  const adversePersisting =
    bodyPressure !== null && momentum3 !== null && bodyPressure < -0.15 && momentum3 < -0.05;

  // "Recovering" requires a MATERIAL turn, not an epsilon improvement over a
  // still-adverse prior bar — otherwise steady declines randomly fail to
  // confirm on single-bar noise (replay evidence: scenario E, 2026-12-22).
  const momentumTurning =
    (momentum3Prev !== null && momentum3 !== null && momentum3 > momentum3Prev + 0.1) ||
    (bodyPressure !== null && bodyPressure > 0.1);
  const decelerating = features.structure.retraceDecelerating === true;
  const velocityPositive = features.profitVelocityR !== null && features.profitVelocityR > 0.005;
  const recovering = momentumTurning || decelerating || velocityPositive;

  const structureConfirmed =
    features.structure.structureBreak === true &&
    features.structure.breakAgeBars !== null &&
    features.structure.breakAgeBars >= 1;

  // CONFIRMED thesis failure: beyond budget AND the adverse move is either
  // still pressing or confirmed structurally. A decelerating/turning spike
  // (V-signature) without adverse momentum is explicitly UNCONFIRMED.
  const confirmed = beyondBudget && !recovering && (adversePersisting || structureConfirmed);

  return { beyondBudget, adversePersisting, recovering, structureConfirmed, confirmed };
}

export function evaluateThesisInvalidation(input: ApgThesisInput): ApgThesisVerdict {
  const { facts, features, currentR, maeR } = input;
  const evidenceOk =
    features.availability.m1Candles &&
    features.m1.bodyPressure !== null &&
    features.m1.momentum3 !== null;
  if (!evidenceOk || currentR === null) {
    return { invalid: false, reason: 'NO_EVIDENCE' };
  }

  // 1. MAE budget WITH CONFIRMATION (v2 — the APG-001 dominant destroyer fix).
  const budget = effectiveMaeBudget(
    facts.strategyRoute,
    facts.isM1Strategy,
    features.volatility.atrR,
  );
  const confirmation = assessMaeConfirmation(features, currentR, maeR, budget);
  if (confirmation.beyondBudget) {
    if (confirmation.confirmed) {
      return { invalid: true, reason: 'MAE_BUDGET_EXCEEDED', severity: 'HARD' };
    }
    // Breach without confirmation: the excursion is recovering — this is a
    // SOFT signal consumed by the EV engine (reduced hold value), NOT a
    // mandatory close. The stop remains the hard boundary.
    return { invalid: false, reason: 'MAE_BREACH_UNCONFIRMED' };
  }

  // 2. Structural invalidation: CONFIRMED break + adverse momentum while the
  //    position is not in meaningful profit (v2: break must have persisted).
  const structureBreak = features.structure.structureBreak === true;
  const structureConfirmed =
    structureBreak &&
    features.structure.breakAgeBars !== null &&
    features.structure.breakAgeBars >= 1;
  const bodyPressure = features.m1.bodyPressure;
  const momentum3 = features.m1.momentum3;
  const momentumAgainst =
    bodyPressure !== null && momentum3 !== null && bodyPressure < -0.25 && momentum3 < -0.1;
  if (structureConfirmed && momentumAgainst && currentR < -0.25) {
    return { invalid: true, reason: 'STRUCTURE_INVALIDATED', severity: 'HARD' };
  }

  // 3. Time budget with momentum absent (reversal/transition only).
  const timeBudget = routeTimeBudgetMinutes(facts.strategyRoute);
  const noProgress =
    currentR < 0.1 &&
    momentum3 !== null &&
    Math.abs(momentum3) < 0.05 &&
    bodyPressure !== null &&
    Math.abs(bodyPressure) < 0.2;
  if (
    (facts.strategyRoute === 'CONFIRMED_REVERSAL' || facts.strategyRoute === 'EARLY_TRANSITION') &&
    features.positionAgeMinutes > timeBudget &&
    noProgress &&
    currentR < 0
  ) {
    return { invalid: true, reason: 'TIME_BUDGET_EXCEEDED_MOMENTUM_ABSENT', severity: 'SOFT' };
  }

  if (structureBreak || momentumAgainst) {
    return { invalid: false, reason: 'WITHIN_ROUTE_BUDGET' };
  }
  return { invalid: false, reason: 'THESIS_INTACT' };
}
