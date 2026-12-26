/**
 * IREX-APG-002 — Expected Exit Value Engine v2 (remediation §2).
 *
 * Compares the NET expected value (R units, after costs) of:
 *   HOLD            — EV from recovery probabilities to PEAK/BREAKEVEN/TP and
 *                     ADVERSE continuation probabilities to the stop.
 *   CLOSE_FULL      — realized currentR − closeCost (deterministic).
 *   CLOSE_HALF      — half realized now, half continues.
 *   TIGHTEN_STOP    — stop moves up to the floor; EV = floor secured minus the
 *                     forfeited continuation above the old stop.
 *
 * v2 changes (all per IREX-APG-002 §2):
 *  1. ADVERSE CONTINUATION: the STOP target's hit probability enters the HOLD
 *     EV explicitly (P(stop within 30 min) is exposed on the result).
 *  2. UNCERTAINTY: probability estimates carry per-horizon uncertainty; the
 *     engine derives a margin standard-error and a REQUIRED action margin
 *     (base + k·σ). No optional exit may act below it.
 *  3. OPPORTUNITY COST OF PREMATURE CLOSURE: forfeited continuation value
 *     max(0, EV_hold − net close) is an explicit output the ensemble cites.
 *  4. SOFT EVIDENCE ADJUSTMENT: unconfirmed MAE breaches and EVIDENCE-grade
 *     adverse classifications REDUCE the hold EV (they must not be ignored),
 *     but never below what a mandatory exit would justify.
 *  5. EXECUTABLE NET PROFIT: the close value uses the CURRENT executable mark
 *     (BUY at bid approximation) minus full costs — never an optimistic mid.
 */
import {
  ApgActionEvaluation,
  ApgExpectedExitValue,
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
  /** APG-002: adverse-evidence probability from the six-class discriminator
   *  (0..1; 0 = hold-family/noise). Reduces the hold EV linearly. */
  adverseEvidenceProbability?: number | null;
  /** APG-002: true when the thesis engine flagged an UNCONFIRMED MAE breach
   *  (soft signal — reduces hold EV, is not a close trigger). */
  maeBreachUnconfirmed?: boolean;
  /** APG-002: classification uncertainty (0..1) — inflates the required
   *  margin when the situation is ambiguous. */
  classificationUncertainty?: number | null;
}

const findTarget = (
  recovery: ApgRecoveryProbabilities[],
  target: string,
): ApgRecoveryProbabilities | null => recovery.find((r) => r.target === target) ?? null;

/** Base margin (R) an optional exit must clear before acting, before the
 *  uncertainty inflation. Costs are already inside the EVs; the base margin
 *  covers estimation bias and one-round-trip cost of a wrong exit. */
const BASE_ACTION_MARGIN_R = 0.04;
/** Uncertainty-to-margin conversion: required = base + k · σ(EV margin). */
const UNCERTAINTY_MARGIN_K = 1.2;

/**
 * HOLD EV (30-minute horizon — the guardian's decision horizon):
 *   EV_hold = P(TP)·(tpR − cost) + P(peakBy30)·(peakR − cost)·0.5
 *           + P(stopBy30)·(stopR − cost)·0.7
 *           + remainder · blended adverse/breakeven outcome
 * The 0.5 peak multiplier reflects that reaching the peak once does not
 * guarantee exiting there; the 0.7 stop multiplier reflects that the stop
 * outcome is partially protected by the floor before it tags.
 */
export function evaluateExpectedExitValue(input: ApgEvInput): ApgExpectedExitValue {
  const {
    facts,
    currentR,
    peakR,
    floorR,
    recovery,
    estimatedCloseCostR,
    stopR,
    adverseEvidenceProbability,
    maeBreachUnconfirmed,
    classificationUncertainty,
  } = input;
  const evaluations: ApgActionEvaluation[] = [];

  const tpDistanceR =
    Math.abs(facts.originalTakeProfit - facts.entryPrice) /
    Math.max(1e-9, Math.abs(facts.entryPrice - facts.originalStopLoss));
  const tpR = tpDistanceR;

  const tpProbs = findTarget(recovery, 'TP');
  const peakProbs = findTarget(recovery, 'PEAK');
  const beProbs = findTarget(recovery, 'BREAKEVEN');
  const stopProbs = findTarget(recovery, 'STOP');

  // Probability uncertainty at the decision horizon (30 min), averaged over
  // the channels the hold EV uses.
  const sigmaP = (() => {
    const channels: Array<{ probs: ApgRecoveryProbabilities | null; horizon: number }> = [
      { probs: tpProbs, horizon: 30 },
      { probs: peakProbs, horizon: 30 },
      { probs: stopProbs, horizon: 30 },
    ];
    const vals = channels
      .map(({ probs, horizon }) => probs?.uncertainty?.[horizon] ?? null)
      .filter((v): v is number => v !== null);
    const parametric = tpProbs?.method === 'PARAMETRIC_BASELINE';
    if (vals.length === 0) return parametric ? 0.25 : 0.15;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  })();

  // ── HOLD ───────────────────────────────────────────────────────────────
  const holdEv = (() => {
    const pTp = tpProbs ? Math.max(tpProbs.byHorizon[30] ?? 0, tpProbs.byHorizon[60] ?? 0) : null;
    const pPeak = peakProbs
      ? Math.max(peakProbs.byHorizon[15] ?? 0, peakProbs.byHorizon[30] ?? 0)
      : null;
    const pBe = beProbs ? (beProbs.byHorizon[30] ?? 0) : null;
    if (pTp === null || pPeak === null) return null;
    const effectiveStopR = stopR ?? -1;
    // v2: adverse continuation from the STOP target when present; fall back
    // to the v1 residual estimate when it is not.
    const pStop = stopProbs
      ? Math.max(0, stopProbs.byHorizon[30] ?? 0)
      : Math.max(0, 1 - Math.max(pTp, pPeak, pBe ?? 0));
    const adverseOutcome = pBe !== null && pBe > 0.4 ? effectiveStopR * 0.4 : effectiveStopR;

    let value =
      pTp * (tpR - estimatedCloseCostR) +
      pPeak * (peakR - estimatedCloseCostR) * 0.5 +
      pStop * (effectiveStopR - estimatedCloseCostR) * 0.7 +
      Math.max(0, 1 - pTp - pPeak - pStop) * adverseOutcome;

    // v2 §2(4): soft adverse evidence reduces the hold EV — the evidence is
    // real, it just is not allowed to force the exit. Bounded reduction.
    const evidenceHaircut = 0.12 * Math.max(0, adverseEvidenceProbability ?? 0);
    const maeHaircut = maeBreachUnconfirmed ? 0.06 : 0;
    value -= Math.max(0, value) * (evidenceHaircut + maeHaircut);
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
    const secured = Math.min(
      floorR - estimatedCloseCostR,
      currentR > floorR ? floorR - estimatedCloseCostR : floorR - estimatedCloseCostR,
    );
    // Forfeited upside: the continuation value above the old stop that a
    // tighter stop can cut off when noise tags it.
    const pPeak = peakProbs
      ? Math.max(peakProbs.byHorizon[15] ?? 0, peakProbs.byHorizon[30] ?? 0)
      : 0;
    const forfeited = pPeak * Math.max(0, peakR - Math.max(floorR, currentR)) * 0.5;
    return secured - forfeited;
  })();

  evaluations.push(
    {
      action: 'HOLD',
      expectedValueR: holdEv === null ? null : round(holdEv),
      feasible: true,
      infeasibleReason: null,
    },
    {
      action: 'CLOSE_FULL',
      expectedValueR: round(closeFullEv),
      feasible: true,
      infeasibleReason: null,
    },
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
  const best = feasible.sort(
    (a, b) => (b.expectedValueR as number) - (a.expectedValueR as number),
  )[0];
  const hold = evaluations.find((e) => e.action === 'HOLD');

  const marginOverHoldR =
    best && hold?.expectedValueR != null && best.expectedValueR != null
      ? round(best.expectedValueR - hold.expectedValueR)
      : null;

  // ── v2: uncertainty-scaled required margin ─────────────────────────────
  // σ(margin) ≈ σ(P) × (typical outcome spread ~1R). Classification
  // uncertainty adds directly (ambiguous situations act less).
  const sigmaMargin = Math.min(
    0.35,
    sigmaP * 1.0 + 0.25 * Math.max(0, classificationUncertainty ?? 0),
  );
  const requiredMarginR = round(BASE_ACTION_MARGIN_R + UNCERTAINTY_MARGIN_K * sigmaMargin);

  // ── v2: opportunity cost of premature closure ──────────────────────────
  const opportunityCostOfCloseR = holdEv !== null ? round(Math.max(0, holdEv - closeFullEv)) : null;

  return {
    evaluations,
    bestAction: best?.action ?? 'HOLD',
    marginOverHoldR,
    costModel: { estimatedCloseCostR: round(estimatedCloseCostR), source: 'PARAMETRIC_COST_MODEL' },
    marginUncertaintyR: round(sigmaMargin),
    requiredMarginR,
    opportunityCostOfCloseR,
    executableNetProfitR: round(closeFullEv),
    adverseContinuationProbability: stopProbs ? (stopProbs.byHorizon[30] ?? null) : null,
    peakRecoveryProbability: peakProbs ? (peakProbs.byHorizon[15] ?? null) : null,
  };
}

function round(value: number): number {
  return Number(value.toFixed(4));
}
