'use strict';

// Standalone, manually invoked, READ-ONLY three-arm entry-timing research.
// Never modifies trading decisions, promotion state, broker authorization,
// open positions, market data, or any LIVE/DEMO account state.
//
// Arms (predeclared, identical decision-time inputs and subsequent
// broker-native market paths):
//   ARM_A_MANDATORY_M1   — current V1: Plan-B admitted AND multi-model
//                          authority timing-consistent (recorded blockers empty).
//   ARM_B_OBSERVATIONAL  — Plan-B admitted, M1 timing was the ONLY recorded
//                          authority blocker (hypothetical immediate entry).
//   ARM_C_DELAYED_UNTIL_M1 — same episode key as an ARM-B leader, entered at
//                          the first later decision where timing is consistent
//                          (a later recorded authorized decision).
//
// All three arms share the causal 15-bar completed-M1 outcome evaluator so
// differences come from entry timing on identical market paths, not from
// different outcome definitions. DEMO scope only; LIVE is never read.

const ARTIFACT = 'planb-m1-timing-three-arm-study-v3';
const DEFAULT_DRIFT_MODEL = 'triple-route-direction-aligned-momentum-v4';
const SUPPORTED_DRIFT_MODELS = new Set([
  DEFAULT_DRIFT_MODEL,
  'triple-route-direction-aligned-momentum-v5',
]);
const POLICY = 'm1-tactical-v2-m5-lifecycle';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Operational infrastructure blockers are not governance vetoes: a degraded
// evaluation cycle cannot be attributed to entry timing alone, so such rows
// are counted separately and never scored in any arm.
const INFRA_BLOCKERS = new Set(['MULTIMODEL_PORTFOLIO_SNAPSHOT_UNAVAILABLE']);

const DEFAULT_HOLDOUT_FRACTION = 0.25;
const DEFAULT_LINKAGE_MINUTES = 120;
const LINKAGE_SENSITIVITY_MINUTES = [30, 60, 120];
const OBSERVATION_HORIZON_MS = 16 * 60_000; // 15 causal bars + safety margin

const {
  TIMING_REJECT,
  SCOPE_SQL,
  ACTIVE_DEMO_CONNECTION_SQL,
  CANDLES_SQL,
} = require('./audit-planb-m1-timing-counterfactual.cjs');

// The shipped audit only selects authority-level blockers. This study also
// needs the final recorded scheduler blockers and execution decision.
const DECISIONS_SQL = `
  SELECT id, bar_time AS "barTime", evaluated_at AS "evaluatedAt",
    instrument, direction, route, execution_authority AS "executionAuthority",
    blockers AS "finalBlockers",
    candidate->>'stopDistance' AS "stopDistance",
    candidate->>'targetDistance' AS "targetDistance",
    governance #>> '{multimodelGovernance,estimatedExecutionCostR}' AS "estimatedCostR",
    governance #>> '{multimodelEnsemble,paperAdmitted}' AS "planBAdmitted",
    governance #>> '{multimodelEnsemble,regime}' AS "planBRegime",
    governance #>> '{multimodelEnsemble,strategyRoute}' AS "planBRoute",
    governance #>> '{multimodelEnsemble,regimeAllowed}' AS "planBRegimeAllowed",
    governance #>> '{routeDecision,reason}' AS "m1Reason",
    governance #>> '{multimodelAuthority,m1TimingRoute}' AS "m1Route",
    governance #> '{multimodelAuthority,blockers}' AS "authorityBlockers",
    governance #> '{multimodelAuthority,executable}' AS "authorityExecutable",
    governance #>> '{multimodelAuthority,authorityPath}' AS "authorityPath",
    governance #> '{multimodelGovernance,paperExecutionEligible}' AS "governanceEligible",
    governance -> 'multimodelPortfolioSnapshotAvailable' AS "portfolioSnapshotAvailable"
  FROM trading.m1_tactical_decisions
  WHERE user_id = $1 AND broker_connection_id = $2
    AND policy_version = $3
    AND evaluated_at >= $4::timestamptz
    AND evaluated_at <= $5::timestamptz
    AND governance #>> '{multimodelEnsemble,artifact}' = 'plan-b-multimodel-shadow-v4'
    AND governance #>> '{multimodelGovernance,driftModelVersion}' = $7
  ORDER BY evaluated_at, bar_time, id
  LIMIT $6::int
`;

function validBlockers(values) {
  return (
    Array.isArray(values) && values.every((value) => typeof value === 'string' && value.length > 0)
  );
}

function validEvidence(row) {
  return (
    validBlockers(row.authorityBlockers) &&
    validBlockers(row.finalBlockers) &&
    typeof row.authorityExecutable === 'boolean' &&
    typeof row.governanceEligible === 'boolean' &&
    typeof row.portfolioSnapshotAvailable === 'boolean' &&
    ['NONE', 'BROKER_NATIVE', 'PAPER_ONLY_RESEARCH'].includes(row.executionAuthority)
  );
}

function nonOverlapping(leaders) {
  const until = new Map();
  return [...leaders]
    .sort((a, b) => new Date(a.evaluatedAt) - new Date(b.evaluatedAt))
    .filter((row) => {
      const at = new Date(row.evaluatedAt).getTime();
      if (!Number.isFinite(at) || at < (until.get(row.instrument) ?? -Infinity)) return false;
      until.set(row.instrument, at + OBSERVATION_HORIZON_MS);
      return true;
    });
}

function validNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function blockersOf(row) {
  return validEvidence(row)
    ? [...new Set([...row.authorityBlockers, ...row.finalBlockers])]
    : ['MISSING_DECISION_EVIDENCE'];
}

function timingBlockersOf(row) {
  return blockersOf(row).filter((v) => TIMING_REJECT.has(v));
}

function governanceBlockersOf(row) {
  return blockersOf(row).filter((v) => !TIMING_REJECT.has(v) && !INFRA_BLOCKERS.has(v));
}

function infraBlockersOf(row) {
  return blockersOf(row).filter((v) => INFRA_BLOCKERS.has(v));
}

function isPlanBAdmitted(row) {
  return row.planBAdmitted === 'true';
}

function sameEpisodeKey(left, right) {
  return (
    left.instrument === right.instrument &&
    left.direction === right.direction &&
    left.planBRoute === right.planBRoute
  );
}

function episodeKeyOf(row) {
  return [row.instrument, row.direction, row.planBRoute].join('|');
}

/**
 * Generic episode-leader selection with the exact semantics of the shipped
 * audit (`selectEpisodeLeaders`): chronological, same instrument/direction/
 * Plan-B route within <=5 minutes is ONE episode; only the first row leads.
 * `admit` decides which rows may lead an episode.
 */
function selectEpisodeLeadersGeneric(rows, admit) {
  const prior = new Map();
  const leaders = [];
  for (const row of [...rows].sort(
    (a, b) => new Date(a.evaluatedAt).getTime() - new Date(b.evaluatedAt).getTime(),
  )) {
    if (!admit(row)) continue;
    const when = new Date(row.barTime).getTime();
    if (!Number.isFinite(when)) continue;
    const key = episodeKeyOf(row);
    const previous = prior.get(key);
    prior.set(key, when);
    if (previous != null && when - previous <= 5 * 60_000) continue;
    leaders.push(row);
  }
  return leaders;
}

/**
 * All study episode leaders. Mirrors the shipped audit: episodes are NOT
 * independent trades; only leaders are scored.
 */
function selectStudyEpisodes(rows) {
  const infrastructureUnavailable = rows.filter(
    (row) =>
      isPlanBAdmitted(row) &&
      (row.portfolioSnapshotAvailable === false || infraBlockersOf(row).length > 0),
  ).length;
  const incompleteEvidence = rows.filter(
    (row) => isPlanBAdmitted(row) && !validEvidence(row),
  ).length;
  const complete = rows.filter(
    (row) => isPlanBAdmitted(row) && validEvidence(row) && row.portfolioSnapshotAvailable === true,
  );
  const clean = (row) =>
    row.authorityExecutable === true &&
    row.authorityPath === 'PRIMARY_PLAN_B' &&
    row.governanceEligible === true &&
    row.executionAuthority === 'BROKER_NATIVE' &&
    blockersOf(row).length === 0;
  const rejected = (row) =>
    row.authorityExecutable === false &&
    row.executionAuthority === 'NONE' &&
    timingBlockersOf(row).length > 0 &&
    infraBlockersOf(row).length === 0;
  const armA = nonOverlapping(selectEpisodeLeadersGeneric(complete, clean));
  const armB = nonOverlapping(
    selectEpisodeLeadersGeneric(
      complete,
      (row) =>
        rejected(row) && row.governanceEligible === true && governanceBlockersOf(row).length === 0,
    ),
  );
  const timingAndOtherGates = nonOverlapping(
    selectEpisodeLeadersGeneric(
      complete,
      (row) =>
        rejected(row) && (row.governanceEligible !== true || governanceBlockersOf(row).length > 0),
    ),
  );
  return { armA, armB, timingAndOtherGates, infrastructureUnavailable, incompleteEvidence };
}

/**
 * ARM C linkage: for each scored ARM-B leader, the first strictly later,
 * timing-consistent, governance-clean episode of the same key (i.e. a later recorded authorized decision) within the predeclared linkage window.
 * Only decision-time information recorded before the later evaluation is used.
 */
function linkDelayedEntries(armBLeaders, armALeaders, linkageMinutes) {
  const linkageMs = linkageMinutes * 60_000;
  const links = [];
  const used = new Set();
  for (const origin of [...armBLeaders].sort(
    (a, b) => new Date(a.evaluatedAt) - new Date(b.evaluatedAt),
  )) {
    const originAt = new Date(origin.evaluatedAt).getTime();
    let best = null;
    for (const candidate of armALeaders) {
      if (used.has(candidate) || !sameEpisodeKey(origin, candidate)) continue;
      const candidateAt = new Date(candidate.evaluatedAt).getTime();
      if (!(candidateAt > originAt)) continue;
      if (candidateAt - originAt > linkageMs) continue;
      if (best == null || candidateAt < new Date(best.evaluatedAt).getTime()) {
        best = candidate;
      }
    }
    if (best) used.add(best);
    links.push({ origin, delayed: best });
  }
  return links;
}

function maxDrawdownR(netRSequence) {
  const ordered = netRSequence
    .map((item) => (typeof item === 'object' && item !== null ? item : { at: null, netR: item }))
    .filter((item) => Number.isFinite(item.netR))
    .sort((a, b) => new Date(a.at ?? 0).getTime() - new Date(b.at ?? 0).getTime());
  if (ordered.length < 2) return null;
  let cumulative = 0;
  let peak = 0;
  let drawdown = 0;
  for (const item of ordered) {
    cumulative += item.netR;
    peak = Math.max(peak, cumulative);
    drawdown = Math.max(drawdown, peak - cumulative);
  }
  return Number(drawdown.toFixed(4));
}

function profitFactorOf(netRList) {
  let grossWin = 0;
  let grossLoss = 0;
  for (const value of netRList) {
    if (!Number.isFinite(value)) continue;
    if (value > 0) grossWin += value;
    else if (value < 0) grossLoss += Math.abs(value);
  }
  if (grossWin === 0 && grossLoss === 0) return null;
  if (grossLoss === 0) return null; // infinite PF is reported as null with lossCount 0
  return Number((grossWin / grossLoss).toFixed(4));
}

function perEpisodeSharpeOf(netRList) {
  const values = netRList.filter((value) => Number.isFinite(value));
  if (values.length < 2) return null;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance =
    values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / (values.length - 1);
  const std = Math.sqrt(variance);
  if (std === 0) return null;
  return Number((mean / std).toFixed(4));
}

/**
 * Chronological holdout split. A leader whose causal observation horizon
 * crosses the boundary is PURGED: it is counted, never scored, in neither
 * fold. No outcome may appear on both sides of the split.
 */
function chronologicalSplit(leaders, fromMs, throughMs, holdoutFraction) {
  const span = throughMs - fromMs;
  const splitAt = throughMs - Math.max(0, Math.min(0.5, holdoutFraction)) * span;
  const development = [];
  const holdout = [];
  const purged = [];
  for (const leader of leaders) {
    const evaluatedAt = new Date(leader.evaluatedAt).getTime();
    if (!Number.isFinite(evaluatedAt)) {
      purged.push({ leader, reason: 'INVALID_TIMESTAMP' });
      continue;
    }
    const observedBy = evaluatedAt + OBSERVATION_HORIZON_MS;
    // End-of-window observability is guaranteed globally by latestEvaluated =
    // through - 16 minutes, so evaluatedAt >= splitAt is sufficient for the
    // untouched holdout fold.
    if (evaluatedAt < splitAt && observedBy <= splitAt) development.push(leader);
    else if (evaluatedAt >= splitAt) holdout.push(leader);
    else purged.push({ leader, reason: 'OBSERVATION_CROSSES_HOLDOUT_BOUNDARY' });
  }
  return { splitAt, development, holdout, purged };
}

function emptyGroup() {
  return {
    episodes: 0,
    observed: 0,
    unobservable: 0,
    ambiguous: 0,
    wins: 0,
    losses: 0,
    netR: 0,
    winRate: null,
    expectancyR: null,
    profitFactor: null,
    maxDrawdownR: null,
    perEpisodeSharpe: null,
    statisticallyMeaningful: false,
  };
}

/**
 * Aggregate scored outcomes for one arm or stratum. `outcomes` must be
 * chronological outcome objects: { state, netR, observedAt, evaluatedAt }.
 */
function summarizeOutcomes(outcomes) {
  const group = emptyGroup();
  const scored = [];
  for (const outcome of outcomes) {
    group.episodes += 1;
    if (outcome.state === 'UNOBSERVABLE') group.unobservable += 1;
    else if (outcome.state === 'AMBIGUOUS') group.ambiguous += 1;
    else if (outcome.state === 'OBSERVED') {
      group.observed += 1;
      group.netR += outcome.netR;
      if (outcome.netR > 0) group.wins += 1;
      else if (outcome.netR < 0) group.losses += 1;
      scored.push({ at: outcome.observedAt ?? outcome.evaluatedAt, netR: outcome.netR });
    }
  }
  if (group.observed > 0) {
    group.netR = Number(group.netR.toFixed(4));
    group.winRate = Number((group.wins / group.observed).toFixed(4));
    group.expectancyR = Number((group.netR / group.observed).toFixed(4));
    group.profitFactor = profitFactorOf(scored.map((s) => s.netR));
    group.maxDrawdownR = maxDrawdownR(scored);
    group.perEpisodeSharpe =
      group.observed >= 30 ? perEpisodeSharpeOf(scored.map((s) => s.netR)) : null;
    // A sample-count threshold alone is not statistical significance.
    group.statisticallyMeaningful = false;
  }
  return group;
}

function stratify(outcomes, keyFn) {
  const groups = {};
  for (const outcome of outcomes) {
    const bucket = String(keyFn(outcome) ?? 'UNKNOWN');
    groups[bucket] = groups[bucket] || [];
    groups[bucket].push(outcome);
  }
  return Object.fromEntries(
    Object.entries(groups)
      .sort((a, b) => b[1].length - a[1].length)
      .map(([key, items]) => [key, summarizeOutcomes(items)]),
  );
}

function toOutcome(leader, observation) {
  const netR = observation?.netRMultiple;
  const state =
    observation?.outcome === 'AMBIGUOUS'
      ? 'AMBIGUOUS'
      : Number.isFinite(netR)
        ? 'OBSERVED'
        : 'UNOBSERVABLE';
  return {
    instrument: leader.instrument,
    direction: leader.direction,
    strategyRoute: leader.planBRoute,
    planBRegime: leader.planBRegime,
    m1Route: leader.m1Route,
    m1Reason: leader.m1Reason,
    timingBlockers: timingBlockersOf(leader),
    evaluatedAt: leader.evaluatedAt,
    observedAt: observation?.observedAt ?? null,
    state,
    netR: state === 'OBSERVED' ? netR : null,
  };
}

function observeLeader(leader, candlesByInstrument, evaluateOutcome) {
  const stopDistance = validNumber(leader.stopDistance);
  const targetDistance = validNumber(leader.targetDistance);
  const cost = validNumber(leader.estimatedCostR);
  const bars = candlesByInstrument.get(leader.instrument) || [];
  const at = new Date(leader.evaluatedAt).getTime();
  const window = bars.filter((bar) => {
    const t = new Date(bar.timestamp).getTime();
    return t >= at + 60_000 && t < at + OBSERVATION_HORIZON_MS;
  });
  if (
    window.some((bar) => {
      const [o, h, l, c] = [bar.open, bar.high, bar.low, bar.close].map(validNumber);
      return (
        ![o, h, l, c].every((v) => v !== null && v > 0) ||
        l > Math.min(o, c) ||
        h < Math.max(o, c) ||
        l > h
      );
    })
  )
    return null;
  if (
    (leader.direction === 'BUY' || leader.direction === 'SELL') &&
    stopDistance > 0 &&
    targetDistance > 0 &&
    cost !== null &&
    cost >= 0
  ) {
    return evaluateOutcome({
      direction: leader.direction,
      evaluatedAt: new Date(leader.evaluatedAt),
      stopDistance,
      targetDistance,
      executionCostR: cost,
      bars: candlesByInstrument.get(leader.instrument) || [],
    });
  }
  return null;
}

function differentialOf(links, outcomesByLeader) {
  const group = {
    linkedPairs: links.length, // legacy field: number of mature eligible origins, not matched fills
    matchedOrigins: links.filter((link) => link.delayed !== null).length,
    unmatchedOrigins: links.filter((link) => link.delayed === null).length,
    bothObservable: 0,
    delayedBetter: 0,
    immediateBetter: 0,
    equal: 0,
    meanDelayedMinusImmediateR: null,
    totalDelayedMinusImmediateR: 0,
  };
  const diffs = [];
  for (const link of links) {
    const immediate = outcomesByLeader.get(link.origin);
    const delayed = link.delayed ? outcomesByLeader.get(link.delayed) : null;
    if (immediate && immediate.state === 'OBSERVED' && delayed && delayed.state === 'OBSERVED') {
      const diff = delayed.netR - immediate.netR;
      diffs.push(diff);
      group.totalDelayedMinusImmediateR += diff;
      if (diff > 0) group.delayedBetter += 1;
      else if (diff < 0) group.immediateBetter += 1;
      else group.equal += 1;
      group.bothObservable += 1;
    }
  }
  if (diffs.length > 0) {
    group.meanDelayedMinusImmediateR = Number(
      (group.totalDelayedMinusImmediateR / diffs.length).toFixed(4),
    );
    group.totalDelayedMinusImmediateR = Number(group.totalDelayedMinusImmediateR.toFixed(4));
  }
  return group;
}

function validateStudyInput({
  userId,
  connectionId,
  since,
  observationThrough,
  driftModelVersion = DEFAULT_DRIFT_MODEL,
  evaluateOutcome,
  maxDecisions = 8000,
  holdoutFraction = DEFAULT_HOLDOUT_FRACTION,
  linkageMinutes = DEFAULT_LINKAGE_MINUTES,
}) {
  if (!UUID.test(userId ?? '')) throw new Error('INVALID_AUDIT_SCOPE');
  if (connectionId != null && !UUID.test(connectionId)) throw new Error('INVALID_AUDIT_SCOPE');
  const from = new Date(since);
  if (!Number.isFinite(from.getTime())) throw new Error('INVALID_AUDIT_WINDOW');
  if (!SUPPORTED_DRIFT_MODELS.has(driftModelVersion))
    throw new Error('INVALID_DRIFT_MODEL_VERSION');
  const fixedThrough = observationThrough === undefined ? null : new Date(observationThrough);
  if (
    fixedThrough &&
    (!connectionId ||
      typeof observationThrough !== 'string' ||
      !Number.isFinite(fixedThrough.getTime()) ||
      fixedThrough.getTime() - from.getTime() < OBSERVATION_HORIZON_MS ||
      fixedThrough.getTime() - from.getTime() > 72 * 3600_000)
  ) {
    throw new Error('INVALID_FIXED_AUDIT_WINDOW');
  }
  if (typeof evaluateOutcome !== 'function') throw new Error('MISSING_CAUSAL_EVALUATOR');
  if (!Number.isInteger(maxDecisions) || invalidMaxDecisions(maxDecisions))
    throw new Error('INVALID_AUDIT_LIMIT');
  if (!Number.isFinite(holdoutFraction) || holdoutFraction <= 0 || holdoutFraction > 0.5)
    throw new Error('INVALID_HOLDOUT_FRACTION');
  if (!LINKAGE_SENSITIVITY_MINUTES.includes(linkageMinutes))
    throw new Error('INVALID_LINKAGE_MINUTES');
  return { from, fixedThrough, driftModelVersion, maxDecisions, holdoutFraction, linkageMinutes };
}

function invalidMaxDecisions(maxDecisions) {
  return maxDecisions < 1 || maxDecisions > 20000;
}

async function runPlanBM1TimingThreeArmStudy({
  client,
  userId,
  connectionId,
  since,
  observationThrough,
  driftModelVersion = DEFAULT_DRIFT_MODEL,
  evaluateOutcome,
  maxDecisions = 8000,
  holdoutFraction = DEFAULT_HOLDOUT_FRACTION,
  linkageMinutes = DEFAULT_LINKAGE_MINUTES,
}) {
  const validated = validateStudyInput({
    userId,
    connectionId,
    since,
    observationThrough,
    driftModelVersion,
    evaluateOutcome,
    maxDecisions,
    holdoutFraction,
    linkageMinutes,
  });
  const { from } = validated;
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '60s'");
    const active = connectionId
      ? null
      : (await client.query(ACTIVE_DEMO_CONNECTION_SQL, [userId])).rows[0];
    const resolvedConnectionId = connectionId ?? active?.connectionId;
    if (!UUID.test(resolvedConnectionId ?? '')) {
      throw new Error('ACTIVE_CTRADER_DEMO_SESSION_UNAVAILABLE');
    }
    const scope = (await client.query(SCOPE_SQL, [resolvedConnectionId, userId])).rows[0];
    if (!scope) throw new Error('CTRADER_DEMO_SCOPE_UNAVAILABLE');
    const snapshotAt = new Date(scope.snapshotAt);
    const through = validated.fixedThrough ?? snapshotAt;
    if (!Number.isFinite(snapshotAt.getTime()) || through > snapshotAt)
      throw new Error('INVALID_AUDIT_WINDOW');
    const latestEvaluated = new Date(through.getTime() - OBSERVATION_HORIZON_MS);
    if (
      !Number.isFinite(through.getTime()) ||
      from > latestEvaluated ||
      through.getTime() - from.getTime() > 72 * 3600_000
    ) {
      throw new Error('INVALID_AUDIT_WINDOW');
    }

    const rows = (
      await client.query(DECISIONS_SQL, [
        userId,
        resolvedConnectionId,
        POLICY,
        from.toISOString(),
        latestEvaluated.toISOString(),
        validated.maxDecisions + 1,
        validated.driftModelVersion,
      ])
    ).rows;

    if (rows.length > validated.maxDecisions) throw new Error('TRUNCATED_DECISION_WINDOW');
    const episodes = selectStudyEpisodes(rows);
    const candles = (
      await client.query(CANDLES_SQL, [
        resolvedConnectionId,
        from.toISOString(),
        through.toISOString(),
      ])
    ).rows;
    const candlesByInstrument = new Map();
    for (const candle of candles) {
      const group = candlesByInstrument.get(candle.instrument) || [];
      group.push(candle);
      candlesByInstrument.set(candle.instrument, group);
    }

    const dataCoverage = Object.fromEntries(
      [...candlesByInstrument.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([instrument, group]) => {
          const times = group
            .map((c) => new Date(c.timestamp).getTime())
            .filter(Number.isFinite)
            .sort((a, b) => a - b);
          let gaps = 0;
          for (let i = 1; i < times.length; i += 1)
            if (times[i] - times[i - 1] > 60_000)
              gaps += Math.max(0, Math.floor((times[i] - times[i - 1]) / 60_000) - 1);
          return [
            instrument,
            {
              observedQuoteCandles: group.length,
              firstCandle: times.length ? new Date(times[0]).toISOString() : null,
              lastCandle: times.length ? new Date(times.at(-1)).toISOString() : null,
              missingMinutesWithinCoverage: gaps,
            },
          ];
        }),
    );

    for (const instrument of ['EURUSD', 'AUDUSD', 'USDCAD', 'USDJPY', 'USDCHF']) {
      if (!Object.hasOwn(dataCoverage, instrument))
        dataCoverage[instrument] = {
          observedQuoteCandles: 0,
          firstCandle: null,
          lastCandle: null,
          missingMinutesWithinCoverage: null,
        };
    }

    const outcomesByLeader = new Map();
    // Score arm leaders and the timing-and-other-gates reference group (same
    // outcome semantics as the shipped audit), but never mix them into arms.
    const timingRejectedAll = [...episodes.armB, ...episodes.timingAndOtherGates];
    for (const leader of [...episodes.armA, ...timingRejectedAll]) {
      outcomesByLeader.set(
        leader,
        toOutcome(leader, observeLeader(leader, candlesByInstrument, evaluateOutcome)),
      );
    }
    const armAOutcomes = episodes.armA.map((l) => outcomesByLeader.get(l));
    const armBOutcomes = episodes.armB.map((l) => outcomesByLeader.get(l));

    const split = chronologicalSplit(
      [...episodes.armA, ...episodes.armB],
      from.getTime(),
      through.getTime(),
      validated.holdoutFraction,
    );
    const sensitivity = {};
    let primaryLinks = [];
    const linkCohorts = {};
    for (const minutes of LINKAGE_SENSITIVITY_MINUTES) {
      const horizon = minutes * 60_000 + OBSERVATION_HORIZON_MS;
      const devOrigins = split.development.filter(
        (row) =>
          episodes.armB.includes(row) &&
          new Date(row.evaluatedAt).getTime() + horizon <= split.splitAt,
      );
      const holdOrigins = split.holdout.filter(
        (row) =>
          episodes.armB.includes(row) &&
          new Date(row.evaluatedAt).getTime() + horizon <= through.getTime(),
      );
      const development = linkDelayedEntries(
        devOrigins,
        split.development.filter((row) => episodes.armA.includes(row)),
        minutes,
      );
      const holdout = linkDelayedEntries(
        holdOrigins,
        split.holdout.filter((row) => episodes.armA.includes(row)),
        minutes,
      );
      const links = [...development, ...holdout];
      linkCohorts[minutes] = {
        development,
        holdout,
        excludedBoundaryOrImmature: episodes.armB.length - links.length,
      };
      if (minutes === validated.linkageMinutes) primaryLinks = links;
      sensitivity[`${minutes}m`] = {
        ...differentialOf(links, outcomesByLeader),
        excludedBoundaryOrImmature: linkCohorts[minutes].excludedBoundaryOrImmature,
      };
    }

    const armCOutcomes = primaryLinks
      .filter((link) => link.delayed)
      .map((link) => outcomesByLeader.get(link.delayed));
    const armCDifferential = differentialOf(primaryLinks, outcomesByLeader);

    const primaryCohorts = linkCohorts[validated.linkageMinutes];
    const devOutcomes = split.development.map((l) => outcomesByLeader.get(l));
    const holdoutOutcomes = split.holdout.map((l) => outcomesByLeader.get(l));

    const report = {
      artifact: ARTIFACT,
      policyVersion: POLICY,
      planBArtifact: 'plan-b-multimodel-shadow-v4',
      primaryEngineCode: 'irexpro-multimodel-ensemble-v1',
      brokerId: scope.brokerId,
      brokerScope: 'ACTIVE_OR_EXPLICIT_USER_OWNED_CTRADER_DEMO',
      generatedAt: snapshotAt.toISOString(),
      observationThrough: through.toISOString(),
      windowMode: validated.fixedThrough ? 'FIXED_HISTORICAL' : 'ROLLING',
      from: from.toISOString(),
      through: latestEvaluated.toISOString(),
      executionAuthority: 'NONE',
      modifiesExecution: false,
      promotionEligible: false,
      qualificationEvidence: false,
      researchOnly: true,
      methodology:
        'READ_ONLY_THREE_ARM_ENTRY_TIMING_COUNTERFACTUAL_ON_IDENTICAL_COMPLETED_CTRADER_QUOTE_M1_PATHS',
      caution:
        'Not actual broker fills; estimated costs, missing quotes, sampling and selection bias. Episodes are not independent trades. Never promote a model or change a gate from this report.',
      parameters: {
        holdoutFraction: validated.holdoutFraction,
        linkageMinutes: validated.linkageMinutes,
        linkageSensitivityMinutes: LINKAGE_SENSITIVITY_MINUTES,
        maxDecisions: validated.maxDecisions,
      },
      dataStatus: rows.length === 0 ? 'NO_MATCHING_DECISIONS' : 'OBSERVATIONAL_DATA_AVAILABLE',
      evaluatedDecisionRows: rows.length,
      truncatedDecisionWindow: false,
      driftModelVersion: validated.driftModelVersion,
      incompleteDecisionEvidence: episodes.incompleteEvidence,
      observedQuoteCandles: candles.length,
      dataCoverage,
      arms: {
        ARM_A_MANDATORY_M1: summarizeOutcomes(armAOutcomes),
        ARM_B_OBSERVATIONAL: summarizeOutcomes(armBOutcomes),
        ARM_C_DELAYED_UNTIL_M1: summarizeOutcomes(armCOutcomes),
      },
      delayedVersusImmediate: armCDifferential,
      linkageSensitivity: sensitivity,
      timingAndOtherGatesReference: summarizeOutcomes(
        episodes.timingAndOtherGates.map((l) => outcomesByLeader.get(l)),
      ),
      infrastructureUnavailableEpisodes: episodes.infrastructureUnavailable,
      stratification: {
        armAByStrategyRoute: stratify(armAOutcomes, (o) => o.strategyRoute),
        armAByInstrument: stratify(armAOutcomes, (o) => o.instrument),
        armBByStrategyRoute: stratify(armBOutcomes, (o) => o.strategyRoute),
        armBByInstrument: stratify(armBOutcomes, (o) => o.instrument),
        armBByM1Reason: stratify(armBOutcomes, (o) => o.m1Reason),
        armAByPairSide: stratify(armAOutcomes, (o) => `${o.instrument}:${o.direction}`),
        armBByPairSide: stratify(armBOutcomes, (o) => `${o.instrument}:${o.direction}`),
      },
      holdout: {
        splitAt: new Date(split.splitAt).toISOString(),
        purgeHorizonMinutes: OBSERVATION_HORIZON_MS / 60_000,
        delayedExcludedBoundaryOrImmature: primaryCohorts.excludedBoundaryOrImmature,
        delayedDevelopment: differentialOf(primaryCohorts.development, outcomesByLeader),
        delayedHoldout: differentialOf(primaryCohorts.holdout, outcomesByLeader),
        purgedEpisodes: split.purged.length,
        development: {
          armA: summarizeOutcomes(devOutcomes.filter((o) => o && o.timingBlockers.length === 0)),
          armB: summarizeOutcomes(devOutcomes.filter((o) => o && o.timingBlockers.length > 0)),
        },
        untouchedHoldout: {
          armA: summarizeOutcomes(
            holdoutOutcomes.filter((o) => o && o.timingBlockers.length === 0),
          ),
          armB: summarizeOutcomes(holdoutOutcomes.filter((o) => o && o.timingBlockers.length > 0)),
        },
      },
      limitations: [
        'Single-window retrospective study; run across non-overlapping windows and multiple regimes before drawing conclusions.',
        'Outcomes are 15-minute completed-M1 causal replays with the recorded execution-cost estimate, not actual fills.',
        'ARM-B entries never happened; their outcomes measure the market path, not realized execution quality.',
        'Five-minute leaders are additionally filtered to non-overlapping 16-minute windows per instrument within each cohort. Cross-instrument dependence remains.',
        'Arm A and B are distinct descriptive cohorts, not a full paired policy comparison. Delayed links are one-to-one later authorized leaders, not verified executions; unlinked origins are not counted as fills.',
        'Delayed comparisons purge the full linkage plus outcome window at fold boundaries and exclude immature origins.',
        'Unobservable and ambiguous episodes are preserved, never scored as wins, losses or zeros.',
        'Per-episode Sharpe is non-annualized and reported only for observed >= 30; it is not a portfolio Sharpe or proof of statistical significance.',
        'Linkage sensitivity is disclosed but acceptance criteria apply only to the predeclared primary linkage window.',
      ],
    };
    await client.query('COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  const path = require('node:path');
  require('dotenv').config({
    path: process.env.IREXPRO_API_ENV_PATH || path.join(__dirname, '../.env'),
    quiet: true,
  });
  const { Client } = require('pg');
  const { getDatabaseSslOptions } = require('../dist/config/database-tls');
  const { evaluateM1CausalOutcome15m } = require('../dist/modules/ai/m1-causal-outcome');
  const client = new Client({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? 'irexpro',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME ?? 'irexpro_dev',
    ssl: getDatabaseSslOptions(process.env.DB_SSL === 'true'),
    connectionTimeoutMillis: 10000,
    query_timeout: 45000,
    application_name: 'irexpro-planb-m1-timing-three-arm-read-only-study',
  });
  try {
    await client.connect();
    const report = await runPlanBM1TimingThreeArmStudy({
      client,
      userId: process.env.VPS_FOREX_SCANNER_USER_ID,
      connectionId: process.env.PLANB_M1_TIMING_AUDIT_CONNECTION_ID || undefined,
      since:
        process.env.PLANB_M1_TIMING_STUDY_SINCE ??
        new Date(Date.now() - 24 * 3600_000).toISOString(),
      observationThrough: process.env.PLANB_M1_TIMING_STUDY_OBSERVATION_THROUGH,
      driftModelVersion:
        process.env.PLANB_M1_TIMING_STUDY_DRIFT_MODEL_VERSION ?? DEFAULT_DRIFT_MODEL,
      evaluateOutcome: evaluateM1CausalOutcome15m,
      maxDecisions: process.env.PLANB_M1_TIMING_STUDY_MAX_DECISIONS
        ? Number(process.env.PLANB_M1_TIMING_STUDY_MAX_DECISIONS)
        : 8000,
      holdoutFraction: process.env.PLANB_M1_TIMING_STUDY_HOLDOUT_FRACTION
        ? Number(process.env.PLANB_M1_TIMING_STUDY_HOLDOUT_FRACTION)
        : DEFAULT_HOLDOUT_FRACTION,
      linkageMinutes: process.env.PLANB_M1_TIMING_STUDY_LINKAGE_MINUTES
        ? Number(process.env.PLANB_M1_TIMING_STUDY_LINKAGE_MINUTES)
        : DEFAULT_LINKAGE_MINUTES,
    });
    console.log('PLANB_M1_TIMING_THREE_ARM_STUDY ' + JSON.stringify(report));
  } finally {
    await client.end();
  }
}

module.exports = {
  ARTIFACT,
  POLICY,
  INFRA_BLOCKERS,
  TIMING_REJECT,
  SCOPE_SQL,
  ACTIVE_DEMO_CONNECTION_SQL,
  DECISIONS_SQL,
  CANDLES_SQL,
  OBSERVATION_HORIZON_MS,
  DEFAULT_HOLDOUT_FRACTION,
  DEFAULT_LINKAGE_MINUTES,
  LINKAGE_SENSITIVITY_MINUTES,
  selectEpisodeLeadersGeneric,
  selectStudyEpisodes,
  linkDelayedEntries,
  maxDrawdownR,
  profitFactorOf,
  perEpisodeSharpeOf,
  chronologicalSplit,
  summarizeOutcomes,
  stratify,
  toOutcome,
  observeLeader,
  differentialOf,
  runPlanBM1TimingThreeArmStudy,
};
if (require.main === module)
  main().catch(() => {
    console.error('PLANB_M1_TIMING_THREE_ARM_STUDY_FAILED read-only study could not be completed');
    process.exitCode = 1;
  });
