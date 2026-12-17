'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {summarize}=require('./m1-shadow-evidence-audit-ro.cjs');
const asOf='2026-12-15T12:00:00Z';
function fixture(id='private-1',family='CONFIRMED_REVERSAL'){
  return {id,model_family:family,route:'M1_EARLY_TRANSITION',instrument:'EURUSD',direction:'SELL',
    policy_version:'v2',execution_authority:'NONE',bar_time:'2026-12-15T10:00:00Z',
    evaluated_at:'2026-12-15T10:01:00Z',
    shadow:{artifact:'m1-shadow-outcome-15m-v1',modifiesExecution:false,episodeLeaderDecisionId:id,
    episodeStartBarTime:'2026-12-15T10:00:00Z',route:'M1_EARLY_TRANSITION',instrument:'EURUSD',
    direction:'SELL',policyVersion:'v2',source:'COMPLETED_M1_OHLC',outcome:'SL',
    entryBarOpenTime:'2026-12-15T10:02:00Z',terminalBarOpenTime:'2026-12-15T10:04:00Z',
    observedAt:'2026-12-15T10:17:00Z',estimatedExecutionCostR:0.2,grossRMultiple:-1,netRMultiple:-1.2}};
}
test('do not conflate Plan B strategy with shared M1 timing route or expose identifiers',()=>{
 const r=summarize([fixture(),fixture('private-2','EARLY_TRANSITION'),fixture('private-3','unrecognized')],asOf);
 assert.equal(r.accepted,3);assert.deepEqual(r.cohorts.map(x=>x.family),['CONFIRMED_REVERSAL','EARLY_TRANSITION','UNKNOWN']);
 assert.equal(r.actualProfitabilityProven,false);assert.equal(r.modifiesExecution,false);assert.ok(!JSON.stringify(r).includes('private-'));
});
test('reject wrong provenance, strategy timing route, or execution authority',()=>{
 const rows=[fixture('a'),fixture('b'),fixture('c')];rows[0].shadow.episodeLeaderDecisionId='other';
 rows[1].shadow.route='M1_CONFIRMED_REVERSAL';rows[2].execution_authority='BROKER_NATIVE';
 assert.deepEqual(summarize(rows,asOf).rejected,{LINEAGE_MISMATCH:3});
});
test('reject premature, future, or misaligned observations',()=>{
 const rows=[fixture('a'),fixture('b'),fixture('c')];rows[0].shadow.entryBarOpenTime='2026-12-15T10:01:00Z';
 rows[1].shadow.terminalBarOpenTime='2026-12-15T10:04:30Z';
 rows[2].shadow.observedAt='2026-12-15T12:01:00Z';
 assert.deepEqual(summarize(rows,asOf).rejected,{INVALID_CAUSAL_WINDOW:3});
});
test('ambiguous OHLC, missing cost and inconsistent net R are excluded',()=>{
 const rows=[fixture('a'),fixture('b'),fixture('c')];rows[0].shadow.outcome='AMBIGUOUS';
 rows[1].shadow.estimatedExecutionCostR=null;rows[2].shadow.netRMultiple=-0.5;
 assert.deepEqual(summarize(rows,asOf).rejected,{UNOBSERVABLE_OR_AMBIGUOUS:1,INVALID_COST_ARITHMETIC:2});
});
test('duplicate episode records are not selected opportunistically',()=>{
 assert.deepEqual(summarize([fixture(),fixture()],asOf).rejected,{DUPLICATE_EPISODE:2});
});
test('fail closed on truncated window and invalid as-of',()=>{
 assert.throws(()=>summarize(Array(10001).fill(fixture()),asOf),/INVALID_OR_TRUNCATED_INPUT/);
 assert.throws(()=>summarize([],'invalid'),/INVALID_OR_TRUNCATED_INPUT/);
});
