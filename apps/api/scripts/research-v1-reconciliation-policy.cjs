'use strict';
// V1 strategy reconciliation: disagreement taxonomy and alternative-policy
// evaluation over records normalized by research-v1-route-reconciliation.cjs.
//
// This module is offline research tooling. It is never imported by the
// execution scheduler, never touches a database, broker or order path, and
// every evaluation it performs carries executionAuthority 'NONE'. A simulated
// EXECUTE under an alternative policy is a study observation, never an
// authorization.

const { reconcile } = require('./research-v1-route-reconciliation.cjs');

// Primary disagreement classes, in precedence order. Secondary flags retain
// every other detected category so a single primary label never hides
// co-occurring evidence problems.
const DISAGREEMENT_CLASSES = Object.freeze({
  MISSING_EVIDENCE: 'MISSING_EVIDENCE',
  RELIABILITY_FAILURE: 'RELIABILITY_FAILURE',
  STALE_EXPERT_EVIDENCE: 'STALE_EXPERT_EVIDENCE',
  DIRECTIONAL_OPPOSITION: 'DIRECTIONAL_OPPOSITION',
  ABSTENTION: 'ABSTENTION',
  STRATEGY_CLASSIFICATION_DISAGREEMENT: 'STRATEGY_CLASSIFICATION_DISAGREEMENT',
  AGREEMENT: 'AGREEMENT',
});

// Reliability veto family (loss streaks, pair-side degradation, scout
// evidence insufficiency). Mirrors the production blocker vocabulary; these
// are independent reliability failures, never route-classification noise.
const RELIABILITY_BLOCKER_RE =
  /M1_(DEMO|LIVE)_RELIABILITY_|M1_MULTIMODEL_LOSS_STREAK_BRAKE|M1_(DEMO|LIVE)_EARLY_TRANSITION_PAIR_SIDE_DEGRADED|M1_(LIVE_)?SCOUT_EVIDENCE_INSUFFICIENT/;

// Governance/admission/economics blockers that bind in every policy. Route
// classification is the only axis an alternative policy may forgive.
const GOVERNANCE_BLOCKER_RE =
  /^(ENSEMBLE_|EXECUTION_SPREAD_UNAVAILABLE|DRIFT_|SLEEVE_|EVENT_RISK_|MULTIMODEL_PLAN_B_NOT_ADMITTED|MULTIMODEL_GOVERNANCE_BLOCKED)/;

// Pure route/timing-classification blockers: the only blockers an
// alternative reconciliation policy may relax, and only under the policy's
// own predeclared rules.
const TIMING_CLASSIFICATION_BLOCKERS = new Set([
  'MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED',
  'MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED',
  'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
]);

const STALE_PROVENANCE = new Set([
  'MISSING_TIME',
  'FUTURE_TIMESTAMP',
  'MISSING_RECORDED_AGE',
  'AGE_MISMATCH',
]);

const RESEARCH_ONLY = Object.freeze({
  researchOnly: true,
  executionAuthority: 'NONE',
  modifiesExecution: false,
  promotionEligible: false,
  qualificationEvidence: false,
});

function classifyDisagreement(reconciled) {
  const r = reconciled && typeof reconciled === 'object' ? reconciled : {};
  const flags = [];
  const unreliableRecord = r.recordValid !== true;
  const expert = r.expert && typeof r.expert === 'object' ? r.expert : {};
  const state = expert.state;
  const sideRelation = expert.sideRelation;
  const provenance = expert.provenance;
  const votes = expert.votes && typeof expert.votes === 'object' ? expert.votes : null;
  const otherBlockers = Array.isArray(r.otherBlockers) ? r.otherBlockers : null;
  const timingBlockers = Array.isArray(r.timingBlockers) ? r.timingBlockers : null;

  const reliabilityBlockers = otherBlockers
    ? otherBlockers.filter((b) => RELIABILITY_BLOCKER_RE.test(b))
    : [];
  const governanceBlockers = otherBlockers
    ? otherBlockers.filter((b) => GOVERNANCE_BLOCKER_RE.test(b))
    : [];
  const hasReliabilityFailure = reliabilityBlockers.length > 0;
  const missingEvidence =
    unreliableRecord ||
    state === 'UNAVAILABLE' ||
    provenance === 'MISSING_SIDE' ||
    provenance === 'UNVERIFIED_NATIVE' ||
    votes === null;
  const staleEvidence =
    state === 'STALE' || (provenance != null && STALE_PROVENANCE.has(provenance));
  // Genuine opposition: the expert ensemble admitted its own opposite-side
  // signal (CONFLICT). An ABSTAIN opposite lean is recorded, not opposed.
  const directionalOpposition = state === 'CONFLICT' && sideRelation === 'OPPOSITE_SIDE';
  const abstention = r.routeRelation === 'M1_ABSTAIN' || state === 'ABSTAIN';
  const classificationDisagreement = r.routeRelation === 'SAME_CANDIDATE_DIFFERENT_ROUTE';

  if (missingEvidence) flags.push(DISAGREEMENT_CLASSES.MISSING_EVIDENCE);
  if (hasReliabilityFailure) flags.push(DISAGREEMENT_CLASSES.RELIABILITY_FAILURE);
  if (staleEvidence) flags.push(DISAGREEMENT_CLASSES.STALE_EXPERT_EVIDENCE);
  if (directionalOpposition) flags.push(DISAGREEMENT_CLASSES.DIRECTIONAL_OPPOSITION);
  if (abstention) flags.push(DISAGREEMENT_CLASSES.ABSTENTION);
  if (classificationDisagreement)
    flags.push(DISAGREEMENT_CLASSES.STRATEGY_CLASSIFICATION_DISAGREEMENT);
  if (r.routeRelation === 'SAME_CANDIDATE_SAME_ROUTE') {
    flags.push(DISAGREEMENT_CLASSES.AGREEMENT);
  }
  if (flags.length === 0) flags.push(DISAGREEMENT_CLASSES.MISSING_EVIDENCE);

  const primary = missingEvidence
    ? DISAGREEMENT_CLASSES.MISSING_EVIDENCE
    : hasReliabilityFailure
      ? DISAGREEMENT_CLASSES.RELIABILITY_FAILURE
      : staleEvidence
        ? DISAGREEMENT_CLASSES.STALE_EXPERT_EVIDENCE
        : directionalOpposition
          ? DISAGREEMENT_CLASSES.DIRECTIONAL_OPPOSITION
          : abstention
            ? DISAGREEMENT_CLASSES.ABSTENTION
            : classificationDisagreement
              ? DISAGREEMENT_CLASSES.STRATEGY_CLASSIFICATION_DISAGREEMENT
              : DISAGREEMENT_CLASSES.AGREEMENT;

  return {
    ...RESEARCH_ONLY,
    primaryClass: primary,
    secondaryClasses: flags.filter((f) => f !== primary),
    reliabilityBlockers,
    governanceBlockers,
    hasTimingClassificationBlocker:
      timingBlockers != null && timingBlockers.some((b) => TIMING_CLASSIFICATION_BLOCKERS.has(b)),
  };
}

const RECONCILIATION_POLICIES = Object.freeze({
  CURRENT_M1_TIMING_REQUIRED: 'CURRENT_M1_TIMING_REQUIRED',
  M1_OBSERVATIONAL_EVIDENCE: 'M1_OBSERVATIONAL_EVIDENCE',
  DELAY_M1_CONFIRMATION: 'DELAY_M1_CONFIRMATION',
});

/**
 * Apply one reconciliation policy to one normalized record. Actions:
 * - EXECUTE: all binding protections passed and the policy admits the
 *   candidate. Simulated observation only — executionAuthority stays NONE.
 * - BLOCK: at least one binding protection failed under this policy.
 * - DELAY: arm-3 semantics; the candidate waits for an M1 confirmation.
 *
 * Binding in EVERY policy (never forgivable by route reconciliation):
 * invalid/missing/stale evidence, independent reliability failures,
 * governance/admission/economics blockers, genuine directional opposition
 * (CONFLICT overlay), and missing portfolio snapshot. Only the pure
 * route/timing-classification blockers are policy-dependent.
 */
function applyReconciliationPolicy(reconciled, policy) {
  if (!Object.values(RECONCILIATION_POLICIES).includes(policy)) {
    throw new Error('unknown reconciliation policy');
  }
  const r = reconciled && typeof reconciled === 'object' ? reconciled : {};
  const c = classifyDisagreement(r);
  const timingBlockers = Array.isArray(r.timingBlockers) ? r.timingBlockers : [];
  const timingOnlyBlockers = timingBlockers.filter((b) => TIMING_CLASSIFICATION_BLOCKERS.has(b));

  const binding = [];
  if (r.recordValid !== true) binding.push('INVALID_RESEARCH_RECORD');
  if (c.reliabilityBlockers.length > 0) binding.push(...c.reliabilityBlockers);
  if (c.governanceBlockers.length > 0) binding.push(...c.governanceBlockers);
  if (c.primaryClass === DISAGREEMENT_CLASSES.MISSING_EVIDENCE && r.recordValid === true) {
    binding.push('EXPERT_EVIDENCE_UNUSABLE');
  }
  if (c.primaryClass === DISAGREEMENT_CLASSES.STALE_EXPERT_EVIDENCE) {
    binding.push('EXPERT_EVIDENCE_STALE');
  }
  if (c.primaryClass === DISAGREEMENT_CLASSES.DIRECTIONAL_OPPOSITION) {
    binding.push('TRAINED_EXPERT_OPPOSED');
  }
  if (r.planAdmitted === false) binding.push('PLAN_B_NOT_ADMITTED');
  if (r.governanceEligible === false) binding.push('GOVERNANCE_INELIGIBLE');
  if (r.portfolioSnapshotAvailable === false) binding.push('PORTFOLIO_SNAPSHOT_UNAVAILABLE');

  if (binding.length > 0) {
    return {
      ...RESEARCH_ONLY,
      policy,
      action: 'BLOCK',
      primaryClass: c.primaryClass,
      secondaryClasses: c.secondaryClasses,
      blockedBy: [...new Set(binding)],
      forgiven: [],
      blockersPreserved: Array.isArray(r.originalBlockers) ? r.originalBlockers : [],
      originalAuthority: r.originalAuthority ?? null,
      originalWasExecutable:
        Array.isArray(r.originalBlockers) &&
        r.originalBlockers.length === 0 &&
        r.originalAuthority === 'BROKER_NATIVE',
    };
  }

  if (timingOnlyBlockers.length === 0) {
    return {
      ...RESEARCH_ONLY,
      policy,
      action: 'EXECUTE',
      primaryClass: c.primaryClass,
      secondaryClasses: c.secondaryClasses,
      blockedBy: [],
      forgiven: [],
      blockersPreserved: [],
      originalAuthority: r.originalAuthority ?? null,
      originalWasExecutable: r.originalAuthority === 'BROKER_NATIVE',
    };
  }

  if (policy === RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED) {
    return {
      ...RESEARCH_ONLY,
      policy,
      action: 'BLOCK',
      primaryClass: c.primaryClass,
      secondaryClasses: c.secondaryClasses,
      blockedBy: timingOnlyBlockers,
      forgiven: [],
      blockersPreserved: timingOnlyBlockers,
      originalAuthority: r.originalAuthority ?? null,
      originalWasExecutable: false,
    };
  }

  if (policy === RECONCILIATION_POLICIES.M1_OBSERVATIONAL_EVIDENCE) {
    // The M1 route label becomes observational evidence: the timing
    // classification difference is forgiven, every binding protection above
    // already passed. The expert evidence and reliability vetoes remain.
    return {
      ...RESEARCH_ONLY,
      policy,
      action: 'EXECUTE',
      primaryClass: c.primaryClass,
      secondaryClasses: c.secondaryClasses,
      blockedBy: [],
      forgiven: timingOnlyBlockers,
      blockersPreserved: [],
      originalAuthority: r.originalAuthority ?? null,
      originalWasExecutable: false,
    };
  }

  // DELAY_M1_CONFIRMATION: wait for a later M1-confirmed decision instead of
  // entering against an unresolved route classification.
  return {
    ...RESEARCH_ONLY,
    policy,
    action: 'DELAY',
    primaryClass: c.primaryClass,
    secondaryClasses: c.secondaryClasses,
    blockedBy: [],
    forgiven: [],
    blockersPreserved: timingOnlyBlockers,
    originalAuthority: r.originalAuthority ?? null,
    originalWasExecutable: false,
  };
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/**
 * Outcome-aware study aggregation over chronologically ordered records.
 * Each record may carry `outcome: { grossR, costR, status }` where grossR is
 * the causal before-cost result in R and costR the realized/assumed
 * execution cost in R (spread + slippage + commission). net = gross - cost.
 * Rows without outcomes count as unresolved (reported, never imputed).
 */
function simulatePolicyStudy(rows, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxRows = Number.isSafeInteger(opts.maxRows) ? opts.maxRows : 50000;
  if (!Array.isArray(rows) || rows.length > maxRows) {
    throw new Error('bounded evidence array required');
  }
  const holdoutFraction = Number.isFinite(opts.holdoutFraction) ? opts.holdoutFraction : 0.3;
  if (!(holdoutFraction > 0 && holdoutFraction < 1)) {
    throw new Error('holdoutFraction must be in (0,1)');
  }
  const ordered = rows
    .map((row, index) => {
      // Deterministic causal order: valid evaluation timestamps first in
      // time order; missing/invalid timestamps sort last preserving input
      // order (a malformed timestamp must never scramble causality).
      const time = Date.parse(row && typeof row.evaluatedAt === 'string' ? row.evaluatedAt : '');
      const sortTime = Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
      return { row, index, sortTime };
    })
    .sort((a, b) => (a.sortTime !== b.sortTime ? a.sortTime - b.sortTime : a.index - b.index));
  const holdoutStart = Math.floor(ordered.length * (1 - holdoutFraction));

  const segmentOf = (position) => (position >= holdoutStart ? 'HOLDOUT' : 'IN_SAMPLE');

  function armSummary(policy) {
    const segments = {};
    for (const segment of ['IN_SAMPLE', 'HOLDOUT']) {
      segments[segment] = {
        segment,
        records: 0,
        admitted: 0,
        blocked: 0,
        delayed: 0,
        unresolvedOutcomes: 0,
        missingMarketDataEvidence: 0,
        wins: 0,
        losses: 0,
        netR: 0,
        grossWinR: 0,
        grossLossR: 0,
        missedOpportunities: 0,
        missedOpportunityR: 0,
        falseAdmissions: 0,
        falseAdmissionR: 0,
        cumulativeR: [],
        byRoute: {},
        byInstrument: {},
        byClass: {},
      };
    }
    const decisions = [];
    for (const { row, index } of ordered) {
      const segment = segments[segmentOf(index)];
      const normalized = reconcile(row);
      segment.records += 1;
      const cls = classifyDisagreement(normalized);
      segment.byClass[cls.primaryClass] = (segment.byClass[cls.primaryClass] || 0) + 1;
      const decision = applyReconciliationPolicy(normalized, policy);
      decisions.push({
        evaluatedAt: row && typeof row.evaluatedAt === 'string' ? row.evaluatedAt : null,
        segment: segmentOf(index),
        instrument: normalized.recordValid === true ? (row.instrument ?? null) : null,
        planRoute: normalized.planRoute,
        m1Route: normalized.m1Route,
        direction: normalized.proposedDirection,
        primaryClass: cls.primaryClass,
        action: decision.action,
      });
      if (normalized.recordValid !== true) {
        segment.missingMarketDataEvidence += 1;
        segment.blocked += 1;
        continue;
      }
      const routeKey = `${normalized.planRoute ?? 'UNKNOWN'}/${normalized.m1Route ?? 'UNKNOWN'}`;
      const instrumentKey =
        typeof row.instrument === 'string' && row.instrument
          ? row.instrument.toUpperCase()
          : 'UNKNOWN';
      const bucket = (map) => {
        map[routeKey] = map[routeKey] || { records: 0, admitted: 0, blocked: 0, delayed: 0 };
        map[instrumentKey] = map[instrumentKey] || {
          records: 0,
          admitted: 0,
          blocked: 0,
          delayed: 0,
        };
        return { route: map[routeKey], instrument: map[instrumentKey] };
      };
      const strata = bucket(segment.byRoute);
      for (const s of [strata.route, strata.instrument]) s.records += 1;

      const outcome = row && row.outcome && typeof row.outcome === 'object' ? row.outcome : null;
      const grossR = outcome && Number.isFinite(outcome.grossR) ? outcome.grossR : null;
      const costR = outcome && Number.isFinite(outcome.costR) ? outcome.costR : null;
      const netR = grossR != null && costR != null ? grossR - costR : null;

      if (decision.action === 'EXECUTE') {
        segment.admitted += 1;
        strata.route.admitted += 1;
        strata.instrument.admitted += 1;
        if (netR == null) {
          segment.unresolvedOutcomes += 1;
        } else {
          segment.netR += netR;
          segment.cumulativeR.push(segment.netR);
          if (netR > 0) {
            segment.wins += 1;
            segment.grossWinR += netR;
          } else if (netR < 0) {
            segment.losses += 1;
            segment.grossLossR += Math.abs(netR);
          }
          if (netR < 0) {
            // Every cost-adjusted losing admission is a false admission for
            // this arm; the study reports them, it never hides them.
            segment.falseAdmissions += 1;
            segment.falseAdmissionR += netR;
          }
        }
      } else if (decision.action === 'BLOCK') {
        segment.blocked += 1;
        strata.route.blocked += 1;
        strata.instrument.blocked += 1;
        if (
          netR != null &&
          netR > 0 &&
          decision.blockedBy.every((b) => TIMING_CLASSIFICATION_BLOCKERS.has(b))
        ) {
          segment.missedOpportunities += 1;
          segment.missedOpportunityR += netR;
        }
      } else {
        segment.delayed += 1;
        strata.route.delayed += 1;
        strata.instrument.delayed += 1;
        if (netR == null) segment.unresolvedOutcomes += 1;
      }
    }
    for (const segment of Object.values(segments)) {
      const decided = segment.wins + segment.losses;
      segment.winRate = decided > 0 ? round2(segment.wins / decided) : null;
      segment.netExpectancyR = round2(segment.netR);
      segment.profitFactor =
        segment.grossLossR > 0 ? round2(segment.grossWinR / segment.grossLossR) : null;
      let peak = 0;
      let maxDrawdownR = 0;
      let running = 0;
      for (const value of segment.cumulativeR) {
        running = value;
        peak = Math.max(peak, running);
        maxDrawdownR = Math.max(maxDrawdownR, peak - running);
      }
      segment.maxDrawdownR = round2(maxDrawdownR);
      delete segment.cumulativeR;
      segment.netExpectancyRPerAdmission =
        segment.admitted > 0 ? round2(segment.netR / segment.admitted) : null;
    }
    return {
      ...RESEARCH_ONLY,
      policy,
      segments,
      decisions,
    };
  }

  const arms = {};
  for (const policy of Object.values(RECONCILIATION_POLICIES)) {
    arms[policy] = armSummary(policy);
  }
  return {
    ...RESEARCH_ONLY,
    records: rows.length,
    holdoutStartIndex: holdoutStart,
    holdoutFraction,
    guaranteesProfit: false,
    readinessScoreIsNotProbabilityOfProfit: true,
    arms,
  };
}

module.exports = {
  DISAGREEMENT_CLASSES,
  RECONCILIATION_POLICIES,
  TIMING_CLASSIFICATION_BLOCKERS,
  RELIABILITY_BLOCKER_RE,
  GOVERNANCE_BLOCKER_RE,
  classifyDisagreement,
  applyReconciliationPolicy,
  simulatePolicyStudy,
};
