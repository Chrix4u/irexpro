'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseFingerprints,
  matchStranded,
  matchClosedTrades,
  checkPnlComposition,
  summarize,
  compareDecimal,
  normalizeDecimals,
  economicKey,
} = require('./verify-closed-demo-statement-match.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'pepperstone-demo-deal-fingerprints.csv');

test('parses synthetic statement fingerprints exactly (424 deals, 423 distinct keys)', () => {
  const rows = parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8'));
  assert.equal(rows.length, 424);
  assert.equal(new Set(rows.map(economicKey)).size, 423);
  // The single duplicated economics: two EURUSD 0.01-lot closes 0.7s apart.
  const dupes = rows.filter((r) => economicKey(r) === economicKey(rows[0]));
  assert.equal(dupes.length, 2);
  assert.equal(rows[0].symbol, 'EURUSD');
  assert.equal(rows[0].openingDirection, 'BUY');
  assert.equal(rows[0].closingDirection, 'SELL');
  assert.equal(rows[0].entry, '1.08423');
  assert.equal(rows[0].exit, '1.0842');
  assert.equal(rows[0].lots, '0.01');
});

test('exact decimal comparison has no float drift', () => {
  assert.equal(compareDecimal('2.8000', '2.8'), 0);
  assert.equal(compareDecimal('0.01', '0.0100'), 0);
  assert.equal(compareDecimal('150.040', '150.000'), 1);
  assert.equal(compareDecimal('-0.09', '-0.0900'), 0);
  assert.equal(compareDecimal('not-a-number', '1') , null);
  assert.equal(normalizeDecimals('2.8000'), '2.8');
  assert.equal(normalizeDecimals('-0.0900'), '-0.09');
  assert.equal(normalizeDecimals(null), null);
});

test('stranded close orders match the statement on the exact economic dimensions', () => {
  const statement = parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8')).slice(0, 5);
  const db = statement.slice(2, 4).map((s, i) => ({
    order_id: 'synthetic-' + i, instrument: s.symbol, trade_direction: s.openingDirection,
    order_direction: s.closingDirection, fill_price: s.entry, exit_price: s.exit,
    lot_size: s.lots, closed_at: s.day + 'T12:00:00Z',
  }));
  const m = matchStranded(db, statement);
  assert.equal(m.matched.length, 2);
  assert.equal(m.unmatched.length, 0);
  assert.equal(m.ambiguous.length, 0);
});

test('ambiguous duplicate-economics deals are reported, never silently matched', () => {
  const statement = parseFingerprints(
    'seq,symbol,opening_direction,closing_order_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
      '1,EURUSD,Buy,Sell,2025-09-08T08:00:00.000Z,1.08423,1.08420,0.01,-0.09\n' +
      '2,EURUSD,Buy,Sell,2025-09-08T08:00:00.652Z,1.08423,1.08420,0.01,-0.09\n',
  );
  const db = [
    { order_id: 'o-1', instrument: 'EURUSD', trade_direction: 'BUY', order_direction: 'SELL',
      fill_price: '1.08423', exit_price: '1.08420', lot_size: '0.01',
      closed_at: '2025-09-08T08:00:00.300Z' },
  ];
  const m = matchStranded(db, statement);
  assert.equal(m.ambiguous.length, 1);
  assert.equal(m.matched.length, 0);
});

test('mismatched exit price or lot size never matches (fail-closed, no nearest-guess)', () => {
  const statement = parseFingerprints(
    'seq,symbol,opening_direction,closing_order_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
      '1,USDJPY,Buy,Sell,2025-09-08T09:30:00.000Z,150.040,150.000,4,-130.67\n',
  );
  const wrongPrice = [
    { order_id: 'o-price', instrument: 'USDJPY', trade_direction: 'BUY', order_direction: 'SELL',
      fill_price: '150.040', exit_price: '150.100', lot_size: '4', closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  const wrongLots = [
    { order_id: 'o-lots', instrument: 'USDJPY', trade_direction: 'BUY', order_direction: 'SELL',
      fill_price: '150.040', exit_price: '150.000', lot_size: '3.9', closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  assert.equal(matchStranded(wrongPrice, statement).unmatched.length, 1);
  assert.equal(matchStranded(wrongLots, statement).unmatched.length, 1);
});

test('net P&L composition check is exact: realised + commission + swap == statement net', () => {
  const statement = parseFingerprints(
    'seq,symbol,opening_direction,closing_order_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
      '1,USDJPY,Buy,Sell,2025-09-08T09:30:00.000Z,150.040,150.000,4,-130.67\n',
  );
  const exact = [
    { id: 't-ok', instrument: 'USDJPY', direction: 'BUY', lot_size: '4', fill_price: '150.040',
      exit_price: '150.000', realised_pnl: '-106.67', commission: '-24.00', swap: '0',
      closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  const offByCent = [
    { id: 't-bad', instrument: 'USDJPY', direction: 'BUY', lot_size: '4', fill_price: '150.040',
      exit_price: '150.000', realised_pnl: '-106.66', commission: '-24.00', swap: '0',
      closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  assert.equal(checkPnlComposition(exact, statement).mismatches.length, 0);
  assert.equal(checkPnlComposition(offByCent, statement).mismatches.length, 1);
});

test('summary reports FULLY_MATCHED only when both directions and P&L composition reconcile', () => {
  const statement = parseFingerprints(
    'seq,symbol,opening_direction,closing_order_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
      '1,USDJPY,Buy,Sell,2025-09-08T09:30:00.000Z,150.040,150.000,4,-130.67\n',
  );
  const dbTrades = [
    { id: 't-1', instrument: 'USDJPY', direction: 'BUY', lot_size: '4', fill_price: '150.040',
      exit_price: '150.000', realised_pnl: '-106.67', commission: '-24.00', swap: '0',
      closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  const stranded = [
    { order_id: 'o-1', instrument: 'USDJPY', trade_direction: 'BUY', order_direction: 'SELL',
      fill_price: '150.040', exit_price: '150.000', lot_size: '4', closed_at: '2025-09-08T09:30:00.000Z' },
  ];
  const allGood = summarize({
    strandedMatch: matchStranded(stranded, statement),
    closedMatch: matchClosedTrades(dbTrades, statement),
    pnl: checkPnlComposition(dbTrades, statement),
    statementRows: statement,
    dbClosedCount: 1,
  });
  assert.equal(allGood.status, 'FULLY_MATCHED');
  assert.equal(allGood.readOnly, true);

  const noStrandedMatch = summarize({
    strandedMatch: { matched: [], unmatched: stranded, ambiguous: [] },
    closedMatch: matchClosedTrades(dbTrades, statement),
    pnl: checkPnlComposition(dbTrades, statement),
    statementRows: statement,
    dbClosedCount: 1,
  });
  assert.equal(noStrandedMatch.status, 'DISCREPANCY_REQUIRES_REVIEW');
});

test('self-test mode exercises the same matcher with fixtures (no database)', () => {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync('node', [path.join(__dirname, 'verify-closed-demo-statement-match.cjs'), '--self-test'], { encoding: 'utf-8' });
  assert.equal(JSON.parse(out).selfTest, 'SELFTEST_OK');
});

test('one statement row cannot be reused for two internal rows, nor vice versa', () => {
  const s = parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8'))[2];
  const trade = { id: 't1', instrument: s.symbol, direction: s.openingDirection, fill_price: s.entry, exit_price: s.exit, lot_size: s.lots, closed_at: `${s.day}T00:32:11Z` };
  const t2 = { ...trade, id: 't2' };
  const a = matchClosedTrades([trade, t2], [s]);
  assert.equal(a.matched.length, 0);
  assert.equal(a.ambiguousTrades.length, 2);
  assert.equal(a.ambiguousStatement.length, 1);
  const b = matchClosedTrades([trade], [s, { ...s }]);
  assert.equal(b.matched.length, 0);
  assert.equal(b.ambiguousStatement.length, 2);
  const order = { ...trade, order_id: 'o1', trade_direction: trade.direction, order_direction: s.closingDirection };
  const c = matchStranded([order, { ...order, order_id: 'o2' }], [s]);
  assert.equal(c.matched.length, 0);
  assert.equal(c.ambiguous.length, 2);
  assert.equal(matchStranded([{ ...order, closed_at: null }], [s]).unmatched.length, 1);
});

test('missing or invalid monetary evidence never produces a fully matched report', () => {
  const s = parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8'))[2];
  const trade = { id: 't1', instrument: s.symbol, direction: s.openingDirection, fill_price: s.entry, exit_price: s.exit, lot_size: s.lots, closed_at: `${s.day}T00:32:11Z`, realised_pnl: 'bad', commission: '0', swap: '0' };
  const pnl = checkPnlComposition([trade], [s]);
  assert.equal(pnl.checked, 0);
  assert.equal(pnl.missingEconomics.length, 1);
  assert.equal(summarize({ strandedMatch: matchStranded([], [s]), closedMatch: matchClosedTrades([trade], [s]), pnl, statementRows: [s], dbClosedCount: 1 }).status, 'DISCREPANCY_REQUIRES_REVIEW');
  assert.equal(compareDecimal('1.000000001', '1'), null);
});

test('P&L composition retains sub-eight-decimal differences instead of rounding them away', () => {
  const s = parseFingerprints('seq,symbol,opening_direction,closing_order_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n1,USDJPY,Buy,Sell,2025-09-08T09:30:00Z,150.04,150,4,-130.67\n')[0];
  const trade = { id: 't1', instrument: s.symbol, direction: s.openingDirection, fill_price: s.entry, exit_price: s.exit, lot_size: s.lots, closed_at: s.day + 'T12:00:00Z', realised_pnl: '-106.670000001', commission: '-24', swap: '0' };
  const pnl = checkPnlComposition([trade], [s]);
  assert.equal(pnl.checked, 1);
  assert.equal(pnl.mismatches.length, 1);
  assert.equal(checkPnlComposition([{ ...trade, swap: '0.000000001' }], [s]).mismatches.length, 0);

});

test('scientific notation from the statement is expanded exactly, with bounded exponent', () => {
  assert.equal(normalizeDecimals('-2.4E+2'), '-240');
  assert.equal(normalizeDecimals('1.230E-3'), '0.00123');
  assert.equal(normalizeDecimals('9007199254740993E+1'), '90071992547409930');
  assert.equal(normalizeDecimals('-0E+2'), '0');
  assert.equal(normalizeDecimals('1e999999999'), null);
  const statement = parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8'));
  assert.equal(statement.filter((row) => row.net === null).length, 0);
});

test('UTC date window and validated evidence snapshot do not change during queries', async (t) => {
  const { utcDayBoundary, inspect } = require('./verify-closed-demo-statement-match.cjs');
  assert.equal(utcDayBoundary('2026-11-10'), '2026-11-10T00:00:00.000Z');
  assert.equal(utcDayBoundary(null), null);
  assert.throws(() => utcDayBoundary('2026-02-30'), /INVALID_UTC_DAY/);
  assert.throws(() => utcDayBoundary('2026-11-10T05:00:00'), /INVALID_UTC_DAY/);
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'irexpro-snapshot-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const evidence = path.join(temp, 'private.csv');
  const synthetic = fs.readFileSync(FIXTURE, 'utf8');
  // A small mock-only input stands in for a private operator file.
  fs.writeFileSync(evidence, synthetic.split(/\r?\n/).slice(0, 2).join('\n') + '\n');
  const calls = [];
  const db = { query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql === 'BEGIN READ ONLY') fs.writeFileSync(evidence, synthetic);
    return { rows: [] };
  } };
  const connectionId = '00000000-0000-4000-8000-000000000001';
  const result = await inspect(db, { connectionId, broker: 'pepperstone-ctrader', from: '2026-11-10', to: '2026-11-24', fingerprints: evidence });
  assert.equal(result.report.statement.deals, 1, 'use only the snapshot validated before queries');
  const noSql = { query: async () => assert.fail('invalid evidence must not reach SQL') };
  await assert.rejects(inspect(noSql, { connectionId, fingerprints: FIXTURE }), /PRIVATE_EVIDENCE_OUTSIDE_CHECKOUT_REQUIRED/);
  await assert.rejects(inspect(noSql, { connectionId, fingerprints: evidence }), /KNOWN_SYNTHETIC_FIXTURE_NOT_BROKER_EVIDENCE/);
  assert.equal(calls[0].sql, 'BEGIN READ ONLY');
  for (const call of calls.slice(1, 3)) {
    assert.deepEqual(call.params, [connectionId, 'pepperstone-ctrader', '2026-11-10T00:00:00.000Z', '2026-11-24T00:00:00.000Z']);
    assert.match(call.sql, /b\.id = \$1::uuid/);
    assert.match(call.sql, /t\.closed_at >= \$3::timestamptz/);
    assert.match(call.sql, /t\.closed_at < \$4::timestamptz/);
  }
  assert.equal(calls.at(-1).sql, 'ROLLBACK');
  await assert.rejects(inspect(db, { from: '2026-11-24', to: '2026-11-10' }), /INVALID_UTC_WINDOW/);
});


test('missing or malformed broker connection refuses inspection before any SQL', async () => {
  const { inspect } = require('./verify-closed-demo-statement-match.cjs');
  const db = { query: async () => { assert.fail('no SQL allowed'); } };
  for (const connectionId of [undefined, '', 'all', 'invalid']) {
    await assert.rejects(inspect(db, { connectionId, fingerprints: FIXTURE }), /EXPLICIT_BROKER_CONNECTION_REQUIRED/);
  }
});

test('unmatched economic diagnostics classify a single difference without matching or settling', () => {
  const { summarizeUnmatchedEconomics } = require('./verify-closed-demo-statement-match.cjs');
  const statement = parseFingerprints(
    'symbol,opening_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
    'EURUSD,BUY,2026-01-03T12:00:00Z,1.1,1.2,1,10\n',
  );
  const trade = { id: 'synthetic', instrument: 'EURUSD', direction: 'BUY',
    closed_at: '2026-01-03T12:00:00Z', fill_price: '1.1', exit_price: '1.2', lot_size: '1' };
  const scenarios = [
    [{ fill_price: '1.11' }, 'DIFFERENT_ENTRY_PRICE'],
    [{ exit_price: '1.21' }, 'DIFFERENT_EXIT_PRICE'],
    [{ lot_size: '2' }, 'DIFFERENT_LOT_SIZE'],
    [{ closed_at: '2026-01-04T12:00:00Z' }, 'DIFFERENT_UTC_DAY'],
    [{ direction: 'SELL' }, 'DIFFERENT_DIRECTION'],
    [{ instrument: 'GBPUSD' }, 'DIFFERENT_INSTRUMENT'],
    [{ exit_price: null }, 'MISSING_OR_INVALID_EXIT_PRICE'],
    [{ closed_at: 'invalid' }, 'MISSING_OR_INVALID_UTC_DAY'],
    [{ fill_price: '1.11', lot_size: '2' }, 'NO_SINGLE_FIELD_CANDIDATE'],
  ];
  for (const [patch, reason] of scenarios) {
    const closedMatch = matchClosedTrades([{ ...trade, ...patch }], statement);
    assert.equal(closedMatch.matched.length, 0);
    assert.equal(closedMatch.unmatchedTrades.length, 1);
    assert.deepEqual(summarizeUnmatchedEconomics(closedMatch), {
      diagnosticOnly: true, statementDealsExamined: 1, unmatchedTradesExamined: 1,
      reasonCounts: { [reason]: 1 },
    });
  }
  const matched = matchClosedTrades([trade], statement);
  assert.equal(matched.matched.length, 1);
  assert.deepEqual(summarizeUnmatchedEconomics(matched).reasonCounts, {});
});

test('single-field diagnostic never chooses between competing candidate trades or deals', () => {
  const { summarizeUnmatchedEconomics } = require('./verify-closed-demo-statement-match.cjs');
  const statement = parseFingerprints(
    'symbol,opening_direction,closing_time_utc,entry_price,closing_price,closing_quantity_lots,net_usd\n' +
    'EURUSD,BUY,2026-01-03T12:00:00Z,1.1,1.2,1,10\n',
  );
  const trade = { id: 'synthetic', instrument: 'EURUSD', direction: 'BUY',
    closed_at: '2026-01-03T12:00:00Z', fill_price: '1.1', exit_price: '1.21', lot_size: '1' };
  const competingTrades = matchClosedTrades([trade, { ...trade, id: 'other' }], statement);
  assert.deepEqual(summarizeUnmatchedEconomics(competingTrades).reasonCounts, { AMBIGUOUS_SINGLE_FIELD_CANDIDATES: 1 });
  const competingDeals = matchClosedTrades([trade], [...statement, { ...statement[0] }]);
  assert.deepEqual(summarizeUnmatchedEconomics(competingDeals).reasonCounts, { AMBIGUOUS_SINGLE_FIELD_CANDIDATES: 2 });
  assert.equal(competingDeals.matched.length, 0);
});

test('accepts native UTC Deals CSV with nonbreaking-space quantity and balances', () => {
  const { parseStatementInput } = require('./verify-closed-demo-statement-match.cjs');
  const raw = [
    'Deals',
    'Symbol,Opening direction,Closing time (UTC+0),Entry price,Closing price,Closing quantity,Net USD,Balance USD',
    'EURUSD,Buy,03 Jan 2026 12:00:00.001,1.10,1.20,1.25\u00a0Lots,12.34,1\u00a0000.00',
    'GBPUSD,Sell,03 Jan 2026 13:00:00.002,1.20,1.10,0.5\u00a0Lots,-2.34,997.66',
    ',,,,,,10.00,',
    '',
    'Summary',
    'Deposit,Withdrawal,Total net,Equity',
  ].join('\r\n');
  const rows = parseStatementInput('\uFEFF' + raw);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].day, '2026-01-03');
  assert.equal(rows[0].lots, '1.25');
  assert.equal(rows[1].net, '-2.34');
  assert.match(rows[0].raw, /2026-01-03T12:00:00.001Z/);
  assert.equal(parseStatementInput(raw.replace('1.25\u00a0Lots', '1.25 Lots')).length, 2);
  assert.throws(() => parseStatementInput(raw.replace('10.00,', '10.01,')), /DEALS_TOTAL_MISMATCH/);
  assert.throws(() => parseStatementInput(raw.replace('03 Jan', '31 Feb')), /INVALID_DEAL_UTC_TIMESTAMP/);
  assert.throws(() => parseStatementInput(raw.replace('0.5\u00a0Lots', '0.5 Units')), /INVALID_DEAL_FORMAT/);
  assert.throws(() => parseStatementInput(raw.replace('1.10,1.20', '0,1.20')), /INVALID_DEAL_ECONOMICS/);
  assert.throws(() => parseStatementInput(raw.replace('Net USD', 'Net EUR')), /UNSUPPORTED_DEALS_HEADER/);
  assert.throws(() => parseStatementInput(raw.split('Summary')[0]), /INCOMPLETE_DEALS_SECTION/);
  assert.throws(() => parseStatementInput(raw.replace(',,,,,,10.00,', '')), /INCOMPLETE_DEALS_SECTION/);
  assert.deepEqual(parseStatementInput(fs.readFileSync(FIXTURE, 'utf-8')), parseFingerprints(fs.readFileSync(FIXTURE, 'utf-8')));
});


test('CLI rejects repository fixtures and copied synthetic evidence before database access', () => {
  const { readPrivateEvidence } = require('./private-statement-evidence.cjs');
  const os = require('node:os');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'irexpro-private-evidence-'));
  try {
    assert.throws(() => readPrivateEvidence(FIXTURE), /PRIVATE_EVIDENCE_OUTSIDE_CHECKOUT_REQUIRED/);
    const copied = path.join(temp, 'operator.csv');
    fs.writeFileSync(copied, '\uFEFF' + fs.readFileSync(FIXTURE, 'utf8').replace(/\n/g, '\r\n'));
    assert.throws(() => readPrivateEvidence(copied), /KNOWN_SYNTHETIC_FIXTURE_NOT_BROKER_EVIDENCE/);
    fs.writeFileSync(copied, 'operator-provided unverified text');
    assert.equal(readPrivateEvidence(copied).contents, 'operator-provided unverified text');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
