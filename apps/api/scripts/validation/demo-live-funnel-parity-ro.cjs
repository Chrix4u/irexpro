'use strict';
// Offline diagnostic only. No broker, DB, runtime imports or execution authority.
// Input rows must be independently exported from exact owner/account scopes,
// with identical observation windows. A matching slot is NOT proof of identical
// market inputs or evidence lineage. Differences warrant review, not admission.
const MAX_ROWS = 1500;
const INSTRUMENTS = new Set(['EURUSD','AUDUSD','USDCHF','USDCAD','USDJPY','GBPUSD']);
const STAGES = {
  plan_b_admitted: new Set([true,false]),
  plan_b_route: new Set(['TREND_CONTINUATION','EARLY_TRANSITION','CONFIRMED_REVERSAL','ABSTAIN']),
  route: new Set(['M1_TREND_CONTINUATION','M1_EARLY_TRANSITION','M1_CONFIRMED_REVERSAL','ABSTAIN']),
  primary_authority: new Set(['PRIMARY_PLAN_B','HIGH_CONVICTION_RESCUE','BLOCKED']),
  execution_authority: new Set(['BROKER_NATIVE','PAPER_ONLY_RESEARCH','NONE']),
};
function key(row) {
  if (!row || !INSTRUMENTS.has(row.instrument) ||
      !['BUY','SELL'].includes(row.direction) || typeof row.bar_time !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00(?:\.0{1,6})?Z$/.test(row.bar_time)) return null;
  const t = Date.parse(row.bar_time);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0,19) !== row.bar_time.slice(0,19)) return null;
  return [t,row.instrument,row.direction].join('|');
}
function index(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw Error('INVALID_OR_TRUNCATED_INPUT');
  const slots = new Map(), duplicates = new Set();
  let invalidRows = 0;
  for (const row of rows) {
    const k = key(row);
    if (k === null) { invalidRows++; continue; }
    if (slots.has(k)) duplicates.add(k);
    else slots.set(k,row);
  }
  return {slots,duplicates,invalidRows};
}
function value(row, stage) {
  let v = row[stage];
  if (stage === 'plan_b_admitted') {
    if (v === 'true') v = true;
    if (v === 'false') v = false;
  }
  return STAGES[stage].has(v) ? v : null;
}
function compareAccountFunnels({demo,live}) {
  const d = index(demo), l = index(live);
  const stageCounts = Object.fromEntries(Object.keys(STAGES).map(s=>[s,{
    equal:0,different:0,unknown:0,demoOnlyPrimary:0,liveOnlyPrimary:0,
  }]));
  let matched = 0, demoOnlySlots = 0, liveOnlySlots = 0, ambiguousSlots = 0;
  for (const k of new Set([...d.slots.keys(),...l.slots.keys()])) {
    if (d.duplicates.has(k) || l.duplicates.has(k)) { ambiguousSlots++; continue; }
    if (!d.slots.has(k)) { liveOnlySlots++; continue; }
    if (!l.slots.has(k)) { demoOnlySlots++; continue; }
    matched++;
    for (const s of Object.keys(STAGES)) {
      const x = value(d.slots.get(k),s), y = value(l.slots.get(k),s), c = stageCounts[s];
      if (x === null || y === null) { c.unknown++; continue; }
      if (x === y) c.equal++;
      else {
        c.different++;
        if (s === 'primary_authority') {
          if (x === 'PRIMARY_PLAN_B') c.demoOnlyPrimary++;
          if (y === 'PRIMARY_PLAN_B') c.liveOnlyPrimary++;
        }
      }
    }
  }
  return {
    diagnosticOnly:true, identicalMarketInputsProven:false, falseRejectionProven:false,
    matched, demoOnlySlots, liveOnlySlots, ambiguousSlots,
    invalidRows:{demo:d.invalidRows,live:l.invalidRows}, stageCounts,
  };
}
module.exports = {compareAccountFunnels};
