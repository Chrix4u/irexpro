/**
 * IREX-ATI-001 §5 — Intelligent Strategy Selector (ISS).
 *
 * Dynamically selects the most suitable strategy family for each opportunity
 * and manages transitions between micro-profit, trend and swing management
 * when evidence justifies the change.
 *
 * Inputs (§5): entry signal route (from facts), MHPE multi-horizon forecasts,
 * market regime, instrument cost profile, expected slippage, momentum,
 * volatility, margin/exposure guardrails, and rolling per-family historical
 * performance (with shrinkage — weak evidence never flips a selection).
 *
 * Discipline:
 *  - NO ARBITRARY TIMING RESTRICTIONS: horizons are indicative, never forced
 *    exits (PST holds while structure holds; MPH may hand over to ATH).
 *  - NO UNNECESSARY DISAGREEMENTS: when forecasts support the existing
 *    position direction the selector says ALIGNED; disagreement is surfaced
 *    to the evidence ledger, never silently acted on (entries belong to the
 *    Plan B / M1 pipelines — unchanged, §1).
 *  - Deterministic and pure: same inputs ⇒ same selection (replay parity).
 */
import {
  ATI_REASON_CODES,
  AtiStrategyFamily,
  AtiStrategySelection,
  AtiStrategySelectionInput,
  AtiUserStrategyMode,
} from './ati-contracts';

/** Family ↔ indicative horizon band (minutes) — §3. */
export const ATI_FAMILY_BANDS: Record<AtiStrategyFamily, { min: number; max: number }> = {
  MPH: { min: 1, max: 5 },
  ATH: { min: 5, max: 30 },
  PST: { min: 30, max: 120 },
};

/** User-facing strategy modes (§9) mapped onto family constraints. */
export function familyConstraintForUserMode(mode: AtiUserStrategyMode): {
  allowed: AtiStrategyFamily[];
  preferred: AtiStrategyFamily | null;
} {
  switch (mode) {
    case 'QUICK_PROFIT':
      return { allowed: ['MPH', 'ATH'], preferred: 'MPH' };
    case 'TREND_TRADING':
      return { allowed: ['ATH', 'PST'], preferred: 'ATH' };
    case 'EXTENDED_TRADING':
      return { allowed: ['PST', 'ATH'], preferred: 'PST' };
    case 'INTELLIGENT_AUTOMATIC':
    default:
      return { allowed: ['MPH', 'ATH', 'PST'], preferred: null };
  }
}

/** Shrink a family's rolling meanR toward 0 with its sample size (James-Stein
 * style, k=20 pseudo-observations): weak evidence never flips selections. */
function shrunkPerformance(perf: { meanR: number; n: number } | undefined): number | null {
  if (!perf || perf.n <= 0) return null;
  const k = 20;
  return (perf.meanR * perf.n) / (perf.n + k);
}

/** The forecast's best net-expectation horizon (BUY reference). */
function bestHorizon(
  input: AtiStrategySelectionInput,
): { horizonMinutes: number; netR: number } | null {
  const f = input.forecast;
  if (!f) return null;
  let best: { horizonMinutes: number; netR: number } | null = null;
  for (const h of [1, 2, 3, 5, 10, 15, 20, 30, 60, 120] as const) {
    const fh = f.horizons[h];
    if (!fh) continue;
    const netR = fh.expectedNetReturnR;
    if (best === null || netR > best.netR) best = { horizonMinutes: h, netR };
  }
  return best;
}

/**
 * Initial selection at STRATEGY_SELECTED (position just opened or handed to
 * ATI). `transitionFrom` null = first selection.
 */
export function selectStrategy(
  input: AtiStrategySelectionInput,
  transitionFrom: AtiStrategyFamily | null = null,
): AtiStrategySelection {
  const reasons: string[] = [];
  const constraint = familyConstraintForUserMode(input.userStrategyMode);

  // 1) Direction agreement (surfaced, never acted on — §5).
  const dir = input.facts.direction === 'BUY' ? 'BULLISH' : 'BEARISH';
  const dominant = input.forecast?.dominantDirection ?? 'NEUTRAL';
  const directionAgreement: 'ALIGNED' | 'AGAINST' | 'NEUTRAL' =
    dominant === 'NEUTRAL' ? 'NEUTRAL' : dominant === dir ? 'ALIGNED' : 'AGAINST';

  // 2) Forecast horizon mapping: the horizon with the best expected net
  //    return (after costs) indicates which family the market supports.
  const best = bestHorizon(input);
  let family: AtiStrategyFamily = 'ATH'; // protection-first default (C15 band)
  let expectedHorizonMinutes = 15;
  if (best && best.netR > 0) {
    expectedHorizonMinutes = best.horizonMinutes;
    if (best.horizonMinutes <= 5) family = 'MPH';
    else if (best.horizonMinutes <= 30) family = 'ATH';
    else family = 'PST';
    reasons.push(
      `${ATI_REASON_CODES.ISS_FORECAST_HORIZON}: best net horizon ${best.horizonMinutes}min (${best.netR.toFixed(2)}R)`,
    );
  } else if (best) {
    // No positive-expectation horizon: the conservative default is ATH
    // (the qualified C15 base lives there — protection-first).
    family = 'ATH';
    expectedHorizonMinutes = 15;
    reasons.push(
      `${ATI_REASON_CODES.ISS_COST_GATE}: no horizon clears costs (best ${best.netR.toFixed(2)}R @ ${best.horizonMinutes}min) — defaulting to the protection-first ATH band`,
    );
  } else {
    reasons.push(
      `${ATI_REASON_CODES.NO_FORECAST_FALLBACK}: no forecast available — protection-first ATH band`,
    );
  }

  // 3) Regime adjustment: STRESSED favors faster families (volatility
  //    expansion makes micro-structure noisy but mean-reverting); TRENDING
  //    favors trend/swing families.
  if (input.regime === 'STRESSED' && family === 'PST') {
    family = 'ATH';
    reasons.push(
      `${ATI_REASON_CODES.ISS_REGIME}: STRESSED regime — swing horizon compressed to ATH band`,
    );
  } else if (input.regime === 'TRENDING' && family === 'MPH') {
    family = 'ATH';
    reasons.push(
      `${ATI_REASON_CODES.ISS_REGIME}: TRENDING regime — micro-profit band widened to ATH`,
    );
  }

  // 4) Cost gate: when round-trip costs are extreme relative to the short
  //    horizons' expected moves, MPH's edge is structurally gone — ATH.
  if (family === 'MPH' && input.exitCostR * input.slippageMultiplier > 0.3) {
    family = 'ATH';
    reasons.push(
      `${ATI_REASON_CODES.ISS_COST_GATE}: exit cost ${(input.exitCostR * input.slippageMultiplier).toFixed(2)}R too high for the micro-profit band`,
    );
  }

  // 5) User preference constraint (§9): respect the allowed set.
  if (!constraint.allowed.includes(family)) {
    family = constraint.allowed.includes('ATH') ? 'ATH' : constraint.allowed[0];
    reasons.push(
      `${ATI_REASON_CODES.ISS_USER_MODE}: user mode ${input.userStrategyMode} constrains to [${constraint.allowed.join(',')}]`,
    );
  }
  if (constraint.preferred && family !== constraint.preferred) {
    // Preferred family honored unless the forecast evidence is materially
    // against it (no arbitrary overrides either way — evidence-gated).
    if (!best || best.netR <= 0.02) {
      family = constraint.preferred;
      reasons.push(
        `${ATI_REASON_CODES.ISS_USER_MODE}: preferred ${constraint.preferred} applied (no decisive forecast edge)`,
      );
    }
  }

  // 6) Rolling performance (shrunk): a family with strong, sufficient
  //    evidence on this instrument wins ties/defaults.
  const perfScores: Array<{ family: AtiStrategyFamily; score: number }> = [];
  for (const fam of ['MPH', 'ATH', 'PST'] as AtiStrategyFamily[]) {
    const s = shrunkPerformance(input.familyPerformance[fam]);
    if (s !== null) perfScores.push({ family: fam, score: s });
  }
  if (perfScores.length > 0) {
    perfScores.sort((a, b) => b.score - a.score);
    const top = perfScores[0];
    const currentScore = shrunkPerformance(input.familyPerformance[family]);
    if (
      top.family !== family &&
      top.score > 0.1 &&
      (currentScore === null || top.score > currentScore + 0.1)
    ) {
      if (constraint.allowed.includes(top.family)) {
        reasons.push(
          `${ATI_REASON_CODES.ISS_PERFORMANCE}: ${top.family} rolling edge ${top.score.toFixed(3)}R (shrunk) over ${family}`,
        );
        family = top.family;
      }
    }
  }

  // 7) Transition semantics: an open MPH position whose forecasts turn
  //    strongly favourable at 10-30 min horizons transitions to ATH
  //    (continuation evidence); transitions DOWN (harvest) are produced by
  //    the family policies themselves, not the selector.
  if (transitionFrom && transitionFrom !== family) {
    const cont10 = input.forecast?.horizons?.[10]?.continuationProbability ?? null;
    if (transitionFrom === 'MPH' && family !== 'MPH' && cont10 !== null && cont10 >= 0.55) {
      reasons.push(
        `${ATI_REASON_CODES.ISS_TRANSITION_CONTINUATION}: MPH→${family} on continuation ${cont10.toFixed(2)} @10min`,
      );
    }
  }

  const explanation =
    `${family} selected (${expectedHorizonMinutes}min indicative horizon): ` +
    `${reasons.length ? reasons.join('; ') : 'default protection-first selection'}; ` +
    `forecast direction ${directionAgreement} with the ${input.facts.direction} entry.`;

  return {
    family,
    expectedHorizonMinutes,
    directionAgreement,
    isTransition: transitionFrom !== null && transitionFrom !== family,
    transitionFrom: transitionFrom ?? undefined,
    reasons,
    explanation,
  };
}

/** §5 guardrail consultation: exposure/margin limits are surfaced, never
 *  overridden by ATI (the risk plane owns them). */
export function guardrailStatus(input: AtiStrategySelectionInput): {
  blocked: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!input.availableMarginUsable) reasons.push('MARGIN_UNAVAILABLE');
  if (!input.currentExposureWithinLimits) reasons.push('EXPOSURE_LIMIT');
  return { blocked: reasons.length > 0, reasons };
}
