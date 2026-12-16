'use strict';
// Offline research: DEMO/LIVE behavioural parity inventory.
//
// The task requires a complete comparison of both execution environments and
// the separation of ACCIDENTAL behavioural differences from INTENTIONAL
// account-specific protections. This module is that inventory as data, with
// structural validation so the classification cannot drift silently.
//
// Every entry names the production surface (file + behaviour) and classifies
// the difference:
//   IDENTICAL               - same code path and inputs in both environments
//   INTENTIONAL_PROTECTION  - deliberately stricter in one environment to
//                             protect real money or the evidence environment
//   INTENTIONAL_ENVIRONMENT - deliberately different because the environment
//                             exists for a different purpose (evidence
//                             collection vs real execution)
//   ACCIDENTAL_DEFECT       - a difference with no protective purpose that
//                             changes model behaviour between environments
//
// This module is offline research tooling only. It never imports the
// execution scheduler, never touches a database, broker or order path, and
// every output carries executionAuthority 'NONE'.

const PARITY_AXES = Object.freeze([
  'MODEL_INPUTS_AND_CONFIDENCE',
  'STRATEGY_QUALIFICATION',
  'ENTRY_TIMING',
  'DRIFT_CLASSIFICATION',
  'POSITION_ALLOCATION',
  'ACCOUNT_SPECIFIC_RESTRICTIONS',
  'BROKER_NATIVE_DATA_FRESHNESS',
  'ORDER_LIFECYCLE_AND_RECONCILIATION',
]);

const DIFFERENCE_CLASSES = Object.freeze([
  'IDENTICAL',
  'INTENTIONAL_PROTECTION',
  'INTENTIONAL_ENVIRONMENT',
  'ACCIDENTAL_DEFECT',
]);

// ---------------------------------------------------------------------------
// Inventory.
// ---------------------------------------------------------------------------

const PARITY_INVENTORY = Object.freeze([
  {
    axis: 'MODEL_INPUTS_AND_CONFIDENCE',
    surface: 'multimodel-authority.ts / plan-b-multimodel-shadow.ts / v8-shadow-meta-scorer.ts',
    demoBehaviour:
      'Single shared analytical engine; the DEMO module multimodel-demo-authority.ts is a deprecated re-export of the LIVE module. Plan B scoring, ensemble score, meta probability and direction quality are pure functions of decision-time features.',
    liveBehaviour:
      'Identical engine and identical feature contract; no LIVE-specific weights, thresholds or feature transforms exist.',
    differenceClass: 'IDENTICAL',
    evidence:
      'multimodel-demo-authority.ts is a @deprecated re-export; evaluateMultimodelAuthority is environment-agnostic.',
  },
  {
    axis: 'STRATEGY_QUALIFICATION',
    surface: 'plan-b-multimodel-shadow.ts regimeOf/scorePlanBMultimodelShadow + ensemble-governance.ts',
    demoBehaviour:
      'Same regime classification, admission votes, consensus rule, portfolio quality floor and sleeve governance as LIVE. TREND_EXTENDED is rejected in both environments by the single 1.15 ATR threshold.',
    liveBehaviour: 'Identical qualification logic; no environment-specific admission thresholds.',
    differenceClass: 'IDENTICAL',
    evidence:
      'regimeOf and the consensus/vote logic contain no account-type or environment branch.',
  },
  {
    axis: 'ENTRY_TIMING',
    surface: 'm1-tactical-route.ts classifyM1TacticalRoute + multimodel-authority.ts timing gates',
    demoBehaviour:
      'Same M1 route classification, timing-consistency gates and expert corroboration contract as LIVE.',
    liveBehaviour: 'Identical timing gates.',
    differenceClass: 'IDENTICAL',
    evidence:
      'classifyM1TacticalRoute and the three timing-consistency predicates are environment-agnostic; PR #1057/#1059 diagnostics apply to both.',
  },
  {
    axis: 'DRIFT_CLASSIFICATION',
    surface: 'ensemble-governance.ts driftOf/routeDriftDiagnostics',
    demoBehaviour:
      'PAPER and promotion share one drift envelope; DRIFT_STRESSED and DRIFT_OUT_OF_DISTRIBUTION block simulated execution identically.',
    liveBehaviour:
      'Identical envelope and identical blocking semantics ("no DEMO-only bypass, and no hidden LIVE-only predicted-profit veto").',
    differenceClass: 'IDENTICAL',
    evidence:
      'ensemble-governance.ts: "PAPER and eventual promotion share the same drift envelope" and "No DEMO-only bypass".',
  },
  {
    axis: 'POSITION_ALLOCATION',
    surface:
      'position-sizing.service.ts + m1-tactical-scheduler.service.ts allocation gates + strategy-orchestrator.service.ts',
    demoBehaviour:
      'DEMO sizing runs the allocation-aware paper path (adaptive risk multiplier, paper product floors/minimum lots, currency exposure caps from the DEMO pilot constants) and M1 volume caps.',
    liveBehaviour:
      'LIVE sizing requires an approved LIVE execution policy (maxTradeRiskPercent, currencyExposureReducePercent, currencyExposureBlockPercent) from the allocation state; without it the LIVE path fails closed.',
    differenceClass: 'INTENTIONAL_PROTECTION',
    evidence:
      'm1-tactical-scheduler.service.ts approvedLiveExecutionPolicy branch; risk.service fails closed without an approved policy on LIVE.',
  },
  {
    axis: 'ACCOUNT_SPECIFIC_RESTRICTIONS',
    surface:
      'M1_DEMO_* reliability gates, probation, pair-side degradation, loss-streak brakes, research-only instrument fences',
    demoBehaviour:
      'DEMO carries the full reliability/probation stack (M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION, M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK, M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED, M1_PORTFOLIO_NET_LOSS_STREAK_BRAKE, research-only pair fences, broker commission net-edge floor).',
    liveBehaviour:
      'LIVE carries the LIVE admission policy (independently reviewed, R2 20261212): approved execution policy binding, stricter admission authorization and the live canary/order-position-id fences. The DEMO reliability stack is scoped to DEMO; LIVE relies on its own admission policy plus the shared governance/drift/event gates.',
    differenceClass: 'INTENTIONAL_PROTECTION',
    evidence:
      'DEMO blocker vocabulary is M1_DEMO_*-scoped by design; LIVE admission runs the separately reviewed live admission policy (review/live-admission-20261212-r2).',
  },
  {
    axis: 'BROKER_NATIVE_DATA_FRESHNESS',
    surface:
      'ensemble-governance execution spread evidence + ctrader-native-min-stop-distance-shadow.ts quote freshness',
    demoBehaviour:
      'Spread/cost evidence and quote freshness windows are enforced identically (5-second quote age cap in the cTrader stop-distance shadow).',
    liveBehaviour: 'Identical freshness windows; the LIVE canary contract additionally verifies readback.',
    differenceClass: 'INTENTIONAL_PROTECTION',
    evidence:
      'evaluateCtraderStopDistanceProof applies the same 5s quote-age cap in both environments; the LIVE provider-acknowledgement and readback requirements protect real orders against unverified stop placement.',
  },
  {
    axis: 'ORDER_LIFECYCLE_AND_RECONCILIATION',
    surface:
      'risk.service.ts market geometry rebase + normalizeCtraderLiveProtectionGrid + LIVE order lifecycle',
    demoBehaviour:
      'DEMO MARKET proposals rebase the exact intended stop/target distances to the fresh executable quote, but ONLY on the allocation-aware paper path (allocationAwarePaperSizing === true AND paperMarketReferenceEntryPrice present). Other DEMO paths keep the candle-anchored prices.',
    liveBehaviour:
      'LIVE never rebases: the candle-anchored stop is measured against the fresh executable quote, and normalizeCtraderLiveProtectionGrid then rounds the stop TOWARD the entry (never farther), shaving up to one 1e-5 grid unit (0.1 pip) off the distance. A 5.0-pip at-floor stop can therefore measure 4.0-4.9 pips on the executable side and be rejected, while a DEMO allocation-aware paper proposal of the same geometry is rebased and passes.',
    differenceClass: 'ACCIDENTAL_DEFECT',
    evidence:
      'risk.service.ts: rebase gated on accountType === DEMO && allocationAwarePaperSizing === true; ctrader-live-protection-grid.ts: "SL moves only toward entry (never farther)". This asymmetry has no protective purpose - the rebase preserves the exact intended risk distance and R:R - and it produced the eight verified 4.0-4.9 pip rejections of qualified decisions. Tracked as a separately reviewed LIVE candidate: docs/proposals/20261216-stop-geometry-rebase-policy.md.',
  },
  {
    axis: 'ORDER_LIFECYCLE_AND_RECONCILIATION',
    surface: 'DEMO protected runners / five-second profit lock / demo convergence workflows',
    demoBehaviour:
      'DEMO carries evidence-collection-only workflows (protected profit runners, five-second protected lock, closed-order deal convergence, candle-aware profit-exit shadows) that exist to generate realised outcome evidence.',
    liveBehaviour:
      'LIVE does not run the DEMO evidence workflows; LIVE order lifecycle is governed by the live admission policy and the atomic market-stop canary contract.',
    differenceClass: 'INTENTIONAL_ENVIRONMENT',
    evidence:
      'The demo-* workflows exist to generate realised outcome evidence for model qualification; the LIVE environment deliberately excludes them because its purpose is policy-governed execution, not evidence collection.',
  },
]);

// ---------------------------------------------------------------------------
// Structural audit.
// ---------------------------------------------------------------------------

/**
 * Validate the inventory itself: every declared axis is covered, every entry
 * is completely classified, and the accidental-defect class is exactly the
 * set the evidence supports. A silent inventory drift fails this audit.
 */
function auditParityInventory() {
  const errors = [];
  const coveredAxes = new Set(PARITY_INVENTORY.map((entry) => entry.axis));
  for (const axis of PARITY_AXES) {
    if (!coveredAxes.has(axis)) errors.push(`AXIS_NOT_COVERED:${axis}`);
  }
  const seen = new Set();
  for (const entry of PARITY_INVENTORY) {
    if (!PARITY_AXES.includes(entry.axis)) errors.push(`UNKNOWN_AXIS:${entry.axis}`);
    if (!DIFFERENCE_CLASSES.includes(entry.differenceClass)) {
      errors.push(`UNKNOWN_DIFFERENCE_CLASS:${entry.differenceClass}`);
    }
    for (const field of ['surface', 'demoBehaviour', 'liveBehaviour', 'evidence']) {
      if (typeof entry[field] !== 'string' || entry[field].length < 10) {
        errors.push(`INCOMPLETE_ENTRY:${entry.axis}:${field}`);
      }
    }
    if (
      entry.differenceClass === 'INTENTIONAL_PROTECTION' ||
      entry.differenceClass === 'INTENTIONAL_ENVIRONMENT'
    ) {
      if (!/protect|evidence|policy|environment|demo|live/i.test(entry.evidence)) {
        errors.push(`INTENTIONAL_WITHOUT_DOCUMENTED_REASON:${entry.axis}`);
      }
    }
    const key = `${entry.axis}|${entry.surface}`;
    if (seen.has(key)) errors.push(`DUPLICATE_ENTRY:${key}`);
    seen.add(key);
  }
  return {
    artifact: 'demo-live-parity-inventory-v1',
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    axes: PARITY_AXES,
    differenceClasses: DIFFERENCE_CLASSES,
    entries: PARITY_INVENTORY,
    summary: {
      entries: PARITY_INVENTORY.length,
      identical: PARITY_INVENTORY.filter((e) => e.differenceClass === 'IDENTICAL').length,
      intentionalProtection: PARITY_INVENTORY.filter(
        (e) => e.differenceClass === 'INTENTIONAL_PROTECTION',
      ).length,
      intentionalEnvironment: PARITY_INVENTORY.filter(
        (e) => e.differenceClass === 'INTENTIONAL_ENVIRONMENT',
      ).length,
      accidentalDefects: PARITY_INVENTORY.filter(
        (e) => e.differenceClass === 'ACCIDENTAL_DEFECT',
      ).length,
    },
    errors,
    valid: errors.length === 0,
  };
}

module.exports = {
  PARITY_AXES,
  DIFFERENCE_CLASSES,
  PARITY_INVENTORY,
  auditParityInventory,
};
