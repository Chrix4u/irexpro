/**
 * Rejection-cause consolidation for the readiness meter and model
 * diagnostics.
 *
 * When a primary model check fails (for example Plan B classifying a
 * candidate as REGIME_TREND_EXTENDED and refusing admission), the SAME
 * decision surfaces as several dependent rejection codes at different
 * layers (ENSEMBLE_NOT_PAPER_ADMITTED, ENSEMBLE_NOT_PROMOTABLE_ADMISSION,
 * MULTIMODEL_PLAN_B_NOT_ADMITTED, MULTIMODEL_GOVERNANCE_BLOCKED). Presented
 * as separate lists, one underlying regime rejection looks like four
 * independent problems.
 *
 * This module distinguishes primary rejection causes from consequential
 * wrapper codes so the diagnostics can display one meaningful explanation
 * per cause. It is a pure presentation-layer utility: it changes no
 * admission decision, no blocker emission and no execution authority, and it
 * can never remove a code from the underlying evidence.
 */

/** Plan B admission causes: per-candidate checks whose failure is the actual
 * reason a candidate is not admitted (plan-b-multimodel-shadow.ts reasons). */
export const PLANB_PRIMARY_REASON_FAMILIES: Readonly<Record<string, string>> = Object.freeze({
  REGIME_TREND_EXTENDED: 'REGIME_CLASSIFICATION',
  REGIME_TREND_WEAK: 'REGIME_CLASSIFICATION',
  REGIME_VOLATILE: 'REGIME_CLASSIFICATION',
  REGIME_ROLLOVER_RISK: 'REGIME_CLASSIFICATION',
  CONFIDENCE_FLOOR: 'CONFIDENCE',
  DIRECTION_QUALITY: 'DIRECTION_QUALITY',
  TRADE_QUALITY: 'TRADE_QUALITY',
  EXIT_FEASIBILITY: 'EXIT_FEASIBILITY',
  SESSION_QUALITY: 'SESSION_QUALITY',
  META_EXPECTED_VALUE: 'ECONOMICS',
  EXPECTED_R: 'ECONOMICS',
  PORTFOLIO_CONCENTRATION: 'PORTFOLIO',
});

/** Codes that fire BECAUSE a primary Plan B cause already failed. */
export const CONSEQUENTIAL_WRAPPER_FAMILIES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    ENSEMBLE_NOT_PAPER_ADMITTED: [
      'REGIME_CLASSIFICATION',
      'CONFIDENCE',
      'DIRECTION_QUALITY',
      'TRADE_QUALITY',
      'EXIT_FEASIBILITY',
      'SESSION_QUALITY',
      'ECONOMICS',
      'PORTFOLIO',
    ],
    ENSEMBLE_NOT_PROMOTABLE_ADMISSION: [
      'REGIME_CLASSIFICATION',
      'CONFIDENCE',
      'DIRECTION_QUALITY',
      'TRADE_QUALITY',
      'EXIT_FEASIBILITY',
      'SESSION_QUALITY',
      'ECONOMICS',
      'PORTFOLIO',
    ],
    MULTIMODEL_PLAN_B_NOT_ADMITTED: [
      'REGIME_CLASSIFICATION',
      'CONFIDENCE',
      'DIRECTION_QUALITY',
      'TRADE_QUALITY',
      'EXIT_FEASIBILITY',
      'SESSION_QUALITY',
      'ECONOMICS',
      'PORTFOLIO',
    ],
    MULTIMODEL_GOVERNANCE_BLOCKED: [
      'REGIME_CLASSIFICATION',
      'CONFIDENCE',
      'DIRECTION_QUALITY',
      'TRADE_QUALITY',
      'EXIT_FEASIBILITY',
      'SESSION_QUALITY',
      'ECONOMICS',
      'PORTFOLIO',
      'GOVERNANCE',
    ],
    // The probation veto only has something to hold when the primary path
    // failed; when Plan B itself failed admission the probation code is a
    // downstream echo of the same cause.
    M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION: [
      'REGIME_CLASSIFICATION',
      'CONFIDENCE',
      'DIRECTION_QUALITY',
      'TRADE_QUALITY',
      'EXIT_FEASIBILITY',
      'SESSION_QUALITY',
      'ECONOMICS',
      'PORTFOLIO',
    ],
  });

/**
 * Reliability, drift, event-risk, economics-of-execution and account-level
 * protection codes are always independent causes, never wrappers.
 */
export const INDEPENDENT_BLOCKER_CODES: ReadonlySet<string> = new Set([
  'DRIFT_STRESSED',
  'DRIFT_OUT_OF_DISTRIBUTION',
  'DRIFT_FEATURE_INVALID',
  'EXECUTION_SPREAD_UNAVAILABLE',
  'PAPER_NET_EXPECTED_R',
  'SLEEVE_BLOCKED',
  'SLEEVE_COLLECTING',
  'SLEEVE_PROBATION',
  'EVENT_RISK_HIGH_IMPACT_BLOCK',
  'M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK',
  'M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED',
  'M1_MULTIMODEL_LOSS_STREAK_BRAKE',
  'M1_PORTFOLIO_NET_LOSS_STREAK_BRAKE',
  'M1_FAST_STOP_REGIME_BRAKE',
  'M1_DEMO_BROKER_COMMISSION_NET_EDGE_BELOW_FLOOR',
  'M1_DEMO_INSTRUMENT_RESEARCH_ONLY',
]);

/** Timing holds become consequential only when a classification failure on
 * the same decision already explains the label mismatch. */
export const TIMING_HOLD_CODES: ReadonlySet<string> = new Set([
  'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
  'MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED',
  'MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED',
]);

export interface ConsolidatedRejectionCause {
  code: string;
  family: string;
  /** Wrapper codes on the same decision that this cause explains. */
  dependentCodes: string[];
  isPrimary: true;
}

export interface ConsolidatedRejectionResult {
  primaryCauses: ConsolidatedRejectionCause[];
  /** Blockers that stood on their own evidence (reliability, drift, events). */
  independentCodes: string[];
  /** Codes not recognized by this module, preserved verbatim. */
  unclassifiedCodes: string[];
}

function toArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Consolidate one decision's rejection surface into primary causes with
 * their dependent wrapper codes. Nothing is dropped: a wrapper with no
 * matching primary cause is reported as unclassified, never absorbed.
 */
export function consolidateRejectionCodes(input: {
  blockers: unknown;
  planBReasons: unknown;
}): ConsolidatedRejectionResult {
  const blockers = unique(toArray(input.blockers));
  const planBReasons = unique(toArray(input.planBReasons));

  const primaryCauses: ConsolidatedRejectionCause[] = [];
  const pushPrimary = (code: string, family: string) => {
    if (!primaryCauses.some((cause) => cause.code === code)) {
      primaryCauses.push({ code, family, dependentCodes: [], isPrimary: true });
    }
  };

  for (const reason of planBReasons) {
    const family = PLANB_PRIMARY_REASON_FAMILIES[reason];
    if (family) pushPrimary(reason, family);
  }
  for (const blocker of blockers) {
    if (INDEPENDENT_BLOCKER_CODES.has(blocker)) pushPrimary(blocker, blocker);
  }

  const consequential: Array<{ code: string; causedBy: string }> = [];
  const independent: string[] = [];
  const unclassified: string[] = [];
  const hasFamily = (families: readonly string[]): string | null => {
    for (const cause of primaryCauses) {
      if (families.includes(cause.family)) return cause.code;
    }
    return null;
  };

  for (const blocker of blockers) {
    if (INDEPENDENT_BLOCKER_CODES.has(blocker)) continue;
    const wrapperFamilies = CONSEQUENTIAL_WRAPPER_FAMILIES[blocker];
    if (wrapperFamilies) {
      const cause = hasFamily(wrapperFamilies);
      if (cause) {
        consequential.push({ code: blocker, causedBy: cause });
        continue;
      }
      unclassified.push(blocker);
      continue;
    }
    if (TIMING_HOLD_CODES.has(blocker)) {
      const classificationCause = hasFamily([
        'REGIME_CLASSIFICATION',
        'CONFIDENCE',
        'DIRECTION_QUALITY',
      ]);
      if (classificationCause) {
        consequential.push({ code: blocker, causedBy: classificationCause });
        continue;
      }
      independent.push(blocker);
      continue;
    }
    const planBFamily = PLANB_PRIMARY_REASON_FAMILIES[blocker];
    if (planBFamily) {
      pushPrimary(blocker, planBFamily);
      continue;
    }
    unclassified.push(blocker);
  }

  for (const cause of primaryCauses) {
    cause.dependentCodes = consequential
      .filter((wrapper) => wrapper.causedBy === cause.code)
      .map((wrapper) => wrapper.code);
  }

  return { primaryCauses, independentCodes: independent, unclassifiedCodes: unclassified };
}
