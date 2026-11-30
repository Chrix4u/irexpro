'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { comparePrivateBrokerDeals } = require('./v2_broker_deal_match.cjs');

function sample() {
  const startIso = '2026-11-10T00:00:00.000Z';
  const endIso = '2026-11-29T22:30:00.000Z';
  const cutoffIso = '2026-11-30T00:00:00.000Z';
  const opened = '2026-11-15T10:00:00.000Z', closed = '2026-11-15T11:00:00.000Z';
  const row = { nativePositionId:'101', instrument:'EURUSD',direction:'BUY',
    openedAt:opened, closedAt:closed, lotSize:'0.1000',
    fillPrice:'1.10000', exitPrice:'1.10100', realisedPnl:'10.00',
    commission:'-0.60',swap:'0.00',entryEvidenceDealIds:['201','202'],
    exitEvidenceDealIds:['203'] };
  const entry = { positionId:'101', instrument:'EURUSD', direction:'BUY',
    executedAt:opened, lots:'0.05', price:'1.10000', commission:'-0.15',swap:'0' };
  const exit = { positionId:'101', instrument:'EURUSD',direction:'SELL',
    executedAt:closed, lots:'0.10', price:'1.10100',commission:'-0.30',swap:'0',
    grossPnl:'10.00',netPnl:'9.70',dealId:'203' };
  return { rows:[row],scope:{accountId:'999'},
    cohort:{startIso,endIso,cutoffIso,startMs:Date.parse(startIso),
      endMs:Date.parse(endIso),cutoffMs:Date.parse(cutoffIso)},
    report:{artifact:'ctrader-private-native-deal-evidence-v1',
      brokerId:'pepperstone-ctrader',accountType:'DEMO',currency:'USD',accountId:'999',
      cohort:{entryStartUtc:startIso,entryEndUtc:endIso,settlementCutoffUtc:cutoffIso},
      positions:[{positionId:'101',instrument:'EURUSD',direction:'BUY',
        entries:[{...entry,dealId:'201'},{...entry,dealId:'202'}],exits:[exit]}]},
    semantics:r=>({gross:Number(r.realisedPnl),net:Number(r.realisedPnl)+Number(r.commission)+Number(r.swap)}) };
}
test('exact native deal sets and signed component economics match, not source authenticity',()=>{
  const r=comparePrivateBrokerDeals(sample());
  assert.equal(r.status,'MATCHED_PROVIDED_REPORT');assert.equal(r.matched,1);
  assert.equal(r.independentIdentityMatched,true);
  assert.equal(r.sourceAuthenticity,'OPERATOR_MUST_VERIFY_ORIGINAL_BROKER_SOURCE');
});
for(const [name, mutate, blocker] of [
  ['different account',x=>x.report.accountId='998','REPORT_SCOPE_OR_FORMAT_MISMATCH'],
  ['different cutoff',x=>x.report.cohort.settlementCutoffUtc=x.cohort.endIso,'REPORT_SCOPE_OR_FORMAT_MISMATCH'],
  ['coincidental totals, wrong closing deal',x=>x.report.positions[0].exits[0].dealId='9999','NATIVE_DEAL_SET_MISMATCH'],
  ['missing costs',x=>delete x.report.positions[0].exits[0].swap,'BROKER_COST_OR_PNL_MISSING'],
  ['missing DB close deal',x=>x.rows[0].exitEvidenceDealIds=[],'DB_NATIVE_DEAL_EVIDENCE_MISSING_OR_AMBIGUOUS'],
  ['same net but wrong fee components',x=>{const d=x.report.positions[0].exits[0];d.commission='-0.20';d.swap='-0.10';},'BROKER_POSITION_ECONOMICS_MISMATCH'],
  ['wrong size',x=>x.report.positions[0].exits[0].lots='0.09','POSITION_TIME_VOLUME_OR_PRICE_MISMATCH'],
  ['duplicate deal ID',x=>x.report.positions[0].entries[1].dealId='201','MISSING_OR_DUPLICATE_NATIVE_DEAL'],
  ['extra position',x=>x.report.positions.push({...x.report.positions[0],positionId:'102'}),'SELECTED_POSITION_SET_SIZE_MISMATCH'],
  ['wrong direction',x=>x.report.positions[0].exits[0].direction='BUY','DEAL_GEOMETRY_OR_IDENTITY_MISMATCH'],
]) test(name+' fails closed',()=>{
  const x=sample();mutate(x);const r=comparePrivateBrokerDeals(x);
  assert.equal(r.independentIdentityMatched,false);assert.ok(r.blockers[blocker]);
});
