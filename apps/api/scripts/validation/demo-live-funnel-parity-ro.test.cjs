'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {compareAccountFunnels} = require('./demo-live-funnel-parity-ro.cjs');
const row = (patch={}) => ({
  bar_time:'2026-12-15T12:00:00.000Z',instrument:'EURUSD',direction:'BUY',
  plan_b_admitted:'true',plan_b_route:'TREND_CONTINUATION',route:'M1_TREND_CONTINUATION',
  primary_authority:'PRIMARY_PLAN_B',execution_authority:'BROKER_NATIVE',...patch,
});
test('identical decisions match but do not prove identical inputs or dispatch',()=>{
  const r=compareAccountFunnels({demo:[row()],live:[row({plan_b_admitted:true})]});
  assert.equal(r.matched,1);
  for(const c of Object.values(r.stageCounts)) assert.equal(c.equal,1);
  assert.equal(r.identicalMarketInputsProven,false);
  assert.equal(r.falseRejectionProven,false);
});
test('distinguish model divergence from later execution authority difference',()=>{
  const r=compareAccountFunnels({demo:[row()],live:[row({execution_authority:'NONE'})]});
  assert.equal(r.stageCounts.primary_authority.equal,1);
  assert.equal(r.stageCounts.execution_authority.different,1);
  const m=compareAccountFunnels({demo:[row()],live:[row({primary_authority:'BLOCKED'})]});
  assert.equal(m.stageCounts.primary_authority.demoOnlyPrimary,1);
  assert.equal(m.stageCounts.primary_authority.liveOnlyPrimary,0);
});
test('TC ET CR route and opposite-side candidates are kept distinct',()=>{
  const d=[row(),row({instrument:'AUDUSD',plan_b_route:'EARLY_TRANSITION',route:'M1_EARLY_TRANSITION'}),row({instrument:'USDJPY',plan_b_route:'CONFIRMED_REVERSAL',route:'M1_CONFIRMED_REVERSAL'})];
  const l=d.map(x=>({...x}));
  l[2].direction='SELL';
  const r=compareAccountFunnels({demo:d,live:l});
  assert.equal(r.matched,2);
  assert.equal(r.demoOnlySlots,1);
  assert.equal(r.liveOnlySlots,1);
});
test('duplicate slot is ambiguous, never selected opportunistically',()=>{
  const r=compareAccountFunnels({demo:[row(),row({route:'ABSTAIN'})],live:[row()]});
  assert.equal(r.ambiguousSlots,1);
  assert.equal(r.matched,0);
});
test('UTC equivalent precision matches, malformed date and non-minute excluded',()=>{
  const r=compareAccountFunnels({demo:[row(),row({bar_time:'2026-02-30T12:00:00Z'}),row({bar_time:'2026-12-15T12:00:01Z'})],live:[row({bar_time:'2026-12-15T12:00:00Z'})]});
  assert.equal(r.matched,1);
  assert.equal(r.invalidRows.demo,2);
});
test('missing or unsupported authority is unknown, not a rejection',()=>{
  const r=compareAccountFunnels({demo:[row()],live:[row({primary_authority:null,execution_authority:'INVALID',plan_b_admitted:'yes'})]});
  for(const k of ['primary_authority','execution_authority','plan_b_admitted']) {
    assert.equal(r.stageCounts[k].unknown,1);
    assert.equal(r.stageCounts[k].different,0);
  }
});
test('bounded input fails closed and report includes no raw candidate or identifier',()=>{
  assert.throws(()=>compareAccountFunnels({demo:Array(1501).fill(row()),live:[]}),/INVALID_OR_TRUNCATED_INPUT/);
  const r=compareAccountFunnels({demo:[row({user_id:'private-fixture',outcome_reason:'private-error'})],live:[row()]});
  assert.doesNotMatch(JSON.stringify(r),/private-fixture|private-error|EURUSD|2026-12-15/);
});
