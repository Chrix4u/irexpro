'use strict';
// Offline research: rejection-cause consolidation.
//
// Verified production behaviour under review: when a primary model check
// fails (for example Plan B classifying a candidate as REGIME_TREND_EXTENDED
// and refusing admission), the same single decision surfaces as SEVERAL
// dependent rejection codes at different layers:
//
//   plan-b-multimodel-shadow.ts  reasons:        ['REGIME_TREND_EXTENDED', ...]
//   ensemble-governance.ts       paper blockers: ['ENSEMBLE_NOT_PAPER_ADMITTED',
//                                                 'ENSEMBLE_NOT_PROMOTABLE_ADMISSION']
//   multimodel-authority.ts      blockers:       ['MULTIMODEL_PLAN_B_NOT_ADMITTED',
//                                                 'MULTIMODEL_GOVERNANCE_BLOCKED',
//                                                 'ENSEMBLE_NOT_PAPER_ADMITTED',
//                                                 'ENSEMBLE_NOT_PROMOTABLE_ADMISSION']
//
// The readiness meter and model diagnostics (m1-demo-entry-diagnostics.ts)
// then display up to three "leading blockers" and three "leading Plan B
// reasons" as SEPARATE lists, so one underlying regime rejection presents as
// four independent problems.
//
// This module classifies rejection codes into primary causes versus
// consequential wrappers, and produces a display contract that names the
// primary cause and marks the wrappers as dependent. It is offline research
// tooling: nothing here can submit, approve or block an order, and every
// output carries executionAuthority 'NONE'.

// ---------------------------------------------------------------------------
// Vocabulary.
// ---------------------------------------------------------------------------

// Primary Plan B admission causes: per-candidate checks whose failure is the
// actual reason a candidate is not admitted. Mirrors the reason vocabulary of
// scorePlanBMultimodelShadow (plan-b-multimodel-shadow.ts).
const PLANB_PRIMARY_REASON_FAMILIES = Object.freeze({
  REGIME_TREND_EXTENDED: { family: 'REGIME_CLASSIFICATION', label: 'Trend classified as extended beyond the permitted regime' },
  REGIME_TREND_WEAK: { family: 'REGIME_CLASSIFICATION', label: 'Trend classified as too weak for this route' },
  REGIME_VOLATILE: { family: 'REGIME_CLASSIFICATION', label: 'Volatility regime unsuitable' },
  REGIME_ROLLOVER_RISK: { family: 'REGIME_CLASSIFICATION', label: 'Rollover regime unsuitable' },
  CONFIDENCE_FLOOR: { family: 'CONFIDENCE', label: 'Candidate confidence below floor' },
  DIRECTION_QUALITY: { family: 'DIRECTION_QUALITY', label: 'Direction quality below threshold' },
  TRADE_QUALITY: { family: 'TRADE_QUALITY', label: 'Trade-quality score below threshold' },
  EXIT_FEASIBILITY: { family: 'EXIT_FEASIBILITY', label: 'Exit feasibility check failed' },
  SESSION_QUALITY: { family: 'SESSION_QUALITY', label: 'Session quality below requirement' },
  META_EXPECTED_VALUE: { family: 'ECONOMICS', label: 'Meta-model expected value too low' },
  EXPECTED_R: { family: 'ECONOMICS', label: 'Expected reward-to-risk too low' },
  PORTFOLIO_CONCENTRATION: { family: 'PORTFOLIO', label: 'Portfolio concentration above limit' },
});

// Consequential wrappers: codes that fire BECAUSE a primary cause already
// failed. Each entry names the primary family that explains it. A wrapper
// with no matching primary cause in the same decision is reported as an
// independent cause instead of being silently absorbed (fail-open is
// forbidden: the consolidation may only GROUP, never DROP).
const CONSEQUENTIAL_WRAPPERS = Object.freeze({
  ENSEMBLE_NOT_PAPER_ADMITTED: { causedByFamily: ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY', 'TRADE_QUALITY', 'EXIT_FEASIBILITY', 'SESSION_QUALITY', 'ECONOMICS', 'PORTFOLIO'] },
  ENSEMBLE_NOT_PROMOTABLE_ADMISSION: { causedByFamily: ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY', 'TRADE_QUALITY', 'EXIT_FEASIBILITY', 'SESSION_QUALITY', 'ECONOMICS', 'PORTFOLIO'] },
  MULTIMODEL_PLAN_B_NOT_ADMITTED: { causedByFamily: ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY', 'TRADE_QUALITY', 'EXIT_FEASIBILITY', 'SESSION_QUALITY', 'ECONOMICS', 'PORTFOLIO'] },
  MULTIMODEL_GOVERNANCE_BLOCKED: { causedByFamily: ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY', 'TRADE_QUALITY', 'EXIT_FEASIBILITY', 'SESSION_QUALITY', 'ECONOMICS', 'PORTFOLIO', 'GOVERNANCE'] },
  // Fallback probation only has something to veto when the primary path
  // failed; when Plan B itself failed admission the probation code is a
  // downstream echo (mirrors the retrospective exclusion already applied in
  // m1-tactical-evidence.service.ts).
  M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION: { causedByFamily: ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY', 'TRADE_QUALITY', 'EXIT_FEASIBILITY', 'SESSION_QUALITY', 'ECONOMICS', 'PORTFOLIO'] },
});

// Independent cause families: these blockers are never wrappers. Reliability
// failures, drift, event risk, economics-of-execution and account-level
// protections stand on their own evidence.
const INDEPENDENT_BLOCKER_FAMILIES = Object.freeze({
  DRIFT_STRESSED: { family: 'DRIFT', label: 'Market conditions drifted from validated range' },
  DRIFT_OUT_OF_DISTRIBUTION: { family: 'DRIFT', label: 'Market outside validated model conditions' },
  DRIFT_FEATURE_INVALID: { family: 'DRIFT', label: 'Drift feature input invalid' },
  EXECUTION_SPREAD_UNAVAILABLE: { family: 'EXECUTION_EVIDENCE', label: 'Execution spread evidence unavailable' },
  PAPER_NET_EXPECTED_R: { family: 'ECONOMICS', label: 'Modeled expectancy below required floor' },
  SLEEVE_BLOCKED: { family: 'GOVERNANCE', label: 'Strategy sleeve blocked by realized evidence' },
  SLEEVE_COLLECTING: { family: 'GOVERNANCE', label: 'Strategy sleeve still collecting evidence' },
  SLEEVE_PROBATION: { family: 'GOVERNANCE', label: 'Strategy sleeve on probation' },
  EVENT_RISK_HIGH_IMPACT_BLOCK: { family: 'EVENT_RISK', label: 'High-impact news risk' },
  M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK: { family: 'RELIABILITY', label: 'Recent consecutive losing trades' },
  M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED: { family: 'RELIABILITY', label: 'Recent early-transition results too weak' },
  M1_MULTIMODEL_LOSS_STREAK_BRAKE: { family: 'RELIABILITY', label: 'Model loss-streak protection' },
  M1_PORTFOLIO_NET_LOSS_STREAK_BRAKE: { family: 'RELIABILITY', label: 'Account-wide recent net losses' },
  M1_FAST_STOP_REGIME_BRAKE: { family: 'RELIABILITY', label: 'Fast stop-loss pattern protection' },
  M1_DEMO_BROKER_COMMISSION_NET_EDGE_BELOW_FLOOR: { family: 'ECONOMICS', label: 'Broker costs exceed expected edge' },
  M1_DEMO_INSTRUMENT_RESEARCH_ONLY: { family: 'ACCOUNT_PROTECTION', label: 'Pair is research-only' },
});

// Timing holds are consequential ONLY when the same decision's primary
// classification failure already explains the label mismatch; a timing hold
// with an admitted Plan B candidate is an independent classification
// disagreement (see the reconciliation taxonomy in
// research-v1-reconciliation-policy.cjs).
const TIMING_HOLD_BLOCKERS = Object.freeze([
  'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
  'MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED',
  'MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED',
]);

const RESEARCH_ONLY = Object.freeze({
  researchOnly: true,
  executionAuthority: 'NONE',
  modifiesExecution: false,
});

function toArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  return [];
}

function uniquePreservingOrder(values) {
  return [...new Set(values)];
}

// ---------------------------------------------------------------------------
// Consolidation.
// ---------------------------------------------------------------------------

/**
 * Consolidate one decision's rejection surface.
 *
 * Inputs are the persisted per-decision evidence: the authority blockers
 * (governance->multimodelAuthority->blockers), the Plan B reasons
 * (governance->multimodelEnsemble->reasons) and the strategy/timing routes.
 * The output names each primary cause and groups the consequential wrapper
 * codes under the cause that explains them. Nothing is dropped: a wrapper
 * with no matching primary cause is reported as independent.
 */
function consolidateRejection(input) {
  if (!input || typeof input !== 'object') {
    return { valid: false, error: 'INPUT_NOT_OBJECT', ...RESEARCH_ONLY };
  }
  const blockers = uniquePreservingOrder(toArray(input.blockers));
  const planBReasons = uniquePreservingOrder(toArray(input.planBReasons));

  // 1. Collect primary causes from Plan B reasons.
  const primaryCauses = [];
  for (const reason of planBReasons) {
    const family = PLANB_PRIMARY_REASON_FAMILIES[reason];
    if (family && !primaryCauses.some((c) => c.code === reason)) {
      primaryCauses.push({ code: reason, ...family, source: 'PLAN_B_REASON' });
    }
  }

  // 2. Independent blockers are always their own primary cause.
  for (const blocker of blockers) {
    const independent = INDEPENDENT_BLOCKER_FAMILIES[blocker];
    if (independent && !primaryCauses.some((c) => c.code === blocker)) {
      primaryCauses.push({ code: blocker, ...independent, source: 'BLOCKER' });
    }
  }

  // 3. Classify every remaining blocker.
  const consequential = [];
  const independentBlockers = [];
  const unclassified = [];
  const primaryFamilies = new Set(primaryCauses.map((cause) => cause.family));
  for (const blocker of blockers) {
    if (INDEPENDENT_BLOCKER_FAMILIES[blocker]) continue; // already primary
    const wrapper = CONSEQUENTIAL_WRAPPERS[blocker];
    if (wrapper && wrapper.causedByFamily.some((family) => primaryFamilies.has(family))) {
      const cause =
        primaryCauses.find((candidate) => wrapper.causedByFamily.includes(candidate.family)) ??
        null;
      consequential.push({
        code: blocker,
        causedBy: cause ? cause.code : null,
        relation: 'DEPENDENT_WRAPPER',
      });
      continue;
    }
    if (TIMING_HOLD_BLOCKERS.includes(blocker)) {
      // A timing hold is consequential only when a primary classification
      // failure on the SAME decision already explains it.
      const classificationCause = primaryCauses.find((cause) =>
        ['REGIME_CLASSIFICATION', 'CONFIDENCE', 'DIRECTION_QUALITY'].includes(cause.family),
      );
      if (classificationCause) {
        consequential.push({
          code: blocker,
          causedBy: classificationCause.code,
          relation: 'TIMING_HOLD_FROM_CLASSIFICATION',
        });
        continue;
      }
      independentBlockers.push({
        code: blocker,
        family: 'TIMING_CLASSIFICATION',
        label: 'M1 timing label disagrees with the admitted strategy route',
        source: 'BLOCKER',
      });
      continue;
    }
    if (PLANB_PRIMARY_REASON_FAMILIES[blocker]) {
      // A Plan B reason surfacing directly in the blocker list.
      if (!primaryCauses.some((c) => c.code === blocker)) {
        primaryCauses.push({
          code: blocker,
          ...PLANB_PRIMARY_REASON_FAMILIES[blocker],
          source: 'BLOCKER',
        });
      }
      continue;
    }
    unclassified.push(blocker);
  }

  // 4. Timing holds explained by a classification cause on the same decision
  // are dependent; independent timing disagreements are elevated to primary.
  for (const held of independentBlockers) {
    if (!primaryCauses.some((cause) => cause.code === held.code)) {
      primaryCauses.push(held);
    }
  }

  return {
    valid: true,
    artifact: 'rejection-consolidation-v1',
    ...RESEARCH_ONLY,
    primaryCauses: primaryCauses.map((cause) => ({
      code: cause.code,
      family: cause.family,
      label: cause.label,
      source: cause.source,
    })),
    consequentialWrappers: consequential,
    independentBlockers: independentBlockers.map((b) => b.code),
    unclassifiedBlockers: unclassified,
    consolidatedCount: primaryCauses.length,
    rawCodeCount: blockers.length + planBReasons.length,
  };
}

/**
 * Readiness-meter display contract: one line per primary cause, with the
 * dependent wrapper codes folded into the same explanation instead of
 * presented as separate problems. Unknown codes are preserved verbatim.
 */
function toReadinessDisplay(consolidated) {
  if (!consolidated || consolidated.valid !== true) {
    return { valid: false, lines: [], ...RESEARCH_ONLY };
  }
  const lines = consolidated.primaryCauses.map((cause) => {
    const dependents = consolidated.consequentialWrappers
      .filter((wrapper) => wrapper.causedBy === cause.code)
      .map((wrapper) => wrapper.code);
    return {
      primaryCause: cause.code,
      label: cause.label,
      dependentCodes: dependents,
      display:
        dependents.length > 0
          ? `${cause.label} (also reported as: ${dependents.join(', ')})`
          : cause.label,
    };
  });
  for (const code of consolidated.unclassifiedBlockers) {
    lines.push({
      primaryCause: code,
      label: code,
      dependentCodes: [],
      display: code,
    });
  }
  return { valid: true, lines, ...RESEARCH_ONLY };
}

module.exports = {
  PLANB_PRIMARY_REASON_FAMILIES,
  CONSEQUENTIAL_WRAPPERS,
  INDEPENDENT_BLOCKER_FAMILIES,
  TIMING_HOLD_BLOCKERS,
  consolidateRejection,
  toReadinessDisplay,
};
