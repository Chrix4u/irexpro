'use strict';

/**
 * Real-PostgreSQL regression for the exporter's decision-linkage lateral
 * (independent re-review of PR #885 @ f7b669da, item 3).
 *
 * Why a real database: PostgreSQL sorts NULLs FIRST under ORDER BY ... DESC,
 * so the previous `(d.trade_intent_id = t.trade_intent_id) DESC` let a
 * NULL-intent contextual decision beat an exact intent-linked one. A string
 * test cannot prove sort semantics; this test runs the exporter's ACTUAL
 * lateral (extracted verbatim from tradesSql) against seeded rows.
 *
 * Cases:
 *   T1  exact (older) vs newer NULL-intent contextual  -> INTENT_LINKED wins
 *   T2  intent id pointing at another instrument (anomaly) vs contextual
 *       -> contextual, anomaly never attributed
 *   T3  intent id with a direction mismatch           -> no decision at all
 *   T4  only a stale (>300 s) contextual decision     -> no decision
 *   T5  only a decision bound to ANOTHER intent          -> no decision
 *   REG the same seed under the OLD boolean ordering   -> contextual wins
 *       (proves this test would have caught the defect)
 *
 *   FULL tradesSql(true, true) on seeded broker/trade/order/ledger tables:
 *   COHORT  trades opened outside the frozen window or closed after the
 *           settlement cutoff are never selected ($3/$4/$5 bounds)
 *   LOTS    the fill-quantity lateral SUMs order_fill_evidence.quantity
 *           IN LOTS (0.15 + 0.15 = 0.30 vs lot_size 0.30)
 *
 * Runs ONLY when TEST_DATABASE_URL is set (CI provides a postgres service).
 * It refuses to run against a database that already has a `trading` schema
 * (never touch a real evidence database). Exits 0 with SKIP otherwise.
 *
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres \
 *     NODE_PATH=/tmp/pgtest/node_modules \
 *     node apps/api/scripts/research/v1_signal_history_export.pgtest.cjs
 */

const { Client } = require('pg');
const mod = require('./v1_signal_history_export.cjs');

let passed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`ok  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// The exporter's lateral, extracted VERBATIM from the real SQL text.
function extractLateral(sql) {
  const m = sql.match(/LEFT JOIN LATERAL \(\n    SELECT d\.route AS route,[\s\S]*?\n  \) td ON TRUE/);
  if (!m) throw new Error('LATERAL_NOT_FOUND');
  return m[0];
}

async function main() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    console.log('SKIP: TEST_DATABASE_URL not set (no PostgreSQL available)');
    return 0;
  }
  const lateral = extractLateral(mod.tradesSql(true, true));
  check('lateral extracted from the exporter SQL (real text, not a copy)',
    lateral.includes('FROM trading.m1_tactical_decisions d')
    && lateral.includes('LIMIT 1'));

  const client = new Client({ connectionString: url });
  await client.connect();
  let createdTrading = false;
  try {
    const existing = (await client.query(
      `SELECT to_regnamespace('trading') IS NOT NULL AS ok`)).rows[0].ok;
    if (existing) {
      console.log('REFUSED: database already has a `trading` schema — this '
        + 'test never runs against a real evidence database');
      return 2;
    }
    await client.query('CREATE SCHEMA trading');
    createdTrading = true;
    await client.query(`CREATE TABLE trading.trades (
      id text PRIMARY KEY, user_id text, broker_connection_id text,
      instrument text, direction text, opened_at timestamptz,
      trade_intent_id text)`);
    await client.query(`CREATE TABLE trading.m1_tactical_decisions (
      id serial PRIMARY KEY, user_id text, broker_connection_id text,
      trade_intent_id text, instrument text, direction text, route text,
      evaluated_at timestamptz)`);

    const U = 'user-pg', C = 'conn-pg';
    const ts = (s) => `2026-11-17T${s}Z`;
    await client.query(`INSERT INTO trading.trades
      (id, user_id, broker_connection_id, instrument, direction, opened_at, trade_intent_id)
      VALUES ('T1',$1,$2,'EURUSD','BUY',$3,'I1'),
             ('T2',$1,$2,'EURUSD','BUY',$4,'I2'),
             ('T3',$1,$2,'EURUSD','SELL',$5,'I3'),
             ('T4',$1,$2,'EURUSD','BUY',$6,'I4'),
             ('T5',$1,$2,'EURUSD','BUY',$7,'I5')`,
    [U, C, ts('10:00:00'), ts('11:00:00'), ts('12:00:00'), ts('13:00:00'),
      ts('14:00:00')]);
    const dec = (intent, inst, dir, route, at) => client.query(
      `INSERT INTO trading.m1_tactical_decisions
         (user_id, broker_connection_id, trade_intent_id, instrument, direction, route, evaluated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [U, C, intent, inst, dir, route, ts(at)]);
    // T1: exact is OLDER than the NULL-intent contextual (the NULLS FIRST trap)
    await dec('I1', 'EURUSD', 'BUY', 'EXACT_OLD', '09:30:00');
    await dec(null, 'EURUSD', 'BUY', 'CONTEXT_NEW', '09:59:30');
    // T2: intent id points at another instrument (anomaly) + a contextual
    await dec('I2', 'GBPUSD', 'BUY', 'ANOMALY', '10:59:00');
    await dec(null, 'EURUSD', 'BUY', 'CONTEXT', '10:58:00');
    // T3: intent id with a direction mismatch only
    await dec('I3', 'EURUSD', 'BUY', 'WRONG_DIR', '11:59:00');
    // T4: only a stale contextual (10 minutes old)
    await dec(null, 'EURUSD', 'BUY', 'STALE', '12:50:00');
    // T5: only a decision bound to ANOTHER intent
    await dec('OTHER', 'EURUSD', 'BUY', 'OTHER_INTENT', '13:59:00');

    const run = async (lat) => (await client.query(
      `SELECT t.id AS trade_id, td.route, td.link, td.evaluated_at
         FROM trading.trades t ${lat}
        ORDER BY t.id`, [U, C])).rows;

    const rows = await run(lateral);
    const by = Object.fromEntries(rows.map((r) => [r.trade_id, r]));
    check('T1 exact intent-linked decision beats a NEWER NULL-intent contextual',
      by.T1.link === 'INTENT_LINKED' && by.T1.route === 'EXACT_OLD',
      JSON.stringify(by.T1));
    check('T2 contextual returned when the intent id is an instrument anomaly',
      by.T2.link === 'CONTEXTUAL_5M' && by.T2.route === 'CONTEXT'
      && by.T2.route !== 'ANOMALY', JSON.stringify(by.T2));
    check('T3 intent id with a direction mismatch is never attributed',
      by.T3.link === null && by.T3.route === null, JSON.stringify(by.T3));
    check('T4 stale (>300 s) contextual decision is not attributed',
      by.T4.link === null, JSON.stringify(by.T4));
    check('T5 a decision bound to another intent is not contextual',
      by.T5.link === null, JSON.stringify(by.T5));
    check('every returned row carries an explicit linkage label',
      rows.every((r) => r.link === null || mod.DECISION_LINKS.has(r.link)));

    // Regression demonstration: the OLD boolean ordering on the same seed
    // lets the NULL-intent contextual win T1 — proving this test catches it.
    const oldLateral = lateral
      .replace(/ORDER BY CASE WHEN d\.trade_intent_id = t\.trade_intent_id\n\s+THEN 1 ELSE 0 END DESC,/,
        'ORDER BY (d.trade_intent_id = t.trade_intent_id) DESC,');
    check('old ordering variant actually differs from the exporter text',
      oldLateral !== lateral);
    const oldRows = await run(oldLateral);
    const oldT1 = oldRows.find((r) => r.trade_id === 'T1');
    check('REGRESSION PROOF: old boolean DESC ordering selected the contextual',
      oldT1.link === 'CONTEXTUAL_5M' && oldT1.route === 'CONTEXT_NEW',
      JSON.stringify(oldT1));

    // ── FULL tradesSql surface: frozen cohort bounds + LOTS quantities ──
    await client.query('CREATE SCHEMA IF NOT EXISTS broker');
    await client.query(`CREATE TABLE broker.broker_connections (
      id text PRIMARY KEY, user_id text, broker_id text, account_type text,
      status text, authorization_status text, deleted_at timestamptz, account_id text)`);
    await client.query(`CREATE TABLE trading.trade_intents (
      id text PRIMARY KEY, user_id text, broker_connection_id text,
      status text, timeframe text, model_version text, metadata jsonb)`);
    await client.query(`CREATE TABLE trading.orders (
      id text PRIMARY KEY, user_id text, trade_id text, direction text)`);
    await client.query(`CREATE TABLE trading.order_fill_evidence (
      id serial PRIMARY KEY, order_id text, broker_connection_id text,
      evidence_class text, quantity numeric, price numeric, provider_deal_id text)`);
    await client.query(`ALTER TABLE trading.trades
      ADD COLUMN IF NOT EXISTS broker_connection_id text,
      ADD COLUMN IF NOT EXISTS external_position_id text,
      ADD COLUMN IF NOT EXISTS closed_at timestamptz,
      ADD COLUMN IF NOT EXISTS status text,
      ADD COLUMN IF NOT EXISTS realised_pnl numeric,
      ADD COLUMN IF NOT EXISTS fill_price numeric,
      ADD COLUMN IF NOT EXISTS exit_price numeric,
      ADD COLUMN IF NOT EXISTS lot_size numeric,
      ADD COLUMN IF NOT EXISTS account_currency text,
      ADD COLUMN IF NOT EXISTS close_reason text,
      ADD COLUMN IF NOT EXISTS max_favorable_pnl numeric,
      ADD COLUMN IF NOT EXISTS max_adverse_pnl numeric,
      ADD COLUMN IF NOT EXISTS path_observation_count int,
      ADD COLUMN IF NOT EXISTS path_last_observed_at timestamptz,
      ADD COLUMN IF NOT EXISTS stop_loss numeric,
      ADD COLUMN IF NOT EXISTS take_profit numeric,
      ADD COLUMN IF NOT EXISTS trailing_stop_pips numeric,
      ADD COLUMN IF NOT EXISTS commission numeric,
      ADD COLUMN IF NOT EXISTS swap numeric`);
    await client.query(`INSERT INTO broker.broker_connections
      (id, user_id, broker_id, account_type, status, authorization_status)
      VALUES ('C','${U}','pepperstone-ctrader','DEMO','CONNECTED','AUTHORIZED')`);
    const intent = (id) => client.query(
      `INSERT INTO trading.trade_intents
         (id, user_id, broker_connection_id, status, timeframe, model_version, metadata)
       VALUES ($1,$2,'C','EXECUTED','M1','m1',$3)`,
      [id, U, JSON.stringify({
        signal_source: 'EXTERNAL_PROVIDER',
        external_provider_code: mod.ACTIVE_ENGINE,
        multimodel_execution_authority_path: 'PRIMARY_PLAN_B',
      })]);
    const trade = (id, opened, closed) => client.query(
      `INSERT INTO trading.trades (id, user_id, broker_connection_id,
         instrument, direction, opened_at, closed_at, trade_intent_id, status,
         realised_pnl, fill_price, exit_price, lot_size, account_currency,
         close_reason, path_observation_count, commission, swap)
       VALUES ($1,$2,'C','EURUSD','BUY',$3,$4,$5,'CLOSED',
               9.4, 1.10000, 1.10100, 0.30, 'USD', 'TAKE_PROFIT', 61,
               -0.70, 0.00)`,
      [id, U, opened, closed, `I-${id}`]);
    // frozen cohort: 2026-11-10T00:00Z .. 2026-11-29T22:30:00Z,
    // settlement cutoff 2026-11-30T00:00Z
    await intent('I-IN');
    await trade('IN', '2026-11-15T10:00:00Z', '2026-11-15T11:00:00Z');
    await intent('I-OUT');
    await trade('OUT', '2026-12-05T10:00:00Z', '2026-12-05T11:00:00Z'); // past end
    await intent('I-BEFORE');
    await trade('BEFORE', '2026-11-09T10:00:00Z', '2026-11-09T11:00:00Z'); // before start
    await intent('I-LATE');
    await trade('LATE', '2026-11-16T10:00:00Z', '2026-12-01T09:00:00Z');  // closed after cutoff
    // entry ledger: TWO partial fills IN LOTS (0.15 + 0.15 = 0.30)
    await client.query(`INSERT INTO trading.orders (id, user_id, trade_id, direction)
      VALUES ('O1','${U}','IN','BUY'), ('O2','${U}','IN','SELL')`);
    await client.query(`INSERT INTO trading.order_fill_evidence
        (order_id, broker_connection_id, evidence_class, quantity, price, provider_deal_id)
      VALUES ('O1','C','PROVIDER_DEAL',0.15,1.10000,'101'),
             ('O1','C','PROVIDER_DEAL',0.15,1.10001,'102'),
             ('O2','C','PROVIDER_DEAL',0.30,1.10100,'103')`);
    const full = (await client.query(mod.tradesSql(true, true), [
      U, 'C', '2026-11-10T00:00:00Z', '2026-11-29T22:30:00Z',
      '2026-11-30T00:00:00Z',
    ])).rows;
    check('FULL SQL: only the trade inside the frozen cohort and settled by '
      + 'the cutoff is selected',
      full.length === 1 && full[0].tradeId === 'IN',
      JSON.stringify(full.map((r) => r.tradeId)));
    const inRow = full[0];
    check('FULL SQL: native ledger identities remain exact and side-separated',
      inRow.entryEvidenceDealIds.join(',') === '101,102'
      && inRow.exitEvidenceDealIds.join(',') === '103');
    check('FULL SQL: entry ledger quantity is the SUM IN LOTS (0.15+0.15=0.30)',
      Number(inRow.entryEvidenceQtyLots) === 0.30
      && Number(inRow.exitEvidenceQtyLots) === 0.30
      && inRow.entryEvidenceFills === 2,
      JSON.stringify({ qty: inRow.entryEvidenceQtyLots,
                       fills: inRow.entryEvidenceFills }));
    check('FULL SQL: 0.30-lot ledger quantity equals lot_size 0.30 -> OK '
      + '(lots-vs-lots, no x100,000 unit mismatch)',
      mod.evidenceStatus(inRow, 'entry') === 'OK'
      && mod.evidenceStatus(inRow, 'exit') === 'OK');
    return failures.length ? 1 : 0;
  } finally {
    if (createdTrading) {
      try { await client.query('DROP SCHEMA trading CASCADE'); } catch { /* ignore */ }
      try { await client.query('DROP SCHEMA broker CASCADE'); } catch { /* ignore */ }
    }
    await client.end();
  }
}

if (require.main === module) {
  main().then((code) => {
    console.log();
    if (failures.length) {
      console.log(`FAILED: ${failures.length} -> ${failures}`);
      process.exit(1);
    }
    console.log(`all ${passed} PostgreSQL integration checks passed`);
    process.exit(code);
  }).catch((err) => {
    console.error(`PGTEST_ERROR(${mod.sanitizeError(err)})`);
    process.exit(1);
  });
}
