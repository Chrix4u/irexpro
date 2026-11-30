'use strict';

/**
 * Pure private-input comparator. No database or broker calls. A MATCH proves
 * equality with the provided evidence, not authenticity of a downloaded
 * statement. Only use an independently obtained native broker report.
 * Never return raw account, order, position or deal identifiers.
 */
const ID = /^[1-9]\d*$/;
const N = /^-?\d+(?:\.\d+)?$/;
const canonicalId = x => typeof x === 'string' && ID.test(x);
const decimal = x => typeof x === 'string' && N.test(x) && Number.isFinite(Number(x))
  ? Number(x) : null;
const timestamp = x => typeof x === 'string' && /Z$/.test(x)
  && Number.isFinite(Date.parse(x)) ? Date.parse(x) : null;
const near = (a, b, tol) => a !== null && b !== null && Math.abs(a-b) <= tol;
const num = x => x === null || x === undefined ? null : decimal(String(x));
const time = x => x instanceof Date ? x.getTime() : timestamp(x);

function comparePrivateBrokerDeals({ rows, report, scope, cohort, semantics }) {
  const result = {status: 'INCOMPLETE', selected: rows.length, matched: 0,
    blockers: {}, independentIdentityMatched: false,
    sourceAuthenticity: 'OPERATOR_MUST_VERIFY_ORIGINAL_BROKER_SOURCE'};
  const add = code => { result.blockers[code] = (result.blockers[code] || 0) + 1; };
  if (!report || report.artifact !== 'ctrader-private-native-deal-evidence-v1' ||
      report.brokerId !== 'pepperstone-ctrader' || report.accountType !== 'DEMO' ||
      report.currency !== 'USD' || !canonicalId(report.accountId) ||
      report.accountId !== String(scope.accountId) ||
      report.cohort?.entryStartUtc !== cohort.startIso ||
      report.cohort?.entryEndUtc !== cohort.endIso ||
      report.cohort?.settlementCutoffUtc !== cohort.cutoffIso ||
      !Array.isArray(report.positions) || !rows.length) {
    add('REPORT_SCOPE_OR_FORMAT_MISMATCH'); return result;
  }
  const byPosition = new Map();
  const allDeals = new Set();
  for (const p of report.positions) {
    if (!p || !canonicalId(p.positionId) || byPosition.has(p.positionId) ||
        !Array.isArray(p.entries) || !p.entries.length ||
        !Array.isArray(p.exits) || !p.exits.length) {
      add('INVALID_OR_DUPLICATE_BROKER_POSITION'); continue;
    }
    byPosition.set(p.positionId, p);
    for (const d of [...p.entries, ...p.exits]) {
      if (!d || !canonicalId(d.dealId) || allDeals.has(d.dealId)) {
        add('MISSING_OR_DUPLICATE_NATIVE_DEAL');
      } else allDeals.add(d.dealId);
    }
  }
  if (byPosition.size !== rows.length) add('SELECTED_POSITION_SET_SIZE_MISMATCH');
  const dbPositions = new Set();
  const dbDeals = new Set();
  for (const r of rows) {
    const id = r.nativePositionId;
    if (!canonicalId(id) || dbPositions.has(id)) {
      add('DB_POSITION_ID_MISSING_OR_AMBIGUOUS'); continue;
    }
    dbPositions.add(id);
    const p = byPosition.get(id);
    if (!p || p.instrument !== r.instrument || p.direction !== r.direction) {
      add('POSITION_OR_DIRECTION_MISMATCH'); continue;
    }
    const opposite = r.direction === 'BUY' ? 'SELL' : 'BUY';
    const entryIds = r.entryEvidenceDealIds, exitIds = r.exitEvidenceDealIds;
    if (!Array.isArray(entryIds) || !Array.isArray(exitIds) ||
        !entryIds.length || !exitIds.length ||
        [...entryIds,...exitIds].some(x => !canonicalId(x) || dbDeals.has(x)) ||
        new Set([...entryIds,...exitIds]).size !== entryIds.length + exitIds.length) {
      add('DB_NATIVE_DEAL_EVIDENCE_MISSING_OR_AMBIGUOUS'); continue;
    }
    for (const x of [...entryIds,...exitIds]) dbDeals.add(x);
    const sameIds = (ids, deals) => ids.length === deals.length &&
      ids.slice().sort().join(',') === deals.map(x=>x.dealId).sort().join(',');
    if (!sameIds(entryIds, p.entries) || !sameIds(exitIds, p.exits)) {
      add('NATIVE_DEAL_SET_MISMATCH'); continue;
    }
    const validDeal = (d, side) => d && d.positionId === id &&
      d.instrument === r.instrument && d.direction === side &&
      decimal(d.lots) > 0 && decimal(d.price) > 0 &&
      timestamp(d.executedAt) !== null;
    if (!p.entries.every(d=>validDeal(d,r.direction)) ||
        !p.exits.every(d=>validDeal(d,opposite))) {
      add('DEAL_GEOMETRY_OR_IDENTITY_MISMATCH'); continue;
    }
    const sum = (deals, field) => deals.reduce((a,d)=>a+decimal(d[field]),0);
    const vwap = deals => deals.reduce((a,d)=>a+decimal(d.lots)*decimal(d.price),0)
      / sum(deals,'lots');
    const opened = Math.min(...p.entries.map(d=>timestamp(d.executedAt)));
    const entryLast = Math.max(...p.entries.map(d=>timestamp(d.executedAt)));
    const closed = Math.max(...p.exits.map(d=>timestamp(d.executedAt)));
    const exitFirst = Math.min(...p.exits.map(d=>timestamp(d.executedAt)));
    if (opened < cohort.startMs || opened > cohort.endMs ||
        entryLast > exitFirst || closed > cohort.cutoffMs ||
        !near(opened,time(r.openedAt),999) || !near(closed,time(r.closedAt),999) ||
        !near(sum(p.entries,'lots'),num(r.lotSize),.00001) ||
        !near(sum(p.exits,'lots'),num(r.lotSize),.00001) ||
        !near(vwap(p.entries),num(r.fillPrice),.00000001) ||
        !near(vwap(p.exits),num(r.exitPrice),.00000001)) {
      add('POSITION_TIME_VOLUME_OR_PRICE_MISMATCH'); continue;
    }
    // Signed fees must be explicitly present on every entry and exit.
    // No default zero for missing fees; no inference from net totals.
    const all = [...p.entries,...p.exits];
    if (!all.every(d=>decimal(d.commission)!==null && decimal(d.swap)!==null) ||
        !p.exits.every(d=>decimal(d.grossPnl)!==null && decimal(d.netPnl)!==null)) {
      add('BROKER_COST_OR_PNL_MISSING'); continue;
    }
    // This format requires entry economics to be represented separately and
    // exit net to account for its own signed costs, not double-book entry fees.
    if (!p.exits.every(d=>near(decimal(d.netPnl),
        decimal(d.grossPnl)+decimal(d.commission)+decimal(d.swap),.005000001))) {
      add('BROKER_DEAL_NET_ARITHMETIC_MISMATCH'); continue;
    }
    const gross = sum(p.exits,'grossPnl');
    const commission = sum(all,'commission'), swap = sum(all,'swap');
    const net = gross+commission+swap;
    const actual = semantics(r);
    if (!actual || !near(gross,actual.gross,.005000001) ||
        !near(commission,num(r.commission),.005000001) ||
        !near(swap,num(r.swap),.005000001) ||
        !near(net,actual.net,.005000001)) {
      add('BROKER_POSITION_ECONOMICS_MISMATCH'); continue;
    }
    result.matched++;
  }
  for (const id of byPosition.keys()) if (!dbPositions.has(id)) add('EXTRA_BROKER_POSITION');
  result.independentIdentityMatched = !Object.keys(result.blockers).length &&
    result.matched === rows.length;
  result.status = result.independentIdentityMatched ? 'MATCHED_PROVIDED_REPORT' : 'INCOMPLETE';
  return result;
}

module.exports = {comparePrivateBrokerDeals};
