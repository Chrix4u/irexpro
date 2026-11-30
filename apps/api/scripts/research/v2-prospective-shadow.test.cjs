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

const {selectSettlementWork}=require('./v2-prospective-shadow-run.cjs');
const {hash}=require('./v2-prospective-shadow.cjs');
test('matured LIVE observations remain settleable after switching to DEMO',()=>{
  const owner='owner',live={id:'live-original',account_type:'LIVE'},demo={id:'demo-active',account_type:'DEMO'};
  const make=(key,c,at=T)=>({kind:'DECISION',key,scopeHash:hash([owner,c.id]),
    accountType:c.account_type,instrument:'EURUSD',registeredAt:at});
  const decisions=[make('live',live),make('demo',demo),make('immature',live,T+HORIZON)];
  const result=selectSettlementWork(decisions,[live,demo],owner,T+HORIZON+3*MINUTE);
  assert.deepEqual(result.work.map(x=>[x.decision.key,x.connection.id]),[['live','live-original'],['demo','demo-active']]);
  assert.equal(result.counts.notMature,1);
  assert.equal(result.work[0].start,T);
  assert.equal(result.work[0].finish,T+HORIZON);
  const missing=selectSettlementWork(decisions,[demo],owner,T+HORIZON+3*MINUTE);
  assert.deepEqual(missing.work.map(x=>x.decision.key),['demo']);
  assert.equal(missing.counts.unmatched,1);
});
test('settlement selection fails closed on wrong owner, ambiguous scope or account type',()=>{
  const owner='owner',live={id:'live',account_type:'LIVE'};
  const d={kind:'DECISION',key:'a',scopeHash:hash([owner,live.id]),accountType:'LIVE',
    instrument:'EURUSD',registeredAt:T};
  const now=T+HORIZON+3*MINUTE;
  for(const [connections,scope] of [[[live],'different-owner'],[[live,live],owner],[[{...live,account_type:'DEMO'}],owner]]){
    const result=selectSettlementWork([d],connections,scope,now);
    assert.equal(result.work.length,0);assert.equal(result.counts.unmatched,1);
  }
  const result=selectSettlementWork([d,{...d,key:'b'}, {...d,key:'c',registeredAt:null},
    {...d,key:'settled'},{kind:'SETTLEMENT',key:'settled'}],[live],owner,now,1);
  assert.equal(result.work.length,1);assert.equal(result.counts.deferredByLimit,1);
  assert.equal(result.counts.invalid,1);
});
