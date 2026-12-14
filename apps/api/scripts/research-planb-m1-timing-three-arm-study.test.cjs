'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ARTIFACT,
  SCOPE_SQL,
  DECISIONS_SQL,
  CANDLES_SQL,
  OBSERVATION_HORIZON_MS,
  selectStudyEpisodes,
  selectEpisodeLeadersGeneric,
  linkDelayedEntries,
  maxDrawdownR,
  profitFactorOf,
  perEpisodeSharpeOf,
  chronologicalSplit,
  summarizeOutcomes,
  differentialOf,
  runPlanBM1TimingThreeArmStudy,
} = require('./research-planb-m1-timing-three-arm-study.cjs');
const shipped = require('./audit-planb-m1-timing-counterfactual.cjs');

const USER = '2caa0c64-00dd-48fb-babb-06b39cb74068';
const ACTIVE = '26ef9b4e-6e24-4a65-a4f2-8db22e209e9d';
const SNAPSHOT = '2026-12-10T23:00:00Z';

function decision(evaluatedAt, overrides = {}) {
  return {
    barTime: new Date(new Date(evaluatedAt).getTime() - 60_000).toISOString(),
    evaluatedAt,
    instrument: 'EURUSD',
    direction: 'BUY',
    route: 'ABSTAIN',
    m1Route: 'ABSTAIN',
    m1Reason: 'HIGHER_TIMEFRAME_CONFLICT',
    planBAdmitted: 'true',
    planBRegime: 'TREND_HEALTHY',
    planBRoute: 'TREND_CONTINUATION',
    planBRegimeAllowed: 'true',
    authorityBlockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
    finalBlockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
    authorityExecutable: false,
    authorityPath: 'BLOCKED',
    governanceEligible: true,
    portfolioSnapshotAvailable: true,
    executionAuthority: 'NONE',
    stopDistance: '0.0010',
    targetDistance: '0.0020',
    estimatedCostR: '0.05',
    ...overrides,
  };
}

function armA(evaluatedAt, overrides = {}) {
  return decision(evaluatedAt, {
    m1Route: 'M1_TREND_CONTINUATION',
    m1Reason: 'FRESH_M5_CONTINUATION',
    authorityBlockers: [],
    finalBlockers: [],
    authorityExecutable: true,
    authorityPath: 'PRIMARY_PLAN_B',
    executionAuthority: 'BROKER_NATIVE',
    ...overrides,
  });
}

const observable = (netR, at) => ({
  outcome: 'TP',
  netRMultiple: netR,
  observedAt: at ?? SNAPSHOT,
});

function unobservable() {
  return { outcome: 'UNOBSERVABLE', netRMultiple: null };
}

function fakeClient({ rows = [], candles = [], demoScope = true } = {}) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('CURRENT_TIMESTAMP AS "snapshotAt"'))
        return {
          rows: demoScope ? [{ snapshotAt: SNAPSHOT, brokerId: 'pepperstone-ctrader' }] : [],
        };
      if (sql.includes('FROM trading.m1_tactical_decisions')) return { rows };
      if (sql.includes('FROM market_data.provider_quote_candles')) return { rows: candles };
      return { rows: [] };
    },
  };
}

const STUB_EVALUATOR = () => unobservable();

const baseInput = (client, overrides = {}) => ({
  client,
  userId: USER,
  connectionId: ACTIVE,
  since: '2026-12-10T10:00:00Z',
  evaluateOutcome: STUB_EVALUATOR,
  ...overrides,
});

test('study is research-only and can never authorize broker orders', async () => {
  const client = fakeClient({ rows: [armA('2026-12-10T12:00:00Z')] });
  const report = await runPlanBM1TimingThreeArmStudy(baseInput(client));
  assert.equal(report.artifact, ARTIFACT);
  assert.equal(report.executionAuthority, 'NONE');
  assert.equal(report.modifiesExecution, false);
  assert.equal(report.promotionEligible, false);
  assert.equal(report.qualificationEvidence, false);
  assert.equal(report.researchOnly, true);
  const executedSql = client.calls.map((c) => c.sql);
  assert.match(executedSql[0], /REPEATABLE READ READ ONLY/);
  assert.equal(executedSql.at(-1), 'COMMIT');
  assert.doesNotMatch(executedSql.join(' '), /\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|GRANT)\b/i);
  // The runner must only touch the three read-only evidence sources.
  for (const sql of executedSql.filter((s) => s.includes('FROM trading.')))
    assert.ok(sql.includes('m1_tactical_decisions'));
});

test('DEMO-only scope is enforced and LIVE accounts are unreachable', async () => {
  assert.match(SCOPE_SQL, /account_type = 'DEMO'/);
  assert.match(SCOPE_SQL, /deleted_at IS NULL/);
  assert.doesNotMatch(SCOPE_SQL, /account_type = 'LIVE'/);
  assert.doesNotMatch(DECISIONS_SQL, /\bLIVE\b/);
  const client = fakeClient({ demoScope: false });
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client)),
    /CTRADER_DEMO_SCOPE_UNAVAILABLE/,
  );
  assert.equal(
    client.calls.some((c) => c.sql.includes('FROM trading.m1_tactical_decisions')),
    false,
  );
  assert.equal(client.calls.at(-1).sql, 'ROLLBACK');
});

test('malformed scope, window, limit, holdout and linkage inputs fail closed before any query', async () => {
  const client = fakeClient();
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { userId: 'invalid' })),
    /INVALID_AUDIT_SCOPE/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { connectionId: 'not-a-uuid' })),
    /INVALID_AUDIT_SCOPE/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { since: 'not-a-date' })),
    /INVALID_AUDIT_WINDOW/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { evaluateOutcome: undefined })),
    /MISSING_CAUSAL_EVALUATOR/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { maxDecisions: 0 })),
    /INVALID_AUDIT_LIMIT/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { holdoutFraction: 0.9 })),
    /INVALID_HOLDOUT_FRACTION/,
  );
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { linkageMinutes: 5 })),
    /INVALID_LINKAGE_MINUTES/,
  );
  assert.equal(client.calls.length, 0);
});

test('study episode leaders reuse shipped 5-minute episode semantics exactly', () => {
  const rows = [
    decision('2026-12-10T12:31:00Z'),
    decision('2026-12-10T12:33:00Z'),
    decision('2026-12-10T12:40:00Z'),
    armA('2026-12-10T12:41:00Z'),
    decision('2026-12-10T12:43:00Z', { planBAdmitted: 'false' }),
    decision('2026-12-10T12:44:00Z', { direction: 'SELL' }),
  ];
  const mine = selectEpisodeLeadersGeneric(
    rows,
    (row) => row.planBAdmitted === 'true' && row.authorityBlockers.length > 0,
  );
  const shippedLeaders = shipped.selectEpisodeLeaders(rows);
  assert.equal(mine.length, shippedLeaders.length);
  assert.deepEqual(
    mine.map((r) => r.evaluatedAt),
    shippedLeaders.map((r) => r.evaluatedAt),
  );
});

test('arm assignment separates timing-only, other-gates, clean and infra rows', () => {
  const rows = [
    armA('2026-12-10T12:00:00Z'),
    decision('2026-12-10T13:00:00Z'),
    decision('2026-12-10T14:00:00Z', {
      authorityBlockers: [
        'MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED',
        'DRIFT_OUT_OF_DISTRIBUTION',
      ],
    }),
    decision('2026-12-10T15:00:00Z', {
      authorityBlockers: [
        'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
        'MULTIMODEL_PORTFOLIO_SNAPSHOT_UNAVAILABLE',
      ],
    }),
  ];
  const episodes = selectStudyEpisodes(rows);
  assert.equal(episodes.armA.length, 1);
  assert.equal(episodes.armB.length, 1);
  assert.equal(episodes.timingAndOtherGates.length, 1);
  assert.equal(episodes.infrastructureUnavailable, 1);
  assert.equal(episodes.armB[0].m1Reason, 'HIGHER_TIMEFRAME_CONFLICT');
});

test('delayed arm entries are strictly later decision rows of the same episode key', () => {
  const armB = [
    decision('2026-12-10T12:00:00Z'),
    decision('2026-12-10T13:00:00Z', { instrument: 'USDJPY' }),
  ];
  const armALeaders = [
    armA('2026-12-10T12:35:00Z'),
    armA('2026-12-10T14:10:00Z', { instrument: 'USDJPY' }),
    armA('2026-12-10T11:00:00Z'), // earlier than origin: never linkable
  ];
  const links = linkDelayedEntries(armB, armALeaders, 120);
  assert.equal(links[0].delayed.evaluatedAt, '2026-12-10T12:35:00Z');
  assert.equal(links[1].delayed.evaluatedAt, '2026-12-10T14:10:00Z');
  const noneWithinWindow = linkDelayedEntries(armB, [armA('2026-12-10T14:10:00Z')], 120);
  assert.equal(noneWithinWindow[0].delayed, null);
});

test('outcome evaluation is strictly causal: bars begin after the decision minute', async () => {
  const evaluatedAt = '2026-12-10T12:00:00Z';
  const rows = [decision(evaluatedAt)];
  const candles = [];
  const base = new Date(evaluatedAt).getTime();
  for (let i = 0; i < 15; i += 1)
    candles.push({
      instrument: 'EURUSD',
      timestamp: new Date(base + 60_000 + i * 60_000).toISOString(),
      open: 1.1,
      high: 1.1002,
      low: 1.0998,
      close: 1.1001,
    });
  const client = fakeClient({ rows, candles });
  let observedEvaluatedAt = null;
  const report = await runPlanBM1TimingThreeArmStudy(
    baseInput(client, {
      evaluateOutcome: (input) => {
        observedEvaluatedAt = input.evaluatedAt.toISOString();
        return observable(0.5, new Date(base + 16 * 60_000).toISOString());
      },
    }),
  );
  assert.equal(observedEvaluatedAt != null, true);
  assert.equal(new Date(observedEvaluatedAt).getTime(), new Date(evaluatedAt).getTime());
  const armB = report.arms.ARM_B_OBSERVATIONAL;
  assert.equal(armB.observed, 1);
  assert.equal(armB.netR, 0.5);
  assert.ok(
    candles.every((c) => new Date(c.timestamp).getTime() > new Date(evaluatedAt).getTime()),
  );
});

test('missing or incomplete candles are unobservable, never wins or losses', async () => {
  const rows = [decision('2026-12-10T12:00:00Z'), decision('2026-12-10T13:00:00Z')];
  const base = new Date('2026-12-10T13:00:00Z').getTime();
  const shortCandles = Array.from({ length: 14 }, (_, i) => ({
    instrument: 'EURUSD',
    timestamp: new Date(base + 60_000 + i * 60_000).toISOString(),
    open: 1.1,
    high: 1.1,
    low: 1.1,
    close: 1.1,
  }));
  const client = fakeClient({ rows, candles: shortCandles });
  const report = await runPlanBM1TimingThreeArmStudy(
    baseInput(client, { evaluateOutcome: STUB_EVALUATOR }),
  );
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.episodes, 2);
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.observed, 0);
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.unobservable, 2);
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.winRate, null);
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.expectancyR, null);
});

test('quote freshness predicates from the shipped audit are preserved', () => {
  assert.match(CANDLES_SQL, /source = 'ctrader-broker-native'/);
  assert.match(CANDLES_SQL, /positive_quote_sample_count > 0/);
  assert.match(CANDLES_SQL, /last_quote_sample_at >= bucket_time/);
  assert.match(CANDLES_SQL, /timeframe = 'M1'/);
  assert.match(DECISIONS_SQL, /policy_version = \$3/);
  assert.match(DECISIONS_SQL, /user_id = \$1 AND broker_connection_id = \$2/);
});

test('chronological holdout purge keeps observation windows on one side only', () => {
  const from = new Date('2026-12-10T00:00:00Z').getTime();
  const through = new Date('2026-12-11T00:00:00Z').getTime();
  const splitAt = through - 0.25 * (through - from);
  const leaders = [
    { evaluatedAt: new Date(splitAt - 3 * 3600_000).toISOString() }, // development
    { evaluatedAt: new Date(splitAt - 10 * 60_000).toISOString() }, // observation crosses
    { evaluatedAt: new Date(splitAt + 60_000).toISOString() }, // holdout
  ];
  const split = chronologicalSplit(leaders, from, through, 0.25);
  assert.equal(new Date(split.splitAt).getTime(), splitAt);
  assert.equal(split.development.length, 1);
  assert.equal(split.purged.length, 1);
  assert.equal(split.holdout.length, 1);
  const devAt = new Date(split.development[0].evaluatedAt).getTime();
  assert.ok(devAt + OBSERVATION_HORIZON_MS <= splitAt);
});

test('metrics are computed only from observed episodes, chronologically', () => {
  const outcomes = [
    { state: 'OBSERVED', netR: 1.0, observedAt: '2026-12-10T01:00:00Z' },
    { state: 'UNOBSERVABLE', netR: null, observedAt: null },
    { state: 'OBSERVED', netR: -0.5, observedAt: '2026-12-10T02:00:00Z' },
    { state: 'AMBIGUOUS', netR: null, observedAt: null },
    { state: 'OBSERVED', netR: -0.5, observedAt: '2026-12-10T03:00:00Z' },
    { state: 'OBSERVED', netR: 2.0, observedAt: '2026-12-10T04:00:00Z' },
  ];
  const group = summarizeOutcomes(outcomes);
  assert.equal(group.episodes, 6);
  assert.equal(group.observed, 4);
  assert.equal(group.unobservable, 1);
  assert.equal(group.ambiguous, 1);
  assert.equal(group.wins, 2);
  assert.equal(group.losses, 2);
  assert.equal(group.netR, 2);
  assert.equal(group.winRate, 0.5);
  assert.equal(group.expectancyR, 0.5);
  assert.equal(group.profitFactor, 3); // 3.0 won / 1.0 lost
  assert.equal(group.maxDrawdownR, 1); // peak +1.0 -> trough -0.0? verified below
  assert.equal(group.perEpisodeSharpe, null);

  assert.equal(profitFactorOf([1, 2, -1]), 3);
  assert.equal(profitFactorOf([1, 1]), null);
  assert.equal(profitFactorOf([]), null);
  assert.equal(
    maxDrawdownR([
      { at: 1, netR: 1 },
      { at: 2, netR: -3 },
      { at: 3, netR: 1 },
    ]),
    3,
  );
  assert.equal(maxDrawdownR([1]), null);
  const sharpe = perEpisodeSharpeOf([1, -1, 1, -1]);
  assert.equal(sharpe, 0);
  assert.equal(perEpisodeSharpeOf([1, 1, 1]), null);
});

test('delayed versus immediate differential counts only jointly observable pairs', () => {
  const outcomesByLeader = new Map();
  const origin = decision('2026-12-10T12:00:00Z');
  const delayed = armA('2026-12-10T12:35:00Z');
  const other = armA('2026-12-10T15:00:00Z');
  outcomesByLeader.set(origin, { state: 'OBSERVED', netR: 1.5 });
  outcomesByLeader.set(delayed, { state: 'OBSERVED', netR: 0.5 });
  outcomesByLeader.set(other, { state: 'UNOBSERVABLE', netR: null });
  const diff = differentialOf(
    [
      { origin, delayed },
      { origin: decision('2026-12-10T13:00:00Z'), delayed: other },
      { origin: decision('2026-12-10T14:00:00Z'), delayed: null },
    ],
    outcomesByLeader,
  );
  assert.equal(diff.linkedPairs, 3);
  assert.equal(diff.bothObservable, 1);
  assert.equal(diff.immediateBetter, 1);
  assert.equal(diff.delayedBetter, 0);
  assert.equal(diff.meanDelayedMinusImmediateR, -1);
});

test('full-window report separates arms, holdout and coverage with synthetic evidence', async () => {
  const rows = [
    armA('2026-12-10T11:00:00Z'),
    armA('2026-12-10T12:35:00Z'),
    decision('2026-12-10T12:00:00Z'),
    decision('2026-12-10T16:00:00Z', { instrument: 'USDJPY' }),
  ];
  const candles = [];
  const base = new Date('2026-12-10T12:36:00Z').getTime();
  for (let i = 0; i < 15; i += 1)
    candles.push({
      instrument: 'EURUSD',
      timestamp: new Date(base + i * 60_000).toISOString(),
      open: 1.1,
      high: 1.1002,
      low: 1.0998,
      close: 1.1001,
    });
  const client = fakeClient({ rows, candles });
  const report = await runPlanBM1TimingThreeArmStudy(
    baseInput(client, {
      evaluateOutcome: (input) =>
        // The runner passes bars (never a future-instrument shortcut); the
        // EURUSD synthetic path is identifiable by complete 15-bar coverage.
        Array.isArray(input.bars) && input.bars.length >= 15 ? observable(0.4) : unobservable(),
    }),
  );
  assert.equal(report.arms.ARM_A_MANDATORY_M1.episodes, 2);
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.episodes, 2);
  assert.equal(report.arms.ARM_A_MANDATORY_M1.observed, 2); // both leaders replay the EURUSD synthetic path
  assert.equal(report.arms.ARM_B_OBSERVATIONAL.observed, 1); // USDJPY leader has no synthetic path
  assert.equal(report.observedQuoteCandles, 15);
  assert.ok(report.dataCoverage.EURUSD.observedQuoteCandles === 15);
  assert.equal(report.evaluatedDecisionRows, rows.length);
  assert.equal(report.parameters.holdoutFraction, 0.25);
  assert.equal(report.parameters.linkageMinutes, 120);
  assert.ok(report.linkageSensitivity['30m'] && report.linkageSensitivity['120m']);
  assert.ok(report.holdout.purgedEpisodes >= 0);
  assert.ok(Array.isArray(report.limitations) && report.limitations.length >= 5);
  assert.equal(report.holdout.untouchedHoldout.armA.episodes >= 0, true);
});

test('malformed or incomplete authority evidence never becomes an authorized observation', () => {
  const rows = [
    armA('2026-12-10T12:00:00Z', { finalBlockers: null }),
    armA('2026-12-10T13:00:00Z', { authorityBlockers: null }),
    decision('2026-12-10T14:00:00Z', { portfolioSnapshotAvailable: null }),
    decision('2026-12-10T15:00:00Z', { governanceEligible: undefined }),
  ];
  const result = selectStudyEpisodes(rows);
  assert.equal(result.incompleteEvidence, 4);
  assert.equal(result.armA.length, 0);
  assert.equal(result.armB.length, 0);
});

test('final scheduler blockers and authority outcomes are checked in addition to model blockers', () => {
  const rows = [
    armA('2026-12-10T12:00:00Z', {
      finalBlockers: ['SESSION_INACTIVE'],
      executionAuthority: 'NONE',
    }),
    decision('2026-12-10T13:00:00Z', {
      finalBlockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY', 'EVENT_RISK_HIGH_IMPACT_BLOCK'],
    }),
    decision('2026-12-10T14:00:00Z', { governanceEligible: false }),
    armA('2026-12-10T15:00:00Z', { authorityPath: 'HIGH_CONVICTION_RESCUE' }),
    decision('2026-12-10T16:00:00Z', { executionAuthority: 'BROKER_NATIVE' }),
    armA('2026-12-10T17:00:00Z'),
  ];
  const result = selectStudyEpisodes(rows);
  assert.equal(result.armA.length, 1);
  assert.equal(result.armB.length, 0);
  assert.equal(result.timingAndOtherGates.length, 2);
});

test('same-instrument outcomes in each cohort cannot overlap across route or direction', () => {
  const rows = [
    decision('2026-12-10T12:00:00Z'),
    decision('2026-12-10T12:07:00Z', { direction: 'SELL' }),
    decision('2026-12-10T12:16:00Z', { direction: 'BUY', planBRoute: 'EARLY_TRANSITION' }),
  ];
  assert.deepEqual(
    selectStudyEpisodes(rows).armB.map((x) => x.evaluatedAt),
    ['2026-12-10T12:00:00Z', '2026-12-10T12:16:00Z'],
  );
});

test('a delayed authorized leader cannot be reused for multiple origins', () => {
  const b = [decision('2026-12-10T12:00:00Z'), decision('2026-12-10T12:30:00Z')];
  const a = [armA('2026-12-10T13:00:00Z')];
  const links = linkDelayedEntries(b, a, 120);
  assert.equal(links[0].delayed, a[0]);
  assert.equal(links[1].delayed, null);
});

test('delayed holdout comparisons exclude origin windows that can cross the fold or remain immature', async () => {
  const rows = [
    decision('2026-12-10T12:00:00Z'),
    armA('2026-12-10T12:35:00Z'),
    decision('2026-12-10T19:00:00Z'),
    armA('2026-12-10T20:00:00Z'),
    decision('2026-12-10T22:00:00Z'),
  ];
  const result = await runPlanBM1TimingThreeArmStudy(baseInput(fakeClient({ rows })));
  assert.equal(result.holdout.delayedExcludedBoundaryOrImmature, 2);
  assert.equal(result.holdout.delayedDevelopment.linkedPairs, 1);
  assert.equal(result.holdout.delayedHoldout.linkedPairs, 0);
  assert.equal(result.arms.ARM_C_DELAYED_UNTIL_M1.episodes, 1);
});

test('truncated decision windows fail closed rather than reporting a partial comparison', async () => {
  const client = fakeClient({ rows: [armA('2026-12-10T12:00:00Z'), armA('2026-12-10T13:00:00Z')] });
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { maxDecisions: 1 })),
    /TRUNCATED_DECISION_WINDOW/,
  );
  assert.equal(client.calls.at(-1).sql, 'ROLLBACK');
  assert.equal(
    client.calls.some((c) => c.sql.includes('FROM market_data.provider_quote_candles')),
    false,
  );
});

test('unsupported linkage values fail closed, not silently produce an empty arm', async () => {
  const client = fakeClient();
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(baseInput(client, { linkageMinutes: 45 })),
    /INVALID_LINKAGE_MINUTES/,
  );
  assert.equal(client.calls.length, 0);
});

test('invalid OHLC ordering is unobservable even if a supplied evaluator would return a result', async () => {
  const client = fakeClient({
    rows: [decision('2026-12-10T12:00:00Z')],
    candles: [
      {
        instrument: 'EURUSD',
        timestamp: '2026-12-10T12:01:00Z',
        open: 1.1,
        high: 1.09,
        low: 1.08,
        close: 1.1,
      },
    ],
  });
  const result = await runPlanBM1TimingThreeArmStudy(
    baseInput(client, { evaluateOutcome: () => observable(2) }),
  );
  assert.equal(result.arms.ARM_B_OBSERVATIONAL.unobservable, 1);
});

test('an empty eligible decision window is explicitly unavailable rather than zero-loss evidence', async () => {
  const result = await runPlanBM1TimingThreeArmStudy(baseInput(fakeClient()));
  assert.equal(result.dataStatus, 'NO_MATCHING_DECISIONS');
  assert.equal(result.arms.ARM_A_MANDATORY_M1.expectancyR, null);
  assert.equal(result.dataCoverage.USDCHF.observedQuoteCandles, 0);
  assert.equal(result.dataCoverage.USDCHF.missingMinutesWithinCoverage, null);
});

test('fixed historical windows bind decision and quote cutoffs to the selected date and version', async () => {
  const client = fakeClient();
  const since = '2026-12-01T10:00:00Z';
  const observationThrough = '2026-12-01T14:00:00Z';
  const driftModelVersion = 'triple-route-direction-aligned-momentum-v5';
  const report = await runPlanBM1TimingThreeArmStudy(
    baseInput(client, { since, observationThrough, driftModelVersion }),
  );
  assert.equal(report.windowMode, 'FIXED_HISTORICAL');
  assert.equal(report.generatedAt, new Date(SNAPSHOT).toISOString());
  assert.equal(report.observationThrough, new Date(observationThrough).toISOString());
  assert.equal(report.through, '2026-12-01T13:44:00.000Z');
  assert.equal(report.driftModelVersion, driftModelVersion);
  const decisions = client.calls.find((c) => c.sql.includes('FROM trading.m1_tactical_decisions'));
  assert.equal(decisions.params[4], report.through);
  assert.equal(decisions.params[6], driftModelVersion);
  const candles = client.calls.find((c) =>
    c.sql.includes('FROM market_data.provider_quote_candles'),
  );
  assert.equal(candles.params[2], report.observationThrough);
});

test('historical windows require explicit scope, valid bounds and one supported drift version', async () => {
  for (const overrides of [
    { observationThrough: 'bad' },
    { observationThrough: '2026-12-10T10:05:00Z' },
    { observationThrough: '2026-12-14T10:00:00Z' },
    { observationThrough: '2026-12-10T12:00:00Z', connectionId: undefined },
    { driftModelVersion: 'all' },
  ]) {
    const client = fakeClient();
    await assert.rejects(
      runPlanBM1TimingThreeArmStudy(baseInput(client, overrides)),
      /INVALID_FIXED_AUDIT_WINDOW|INVALID_DRIFT_MODEL_VERSION/,
    );
    assert.equal(client.calls.length, 0);
  }
});

test('future observation cutoff fails closed before reading decisions', async () => {
  const client = fakeClient();
  await assert.rejects(
    runPlanBM1TimingThreeArmStudy(
      baseInput(client, { observationThrough: '2026-12-11T00:00:00Z' }),
    ),
    /INVALID_AUDIT_WINDOW/,
  );
  assert.equal(client.calls.at(-1).sql, 'ROLLBACK');
  assert.equal(
    client.calls.some((c) => c.sql.includes('FROM trading.m1_tactical_decisions')),
    false,
  );
});
