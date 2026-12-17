'use strict';

// Read-only, decision-time audit. No order requests, writes, or threshold changes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = 'm1-ood-asof-envelope-v1';
const DRIFT = 'triple-route-direction-aligned-momentum-v4';
const CURRENT_DRIFT = 'triple-route-direction-aligned-momentum-v5';
const KNOWN_DRIFT = new Set([DRIFT, CURRENT_DRIFT]);
const DRIFT_STATES = new Set(['NORMAL', 'STRESSED', 'OUT_OF_DISTRIBUTION']);
const REGIMES = new Set(['TREND_HEALTHY', 'TREND_EXTENDED', 'TREND_WEAK', 'REVERSAL_CONFIRMED', 'TRANSITION_EARLY', 'VOLATILE', 'ROLLOVER_RISK']);
const MAX_ROWS = 10000;
const clamp = (x) => Math.max(0, Math.min(1, x));
const number = (x) => typeof x === 'number' && Number.isFinite(x);
const same = (a, b) => Math.abs(a - b) <= 1e-9;

function summarize(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!['DEMO', 'LIVE'].includes(row.account_type)) throw Error('INVALID_ACCOUNT_TYPE');
    const m1 = row.route || 'UNKNOWN';
    const plan = row.plan_route || 'UNKNOWN';
    // A persisted strategy label is not proof of admission; e.g. rollover
    // and rejected weak trends can carry TREND_CONTINUATION as a default.
    // Never pool incompatible drift versions or market regimes.
    const regime = REGIMES.has(row.plan_regime) ? row.plan_regime : 'UNKNOWN';
    const version = KNOWN_DRIFT.has(row.drift_version) ? row.drift_version : 'UNKNOWN';
    const key = JSON.stringify([row.account_type, m1, plan, regime, version]);
    if (!groups.has(key)) groups.set(key, {
      accountType: row.account_type, m1Route: m1, planBRoute: plan,
      planBRegime: regime, driftVersion: version,
      driftStateUnavailable: 0, crossVersionDriftUnavailable: 0,
      evaluated: 0, admitted: 0, authorized: 0, outOfDistribution: 0,
      oodAndAdmitted: 0, comparableDrift: 0, driftDisagreements: 0,
      featureComparable: 0, featureUnavailable: 0,
      emaMismatch: 0, mtfMismatch: 0, momentumMismatch: 0,
    });
    const g = groups.get(key);
    g.evaluated++;
    const admitted = row.plan_admitted === 'true';
    if (admitted) g.admitted++;
    if (row.execution_authority === 'BROKER_NATIVE') g.authorized++;
    if (version === 'UNKNOWN' || !DRIFT_STATES.has(row.plan_drift)) g.driftStateUnavailable++;
    if (version !== 'UNKNOWN' && row.plan_drift === 'OUT_OF_DISTRIBUTION') {
      g.outOfDistribution++;
      if (admitted) g.oodAndAdmitted++;
    }
    if (version !== 'UNKNOWN' && row.generic_drift_version === version &&
        DRIFT_STATES.has(row.plan_drift) && DRIFT_STATES.has(row.generic_drift)) {
      g.comparableDrift++;
      if (row.plan_drift !== row.generic_drift) g.driftDisagreements++;
    } else g.crossVersionDriftUnavailable++;
    const c = row.candidate || {};
    const f = row.features || {};
    if (f.version !== VERSION || !['BUY', 'SELL'].includes(row.direction) ||
        ![c.alignedEmaSeparationAtr, c.alignedM15, c.alignedMomentum1Atr,
          f.emaSeparation, f.mtfStrength, f.shortHorizonMomentumAtr].every(number)) {
      g.featureUnavailable++;
      continue;
    }
    g.featureComparable++;
    if (!same(f.emaSeparation, clamp(c.alignedEmaSeparationAtr / 2))) g.emaMismatch++;
    if (!same(f.mtfStrength, clamp(c.alignedM15))) g.mtfMismatch++;
    if (!same(f.shortHorizonMomentumAtr * (row.direction === 'SELL' ? -1 : 1),
      c.alignedMomentum1Atr)) g.momentumMismatch++;
  }
  return [...groups.values()].sort((a, b) =>
    JSON.stringify([a.accountType, a.m1Route, a.planBRoute, a.planBRegime, a.driftVersion]).localeCompare(
      JSON.stringify([b.accountType, b.m1Route, b.planBRoute, b.planBRegime, b.driftVersion])));
}

function selfTest() {
  const base = {
    account_type: 'LIVE', route: 'ABSTAIN', plan_route: 'TREND_CONTINUATION',
    direction: 'SELL', plan_admitted: 'false', execution_authority: 'NONE',
    drift_version: DRIFT, generic_drift_version: DRIFT,
    plan_drift: 'OUT_OF_DISTRIBUTION', generic_drift: 'NORMAL',
    candidate: { alignedEmaSeparationAtr: 0.8, alignedM15: -0.3, alignedMomentum1Atr: 0.5 },
    features: { version: VERSION, emaSeparation: 0.4, mtfStrength: 0, shortHorizonMomentumAtr: -0.5 },
  };
  const [g] = summarize([base, { ...base, plan_admitted: 'true',
    features: { ...base.features, emaSeparation: 0.9 } },
    { ...base, features: null }, { ...base, features: { ...base.features, mtfStrength: '0' } }]);
  assert.equal(g.evaluated, 4);
  assert.equal(g.outOfDistribution, 4);
  assert.equal(g.oodAndAdmitted, 1);
  assert.equal(g.authorized, 0);
  assert.equal(g.driftDisagreements, 4);
  assert.equal(g.featureComparable, 2);
  assert.equal(g.featureUnavailable, 2);
  assert.equal(g.emaMismatch, 1);
  assert.equal(g.mtfMismatch, 0);
  assert.equal(g.momentumMismatch, 0);
  assert.equal(summarize([base, { ...base, account_type: 'DEMO' }]).length, 2);
  assert.throws(() => summarize([{ ...base, account_type: 'PAPER' }]));
  const modern = { ...base, drift_version: CURRENT_DRIFT, generic_drift_version: CURRENT_DRIFT, plan_regime: 'ROLLOVER_RISK' };
  const byEpoch = summarize([base, modern, { ...modern, generic_drift_version: DRIFT }, { ...modern, plan_regime: 'TREND_WEAK' }, { ...modern, drift_version: 'unrecognized' }]);
  assert.equal(byEpoch.length, 4);
  const rollover = byEpoch.find(x => x.planBRegime === 'ROLLOVER_RISK' && x.driftVersion === CURRENT_DRIFT);
  assert.equal(rollover.evaluated, 2);
  assert.equal(rollover.admitted, 0);
  assert.equal(rollover.outOfDistribution, 2);
  assert.equal(rollover.comparableDrift, 1);
  assert.equal(rollover.crossVersionDriftUnavailable, 1);
  const unknown = byEpoch.find(x => x.driftVersion === 'UNKNOWN');
  assert.equal(unknown.driftStateUnavailable, 1);
  assert.equal(unknown.outOfDistribution, 0);
  assert.equal(unknown.comparableDrift, 0);
  console.log('drift-route cohort self-test passed');
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--self-test') return selfTest();
  const now = Date.now();
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !/^--since=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(args[0]))) {
    throw Error('EXPECTED_OPTIONAL_UTC_SINCE');
  }
  const since = args.length ? Date.parse(args[0].slice(8)) : now - 7200000;
  if (!Number.isFinite(since) || since > now || now - since > 43200000) throw Error('INVALID_WINDOW');
  const env = require('dotenv').parse(fs.readFileSync(path.resolve(__dirname, '../../.env')));
  const owner = env.VPS_FOREX_SCANNER_USER_ID;
  if (!/^[0-9a-f-]{36}$/i.test(owner || '')) throw Error('SCOPED_OWNER_NOT_CONFIGURED');
  const db = new (require('pg').Client)({
    host: env.DB_HOST, port: Number(env.DB_PORT || 5432), database: env.DB_NAME,
    user: env.DB_USER, password: env.DB_PASSWORD,
    ssl: env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    statement_timeout: 15000, connectionTimeoutMillis: 4000,
    application_name: 'irexpro_readonly_route_cohort_audit',
  });
  try {
    await db.connect();
    await db.query('BEGIN READ ONLY');
    const r = await db.query(`
      SELECT b.account_type,d.route,d.direction,d.execution_authority,
        d.governance->'multimodelEnsemble'->>'strategyRoute' plan_route,
        d.governance->'multimodelEnsemble'->>'regime' plan_regime,
        d.governance->'multimodelEnsemble'->>'paperAdmitted' plan_admitted,
        d.governance->'multimodelGovernance'->>'driftModelVersion' drift_version,
        d.governance->'genericGovernance'->>'driftModelVersion' generic_drift_version,
        d.governance->'multimodelGovernance'->>'driftState' plan_drift,
        d.governance->'genericGovernance'->>'driftState' generic_drift,
        d.candidate,d.governance->'oodResearchFeatures' features
      FROM trading.m1_tactical_decisions d
      JOIN broker.broker_connections b ON b.id=d.broker_connection_id AND b.user_id=d.user_id
      WHERE d.user_id=$1 AND b.broker_id='pepperstone-ctrader'
        AND b.provider_broker_identity='pepperstone' AND b.deleted_at IS NULL
        AND b.account_type IN ('DEMO','LIVE') AND d.evaluated_at >= $2 AND d.evaluated_at <= $3
      ORDER BY d.evaluated_at,d.id LIMIT $4`,
      [owner, new Date(since), new Date(now), MAX_ROWS + 1]);
    if (r.rows.length > MAX_ROWS) throw Error('WINDOW_TOO_LARGE');
    console.log(JSON.stringify({ since: new Date(since), until: new Date(now),
      rows: r.rows.length, researchOnly: true, modifiesExecution: false,
      interpretation: 'Plan B route labels are not proof of admission. Regimes and supported drift versions are separate cohorts; unknown evidence is not a healthy state. Different observation windows are not identical-market performance comparisons.',
      groups: summarize(r.rows) }, null, 2));
    await db.query('ROLLBACK');
  } finally { await db.end().catch(() => {}); }
}
if (require.main === module) main().catch(() => {
  console.error('READ_ONLY_ROUTE_COHORT_AUDIT_FAILED');
  process.exitCode = 1;
});
module.exports = { summarize };
