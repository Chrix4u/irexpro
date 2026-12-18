'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DISAGREEMENT_CLASSES,
  RECONCILIATION_POLICIES,
  TIMING_CLASSIFICATION_BLOCKERS,
  classifyDisagreement,
  applyReconciliationPolicy,
  simulatePolicyStudy,
} = require('./research-v1-reconciliation-policy.cjs');

const POLICIES = Object.values(RECONCILIATION_POLICIES);

// The observed 15 December 2026 10:53 UTC EURUSD SELL case (PR #1059 fixture):
// Plan-B CONFIRMED_REVERSAL, M1 EARLY_TRANSITION, expert BUY/ABSTAIN with
// unanimous long votes, plus the independent pair-side reliability veto.
const CASE_1053 = {
  direction: 'SELL',
  planRoute: 'CONFIRMED_REVERSAL',
  m1Route: 'M1_EARLY_TRANSITION',
  planAdmitted: true,
  governanceEligible: true,
  portfolioSnapshotAvailable: true,
  originalAuthority: 'NONE',
  finalBlockers: [
    'M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED',
    'MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED',
  ],
  authorityBlockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
  evaluatedAt: '2026-12-15T10:53:00Z',
  expert: {
    direction: 'BUY',
    state: 'ABSTAIN',
    allBrokerNative: true,
    decisionTime: '2026-12-15T10:50:00Z',
    freshnessSeconds: 180,
    longVotes: 3,
    shortVotes: 0,
    ensembleConfidence: 0.7279065907,
  },
};

function baseRow(overrides) {
  return {
    direction: 'BUY',
    planRoute: 'TREND_CONTINUATION',
    m1Route: 'M1_TREND_CONTINUATION',
    planAdmitted: true,
    governanceEligible: true,
    portfolioSnapshotAvailable: true,
    originalAuthority: 'NONE',
    finalBlockers: [],
    authorityBlockers: [],
    evaluatedAt: '2026-12-15T11:00:00Z',
    instrument: 'EURUSD',
    expert: {
      direction: 'BUY',
      state: 'CONFIRM',
      allBrokerNative: true,
      decisionTime: '2026-12-15T10:58:00Z',
      freshnessSeconds: 120,
      longVotes: 3,
      shortVotes: 0,
      ensembleConfidence: 0.8,
    },
    ...overrides,
  };
}

test('all 24 direction-and-route combinations classify identically for BUY and SELL', () => {
  const routes = ['TREND_CONTINUATION', 'EARLY_TRANSITION', 'CONFIRMED_REVERSAL'];
  let checked = 0;
  for (const direction of ['BUY', 'SELL']) {
    for (const planRoute of routes) {
      for (const m1Route of [...routes.map((r) => `M1_${r}`), 'ABSTAIN']) {
        const row = baseRow({
          direction,
          planRoute,
          m1Route,
          finalBlockers:
            m1Route === `M1_${planRoute}` ? [] : ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
          authorityBlockers:
            m1Route === `M1_${planRoute}` ? [] : ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
        });
        const normalized = require('./research-v1-route-reconciliation.cjs').reconcile(row);
        const cls = classifyDisagreement(normalized);
        const expectedRouteRelation =
          m1Route === 'ABSTAIN'
            ? 'M1_ABSTAIN'
            : m1Route === `M1_${planRoute}`
              ? 'SAME_CANDIDATE_SAME_ROUTE'
              : 'SAME_CANDIDATE_DIFFERENT_ROUTE';
        assert.equal(
          normalized.routeRelation,
          expectedRouteRelation,
          `${direction} ${planRoute} ${m1Route}`,
        );
        assert.equal(normalized.proposedDirection, direction);
        const expectedClass =
          m1Route === 'ABSTAIN'
            ? DISAGREEMENT_CLASSES.ABSTENTION
            : m1Route === `M1_${planRoute}`
              ? DISAGREEMENT_CLASSES.AGREEMENT
              : DISAGREEMENT_CLASSES.STRATEGY_CLASSIFICATION_DISAGREEMENT;
        assert.equal(cls.primaryClass, expectedClass, `${direction} ${planRoute} ${m1Route}`);
        // Policy invariants for every combination, both directions:
        for (const policy of POLICIES) {
          const d = applyReconciliationPolicy(normalized, policy);
          assert.equal(d.executionAuthority, 'NONE');
          assert.equal(d.modifiesExecution, false);
          assert.equal(d.promotionEligible, false);
          assert.equal(d.qualificationEvidence, false);
          assert.equal(d.originalAuthority, 'NONE');
          const expectedAction =
            m1Route === 'ABSTAIN'
              ? policy === RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED
                ? 'BLOCK'
                : policy === RECONCILIATION_POLICIES.M1_OBSERVATIONAL_EVIDENCE
                  ? 'EXECUTE'
                  : 'DELAY'
              : m1Route === `M1_${planRoute}`
                ? 'EXECUTE'
                : policy === RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED
                  ? 'BLOCK'
                  : policy === RECONCILIATION_POLICIES.M1_OBSERVATIONAL_EVIDENCE
                    ? 'EXECUTE'
                    : 'DELAY';
          assert.equal(d.action, expectedAction, `${policy} ${direction} ${planRoute} ${m1Route}`);
        }
        checked += 1;
      }
    }
  }
  assert.equal(checked, 24);
});

test('five evidence categories are distinguished, not conflated', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');

  // 1. Strategy classification disagreement: same side, different eligible labels.
  const disagreement = classifyDisagreement(
    reconcile(baseRow({ planRoute: 'TREND_CONTINUATION', m1Route: 'M1_EARLY_TRANSITION' })),
  );
  assert.equal(
    disagreement.primaryClass,
    DISAGREEMENT_CLASSES.STRATEGY_CLASSIFICATION_DISAGREEMENT,
  );

  // 2. Genuine directional opposition: admitted expert opposite side (CONFLICT).
  const opposition = classifyDisagreement(
    reconcile(
      baseRow({
        expert: {
          direction: 'SELL',
          state: 'CONFLICT',
          allBrokerNative: true,
          decisionTime: '2026-12-15T10:58:00Z',
          freshnessSeconds: 120,
          longVotes: 0,
          shortVotes: 3,
          ensembleConfidence: 0.8,
        },
      }),
    ),
  );
  assert.equal(opposition.primaryClass, DISAGREEMENT_CLASSES.DIRECTIONAL_OPPOSITION);

  // 3. Abstention: M1 abstained, expert evidence intact.
  const abstention = classifyDisagreement(reconcile(baseRow({ m1Route: 'ABSTAIN' })));
  assert.equal(abstention.primaryClass, DISAGREEMENT_CLASSES.ABSTENTION);

  // 4. Stale expert evidence: time-mismatched observation.
  const stale = classifyDisagreement(
    reconcile(
      baseRow({
        expert: {
          direction: 'BUY',
          state: 'STALE',
          allBrokerNative: true,
          decisionTime: '2026-12-15T10:40:00Z',
          freshnessSeconds: 1200,
          longVotes: 3,
          shortVotes: 0,
          ensembleConfidence: 0.8,
        },
      }),
    ),
  );
  assert.equal(stale.primaryClass, DISAGREEMENT_CLASSES.STALE_EXPERT_EVIDENCE);

  // 5. Independent reliability failure (the 10:53 shape). It also carries a
  // route-classification disagreement and an expert abstention; both remain
  // visible as secondary classes instead of being collapsed away.
  const reliability = classifyDisagreement(reconcile(CASE_1053));
  assert.equal(reliability.primaryClass, DISAGREEMENT_CLASSES.RELIABILITY_FAILURE);
  assert.ok(reliability.secondaryClasses.includes(DISAGREEMENT_CLASSES.ABSTENTION));
  assert.ok(
    reliability.secondaryClasses.includes(
      DISAGREEMENT_CLASSES.STRATEGY_CLASSIFICATION_DISAGREEMENT,
    ),
  );
});

test('reliability failures bind under every alternative policy (10:53 case)', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');
  const normalized = reconcile(CASE_1053);
  for (const policy of POLICIES) {
    const d = applyReconciliationPolicy(normalized, policy);
    assert.equal(d.action, 'BLOCK', policy);
    assert.deepEqual(d.blockedBy, ['M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED']);
    assert.equal(d.executionAuthority, 'NONE');
    assert.ok(d.blockersPreserved.includes('M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED'));
    assert.ok(d.blockersPreserved.includes('MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'));
  }
});

test('genuine opposition, stale and missing evidence bind under every policy', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');
  const rows = [
    baseRow({
      expert: {
        direction: 'SELL',
        state: 'CONFLICT',
        allBrokerNative: true,
        decisionTime: '2026-12-15T10:58:00Z',
        freshnessSeconds: 120,
        longVotes: 0,
        shortVotes: 3,
        ensembleConfidence: 0.8,
      },
    }),
    baseRow({
      expert: {
        direction: 'BUY',
        state: 'STALE',
        allBrokerNative: true,
        decisionTime: '2026-12-15T10:40:00Z',
        freshnessSeconds: 1200,
        longVotes: 3,
        shortVotes: 0,
        ensembleConfidence: 0.8,
      },
    }),
    baseRow({ expert: null }),
    baseRow({ portfolioSnapshotAvailable: false }),
  ];
  for (const row of rows) {
    for (const policy of POLICIES) {
      const d = applyReconciliationPolicy(reconcile(row), policy);
      assert.equal(d.action, 'BLOCK', `${policy} ${JSON.stringify(row.expert)}`);
      assert.equal(d.blockedBy.length > 0, true);
      assert.equal(d.forgiven.length, 0);
    }
  }
});

test('route-only disagreement: current blocks, observational forgives exactly the timing labels, delay waits', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');
  const row = baseRow({
    planRoute: 'CONFIRMED_REVERSAL',
    m1Route: 'M1_EARLY_TRANSITION',
    finalBlockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
    authorityBlockers: ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'],
  });
  const current = applyReconciliationPolicy(
    reconcile(row),
    RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED,
  );
  assert.equal(current.action, 'BLOCK');
  assert.deepEqual(current.forgiven, []);

  const observational = applyReconciliationPolicy(
    reconcile(row),
    RECONCILIATION_POLICIES.M1_OBSERVATIONAL_EVIDENCE,
  );
  assert.equal(observational.action, 'EXECUTE');
  assert.deepEqual(observational.forgiven, ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED']);
  assert.equal(observational.executionAuthority, 'NONE');

  const delayed = applyReconciliationPolicy(
    reconcile(row),
    RECONCILIATION_POLICIES.DELAY_M1_CONFIRMATION,
  );
  assert.equal(delayed.action, 'DELAY');
  assert.deepEqual(delayed.blockersPreserved, ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED']);
});

test('governance and admission blockers are never route-reconciled', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');
  const row = baseRow({
    planAdmitted: false,
    finalBlockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED', 'DRIFT_OUT_OF_DISTRIBUTION'],
    authorityBlockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED', 'DRIFT_OUT_OF_DISTRIBUTION'],
  });
  for (const policy of POLICIES) {
    const d = applyReconciliationPolicy(reconcile(row), policy);
    assert.equal(d.action, 'BLOCK');
    assert.ok(d.blockedBy.includes('MULTIMODEL_PLAN_B_NOT_ADMITTED'));
    assert.ok(d.blockedBy.includes('DRIFT_OUT_OF_DISTRIBUTION'));
  }
});

test('unknown policy is rejected', () => {
  const { reconcile } = require('./research-v1-route-reconciliation.cjs');
  assert.throws(() => applyReconciliationPolicy(reconcile(baseRow({})), 'M1_IGNORED'));
});

function outcomeSeries() {
  // 10 in-sample records: 7 profitable, 3 unprofitable. 10 holdout records:
  // 3 profitable, 7 unprofitable. Costs make two profits turn negative.
  const outcomes = [
    ...Array.from({ length: 10 }, (_, i) =>
      i < 7
        ? { grossR: 1.0, costR: 0.1, status: 'WIN' }
        : { grossR: -1.0, costR: 0.1, status: 'LOSS' },
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      i < 3
        ? { grossR: 1.0, costR: 0.1, status: 'WIN' }
        : { grossR: -1.0, costR: 0.1, status: 'LOSS' },
    ),
  ];
  return outcomes.map((outcome, i) => {
    const minuteOfHour = i * 2; // 00..38, all valid timestamps
    const evaluatedAt = `2026-12-15T11:${String(minuteOfHour).padStart(2, '0')}:00Z`;
    const disagreement = i === 3; // one route-disagreement winner and one loser
    const loserDisagreement = i === 13;
    return baseRow({
      instrument: i % 2 === 0 ? 'EURUSD' : 'USDJPY',
      planRoute: disagreement || loserDisagreement ? 'CONFIRMED_REVERSAL' : 'TREND_CONTINUATION',
      m1Route: disagreement || loserDisagreement ? 'M1_EARLY_TRANSITION' : 'M1_TREND_CONTINUATION',
      finalBlockers:
        disagreement || loserDisagreement ? ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'] : [],
      authorityBlockers:
        disagreement || loserDisagreement ? ['MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED'] : [],
      evaluatedAt,
      expert: {
        direction: 'BUY',
        state: 'CONFIRM',
        allBrokerNative: true,
        decisionTime: new Date(Date.parse(evaluatedAt) - 120_000).toISOString(),
        freshnessSeconds: 120,
        longVotes: 3,
        shortVotes: 0,
        ensembleConfidence: 0.8,
      },
      outcome,
    });
  });
}

test('study aggregates causal outcomes with costs, holdout split and protection accounting', () => {
  const study = simulatePolicyStudy(outcomeSeries(), { holdoutFraction: 0.5 });
  assert.equal(study.records, 20);
  assert.equal(study.holdoutStartIndex, 10);
  assert.equal(study.guaranteesProfit, false);
  assert.equal(study.readinessScoreIsNotProbabilityOfProfit, true);
  for (const policy of POLICIES) {
    const arm = study.arms[policy];
    assert.equal(arm.segments.IN_SAMPLE.records, 10);
    assert.equal(arm.segments.HOLDOUT.records, 10);
    assert.equal(arm.executionAuthority, 'NONE');
    for (const segment of Object.values(arm.segments)) {
      // Every admitted candidate kept its protections; counts must add up.
      assert.equal(segment.admitted + segment.blocked + segment.delayed, segment.records);
    }
  }
  const current = study.arms[RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED];
  const observational = study.arms[RECONCILIATION_POLICIES.M1_OBSERVATIONAL_EVIDENCE];
  // The route-disagreement winner is admitted only by the observational arm.
  assert.equal(observational.segments.IN_SAMPLE.admitted, current.segments.IN_SAMPLE.admitted + 1);
  // The route-disagreement loser is likewise admitted only by the
  // observational arm and shows up in its false admissions.
  assert.equal(
    observational.segments.HOLDOUT.falseAdmissions,
    current.segments.HOLDOUT.falseAdmissions + 1,
  );
  assert.ok(observational.segments.IN_SAMPLE.missedOpportunities === 0);
  // Profitability math: observational in-sample admits 10 candidates —
  // 7 cost-adjusted wins (+0.9R each) and 3 losses (-1.1R each);
  // PF = (7 * 0.9) / (3 * 1.1) rounded to 2 decimals.
  const pf = observational.segments.IN_SAMPLE.profitFactor;
  assert.equal(pf, Math.round(((7 * 0.9) / (3 * 1.1)) * 100) / 100);
  // Missing market-data evidence is reported, never imputed. The null row
  // carries no timestamp, sorts last by the deterministic causal order and
  // therefore lands in the holdout segment.
  const withMalformed = simulatePolicyStudy([...outcomeSeries(), null], { holdoutFraction: 0.5 });
  assert.equal(withMalformed.records, 21);
  assert.equal(
    withMalformed.arms[RECONCILIATION_POLICIES.CURRENT_M1_TIMING_REQUIRED].segments.HOLDOUT
      .missingMarketDataEvidence,
    1,
  );
});

test('study input bounds are enforced', () => {
  const rows = outcomeSeries();
  assert.throws(() => simulatePolicyStudy(Array(50001).fill(rows[0])));
  assert.throws(() => simulatePolicyStudy(rows, { holdoutFraction: 0 }));
  assert.throws(() => simulatePolicyStudy(rows, { holdoutFraction: 1 }));
});
