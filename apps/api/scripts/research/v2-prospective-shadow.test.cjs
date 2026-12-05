'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {M5,MINUTE,HORIZON,evaluate,settle,summarize}=require('./v2-prospective-shadow.cjs');
const T=Date.parse('2026-11-30T12:00:00Z');
function bars(){return Array.from({length:150},(_,i)=>{
  const p=1.1+i*.0001;return {bucket_time:new Date(T+(i-150)*M5).toISOString(),
    open:p,close:p+.00005,high:p+.00012,low:p-.00005,source:'ctrader-broker-native'};
});}
test('same complete closed bars produce deterministic isolated entry decisions',()=>{
  const b=bars();const a=evaluate(b,'EURUSD',T+1000);
  assert.equal(a.status,'READY');assert.deepEqual(a,evaluate(b,'EURUSD',T+2000));
  assert.ok(a.v1Mirror);assert.ok(a.v2);
  assert.equal('lots' in a.v2,false);
});
test('gaps, stale/future candles and bad source fail closed',()=>{
  const b=bars();b[50].bucket_time=b[49].bucket_time;
  assert.equal(evaluate(b,'EURUSD',T).status,'BAR_GAP_OR_INVALID');
  assert.equal(evaluate(bars(),'EURUSD',T-1).status,'STALE_OR_FUTURE_BAR');
  assert.equal(evaluate(bars(),'EURUSD',T+3*MINUTE).status,'STALE_OR_FUTURE_BAR');
  const x=bars();x[50].source='synthetic';
  assert.equal(evaluate(x,'EURUSD',T).status,'BAR_GAP_OR_INVALID');
});
test('prospective marks require future exact-bucket quotes; bid ask costs both sides',()=>{
  const d={registeredAt:T+1000,instrument:'EURUSD',v1Mirror:{direction:'BUY',stopDistance:.001},
    v2:{direction:'SELL',stopDistance:.001}};
  const e=T+MINUTE,x=e+HORIZON;
  const row=(t,bid,ask)=>({bucket_time:new Date(t),last_quote_sample_at:new Date(t+59000),
    source:'ctrader-broker-native',bid_close:bid,ask_close:ask});
  const a=row(e,1.1,1.1002),b=row(x,1.101,1.1012);
  const r=settle(d,a,b);assert.equal(r.status,'SETTLED_QUOTE_ONLY');
  assert.ok(Math.abs(r.v1Mirror.netOfSpreadPips-8)<1e-8);
  assert.ok(Math.abs(r.v2.netOfSpreadPips+12)<1e-8);
  assert.equal(settle(d,row(T,1.1,1.1002),b).status,'MISSING_FORWARD_QUOTE');
  assert.equal(settle(d,a,null).status,'MISSING_FORWARD_QUOTE');
});
test('missing outcomes not counted as losses; actual V1 counts separate',()=>{
  const d={kind:'DECISION',key:'a',v1Mirror:{direction:'BUY'},v2:null,actualV1Authorized:2};
  const r=summarize([d,{kind:'SETTLEMENT',key:'a',status:'MISSING_FORWARD_QUOTE'}]);
  assert.equal(r.v1Mirror.signals,1);assert.equal(r.v1Mirror.settled,0);
  assert.equal(r.excluded,1);assert.equal(r.actualV1BrokerAuthorizedDecisions,2);
});
