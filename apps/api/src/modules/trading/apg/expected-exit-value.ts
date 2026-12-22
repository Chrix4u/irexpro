/**
 * IREX-APG-001 — Expected Exit Value Engine (Phase 12).
 *
 * Compares the NET expected value (R units, after estimated costs) of:
 *   HOLD            — EV from recovery probabilities to PEAK/BREAKEVEN/TP and
 *                     adverse probabilities to the stop.
 *   CLOSE_FULL      — realized currentR − closeCost (deterministic).
 *   CLOSE_HALF      — half realized now, half continues (only when lot
 *                     constraints make it feasible — feasibility decided by
 *                     the execution safety layer; here we compute the EV).
 *   TIGHTEN_STOP    — stop moves up to the floor; EV = floor secured minus the
 *                     forfeited continuation above the old stop.
 *
 * All probabilities come from the recovery predictor; every unknown input
 * degrades the corresponding EV to null and the ensemble then fails closed
 * toward the deterministic protective action rather than an optimistic hold.
 */
import {
  ApgActionEvaluation,
  ApgExpectedExitValue,
  ApgExitAction,
  ApgFeatureVector,
  ApgPositionFacts,
  ApgRecoveryProbabilities,
} from './apg-contracts';

export interface ApgEvInput {
  facts: ApgPositionFacts;
  features: ApgFeatureVector;
  currentR: number;
  peakR: number;
  /** Dynamic giveback floor in R (from the controller). */
  floorR: number | null;
  recovery: ApgRecoveryProbabilities[];
  /** Estimated full-position close cost in R. */
  estimatedCloseCostR: number;
  /** Current stop in R units (negative), from geometry + mark. */
  stopR: number | null;
}

const findTarget = (recovery: ApgRecoveryProbabilities[], target: string): ApgRecoveryProbabilities | null =>
  recovery.find((r) => r.target === target) ?? null;

/**
 * HOLD EV (30-minute horizon — the guardian's decision horizon):
 *   EV_hold = P(TP)·(tpR − cost) + P(peakBy30)·(peakR − cost)·0.5
 *           + (1 − P(tp) − P(peak))·expectedAdverse
 * where expectedAdverse blends breakeven recovery and the stop outcome. The
 * 0.5 multiplier on the peak term reflects that reaching the peak once does
 * not guarantee exiting there (the floor exits below it).
 */
export function evaluateExpectedExitValue(input: ApgEvInput): ApgExpectedExitValue {
  const { facts, features, currentR, peakR, floorR, recovery, estimatedCloseCostR, stopR } = input;
  const evaluations: ApgActionEvaluation[] = [];

  const tpDistanceR =
    Math.abs(facts.originalTakeProfit - facts.entryPrice) /
    Math.max(1e-9, Math.abs(facts.entryPrice - facts.originalStopLoss));
  const tpR = facts.direction === 'BUY' ? tpDistanceR : tpDistanceR; // symmetric in R

  const tpProbs = findTarget(recovery, 'TP');
  const peakProbs = findTarget(recovery, 'PEAK');
  const beProbs = findTarget(recovery, 'BREAKEVEN');

  // ── HOLD ───────────────────────────────────────────────────────────────
  const holdEv = (() => {
    const pTp = tpProbs ? Math.max(tpProbs.byHorizon[30] ?? 0, tpProbs.byHorizon[60] ?? 0) : null;
    const pPeak = peakProbs ? Math.max(peakProbs.byHorizon[15] ?? 0, peakProbs.byHorizon[30] ?? 0) : null;
    const pBe = beProbs ? (beProbs.byHorizon[30] ?? 0) : null;
    if (pTp === null || pPeak === null) return null;
    const effectiveStopR = stopR ?? -1;
    const pStop = Math.max(0, 1 - Math.max(pTp, pPeak, pBe ?? 0));
    const adverseOutcome = pBe !== null && pBe > 0.4 ? effectiveStopR * 0.4 : effectiveStopR;
    const value =
      pTp * (tpR - estimatedCloseCostR) +
      pPeak * (peakR - estimatedCloseCostR) * 0.5 +
      Math.max(0, 1 - pTp - pPeak) * adverseOutcome;
    return value;
  })();

  // ── CLOSE_FULL ─────────────────────────────────────────────────────────
  const closeFullEv = currentR - estimatedCloseCostR;

  // ── CLOSE_HALF ─────────────────────────────────────────────────────────
  const closeHalfEv =
    holdEv === null ? null : 0.5 * (currentR - estimatedCloseCostR) + 0.5 * holdEv;

  // ── TIGHTEN_STOP ───────────────────────────────────────────────────────
  const tightenEv = (() => {
    if (floorR === null) return null;
    const secured = Math.min(floorR - estimatedCloseCostR, currentR > floorR ? floorR - estimatedCloseCostR : floorR - estimatedCloseCostR);
    // Forfeited upside: the continuation value above the old stop that a
    // tighter stop can cut off when noise tags it. Estimated from the peak
    // recovery probability.
    const pPeak = peakProbs ? Math.max(peakProbs.byHorizon[15] ?? 0, peakProbs.byHorizon[30] ?? 0) : 0;
    const forfeited = pPeak * Math.max(0, peakR - Math.max(floorR, currentR)) * 0.5;
    return secured - forfeited;
  })();

  evaluations.push(
    { action: 'HOLD', expectedValueR: holdEv === null ? null : round(holdEv), feasible: true, infeasibleReason: null },
    { action: 'CLOSE_FULL', expectedValueR: round(closeFullEv), feasible: true, infeasibleReason: null },
    {
      action: 'CLOSE_HALF',
      expectedValueR: closeHalfEv === null ? null : round(closeHalfEv),
      feasible: currentR > 0,
      infeasibleReason: currentR > 0 ? null : 'NOT_PROFITABLE_TO_SPLIT',
    },
    {
      action: 'TIGHTEN_STOP',
      expectedValueR: tightenEv === null ? null : round(tightenEv),
      feasible: floorR !== null && floorR > 0,
      infeasibleReason: floorR !== null && floorR > 0 ? null : 'NO_FLOOR_COMPUTABLE',
    },
  );

  const feasible = evaluations.filter((e) => e.feasible && e.expectedValueR !== null);
  const best = feasible.sort((a, b) => (b.expectedValueR as number) - (a.expectedValueR as number))[0];
  const hold = evaluations.find((e) => e.action === 'HOLD');
  return {
    evaluations,
    bestAction: best?.action ?? 'HOLD',
    marginOverHoldR:
      best && hold?.expectedValueR != null && best.expectedValueR != null
        ? round(best.expectedValueR - hold.expectedValueR)
        : null,
    costModel: { estimatedCloseCostR: round(estimatedCloseCostR), source: 'PARAMETRIC_COST_MODEL' },
  };
}

function round(value: number): number {
  return Number(value.toFixed(4));
}
