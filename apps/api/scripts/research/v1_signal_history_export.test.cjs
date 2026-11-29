'use strict';

/**
 * Tests for v1_signal_history_export.cjs (pure helper surface — no DB).
 * CI: node apps/api/scripts/research/v1_signal_history_export.test.cjs
 */

const { spawnSync } = require('node:child_process');
const assert = require('node:assert');
const path = require('node:path');

const mod = require('./v1_signal_history_export.cjs');

let passed = 0;
const failures = [];

function check(name, cond) {
  if (cond) {
    passed += 1;
    console.log(`ok  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL ${name}`);
  }
}

// 1. CSV escaping
check('esc quotes fields with commas/quotes/newlines',
  mod.esc('a,b') === '"a,b"' && mod.esc('say "hi"') === '"say ""hi"""'
  && mod.esc('plain') === 'plain' && mod.esc(null) === '');

// 2. numeric parsing
check('num parses finite numbers and rejects the rest',
  mod.num('1.5') === 1.5 && mod.num(null) === null
  && mod.num('') === null && mod.num('abc') === null
  && mod.num('NaN') === null);

// 3. price-implied net P&L (USD account)
check('USD-quote long: 10 pips x 0.1 lot = $10',
  Math.abs(mod.priceImpliedNetPnl({
    instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
    exitPrice: '1.10100', lotSize: '0.10',
  }) - 10.0) < 1e-9);
check('USD-quote short: -10 pips x 1 lot = -$100',
  Math.abs(mod.priceImpliedNetPnl({
    instrument: 'GBPUSD', direction: 'SELL', fillPrice: '1.30000',
    exitPrice: '1.30100', lotSize: '1.00',
  }) + 100.0) < 1e-9);
check('USDJPY converts quote currency at exit',
  Math.abs(mod.priceImpliedNetPnl({
    instrument: 'USDJPY', direction: 'BUY', fillPrice: '150.000',
    exitPrice: '150.100', lotSize: '0.10',
  }) - (0.100 * 0.10 * 100000 / 150.100)) < 1e-9);
check('USDCAD pip defect regression: 0.0001 pip family',
  Math.abs(mod.priceImpliedNetPnl({
    instrument: 'USDCAD', direction: 'BUY', fillPrice: '1.36000',
    exitPrice: '1.36010', lotSize: '0.10',
  }) - (0.00010 * 0.10 * 100000 / 1.36010)) < 1e-9);
check('missing prices -> null', mod.priceImpliedNetPnl({
  instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.1',
  exitPrice: null, lotSize: '0.1',
}) === null);

// 4. P&L composition checks
check('composition MATCH within tolerance',
  mod.pnlCompositionCheck({
    instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
    exitPrice: '1.10100', lotSize: '0.10', realisedPnl: '10.4',
    commission: '-0.35', swap: '0',
  }) === 'MATCH');
check('composition INCOMPLETE_COSTS when commission/swap missing',
  mod.pnlCompositionCheck({
    instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
    exitPrice: '1.10100', lotSize: '0.10', realisedPnl: '10.0',
    commission: null, swap: null,
  }) === 'INCOMPLETE_COSTS');
check('composition MISMATCH beyond tolerance',
  mod.pnlCompositionCheck({
    instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
    exitPrice: '1.10100', lotSize: '0.10', realisedPnl: '5.0',
    commission: '-0.35', swap: '0',
  }) === 'MISMATCH');

// 5. pseudonymization
const p1 = mod.pseudonymize('salt-a', 'trade', 'uuid-1');
check('pseudonym deterministic + prefixed',
  p1 === mod.pseudonymize('salt-a', 'trade', 'uuid-1') && p1.startsWith('T-')
  && p1.length === 18);
check('pseudonym differs across ids and salts',
  p1 !== mod.pseudonymize('salt-a', 'trade', 'uuid-2')
  && p1 !== mod.pseudonymize('salt-b', 'trade', 'uuid-1'));

// 6. exported schema: no raw identifiers in the CSV columns
check('COLUMNS carry pseudonyms, never raw ids',
  mod.COLUMNS.includes('tradeRef') && !mod.COLUMNS.includes('tradeId')
  && !mod.COLUMNS.some((c) => /userId|connectionId/i.test(c)));
check('COLUMNS carry actual execution economics',
  ['entryPrice', 'exitPrice', 'realizedPnlGross', 'commission', 'swap',
   'impliedNetPnl', 'pnlComposition', 'maxFavorablePnl', 'maxAdversePnl',
   'mfeMaeSource', 'entryEvidenceVwap', 'exitEvidenceVwap',
   'signalSource', 'externalProviderCode', 'executionAuthorityPath',
   'preEntryDecisionRoute'].every((c) => mod.COLUMNS.includes(c)));

// 7. SQL scope: Pepperstone DEMO, read-only intent, champion identity
const sqlBoth = mod.tradesSql(true, true);
check('trades SQL scoped to pepperstone-ctrader DEMO',
  sqlBoth.includes("bc.broker_id = 'pepperstone-ctrader'")
  && sqlBoth.includes("bc.account_type = 'DEMO'"));
check('trades SQL requires closed executed economics',
  sqlBoth.includes("t.status = 'CLOSED'") && sqlBoth.includes('AND t.exit_price IS NOT NULL')
  && sqlBoth.includes("ti.status = 'EXECUTED'"));
check('trades SQL carries fill-ledger + decision joins when available',
  sqlBoth.includes('trading.order_fill_evidence')
  && sqlBoth.includes("evidence_class = 'PROVIDER_DEAL'")
  && sqlBoth.includes('trading.m1_tactical_decisions'));
const sqlNone = mod.tradesSql(false, false);
check('trades SQL degrades to NULL evidence without the ledger',
  !sqlNone.includes('order_fill_evidence')
  && sqlNone.includes('AS "entryEvidenceFills"'));

// 8. validateRows: structural validation and statistics
function baseRow(over) {
  return Object.assign({
    tradeId: 't1', instrument: 'EURUSD', direction: 'BUY',
    openedAt: '2026-11-17T02:07:53.000Z',
    closedAt: '2026-11-17T03:07:53.000Z',
    fillPrice: '1.05000', exitPrice: '1.05100', lotSize: '0.10',
    realisedPnl: '9.4', commission: '-0.35', swap: '0',
    maxFavorablePnl: '12.0', maxAdversePnl: '3.0',
    pathObservationCount: 61, pathLastObservedAt: '2026-11-17T03:07:00Z',
    closeReason: 'TAKE_PROFIT', stopLoss: '1.04900', takeProfit: '1.05100',
    trailingStopPips: null, entryEvidenceFills: '1',
    entryEvidenceVwap: '1.05000', exitEvidenceFills: '1',
    exitEvidenceVwap: '1.05100', signalSource: 'EXTERNAL_PROVIDER',
    externalProviderCode: mod.ACTIVE_ENGINE,
    executionAuthorityPath: 'PRIMARY_PLAN_B', strategyRoute: 'TREND_CONTINUATION',
    decisionPolicyVersion: 'v1', modelVersion: 'm1', timeframe: 'M1',
    preEntryDecisionRoute: 'TREND_CONTINUATION',
    preEntryDecisionAt: '2026-11-17T02:07:00Z',
  }, over);
}

const stats = mod.validateRows([baseRow({})]);
check('validateRows accepts a clean row',
  stats.rows === 1 && stats.pnlComposition.MATCH === 1
  && stats.accountingComplete === 1 && stats.mfeMaePresent === 1);
check('evidence corroboration counted ok',
  stats.evidenceCorroboration.entry_ok === 1
  && stats.evidenceCorroboration.exit_ok === 1);

const statsNoEv = mod.validateRows([baseRow({
  entryEvidenceFills: null, entryEvidenceVwap: null,
  exitEvidenceFills: null, exitEvidenceVwap: null,
})]);
check('absent ledger evidence counted, not fatal',
  statsNoEv.evidenceCorroboration.entry_absent === 1
  && statsNoEv.evidenceCorroboration.exit_absent === 1);

// abort paths run in a subprocess (validateRows exits the process)
function abortCase(name, rows) {
  const script = `const m=require(${JSON.stringify(path.resolve(__dirname, 'v1_signal_history_export.cjs'))});`
    + `try{m.validateRows(${JSON.stringify(rows)})}catch(e){}`
    + `;console.log('NO_ABORT')`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  check(name, r.stdout.includes('NO_ABORT') === false
    && (r.stderr || '').includes('EXPORT_ABORTED'));
}
abortCase('duplicate trade id aborts',
  [baseRow({}), baseRow({})]);
abortCase('invalid direction aborts',
  [baseRow({ direction: 'LONG' })]);
abortCase('closed-before-opened aborts',
  [baseRow({ closedAt: '2026-11-17T01:00:00Z' })]);
abortCase('non-positive fill price aborts',
  [baseRow({ fillPrice: '0' })]);
abortCase('non-numeric commission aborts',
  [baseRow({ commission: 'n/a' })]);
abortCase('openedAt outside plausible bounds aborts',
  [baseRow({ openedAt: '2015-01-01T00:00:00Z',
             closedAt: '2015-01-01T01:00:00Z' })]);
abortCase('mismatch fraction above 10% aborts',
  Array.from({ length: 10 }, (_, i) => baseRow({
    tradeId: `t${i}`, realisedPnl: i < 2 ? '5.0' : '10.4',
  })));

console.log();
if (failures.length) {
  console.log(`FAILED: ${failures.length} -> ${failures}`);
  process.exit(1);
}
console.log(`all ${passed} export tests passed`);
