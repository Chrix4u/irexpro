/**
 * IREX-APG-001 — Entry Thesis Invalidation Engine (Phase 10).
 *
 * Distinguishes "the trade idea played out / failed" from "price pulled back".
 * A thesis is invalidated when route-specific structural and excursion budgets
 * are violated — NOT merely because a drawdown occurred. Route budgets follow
 * the verified route semantics (audit 00 §2.4): TREND_CONTINUATION tolerates
 * deeper reentries; CONFIRMED_REVERSAL/EARLY_TRANSITION entries expect the new
 * leg quickly and are invalidated by renewed movement against the entry.
 */
import { ApgFeatureVector, ApgPositionFacts } from './apg-contracts';

export type ApgThesisVerdict =
  | { invalid: false; reason: 'NO_EVIDENCE' | 'THESIS_INTACT' | 'WITHIN_ROUTE_BUDGET' }
  | {
      invalid: true;
      reason: 'MAE_BUDGET_EXCEEDED' | 'STRUCTURE_INVALIDATED' | 'TIME_BUDGET_EXCEEDED_MOMENTUM_ABSENT';
      severity: 'HARD' | 'SOFT';
    };

export interface ApgThesisInput {
  facts: ApgPositionFacts;
  features: ApgFeatureVector;
  currentR: number | null;
  maeR: number | null;
}

/**
 * Volatility-scaled MAE budget: a fixed R budget is too tight for entries
 * whose stop is narrower than one ATR (tight-stop momentum entries routinely
 * print >0.8R pullbacks as noise before running to target — replay round 3,
 * 2026-12-22). The budget therefore widens with ATR/stop-distance, capped so
 * it can never exceed the original hard stop (1R).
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
export function routeMaeBudget(
  route: ApgPositionFacts['strategyRoute'],
  isM1: boolean,
): number {
  if (route === 'TREND_CONTINUATION') return isM1 ? 0.8 : 0.9;
  // Reversal/transition entries: the counter-leg must hold quickly.
  if (route === 'CONFIRMED_REVERSAL') return 0.6;
  if (route === 'EARLY_TRANSITION') return 0.65;
  return 0.75; // unknown route: middle budget
}

/** Max minutes a reversal/transition entry may spend under water without
 *  direction-corrected momentum before the thesis is stale. */
export function routeTimeBudgetMinutes(route: ApgPositionFacts['strategyRoute']): number {
  if (route === 'CONFIRMED_REVERSAL' || route === 'EARLY_TRANSITION') return 20;
  return 60;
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

  // 1. MAE budget: the excursion the route is allowed to survive
  //    (volatility-scaled — see effectiveMaeBudget).
  const budget = effectiveMaeBudget(
    facts.strategyRoute,
    facts.isM1Strategy,
    features.volatility.atrR,
  );
  if (maeR !== null && maeR <= -budget && currentR < 0) {
    return { invalid: true, reason: 'MAE_BUDGET_EXCEEDED', severity: 'HARD' };
  }

  // 2. Structural invalidation: confirmed structure break against the trade
  //    while the position is not in meaningful profit.
  const structureBreak = features.structure.structureBreak === true;
  const bodyPressure = features.m1.bodyPressure;
  const momentum3 = features.m1.momentum3;
  const momentumAgainst =
    bodyPressure !== null && momentum3 !== null && bodyPressure < -0.25 && momentum3 < -0.1;
  if (structureBreak && momentumAgainst && currentR < -0.25) {
    return { invalid: true, reason: 'STRUCTURE_INVALIDATED', severity: 'HARD' };
  }

  // 3. Time budget with momentum absent (reversal/transition only): the entry
  //    expected a prompt move; age + no directional progress = stale idea.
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
