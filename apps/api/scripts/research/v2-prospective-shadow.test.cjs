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

test('prospective quote failures retain precise reason without loosening marks',()=>{
  const d={registeredAt:T+1000,instrument:'EURUSD',v1Mirror:null,v2:null};
  const start=T+MINUTE,finish=start+HORIZON;
  const row=(t)=>({bucket_time:new Date(t),source:'ctrader-broker-native',
    last_quote_sample_at:new Date(t+59000),bid_close:1.1,ask_close:1.1002});
  for(const [change,reason] of [
    [{ask_close:1.1},'INVALID_SPREAD'],
    [{bid_close:null},'QUOTE_ABSENT'],
    [{source:'synthetic'},'SOURCE_MISMATCH'],
    [{bucket_time:new Date(start-1)},'BUCKET_MISMATCH'],
    [{last_quote_sample_at:null},'SAMPLE_TIME_ABSENT_OR_INVALID'],
    [{last_quote_sample_at:new Date(start+44000)},'SAMPLE_OUTSIDE_FINAL_15S']
  ]){
    const r=settle(d,{...row(start),...change},row(finish));
    assert.equal(r.status,'MISSING_FORWARD_QUOTE');
    assert.deepEqual(r.quoteDiagnostics,{entry:reason,exit:'VALID'});
  }
  assert.deepEqual(settle(d,row(start),null).quoteDiagnostics,{entry:'VALID',exit:'BUCKET_ABSENT'});
});
test('paired opportunity totals compare same keys with abstentions, not missing quotes',()=>{
  const scope={scopeHash:'owner-bound',accountType:'DEMO'};
  const buy={direction:'BUY'},sell={direction:'SELL'},p=n=>({netOfSpreadPips:n});
  const d=(key,a,b)=>({...scope,kind:'DECISION',key,v1Mirror:a,v2:b});
  const s=(key,a,b)=>({...scope,kind:'SETTLEMENT',key,status:'SETTLED_QUOTE_ONLY',v1Mirror:a,v2:b});
  const events=[d('a',buy,buy),s('a',p(4),p(4)),
    d('b',buy,null),s('b',p(-3),null),
    d('c',null,sell),s('c',null,p(-2)),
    d('d',null,null),s('d',null,null),
    d('e',buy,sell),s('e',p(-1),p(1)),
    d('f',buy,buy),{kind:'SETTLEMENT',key:'f',status:'MISSING_FORWARD_QUOTE'},
    d('g',buy,buy),{...s('g',p(99),p(99)),scopeHash:'wrong'},
    d('h',buy,buy),s('h',p(99),p(99)),s('h',p(99),p(99)),
    d('i',buy,buy),s('i',null,p(4))];
  const r=summarize(events),m=r.pairedOpportunityComparison;
  assert.equal(m.measured,5);assert.equal(m.invalidPairs,4);
  assert.equal(m.v1TotalPips,0);assert.equal(m.v2TotalPips,3);
  assert.equal(m.meanDeltaPips,.6);assert.equal(m.v2Better,2);
  assert.equal(m.v1Better,1);assert.equal(m.tied,2);
  for(const k of ['sameDirection','oppositeDirection','v1Only','v2Only','bothAbstain'])assert.equal(m[k],1);
  assert.equal(r.missingQuoteReasons.LEGACY_UNCLASSIFIED,1);
  assert.equal(m.actualBrokerComparison,false);
});

const {PARALLEL_MARK_POLICY,settleParallel,summarizeParallel}=require('./v2-prospective-shadow.cjs');
test('parallel latest-positive mark is preregistered and preserves strict primary result',()=>{
  const d={registeredAt:T+1000,instrument:'EURUSD',v1Mirror:{direction:'BUY',stopDistance:.001},v2:null};
  const e=T+MINUTE,x=e+HORIZON;
  const row=(t,bid,ask)=>({bucket_time:new Date(t),source:'ctrader-broker-native',
    bid_close:bid,ask_close:bid,last_quote_sample_at:new Date(t+59000),
    last_positive_bid:bid,last_positive_ask:ask,last_positive_sample_at:new Date(t+50000)});
  const a=row(e,1.1,1.1002),b=row(x,1.101,1.1012);
  assert.equal(settle(d,a,b).status,'MISSING_FORWARD_QUOTE');
  assert.equal(settleParallel(d,a,b),null);
  const registered={...d,parallelMarkPolicy:PARALLEL_MARK_POLICY};
  const p=settleParallel(registered,a,b);
  assert.equal(p.status,'SETTLED_QUOTE_ONLY');
  assert.ok(Math.abs(p.v1Mirror.netOfSpreadPips-8)<1e-8);
  assert.equal(p.entryAt,e+50000);
  assert.equal(p.exitAt,x+50000);
  for(const invalid of [{last_positive_sample_at:new Date(e+44000)},
    {last_positive_sample_at:new Date(e+60000)},{last_positive_bid:null},
    {last_positive_ask:1.1},{source:'synthetic'},{bucket_time:new Date(e-60000)}]){
    assert.equal(settleParallel(registered,{...a,...invalid},b).status,'MISSING_FORWARD_QUOTE');
  }
  assert.equal(settleParallel(registered,a,null).status,'MISSING_FORWARD_QUOTE');
});
test('parallel report excludes unregistered legacy opportunities and preserves both denominators',()=>{
  const base={kind:'DECISION',key:'new',scopeHash:'scope',accountType:'DEMO',
    v1Mirror:{direction:'BUY'},v2:null,parallelMarkPolicy:PARALLEL_MARK_POLICY};
  const old={...base,key:'old',parallelMarkPolicy:undefined};
  const settlement={kind:'SETTLEMENT',key:'new',scopeHash:'scope',accountType:'DEMO',
    status:'MISSING_FORWARD_QUOTE',parallelMark:{markPolicy:PARALLEL_MARK_POLICY,
    status:'SETTLED_QUOTE_ONLY',v1Mirror:{netOfSpreadPips:2},v2:null}};
  const r=summarizeParallel([base,old,settlement,{...settlement,key:'old'}]);
  assert.equal(r.registered,1);
  assert.equal(r.primary.excluded,1);
  assert.equal(r.alternate.settled,1);
  assert.equal(r.alternate.pairedOpportunityComparison.measured,1);
  assert.equal(r.alternate.pairedOpportunityComparison.v1TotalPips,2);
  assert.equal(r.notBrokerExecutions,true);
});
