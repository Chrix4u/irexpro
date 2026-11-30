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

// 4. P&L classification (re-review 2026-11-30): ONE applied convention per
//    export; the declared production convention is the sole default and
//    is VERIFIED per row; no nearest-fit inference; no rebate inference.
const grossRow = {
  instrument: 'EURUSD', direction: 'BUY', fillPrice: '1.10000',
  exitPrice: '1.10100', lotSize: '0.10',
};
// (a) declared convention: realised_pnl is GROSS, costs signed separate
const semGross = mod.pnlSemantics({ ...grossRow, realisedPnl: '10.4',
  commission: '-0.35', swap: '0' });
check('declared convention verified; gross = realised, net = gross + costs',
  semGross.semantics === 'GROSS_SEPARATE_SIGNED_COSTS'
  && semGross.grossReconciliation === 'MATCH'
  && semGross.composition === 'MATCH'
  && Math.abs(semGross.gross - 10.4) < 1e-9
  && Math.abs(semGross.net - 10.05) < 1e-9
  && semGross.convention === 'GROSS_SEPARATE_SIGNED_COSTS');
check('composition INCOMPLETE_COSTS when commission/swap missing but gross matches',
  mod.pnlSemantics({ ...grossRow, realisedPnl: '10.0',
    commission: null, swap: null }).composition === 'INCOMPLETE_COSTS');
// (b) a NET-stored row is NOT inferred: under the declared convention it
//     is a CONVENTION_MISMATCH with blank gross/net (never "verified")
const semNetUnderDeclared = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '-4.0', swap: '0' });
check('net-stored row under the declared convention is a mismatch, not inferred',
  semNetUnderDeclared.semantics === 'CONVENTION_MISMATCH'
  && semNetUnderDeclared.grossReconciliation === 'MISMATCH'
  && semNetUnderDeclared.gross === null && semNetUnderDeclared.net === null);
// (c) the alternate convention verifies ONLY when named explicitly
const semNetSigned = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '-4.0', swap: '0' }, 'NET_SIGNED_COSTS');
check('alternate convention verifies only when named explicitly',
  semNetSigned.semantics === 'NET_SIGNED_COSTS'
  && semNetSigned.composition === 'MATCH'
  && Math.abs(semNetSigned.gross - 10.0) < 1e-9
  && Math.abs(semNetSigned.net - 6.0) < 1e-9);
// (d) a positive commission is NEVER converted into a rebate by inference
const semPosCommission = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '4.0', swap: '0' });
const semPosCommissionAlt = mod.pnlSemantics({ ...grossRow, realisedPnl: '6.0',
  commission: '4.0', swap: '0' }, 'NET_SIGNED_COSTS');
check('positive commission is never inferred as a rebate',
  semPosCommission.semantics === 'CONVENTION_MISMATCH'
  && semPosCommissionAlt.semantics === 'CONVENTION_MISMATCH'
  && !Object.keys(mod.PNL_CONVENTIONS).includes('NET_POSITIVE_COMMISSION'));
check('unknown convention falls back to the declared one',
  mod.pnlSemantics({ ...grossRow, realisedPnl: '10.0', commission: '0',
    swap: '0' }, 'SOMETHING_ELSE').convention
  === 'GROSS_SEPARATE_SIGNED_COSTS');
// no convention fits -> mismatch
const semConflict = mod.pnlSemantics({ ...grossRow, realisedPnl: '5.0',
  commission: '-0.35', swap: '0' });
check('no-convention row is CONVENTION_MISMATCH',
  semConflict.semantics === 'CONVENTION_MISMATCH'
  && semConflict.grossReconciliation === 'MISMATCH'
  && semConflict.composition === 'MISMATCH');
check('unverifiable prices reported',
  mod.pnlSemantics({ ...grossRow, realisedPnl: '10.0',
    fillPrice: null }).composition === 'UNVERIFIABLE_PRICES');
// disclosure: the alternate convention also fits when costs are small
check('alternate-convention ambiguity disclosed, not used to pick',
  mod.alternateConventionAlsoFits({ ...grossRow, realisedPnl: '10.4',
    commission: '-0.35', swap: '0' }, 'GROSS_SEPARATE_SIGNED_COSTS') === true
  && mod.alternateConventionAlsoFits({ ...grossRow, realisedPnl: '6.0',
    commission: '-4.0', swap: '0' }, 'NET_SIGNED_COSTS') === false);

// 4b. evidence status per row: complete fill QUANTITY IN LOTS + VWAP
//     (re-review #2: production stores fill quantities in LOTS —
//     order-fill-evidence.entity numeric 10,4; reconciliation assigns
//     lotSize directly. Production-realistic 0.3 / 1.66 lots.)
const evOk = { ...grossRow, fillPrice: '1.10000', entryEvidenceFills: '1',
  entryEvidenceQtyLots: '0.30', entryEvidenceVwap: '1.10005',
  lotSize: '0.30' };
check('evidence OK: ledger quantity 0.30 lots == lot size 0.30 within 2 pips',
  mod.evidenceStatus(evOk, 'entry') === 'OK');
check('production-realistic 1.66 lots OK (multi-fill ledger summed in lots)',
  mod.evidenceStatus({ ...evOk, lotSize: '1.66', entryEvidenceFills: '3',
    entryEvidenceQtyLots: '1.66' }, 'entry') === 'OK');
check('storage-scale tolerance: |0.3000 - 0.30005| <= 0.0001 lots is OK',
  mod.evidenceStatus({ ...evOk, entryEvidenceQtyLots: '0.30005' }, 'entry')
  === 'OK');
check('beyond the storage-scale tolerance is a MISMATCH',
  mod.evidenceStatus({ ...evOk, entryEvidenceQtyLots: '0.3002' }, 'entry')
  === 'MISMATCH');
check('evidence MISMATCH beyond 2 pips',
  mod.evidenceStatus({ ...evOk, entryEvidenceFills: '2',
    entryEvidenceVwap: '1.10040' }, 'entry') === 'MISMATCH'
  && mod.evidenceDefect({ ...evOk, entryEvidenceFills: '2',
    entryEvidenceVwap: '1.10040' }, 'entry') === 'VWAP');
check('partial ledger quantity (0.15 of 0.30 lots) is a MISMATCH',
  mod.evidenceStatus({ ...evOk, entryEvidenceQtyLots: '0.15' }, 'entry')
  === 'MISMATCH'
  && mod.evidenceDefect({ ...evOk, entryEvidenceQtyLots: '0.15' }, 'entry')
  === 'QTY_SHORT');
check('over-quantity ledger is a MISMATCH',
  mod.evidenceDefect({ ...evOk, lotSize: '0.30',
    entryEvidenceQtyLots: '1.66' }, 'entry') === 'QTY_OVER');
check('the OLD unit bug is gone: lots are never multiplied by 100,000',
  mod.evidenceStatus({ ...evOk, lotSize: '0.30',
    entryEvidenceQtyLots: '30000' }, 'entry') === 'MISMATCH');
check('evidence ABSENT without fills',
  mod.evidenceStatus({ ...grossRow, fillPrice: '1.10000',
    entryEvidenceFills: null, entryEvidenceQtyLots: null,
    entryEvidenceVwap: null }, 'entry') === 'ABSENT');
check('fill quantity unit and tolerance are exported constants',
  mod.FILL_QTY_UNIT === 'LOTS' && mod.FILL_QTY_ABS_TOL_LOTS === 0.0001);

// 4c. MFE/MAE validation (re-review): both extrema, observation time on the
//     path, realized gross inside the envelope
const pathRow = { ...grossRow, realisedPnl: '10.0', commission: '-0.35',
  swap: '0', openedAt: '2026-11-17T02:00:00Z',
  closedAt: '2026-11-17T03:00:00Z', maxFavorablePnl: '12.0',
  maxAdversePnl: '3.0', pathObservationCount: 61,
  pathLastObservedAt: '2026-11-17T02:59:00Z' };
const semPath = mod.pnlSemantics(pathRow);
check('supported path: both extrema, observation on the path, gross inside',
  mod.pathExcursionStatus(pathRow, semPath).supported === true);
check('observation time after the close is off-path -> unsupported',
  mod.pathExcursionStatus({ ...pathRow,
    pathLastObservedAt: '2026-11-17T04:30:00Z' }, semPath).reason
  === 'OBSERVATION_TIME_OFF_PATH');
check('partial extrema (MFE without MAE) -> unsupported',
  mod.pathExcursionStatus({ ...pathRow, maxAdversePnl: null },
    semPath).reason === 'PARTIAL_EXTREMA');
check('zero observations -> unsupported',
  mod.pathExcursionStatus({ ...pathRow, pathObservationCount: 0 },
    semPath).reason === 'MISSING_OBSERVATIONS');
check('realized gross above MFE -> inconsistent -> unsupported',
  mod.pathExcursionStatus({ ...pathRow, maxFavorablePnl: '8.0' },
    semPath).reason === 'GROSS_ABOVE_MFE');
check('no extrema at all -> nothing to support (null)',
  mod.pathExcursionStatus({ ...pathRow, maxFavorablePnl: null,
    maxAdversePnl: null }, semPath).supported === null);

// 4d. explicit paired-cohort policy (re-review)
check('verified + complete costs + lot + evidence OK -> eligible',
  mod.cohortEligibility(pathRow, semPath, 'OK', 'OK', false).eligible === true);
check('absent evidence eligible by default but flagged',
  mod.cohortEligibility(pathRow, semPath, 'ABSENT', 'ABSENT', false).reason
  === 'EVIDENCE_ABSENT'
  && mod.cohortEligibility(pathRow, semPath, 'ABSENT', 'OK', true).reason
  === 'FILL_EVIDENCE_ABSENT');
check('unverified P&L convention -> excluded by name',
  mod.cohortEligibility(pathRow, semConflict, 'OK', 'OK', false).reason
  === 'PNL_CONVENTION_UNVERIFIED');
check('incomplete costs -> excluded (a net is required for pairing)',
  mod.cohortEligibility({ ...pathRow, commission: null, swap: null },
    mod.pnlSemantics({ ...pathRow, commission: null, swap: null }),
    'OK', 'OK', false).reason === 'COSTS_INCOMPLETE');
check('missing lot size -> excluded (never a 0.1-lot fallback)',
  mod.cohortEligibility({ ...pathRow, lotSize: null },
    mod.pnlSemantics({ ...pathRow, lotSize: null }),
    'ABSENT', 'ABSENT', false).eligible === false);
check('fill evidence mismatch -> excluded',
  mod.cohortEligibility(pathRow, semPath, 'OK', 'MISMATCH',
    false).reason === 'FILL_EVIDENCE_MISMATCH');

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
   'entryEvidenceVwap', 'entryEvidenceQtyLots', 'entryEvidenceStatus',
   'exitEvidenceQtyLots', 'exitEvidenceStatus',
   'signalSource', 'externalProviderCode', 'executionAuthorityPath',
   'preEntryDecisionRoute'].every((c) => mod.COLUMNS.includes(c)));
check('the mislabelled impliedNetPnl column is gone',
  !mod.COLUMNS.includes('impliedNetPnl'));
check('fill-quantity columns name their unit (LOTS), no bare Qty column',
  mod.COLUMNS.includes('entryEvidenceQtyLots')
  && mod.COLUMNS.includes('exitEvidenceQtyLots')
  && !mod.COLUMNS.includes('entryEvidenceQty')
  && !mod.COLUMNS.includes('exitEvidenceQty'));
check('explicit per-row paired-cohort columns exported (re-review)',
  mod.COLUMNS.includes('pairedCohortEligible')
  && mod.COLUMNS.includes('cohortExclusionReason'));
check('schema version is 5', mod.SCHEMA_VERSION === 5);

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
check('fill-ledger lateral exports the complete fill quantity in LOTS '
  + '(production unit, re-review #2)',
  sqlBoth.includes('SUM(e.quantity) AS qty')
  && sqlBoth.includes('AS "entryEvidenceQtyLots"')
  && sqlBoth.includes('AS "exitEvidenceQtyLots"'));
check('frozen cohort bounds enforced in SQL ($3 start, $4 end, $5 cutoff)',
  sqlBoth.includes('t.opened_at >= $3::timestamptz')
  && sqlBoth.includes('t.opened_at <= $4::timestamptz')
  && sqlBoth.includes('t.closed_at <= $5::timestamptz'));
// Review finding 3 + re-review item 3: decision linkage — exact intent link
// first with instrument + direction on BOTH branches, contextual only for
// decisions with no intent of their own, CASE priority ordering (PostgreSQL
// sorts NULLs FIRST under DESC), linkage basis exported
check('decision join links by exact trade_intent_id first',
  sqlBoth.includes('d.trade_intent_id = t.trade_intent_id')
  && sqlBoth.includes('ORDER BY CASE WHEN d.trade_intent_id = t.trade_intent_id')
  && sqlBoth.includes('THEN 1 ELSE 0 END DESC'));
check('boolean DESC ordering is gone (NULLS FIRST defect)',
  !sqlBoth.includes('ORDER BY (d.trade_intent_id = t.trade_intent_id) DESC'));
check('instrument + direction match applies to BOTH linkage branches',
  (() => {
    const where = sqlBoth.slice(sqlBoth.indexOf('WHERE d.user_id = $1'),
      sqlBoth.indexOf('ORDER BY CASE WHEN d.trade_intent_id'));
    const i = where.indexOf('AND d.instrument = t.instrument');
    const j = where.indexOf('AND d.direction = t.direction');
    const or = where.indexOf('OR (');
    return i > 0 && j > 0 && i < or && j < or;   // before the OR block
  })());
check('contextual fallback only for decisions with NO intent of their own',
  sqlBoth.includes('d.trade_intent_id IS NULL'));
check('contextual fallback is bounded by the 300s freshness window',
  sqlBoth.includes(`INTERVAL '${mod.PRE_ENTRY_DECISION_MAX_LAG_S} seconds'`)
  && mod.PRE_ENTRY_DECISION_MAX_LAG_S === 300);
check('decision route uses the authoritative top-level column',
  sqlBoth.includes('d.route AS route')
  && !sqlBoth.includes("governance #>> '{multimodelEnsemble"));
check('linkage basis exported for provenance',
  sqlBoth.includes("'INTENT_LINKED'")
  && sqlBoth.includes("'CONTEXTUAL_5M'")
  && mod.COLUMNS.includes('preEntryDecisionLink')
  && [...mod.DECISION_LINKS].sort().join()
  === 'CONTEXTUAL_5M,INTENT_LINKED');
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
    entryEvidenceQtyLots: '0.10', entryEvidenceVwap: '1.05000',
    exitEvidenceFills: '1', exitEvidenceQtyLots: '0.10',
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
check('clean row enters the paired cohort; aggregate = verified economics',
  stats.cohort.eligible === 1 && stats.cohort.excluded === 0
  && Math.abs(stats.aggregate.gross - 9.4) < 1e-9
  && Math.abs(stats.aggregate.commission + 0.35) < 1e-9
  && Math.abs(stats.aggregate.net - 9.05) < 1e-9
  && stats.aggregate.rows === 1);

const statsNoEv = mod.validateRows([baseRow({
  entryEvidenceFills: null, entryEvidenceQtyLots: null, entryEvidenceVwap: null,
  exitEvidenceFills: null, exitEvidenceQtyLots: null, exitEvidenceVwap: null,
})]);
check('absent ledger evidence counted, not fatal',
  statsNoEv.evidenceStatus.entry_absent === 1
  && statsNoEv.evidenceStatus.exit_absent === 1);
check('absent evidence stays eligible by default but is counted',
  statsNoEv.cohort.eligible === 1
  && statsNoEv.cohort.evidenceAbsentEligible === 1);
const statsReqEv = mod.validateRows([baseRow({
  entryEvidenceFills: null, entryEvidenceQtyLots: null, entryEvidenceVwap: null,
  exitEvidenceFills: null, exitEvidenceQtyLots: null, exitEvidenceVwap: null,
})], { requireFillEvidence: true });
check('--require-fill-evidence excludes absent evidence by name',
  statsReqEv.cohort.eligible === 0
  && statsReqEv.cohort.exclusionReasons.FILL_EVIDENCE_ABSENT === 1);

// 8b. MFE/MAE support requires a POSITIVE observation count (finding 2)
const statsNoObs = mod.validateRows([baseRow({
  pathObservationCount: 0,
})]);
check('MFE/MAE with zero observations is flagged unsupported',
  statsNoObs.mfeMaePresent === 1 && statsNoObs.mfeMaeSupported === 0
  && statsNoObs.mfeMaeUnsupported === 1
  && statsNoObs.mfeMaeUnsupportedReasons.MISSING_OBSERVATIONS === 1);
const statsMissingObs = mod.validateRows([baseRow({
  pathObservationCount: null,
})]);
check('MFE/MAE with missing observations is flagged unsupported',
  statsMissingObs.mfeMaeUnsupported === 1);
const statsOffPath = mod.validateRows([baseRow({
  pathLastObservedAt: '2026-11-17T04:30:00Z',
})]);
check('MFE/MAE observation off the trade path is flagged unsupported',
  statsOffPath.mfeMaeUnsupported === 1
  && statsOffPath.mfeMaeUnsupportedReasons.OBSERVATION_TIME_OFF_PATH === 1);

// 8d. explicit paired-cohort exclusions (re-review)
const statsShort = mod.validateRows([baseRow({
  lotSize: '0.30',                    // production-realistic lot size
  realisedPnl: '29.4',                // gross for 0.30 lots (10 pips x $3/pip)
  entryEvidenceQtyLots: '0.15',       // partial ledger: 0.15 of 0.30 lots
  exitEvidenceQtyLots: '0.30',
})]);
check('partial fill-ledger quantity (0.15 of 0.30 lots) -> MISMATCH + exclusion',
  statsShort.evidenceStatus.entry_mismatch === 1
  && statsShort.evidenceDefects['entry:QTY_SHORT'] === 1
  && statsShort.cohort.excluded === 1
  && statsShort.cohort.exclusionReasons.FILL_EVIDENCE_MISMATCH === 1);
const statsNoLot = mod.validateRows([baseRow({ lotSize: null })]);
check('missing lot size -> explicit exclusion, no fallback',
  statsNoLot.cohort.exclusionReasons.LOT_SIZE_MISSING === 1
  && statsNoLot.cohort.eligible === 0);
const statsNoCost = mod.validateRows([baseRow({
  commission: null, swap: null,
})]);
check('incomplete costs -> explicit exclusion (no net to pair)',
  statsNoCost.cohort.exclusionReasons.COSTS_INCOMPLETE === 1);
// one mismatched row among twenty (5%, below the 10% abort threshold)
const statsConvMismatch = mod.validateRows([
  ...Array.from({ length: 19 }, (_, i) => baseRow({ tradeId: `c${i}` })),
  baseRow({ tradeId: 'bad', realisedPnl: '3.0' }),
]);
check('convention mismatch -> explicit exclusion, not exported as verified',
  statsConvMismatch.cohort.exclusionReasons.PNL_CONVENTION_UNVERIFIED === 1
  && statsConvMismatch.pnlComposition.MISMATCH === 1
  && statsConvMismatch.cohort.eligible === 19
  && statsConvMismatch.aggregate.rows === 19
  && Math.abs(statsConvMismatch.aggregate.net - 19 * 9.05) < 1e-9);
const statsMixed = mod.validateRows([
  baseRow({}), baseRow({ tradeId: 't2', lotSize: null }),
]);
check('aggregate covers eligible rows only (same denominator reported)',
  statsMixed.rows === 2 && statsMixed.cohort.eligible === 1
  && statsMixed.cohort.excluded === 1
  && statsMixed.aggregate.rows === 1);

// 8e. independent broker-report reconciliation on the IDENTICAL selected
//     trade set (re-review #2): recorded sums of all selected rows, the
//     matching rule disclosed, application DB sums never the report.
const agg = { rows: 2, rowsWithCompleteCosts: 2, rowsWithIncompleteCosts: 0,
              rowsWithRealised: 2, recordedGross: 20.0, commission: -0.7,
              swap: 0, recordedNet: 19.3 };
check('selection reconciliation passes within tolerance and discloses the '
  + 'matching rule (identical trade set, DB sums never the report)',
  (() => {
    const r = mod.reconcileAggregate(agg, { netUsd: 19.3, grossUsd: 20.0 });
    return r.net.pass === true && r.gross.pass === true
      && r.net.diff === 0
      && r.matching.includes('IDENTICAL selected trade set')
      && r.matching.includes('never the report')
      && r.netBasis.includes('2/2');
  })());
check('selection reconciliation tolerates $1 + 0.5% rounding',
  mod.reconcileAggregate(agg, { netUsd: 19.35 }).net.pass === true);
check('no broker report -> no reconciliation block',
  mod.reconcileAggregate(agg, {}) === null
  && mod.reconcileAggregate(agg, undefined) === null);
// a failing reconciliation aborts the export (fail-closed)
{
  const script = `const m=require(${JSON.stringify(path.resolve(__dirname, 'v1_signal_history_export.cjs'))});`
    + `try{m.reconcileAggregate(${JSON.stringify(agg)},{netUsd:100})}`
    + `catch(e){};console.log('NO_ABORT')`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  check('aggregate outside tolerance aborts (BROKER_RECONCILIATION_FAILED)',
    r.stdout.includes('NO_ABORT') === false
    && (r.stderr || '').includes('BROKER_RECONCILIATION_FAILED'));
}

// 8g. selection-level recorded aggregate (the set the broker report covers)
const statsSel = mod.validateRows([
  ...Array.from({ length: 19 }, (_, i) => baseRow({ tradeId: `g${i}` })),
  baseRow({ tradeId: 't2', commission: null, swap: null }),   // costs missing
  baseRow({ tradeId: 't3', realisedPnl: '3.0' }),             // unverified
]);
check('selected-rows aggregate carries recorded sums + completeness counts',
  statsSel.aggregateSelected.rows === 21
  && statsSel.aggregateSelected.rowsWithCompleteCosts === 20
  && statsSel.aggregateSelected.rowsWithIncompleteCosts === 1
  && statsSel.aggregateSelected.rowsWithRealised === 21
  && Math.abs(statsSel.aggregateSelected.recordedGross
              - (20 * 9.4 + 3.0)) < 1e-9
  && Math.abs(statsSel.aggregateSelected.recordedNet
              - (19 * 9.05 + (3.0 - 0.35))) < 1e-9);
check('paired-cohort aggregate stays separate from the selected aggregate',
  statsSel.aggregate.rows === 19
  && Math.abs(statsSel.aggregate.net - 19 * 9.05) < 1e-9);

// 8h. frozen cohort bounds re-checked per row (fail-closed JS guard)
const COHORT = { startMs: Date.parse('2026-11-10T00:00:00Z'),
                 endMs: Date.parse('2026-11-29T22:30:00Z'),
                 cutoffMs: Date.parse('2026-11-30T00:00:00Z') };
check('a row inside the frozen cohort and settled by the cutoff passes',
  mod.validateRows([baseRow({})], { cohort: COHORT }).rows === 1);
function abortCaseCohort(name, rows) {
  const script = `const m=require(${JSON.stringify(path.resolve(__dirname, 'v1_signal_history_export.cjs'))});`
    + `try{m.validateRows(${JSON.stringify(rows)},${JSON.stringify({ cohort: COHORT })})}catch(e){}`
    + `;console.log('NO_ABORT')`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  check(name, r.stdout.includes('NO_ABORT') === false
    && (r.stderr || '').includes('EXPORT_ABORTED'));
}
abortCaseCohort('entry before the frozen cohort start aborts',
  [baseRow({ openedAt: '2026-11-09T10:00:00Z',
             closedAt: '2026-11-09T11:00:00Z' })]);
abortCaseCohort('entry after the frozen cohort end aborts',
  [baseRow({ openedAt: '2026-11-29T23:00:00Z',
             closedAt: '2026-11-29T23:30:00Z' })]);
abortCaseCohort('trade closed after the settlement cutoff aborts',
  [baseRow({ openedAt: '2026-11-28T10:00:00Z',
             closedAt: '2026-12-01T09:00:00Z' })]);
check('a row inside the window and settled in time survives the cohort guard',
  (() => {
    const r = spawnSync(process.execPath, ['-e',
      `const m=require(${JSON.stringify(path.resolve(__dirname, 'v1_signal_history_export.cjs'))});`
      + `m.validateRows(${JSON.stringify([baseRow({})])},${JSON.stringify({ cohort: COHORT })});`
      + `console.log('PASS_THROUGH')`], { encoding: 'utf8' });
    return r.stdout.includes('PASS_THROUGH') === true;
  })());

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
abortCase('non-positive lot size aborts',
  [baseRow({ lotSize: '0' })]);
abortCase('non-USD account currency aborts (finding 2)',
  [baseRow({ accountCurrency: 'EUR' })]);
abortCase('invalid path observation count aborts (finding 2)',
  [baseRow({ pathObservationCount: '-3' })]);
abortCase('pre-entry decision after the entry aborts (finding 3)',
  [baseRow({ preEntryDecisionAt: '2026-11-17T02:08:53.000Z' })]);
abortCase('pre-entry decision without a linkage basis aborts (finding 3)',
  [baseRow({ preEntryDecisionLink: '' })]);
abortCase('unknown decision linkage label aborts (re-review item 3)',
  [baseRow({ preEntryDecisionLink: 'GUESSED' })]);
abortCase('contextual decision older than 300s aborts (temporal only)',
  [baseRow({ preEntryDecisionLink: 'CONTEXTUAL_5M',
             preEntryDecisionAt: '2026-11-17T02:00:00Z' })]);
check('decision link counts reported (exact vs contextual)',
  (() => {
    const s = mod.validateRows([
      baseRow({}), baseRow({ tradeId: 't2',
        preEntryDecisionLink: 'CONTEXTUAL_5M' }),
      baseRow({ tradeId: 't3', preEntryDecisionRoute: '',
        preEntryDecisionAt: null, preEntryDecisionLink: '' }),
    ]);
    return s.decisionLinkCounts.INTENT_LINKED === 1
      && s.decisionLinkCounts.CONTEXTUAL_5M === 1
      && s.decisionRoutePresent === 2;
  })());
abortCase('openedAt outside plausible bounds aborts',
  [baseRow({ openedAt: '2015-01-01T00:00:00Z',
             closedAt: '2015-01-01T01:00:00Z' })]);
abortCase('mismatch fraction above 10% aborts',
  Array.from({ length: 10 }, (_, i) => baseRow({
    tradeId: `t${i}`, realisedPnl: i < 2 ? '5.0' : '10.4',
  })));

// 8c. mismatch definition: rows that do not satisfy the applied convention
abortCase('rows satisfying no convention abort when above the threshold',
  Array.from({ length: 10 }, (_, i) => baseRow({
    tradeId: `n${i}`, realisedPnl: '3.0',
  })));

// 8f. abort logs never contain raw trade ids (re-review)
{
  const script = `const m=require(${JSON.stringify(path.resolve(__dirname, 'v1_signal_history_export.cjs'))});`
    + `try{m.validateRows([${JSON.stringify(baseRow({ tradeId: 'SECRET-UUID-42', direction: 'LONG' }))}])}`
    + `catch(e){}`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  check('abort logs never leak raw trade ids',
    (r.stderr || '').includes('SECRET-UUID-42') === false
    && (r.stderr || '').includes('EXPORT_ABORTED(INVALID_DIRECTION)'));
}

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

// 11. out/keyring safety: repo containment, trusted parent, symlink
//     escape, overlap on lexical AND resolved paths (re-review)
const repoRootReal = mod.resolveRepoRoot(researchDir);
// A PRIVATE trusted base outside the repo (mode 0700, owned by us): the
// exporter refuses shared /tmp-style parents for private evidence.
const trustedBase = fsx.mkdtempSync(path.join(
  path.dirname(mod.resolveRepoRoot(__dirname)), 'irexpro-export-test-'));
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
const outsideDir = path.join(trustedBase, 'out');
const okOut = trap(() => mod.assertSafeExportDir('OUT', outsideDir,
  repoRootReal));
check('out-dir outside repo under a private trusted parent accepted',
  okOut === null);
// shared world-writable parent (/tmp) is NOT trusted for private evidence
const tmpParent = trap(() => mod.assertSafeExportDir('OUT',
  path.join(os.tmpdir(), 'irexpro-out-should-be-refused'), repoRootReal));
check('world-writable parent (/tmp) rejected as untrusted',
  tmpParent === 'EXIT:1');
const missingParent = trap(() => mod.assertSafeExportDir('OUT',
  path.join(trustedBase, 'missing', 'deeper', 'out'), repoRootReal));
check('missing parent directory rejected (create the private parent first)',
  missingParent === 'EXIT:1');
// group/other-writable parent is rejected even when owned by us
const sharedParent = path.join(trustedBase, 'shared');
fsx.mkdirSync(sharedParent, { mode: 0o777 });
fsx.chmodSync(sharedParent, 0o777);
const sharedMsg = trap(() => mod.assertSafeExportDir('OUT',
  path.join(sharedParent, 'out'), repoRootReal));
check('group/other-writable parent rejected', sharedMsg === 'EXIT:1');
// symlink escape: <trusted>/link-out -> <repo>/exports must be rejected
const linkOut = path.join(trustedBase, 'link-out');
fsx.mkdirSync(path.join(tmpRoot, 'exports'), { recursive: true });
fsx.symlinkSync(path.join(tmpRoot, 'exports'), linkOut, 'dir');
const escMsg = trap(() => mod.assertSafeExportDir('OUT', linkOut,
  repoRootReal));
check('symlink escape into repo rejected', escMsg === 'EXIT:1');
// keyring/out overlap: lexical
const o1 = path.join(trustedBase, 'a-parent');
const o2 = path.join(o1, 'child');
const ovMsg = trap(() => mod.assertDisjointDirs(o1, o2));
check('keyring/out overlap rejected', ovMsg === 'EXIT:1');
// alias overlap: lexically disjoint, resolved overlapping (re-review)
fsx.mkdirSync(path.join(trustedBase, 'real', 'child'), { recursive: true });
// the sandbox umask may be 002 (dirs 0775): make the parent private so the
// alias test exercises ONLY the resolved-overlap rule
fsx.chmodSync(path.join(trustedBase, 'real'), 0o700);
fsx.symlinkSync(path.join(trustedBase, 'real'),
  path.join(trustedBase, 'alias'), 'dir');
const lexOut = path.join(trustedBase, 'real');
const lexKey = path.join(trustedBase, 'alias', 'child');
check('alias paths are lexically disjoint (so the old check passed them)',
  lexOut !== lexKey && !lexOut.startsWith(lexKey + path.sep)
  && !lexKey.startsWith(lexOut + path.sep));
const aliasMsg = trap(() => mod.assertDisjointDirs(
  fsx.realpathSync(lexOut), fsx.realpathSync(lexKey)));
check('alias paths rejected on the RESOLVED paths', aliasMsg === 'EXIT:1');
// and assertSafeExportDir returns the resolved path for the caller to use
let safeAlias = null;
const safeAliasErr = trap(() => {
  safeAlias = mod.assertSafeExportDir('KEYRING', lexKey, repoRootReal);
});
check('assertSafeExportDir exposes realAbs for resolved-path checks',
  safeAliasErr === null && safeAlias
  && safeAlias.realAbs === fsx.realpathSync(path.join(trustedBase, 'real',
    'child')));
const noOv = trap(() => mod.assertDisjointDirs(
  path.join(trustedBase, 'x1'), path.join(trustedBase, 'x2')));
check('disjoint dirs accepted', noOv === null);

// 12. exclusive creation (0700 at creation incl. ancestors) + overwrite
const exclDir = path.join(trustedBase, 'excl');
const created = mod.createExclusiveDir('OUT', exclDir);
check('exclusive dir created with 0700',
  created === fsx.realpathSync(exclDir)
  && (fsx.statSync(exclDir).mode & 0o777) === 0o700);
let eexist = null;
eexist = trap(() => mod.createExclusiveDir('OUT', exclDir));
check('re-creating the same dir aborts (no overwrite)',
  eexist === 'EXIT:1');
// nested: missing ancestors are created privately too
const nested = path.join(trustedBase, 'deep', 'a', 'b');
mod.createExclusiveDir('OUT', nested);
check('missing ancestors created with 0700 at creation (not umask default)',
  (fsx.statSync(path.join(trustedBase, 'deep')).mode & 0o777) === 0o700
  && (fsx.statSync(path.join(trustedBase, 'deep', 'a')).mode & 0o777) === 0o700
  && (fsx.statSync(nested).mode & 0o777) === 0o700);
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
// atomic completion marker
const atomDir = path.join(trustedBase, 'atomic');
mod.createExclusiveDir('OUT', atomDir);
const marker = path.join(atomDir, 'x.complete.json');
mod.writeAtomicRestricted(marker, '{"complete":true}\n');
check('atomic marker written 0600 with no temp file left behind',
  fsx.readFileSync(marker, 'utf8') === '{"complete":true}\n'
  && (fsx.statSync(marker).mode & 0o777) === 0o600
  && fsx.readdirSync(atomDir).filter((n) => n.includes('.tmp-')).length === 0);
check('atomic marker refuses to replace an existing marker (rename would '
  + 'silently overwrite on POSIX)',
  trap(() => mod.writeAtomicRestricted(marker, '{"complete":false}\n'))
  === 'EXIT:1'
  && fsx.readFileSync(marker, 'utf8') === '{"complete":true}\n');
// partial-dir cleanup removes only files + the empty dir
const partial = path.join(trustedBase, 'partial');
mod.createExclusiveDir('OUT', partial);
mod.writeNewRestricted(path.join(partial, 'a.csv'), 'x');
mod.writeNewRestricted(path.join(partial, 'b.manifest.json'), '{}');
mod.removePartialDir(partial);
check('removePartialDir removes a half-published export directory',
  !fsx.existsSync(partial));
// log hygiene: DB error details never survive sanitization
check('sanitizeError keeps only an error code class',
  mod.sanitizeError(Object.assign(new Error('connect ECONNREFUSED '
    + '10.0.0.5:5432 password=hunter2'), { code: 'ECONNREFUSED' }))
  === 'ECONNREFUSED'
  && mod.sanitizeError(new Error('password=hunter2 host=db.internal'))
  === 'UNKNOWN'
  && mod.sanitizeError(null) === 'UNKNOWN');

// 12b. env-file parser regression (whitespace / quoted values / CRLF)
{
  const env = { ALREADY: 'keep-me' };
  const n = mod.parseEnvFile([
    '# comment',
    '',
    'DB_HOST =  db.internal  ',
    'DB_PASSWORD="p@ss word # not a comment"',
    "DB_NAME='irexpro_dev'",
    'export DB_PORT=5432',
    'DB_USER=app_user   # trailing comment',
    'DB_SSL=true\r',
    'ALREADY=overwritten?',
    'not a valid line',
    'DB_EMPTY=',
  ].join('\n'), env);
  check('env parser: whitespace, quotes, CRLF, export prefix, comments',
    n === 7 && env.DB_HOST === 'db.internal'
    && env.DB_PASSWORD === 'p@ss word # not a comment'
    && env.DB_NAME === 'irexpro_dev' && env.DB_PORT === '5432'
    && env.DB_USER === 'app_user' && env.DB_SSL === 'true'
    && env.DB_EMPTY === '');
  check('env parser never overrides an existing environment value',
    env.ALREADY === 'keep-me');
}

// 12c. CLI: convention governance, broker-report numbers, boolean flag
check('boolean flag takes no value and does not shift positionals',
  (() => {
    const p = mod.parseArgs(['u', 'c', '--require-fill-evidence']);
    return p.error === undefined && p.requireFillEvidence === true;
  })());
check('boolean flag consumes nothing (next token is a positional)',
  mod.parseArgs(['--require-fill-evidence', 'u', 'c']).userId === 'u');
check('pnl-convention + provenance parse',
  mod.parseArgs(['u', 'c', '--pnl-convention', 'NET_SIGNED_COSTS',
    '--pnl-convention-provenance', 'doc/ref.md']).pnlConvention
  === 'NET_SIGNED_COSTS');
check('broker report numbers parse; defaults are declared convention',
  (() => {
    const p = mod.parseArgs(['u', 'c', '--broker-report-net-usd', '-123.45',
      '--broker-report-gross-usd=100']);
    return p.brokerReportNetUsd === '-123.45'
      && p.brokerReportGrossUsd === '100'
      && p.pnlConvention === 'GROSS_SEPARATE_SIGNED_COSTS'
      && p.requireFillEvidence === false;
  })());
check('declared convention is the only one without provenance',
  Object.entries(mod.PNL_CONVENTIONS)
    .filter(([, v]) => !v.requiresProvenance).map(([k]) => k)
    .join() === 'GROSS_SEPARATE_SIGNED_COSTS');

// 12d. frozen cohort bounds: REQUIRED, parsed, validated (re-review #2)
check('cohort flags parse (ISO and epoch forms)',
  mod.parseArgs(['u', 'c', '--cohort-start', '2026-11-10T00:00:00Z',
    '--cohort-end', '1795991400']).cohortEnd === '1795991400'
  && mod.parseArgs(['u', 'c', '--cohort-start=2026-11-10T00:00:00Z',
    '--cohort-end=2026-11-29T22:30:00Z', '--settlement-cutoff',
    '2026-11-30T00:00:00Z']).settlementCutoff === '2026-11-30T00:00:00Z');
const frozenCohort = mod.resolveCohort({
  cohortStart: '2026-11-10T00:00:00Z', cohortEnd: '2026-11-29T22:30:00Z',
  settlementCutoff: '2026-11-30T00:00:00Z',
}, Date.parse('2026-11-30T01:00:00Z'));
check('resolveCohort derives the frozen window (start < end <= cutoff)',
  frozenCohort.startMs === Date.parse('2026-11-10T00:00:00Z')
  && frozenCohort.endMs === Date.parse('2026-11-29T22:30:00Z')
  && frozenCohort.cutoffMs === Date.parse('2026-11-30T00:00:00Z')
  && frozenCohort.startIso === '2026-11-10T00:00:00.000Z');
check('settlement cutoff is required (no time-dependent replay population)',
  mod.resolveCohort({ cohortStart: '2026-11-10T00:00:00Z',
    cohortEnd: '2026-11-10T01:00:00Z' }).error
  === 'MISSING_COHORT_BOUND:--settlement-cutoff');
check('future settlement cutoff fails closed',
  mod.resolveCohort({ cohortStart: '2026-11-10T00:00:00Z',
    cohortEnd: '2026-11-29T22:30:00Z',
    settlementCutoff: '2026-12-01T00:00:00Z' },
    Date.parse('2026-11-30T00:00:00Z')).error
  === 'SETTLEMENT_CUTOFF_IN_FUTURE');
const fullEconomics = {
  aggregateSelected: {rows: 2, rowsWithCompleteCosts: 2,
    rowsWithIncompleteCosts: 0, rowsWithRealised: 2},
  cohort: {eligible: 2, excluded: 0, evidenceAbsentEligible: 0},
};
const matchingTotals = {net: {pass: true}, gross: {pass: true}};
check('matching totals alone never certify independent deal identity',
  !mod.certifyPairedClaim(fullEconomics, matchingTotals).eligible &&
  mod.certifyPairedClaim(fullEconomics, matchingTotals).blockers.includes(
    'INDEPENDENT_BROKER_DEAL_IDENTITY_MATCH_UNVERIFIED'));
check('incomplete costs and missing fill evidence are separate blockers',
  (() => {
    const result = mod.certifyPairedClaim({
      aggregateSelected: {...fullEconomics.aggregateSelected,
        rowsWithCompleteCosts: 1, rowsWithIncompleteCosts: 1},
      cohort: {eligible: 1, excluded: 1, evidenceAbsentEligible: 1},
    }, matchingTotals);
    return !result.eligible &&
      result.blockers.includes('INCOMPLETE_SELECTED_ECONOMICS') &&
      result.blockers.includes('INCOMPLETE_PAIRED_COHORT_OR_FILL_EVIDENCE');
  })());
check('even a complete provided report match is not proof of source authenticity',
  (() => {
    const r = mod.certifyPairedClaim(fullEconomics, matchingTotals,
      { independentIdentityMatched: true });
    return !r.eligible && r.independentDealIdentityMatched === true &&
      r.blockers.includes('INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED');
  })());
check('net-only reconciliation is insufficient',
  mod.certifyPairedClaim(fullEconomics, {net: {pass: true}}).blockers.includes(
    'INDEPENDENT_GROSS_AND_NET_TOTALS_REQUIRED'));
check('missing cohort bounds are rejected (bounds are REQUIRED)',
  mod.resolveCohort({ cohortStart: '', cohortEnd: '' }).error
  === 'MISSING_COHORT_BOUND:--cohort-start'
  && mod.resolveCohort({ cohortStart: '2026-11-10T00:00:00Z',
    cohortEnd: '' }).error === 'MISSING_COHORT_BOUND:--cohort-end');
check('end must be after start',
  mod.resolveCohort({ cohortStart: '2026-11-29T22:30:00Z',
    cohortEnd: '2026-11-10T00:00:00Z' }).error
  === 'COHORT_END_NOT_AFTER_START');
check('settlement cutoff before the cohort end is rejected',
  mod.resolveCohort({ cohortStart: '2026-11-10T00:00:00Z',
    cohortEnd: '2026-11-29T22:30:00Z',
    settlementCutoff: '2026-11-28T00:00:00Z' }, Date.parse('2026-11-30T01:00:00Z')).error
  === 'SETTLEMENT_CUTOFF_BEFORE_COHORT_END');
check('malformed timestamps are rejected',
  mod.resolveCohort({ cohortStart: 'not-a-date',
    cohortEnd: '2026-11-29T22:30:00Z' }).error
  === 'INVALID_TIMESTAMP:--cohort-start:not-a-date');
check('epoch-seconds bounds parse (the cohort-freeze.json form)',
  mod.resolveCohort({ cohortStart: '1794268800', cohortEnd: '1795991400',
    settlementCutoff: '1796016000' }, 1796016000000).endMs === 1795991400000);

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

// 15. the repository refuses export artifacts by name (re-review): no CSV,
//     manifest, sidecar, completion marker or keyring can be committed
{
  const gi = fsx.readFileSync(path.join(realRepoRoot, '.gitignore'), 'utf8');
  const lines = new Set(gi.split(/\r?\n/).map((l) => l.trim()));
  check('.gitignore blocks exporter output dirs and artifacts',
    lines.has('export-out/') && lines.has('export-keyring/')
    && lines.has('v1_demo_trade_history_*')
    && lines.has('pseudonym-map.json') && lines.has('*.key'));
  // and git itself agrees for sample paths (every path must be ignored)
  const samples = ['export-out/v1_demo_trade_history_20261130.csv',
    'export-keyring/pseudonym-map.json',
    'export-keyring/pseudonym.key',
    'data/v1-demo-trade-history/v1_demo_trade_history_20261130.complete.json'];
  let allIgnored = true;
  for (const s of samples) {
    const probe = spawnSync('git', ['-C', realRepoRoot, 'check-ignore', '-q', s]);
    if (probe.status !== 0) allIgnored = false;
  }
  check('git check-ignore confirms every export artifact is ignored',
    allIgnored);
}

// cleanup of the private test base
fsx.rmSync(trustedBase, { recursive: true, force: true });
fsx.rmSync(tmpRoot, { recursive: true, force: true });

console.log();
if (failures.length) {
  console.log(`FAILED: ${failures.length} -> ${failures}`);
  process.exit(1);
}
console.log(`all ${passed} export tests passed`);
