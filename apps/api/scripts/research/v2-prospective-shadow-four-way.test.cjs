'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {M5,MINUTE,HORIZON,hash}=require('./v2-prospective-shadow.cjs');
const {scoreFourWay,summarizeFourWay}=require('./v2-prospective-shadow-four-way.cjs');
const end=Date.UTC(2026,0,2,10);
function fixture({scope='account-a',accountType='DEMO',instrument='EURUSD',shift=0,v1='BUY',v2='SELL',cost=.5}={}){
 const scopeHash=hash([scope]),barEnd=end+shift*M5,registeredAt=barEnd+1000;
 const d={kind:'DECISION',status:'READY',scopeHash,accountType,instrument,barEnd,registeredAt,inputHash:hash(['bars',shift]),
   key:hash([scopeHash,instrument,barEnd]),v1Mirror:v1===null?null:{direction:v1,stopDistance:.001},
   v2:v2===null?null:{direction:v2,stopDistance:.001}};
 const start=Math.ceil(registeredAt/MINUTE)*MINUTE;
 const q=(t,bid,ask)=>({scopeHash,accountType,instrument,quote:{bucket_time:new Date(t).toISOString(),
   source:'ctrader-broker-native',bid_close:bid,ask_close:ask,last_quote_sample_at:new Date(t+50000).toISOString()}});
 return {decision:d,first:q(start,1.1000,1.1002),last:q(start+HORIZON,1.1010,1.1012),roundTripExtraPips:cost};
}
const close=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-8,`${actual} != ${expected}`);
test('same marks charge both sides spread and one explicit extra round-trip cost',()=>{
 const result=scoreFourWay(fixture());
 assert.equal(result.status,'MEASURED');
 close(result.arms.v1Original.pips,7.5);close(result.arms.v1Reversed.pips,-12.5);
 close(result.arms.v2Original.pips,-12.5);close(result.arms.v2Reversed.pips,7.5);
 close(result.arms.v1Original.r,.75);
});
test('abstention remains an abstention when reversed and is zero only for opportunity averages',()=>{
 const report=summarizeFourWay([fixture({v1:null}),fixture({shift:1,v1:'BUY'})]);
 assert.equal(report.measured,2);const a=report.groups[0].arms;
 assert.equal(a.v1Original.signals,1);assert.equal(a.v1Reversed.abstentions,1);
 close(a.v1Original.meanPipsPerOpportunity,3.75);close(a.v1Original.meanPipsPerSignal,7.5);
 assert.equal(report.authority,'NONE');assert.equal(report.fullCostsVerified,false);
});
test('missing marks, wrong scope, invalid costs and tampered decisions exclude every arm',()=>{
 const missing=fixture();missing.last.quote=null;
 const scope=fixture({shift:1});scope.last.scopeHash=hash(['different']);
 const cost=fixture({shift:2});cost.roundTripExtraPips=null;
 const bad=fixture({shift:3});bad.decision.v2.direction='UNKNOWN';
 const report=summarizeFourWay([missing,scope,cost,bad]);
 assert.equal(report.measured,0);assert.equal(report.excluded,4);
 assert.deepEqual(report.exclusions,{MISSING_FORWARD_QUOTE:1,QUOTE_SCOPE_MISMATCH:1,
  MISSING_OR_INVALID_COST_ASSUMPTION:1,INVALID_FROZEN_DECISION:1});
 assert.deepEqual(report.groups,[]);
});
test('duplicates are excluded and DEMO/LIVE, different connections and pairs are never pooled',()=>{
 const duplicate=fixture(),copy=structuredClone(duplicate);
 const report=summarizeFourWay([duplicate,copy,fixture({shift:1}),fixture({scope:'live',accountType:'LIVE'}),
 fixture({scope:'other-demo'}),fixture({instrument:'AUDUSD'})]);
 assert.equal(report.attempted,6);assert.equal(report.measured,4);assert.equal(report.exclusions.DUPLICATE_REGISTERED_KEY,2);
 assert.equal(report.groups.length,4);assert.ok(report.groups.every(g=>g.measured===1));
});


const {runPlannedFourWay}=require('./v2-prospective-shadow-four-way.cjs');
function plan(overrides={}){
 return {studyType:'EXPLORATORY',sourceCommit:'a'.repeat(40),startAt:end,endAt:end+180*MINUTE,
  scopes:[{scopeHash:hash(['account-a']),accountType:'DEMO'}],instruments:['EURUSD'],roundTripExtraPips:{EURUSD:.5},...overrides};
}
test('chronological selection reserves missing-mark horizons before considering later outcomes',()=>{
 const first=fixture();first.last.quote=null;
 const overlapping=fixture({shift:1}),next=fixture({shift:7});
 const out=runPlannedFourWay([next,overlapping,first],plan());
 assert.equal(out.inputCount,3);assert.equal(out.selectedCount,2);assert.equal(out.selectionExcluded,1);
 assert.equal(out.selectionExclusions.OVERLAPPING_HORIZON,1);
 assert.equal(out.measured,1);assert.equal(out.exclusions.MISSING_FORWARD_QUOTE,1);
 assert.deepEqual(out.selectedKeys,[first.decision.key,next.decision.key]);
 assert.equal(out.preregistrationAuthenticated,false);
});
test('fixed plan rejects retrospective holdout, outside scope, incomplete horizon and cost mismatches',()=>{
 assert.throws(()=>runPlannedFourWay([],plan({studyType:'FORWARD_HOLDOUT',preregisteredAt:end})),/HOLDOUT_PLAN_MUST_PRECEDE_WINDOW/);
 const cost=fixture({cost:1}),outside=fixture({scope:'different'}),late=fixture({shift:32});
 const out=runPlannedFourWay([cost,outside,late],plan());
 assert.equal(out.selectionExclusions.OUTSIDE_PLAN_SCOPE,1);assert.equal(out.selectionExclusions.OUTSIDE_PLAN_WINDOW,1);
 assert.equal(out.selectedCount,1);assert.equal(out.measured,0);assert.equal(out.exclusions.MISSING_OR_INVALID_COST_ASSUMPTION,1);
});
test('independent scope watermarks and plan hash are deterministic',()=>{
 const a=fixture(),b=fixture({scope:'account-b',accountType:'LIVE'}),s1=plan({scopes:[
  {scopeHash:b.decision.scopeHash,accountType:'LIVE'},{scopeHash:a.decision.scopeHash,accountType:'DEMO'}]});
 const s2={...s1,scopes:s1.scopes.slice().reverse()};
 const x=runPlannedFourWay([a,b],s1),y=runPlannedFourWay([b,a],s2);
 assert.equal(x.selectedCount,2);assert.equal(x.measured,2);assert.equal(x.groups.length,2);
 assert.equal(x.planSha256,y.planSha256);assert.deepEqual(x.selectedKeys,y.selectedKeys);
});
