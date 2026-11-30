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

// 3. price-implied GROSS P&L (USD account; review finding 2: renamed —
//    it never included costs)
check('USD-quote long: 10 pips x 0.1 lot = $10',
  Math.abs(mod.priceImpliedGrossPnl({
    instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
    exitPrice: '1.10100', lotSize: '0.10',
  }) - 10.0) < 1e-9);
check('USD-quote short: -10 pips x 1 lot = -$100',
  Math.abs(mod.priceImpliedGrossPnl({
    instrument: 'GBPUSD', direction: 'SELL', fillPrice: '1.30000',
    exitPrice: '1.30100', lotSize: '1.00',
  }) + 100.0) < 1e-9);
check('USDJPY converts quote currency at exit',
  Math.abs(mod.priceImpliedGrossPnl({
    instrument: 'USDJPY', direction: 'BUY', fillPrice: '150.000',
    exitPrice: '150.100', lotSize: '0.10',
  }) - (0.100 * 0.10 * 100000 / 150.100)) < 1e-9);
check('USDCAD pip defect regression: 0.0001 pip family',
  Math.abs(mod.priceImpliedGrossPnl({
    instrument: 'USDCAD', direction: 'BUY', fillPrice: '1.36000',
    exitPrice: '1.36010', lotSize: '0.10',
  }) - (0.00010 * 0.10 * 100000 / 1.36010)) < 1e-9);
check('missing prices -> null', mod.priceImpliedGrossPnl({
  instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.1',
  exitPrice: null, lotSize: '0.1',
}) === null);

// 4. P&L semantics: gross reconciliation separated from net derivation
//    (review finding 2)
const grossRow = {
  instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
  exitPrice: '1.10100', lotSize: '0.10',
};
// (a) declared convention: realised_pnl is GROSS, costs signed separate
const semGross = mod.pnlSemantics({ ...grossRow, realisedPnl: '10.4',
  commission: '-0.35', swap: '0' });
check('gross-separate convention verified',
  semGross.semantics === 'GROSS_SEPARATE_SIGNED_COSTS'
  && semGross.grossReconciliation === 'MATCH'
  && semGross.composition === 'MATCH'
  && Math.abs(semGross.net - 10.05) < 1e-9);
check('composition INCOMPLETE_COSTS when commission/swap missing but gross matches',
  mod.pnlSemantics({ ...grossRow, realisedPnl: '10.0',
    commission: null, swap: null }).composition === 'INCOMPLETE_COSTS');
// (b) realised_pnl is NET with signed costs (costs large enough to
//     distinguish from the gross-separate convention)
const semNetSigned = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '-4.0', swap: '0' });
check('net-signed convention detected',
  semNetSigned.semantics === 'NET_SIGNED_COSTS'
  && semNetSigned.composition === 'MATCH'
  && Math.abs(semNetSigned.gross - 10.0) < 1e-9
  && Math.abs(semNetSigned.net - 6.0) < 1e-9);
// (c) realised_pnl is NET with positive commission magnitude
const semNetPos = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '4.0', swap: '0' });
check('net-positive-commission convention detected',
  semNetPos.semantics === 'NET_POSITIVE_COMMISSION'
  && semNetPos.composition === 'MATCH'
  && Math.abs(semNetPos.gross - 10.0) < 1e-9);
// no convention fits -> CONFLICT / MISMATCH
const semConflict = mod.pnlSemantics({ ...grossRow, realisedPnl: '5.0',
  commission: '-0.35', swap: '0' });
check('no-convention row is CONFLICT/MISMATCH',
  semConflict.semantics === 'CONFLICT'
  && semConflict.grossReconciliation === 'MISMATCH'
  && semConflict.composition === 'MISMATCH');
check('unverifiable prices reported',
  mod.pnlSemantics({ ...grossRow, realisedPnl: '10.0',
    fillPrice: null }).composition === 'UNVERIFIABLE_PRICES');

// 4b. evidence status per row (incomplete/conflicting fills surfaced)
check('evidence OK within 2 pips',
  mod.evidenceStatus({ ...grossRow, fillPrice: '1.10000',
    entryEvidenceFills: '1', entryEvidenceVwap: '1.10005' }, 'entry')
  === 'OK');
check('evidence MISMATCH beyond 2 pips',
  mod.evidenceStatus({ ...grossRow, fillPrice: '1.10000',
    entryEvidenceFills: '2', entryEvidenceVwap: '1.10040' }, 'entry')
  === 'MISMATCH');
check('evidence ABSENT without fills',
  mod.evidenceStatus({ ...grossRow, fillPrice: '1.10000',
    entryEvidenceFills: null, entryEvidenceVwap: null }, 'entry')
  === 'ABSENT');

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
check('COLUMNS carry actual execution economics + verified semantics',
  ['entryPrice', 'exitPrice', 'realizedPnlGross', 'commission', 'swap',
   'netPnlUsd', 'priceImpliedGrossPnlUsd', 'realisedPnlSemantics',
   'grossReconciliation', 'pnlComposition', 'accountCurrency',
   'maxFavorablePnl', 'maxAdversePnl', 'mfeMaeSource',
   'entryEvidenceVwap', 'entryEvidenceStatus', 'exitEvidenceStatus',
   'signalSource', 'externalProviderCode', 'executionAuthorityPath',
   'preEntryDecisionRoute'].every((c) => mod.COLUMNS.includes(c)));
check('the mislabelled impliedNetPnl column is gone',
  !mod.COLUMNS.includes('impliedNetPnl'));
check('schema version is 3', mod.SCHEMA_VERSION === 3);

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
// Review finding 3: decision linkage — exact intent link, instrument +
// direction match, freshness bound, intent-first ordering, linkage basis
check('decision join links by exact trade_intent_id first',
  sqlBoth.includes('d.trade_intent_id = t.trade_intent_id')
  && sqlBoth.includes("ORDER BY (d.trade_intent_id = t.trade_intent_id) DESC"));
check('contextual fallback requires instrument + direction match',
  sqlBoth.includes('d.instrument = t.instrument')
  && sqlBoth.includes('d.direction = t.direction'));
check('contextual fallback is bounded by the 300s freshness window',
  sqlBoth.includes(`INTERVAL '${mod.PRE_ENTRY_DECISION_MAX_LAG_S} seconds'`)
  && mod.PRE_ENTRY_DECISION_MAX_LAG_S === 300);
check('decision route uses the authoritative top-level column',
  sqlBoth.includes('d.route AS route')
  && !sqlBoth.includes("governance #>> '{multimodelEnsemble"));
check('linkage basis exported for provenance',
  sqlBoth.includes("'INTENT_LINKED'")
  && sqlBoth.includes("'CONTEXTUAL_5M'")
  && mod.COLUMNS.includes('preEntryDecisionLink'));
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
    accountCurrency: 'USD',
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
    preEntryDecisionLink: 'INTENT_LINKED',
  }, over);
}

const stats = mod.validateRows([baseRow({})]);
check('validateRows accepts a clean row',
  stats.rows === 1 && stats.pnlComposition.MATCH === 1
  && stats.pnlSemantics.GROSS_SEPARATE_SIGNED_COSTS === 1
  && stats.accountingComplete === 1 && stats.mfeMaePresent === 1
  && stats.mfeMaeSupported === 1);
check('evidence status counted ok',
  stats.evidenceStatus.entry_ok === 1
  && stats.evidenceStatus.exit_ok === 1);

const statsNoEv = mod.validateRows([baseRow({
  entryEvidenceFills: null, entryEvidenceVwap: null,
  exitEvidenceFills: null, exitEvidenceVwap: null,
})]);
check('absent ledger evidence counted, not fatal',
  statsNoEv.evidenceStatus.entry_absent === 1
  && statsNoEv.evidenceStatus.exit_absent === 1);

// 8b. MFE/MAE support requires a POSITIVE observation count (finding 2)
const statsNoObs = mod.validateRows([baseRow({
  pathObservationCount: 0,
})]);
check('MFE/MAE with zero observations is flagged unsupported',
  statsNoObs.mfeMaePresent === 1 && statsNoObs.mfeMaeSupported === 0
  && statsNoObs.mfeMaeUnsupported === 1);
const statsMissingObs = mod.validateRows([baseRow({
  pathObservationCount: null,
})]);
check('MFE/MAE with missing observations is flagged unsupported',
  statsMissingObs.mfeMaeUnsupported === 1);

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
abortCase('non-USD account currency aborts (finding 2)',
  [baseRow({ accountCurrency: 'EUR' })]);
abortCase('invalid path observation count aborts (finding 2)',
  [baseRow({ pathObservationCount: '-3' })]);
abortCase('pre-entry decision after the entry aborts (finding 3)',
  [baseRow({ preEntryDecisionAt: '2026-11-17T02:08:53.000Z' })]);
abortCase('pre-entry decision without a linkage basis aborts (finding 3)',
  [baseRow({ preEntryDecisionLink: '' })]);
abortCase('openedAt outside plausible bounds aborts',
  [baseRow({ openedAt: '2015-01-01T00:00:00Z',
             closedAt: '2015-01-01T01:00:00Z' })]);
abortCase('mismatch fraction above 10% aborts',
  Array.from({ length: 10 }, (_, i) => baseRow({
    tradeId: `t${i}`, realisedPnl: i < 2 ? '5.0' : '10.4',
  })));

// 8c. mismatch definition: rows that match NO sign convention count
abortCase('net-signed rows that match nothing abort as conflicts',
  Array.from({ length: 10 }, (_, i) => baseRow({
    tradeId: `n${i}`, realisedPnl: '3.0',
  })));

// ── review finding 4 (2026-11-30): CLI parsing, path resolution,
//    exclusive creation, symlink/overlap/overwrite guards ───────────────
const fsx = require('node:fs');
const os = require('node:os');

// 9. parseArgs: option VALUES must never be counted as positionals
const pa1 = mod.parseArgs(['user-1', 'conn-1', '--out-dir', '/tmp/x']);
check('flag value not counted as positional (the original bug)',
  pa1.error === undefined && pa1.userId === 'user-1'
  && pa1.connectionId === 'conn-1' && pa1.outDir === '/tmp/x');
check('--flag=value form accepted',
  mod.parseArgs(['u', 'c', '--keyring-dir=/tmp/k']).keyringDir === '/tmp/k');
check('both flags together parse',
  mod.parseArgs(['u', 'c', '--out-dir', '/a', '--keyring-dir', '/b'])
    .outDir === '/a');
check('defaults preserved without flags',
  mod.parseArgs(['u', 'c']).outDir === 'export-out'
  && mod.parseArgs(['u', 'c']).keyringDir === 'export-keyring');
check('unknown option rejected',
  mod.parseArgs(['u', 'c', '--evil', 'x']).error === 'UNKNOWN_OPTION:--evil');
check('missing option value rejected',
  mod.parseArgs(['u', 'c', '--out-dir']).error
  === 'MISSING_OPTION_VALUE:--out-dir');
check('wrong positional count rejected',
  mod.parseArgs(['u']).error === 'USAGE'
  && mod.parseArgs(['u', 'c', 'x']).error === 'USAGE');
check('positionals after -- are literal',
  mod.parseArgs(['--out-dir', '/a', '--', 'u', 'c']).userId === 'u');

// 10. path resolution: env file at apps/api/.env, repo root by marker
const tmpRoot = fsx.mkdtempSync(path.join(os.tmpdir(), 'irexpro-export-'));
const researchDir = path.join(tmpRoot, 'apps', 'api', 'scripts', 'research');
fsx.mkdirSync(researchDir, { recursive: true });
check('env path resolves to apps/api/.env (not apps/.env)',
  mod.resolveApiEnvPath(researchDir)
  === path.join(tmpRoot, 'apps', 'api', '.env'));
check('repo root NOT found without the marker',
  mod.resolveRepoRoot(researchDir) === null);
fsx.writeFileSync(path.join(tmpRoot, 'pnpm-workspace.yaml'), 'packages:\n');
check('repo root found by pnpm-workspace.yaml marker (4 levels up)',
  mod.resolveRepoRoot(researchDir) === tmpRoot);

// 11. out/keyring safety: repo containment, symlink escape, overlap
const repoRootReal = mod.resolveRepoRoot(researchDir);
// trap(): run fn with process.exit patched to throw, so the exporter's
// fail-closed aborts are observable without killing the test process.
function trap(fn) {
  const orig = process.exit;
  process.exit = (c) => { throw new Error(`EXIT:${c}`); };
  try { fn(); return null; } catch (e) { return e.message; }
  finally { process.exit = orig; }
}
const insideMsg = trap(() => mod.assertSafeExportDir('OUT',
  path.join(tmpRoot, 'exports'), repoRootReal));
check('out-dir inside repo rejected', insideMsg === 'EXIT:1');
const outsideDir = path.join(os.tmpdir(), 'irexpro-out-'
  + String(Math.random()).slice(2));
const okOut = trap(() => mod.assertSafeExportDir('OUT', outsideDir,
  repoRootReal));
check('out-dir outside repo accepted', okOut === null);
// symlink escape: /tmp/link-out -> <repo>/exports must be rejected
const linkOut = path.join(os.tmpdir(), 'irexpro-link-'
  + String(Math.random()).slice(2));
fsx.mkdirSync(path.join(tmpRoot, 'exports'), { recursive: true });
fsx.symlinkSync(path.join(tmpRoot, 'exports'), linkOut, 'dir');
const escMsg = trap(() => mod.assertSafeExportDir('OUT', linkOut,
  repoRootReal));
check('symlink escape into repo rejected', escMsg === 'EXIT:1');
// keyring/out overlap
const o1 = path.join(os.tmpdir(), 'a-parent-'
  + String(Math.random()).slice(2));
const o2 = path.join(o1, 'child');
const ovMsg = trap(() => mod.assertDisjointDirs(o1, o2));
check('keyring/out overlap rejected', ovMsg === 'EXIT:1');
const noOv = trap(() => mod.assertDisjointDirs(
  path.join(os.tmpdir(), 'x1'), path.join(os.tmpdir(), 'x2')));
check('disjoint dirs accepted', noOv === null);

// 12. exclusive creation + same-day overwrite rejection
const exclDir = path.join(os.tmpdir(), 'irexpro-excl-'
  + String(Math.random()).slice(2));
const created = mod.createExclusiveDir('OUT', exclDir);
check('exclusive dir created with 0700',
  created === fsx.realpathSync(exclDir)
  && (fsx.statSync(exclDir).mode & 0o777) === 0o700);
let eexist = null;
eexist = trap(() => mod.createExclusiveDir('OUT', exclDir));
check('re-creating the same dir aborts (no overwrite)',
  eexist === 'EXIT:1');
const f1 = path.join(exclDir, 'artifact.txt');
mod.writeNewRestricted(f1, 'v1');
check('file written 0600 via wx',
  (fsx.statSync(f1).mode & 0o777) === 0o600
  && fsx.readFileSync(f1, 'utf8') === 'v1');
let fileEexist = null;
try { mod.writeNewRestricted(f1, 'v2'); } catch (e) {
  fileEexist = e.code;
}
check('same-day file overwrite rejected with EEXIST',
  fileEexist === 'EEXIST' && fsx.readFileSync(f1, 'utf8') === 'v1');

// 13. repeatable-read read-only transaction snapshot
check('session setup forces REPEATABLE READ READ ONLY',
  mod.SESSION_SETUP_SQL.includes('ISOLATION LEVEL REPEATABLE READ')
  && mod.SESSION_SETUP_SQL.includes('READ ONLY'));
check('BEGIN is explicit REPEATABLE READ READ ONLY',
  mod.BEGIN_SQL === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

// 14. the real repo guards its own root (self-check on the checkout)
const realRepoRoot = mod.resolveRepoRoot(__dirname);
check('real checkout: repo root found above this test file',
  typeof realRepoRoot === 'string'
  && fsx.existsSync(path.join(realRepoRoot, 'pnpm-workspace.yaml'))
  && realRepoRoot === fsx.realpathSync(realRepoRoot));
check('real checkout: research dir is inside the found repo root',
  mod.isInsideRepo(fsx.realpathSync(__dirname), realRepoRoot));
check('real checkout: repo-scripts path is correctly rejected (the '
  + 'previously unguarded apps/-sibling escape)',
  trap(() => mod.assertSafeExportDir('OUT',
    path.join(realRepoRoot, 'scripts', 'evil-export'), realRepoRoot))
  === 'EXIT:1');

console.log();
if (failures.length) {
  console.log(`FAILED: ${failures.length} -> ${failures}`);
  process.exit(1);
}
console.log(`all ${passed} export tests passed`);
