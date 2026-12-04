'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {FIRST_PROSPECTIVE,q,eligibleRow,sessionAttributionKey,groupBySession,episodes,summary,audit,resolveAuditWindow,writePrivateReport}=
 require('./audit-planb-reversal-continuation-prospective.cjs');
const USER='11111111-1111-4111-8111-111111111111';
const row=(at='2026-11-13T01:00:00.000Z',patch={})=>({
 id:'id',evaluatedAt:at,instrument:'AUDUSD',direction:'SELL',
 route:'M1_TREND_CONTINUATION',
 shadow:{artifact:'planb-reversal-m1-continuation-asof-shadow-v1',
  shadowOnly:true,modifiesExecution:false,brokerOrderAuthority:'NONE',
  automaticPromotionEligible:false,mismatchObserved:true,
  eligibleForProspectiveStudy:true,reason:'M1_CONFIRMED_M5_CONFIRMED_SHADOW_ONLY',
  direction:'SELL',instrument:'AUDUSD'},
 ...patch
});
test('recognizes only decision-time frozen, non-executing research records',()=>{
 assert.equal(eligibleRow(row()),true);
 assert.equal(eligibleRow(row(undefined,{shadow:{...row().shadow,brokerOrderAuthority:'DEMO'}})),false);
 assert.equal(eligibleRow(row(undefined,{shadow:{...row().shadow,modifiesExecution:true}})),false);
 assert.equal(eligibleRow(row(undefined,{shadow:{...row().shadow,automaticPromotionEligible:true}})),false);
 assert.equal(eligibleRow(row(undefined,{shadow:{...row().shadow,artifact:'wrong'}})),false);
 assert.equal(eligibleRow(row(undefined,{instrument:'GBPUSD'})),false);
 assert.equal(eligibleRow(row(undefined,{direction:'BUY'})),false);
 assert.equal(eligibleRow(row(undefined,{shadow:null})),false);
});
test('uses first chronological independent 30-minute pair/side episode without hindsight label selection',()=>{
 const rows=[
  row('2026-11-13T01:27:00Z'),
  row('2026-11-13T01:01:00Z',{shadow:{...row().shadow,eligibleForProspectiveStudy:false,reason:'COMPLETED_M5_NOT_CONFIRMING'}}),
  row('2026-11-13T01:29:00Z'),
  row('2026-11-13T01:31:00Z'),
  row('2026-11-13T01:31:30Z',{instrument:'EURUSD',shadow:{...row().shadow,instrument:'EURUSD'}}),
 ];
 const x=episodes(rows);
 assert.deepEqual(x.map(t=>t.evaluatedAt),[
  '2026-11-13T01:01:00Z','2026-11-13T01:31:00Z','2026-11-13T01:31:30Z']);
 assert.equal(x[0].shadow.eligibleForProspectiveStudy,false);
});

test('resets independent episode spacing at each uniquely attributed trading session',()=>{
 const rows=[
  row('2026-11-13T01:00:00Z',{sessionMatchCount:1,sessionStartedAt:'2026-11-13T00:00:00Z',sessionEndedAt:'2026-11-13T01:05:00Z'}),
  row('2026-11-13T01:10:00Z',{sessionMatchCount:1,sessionStartedAt:'2026-11-13T01:08:00Z',sessionEndedAt:'2026-11-13T02:00:00Z'}),
  row('2026-11-13T01:20:00Z',{sessionMatchCount:0}),
 ];
 assert.equal(episodes(rows).length,3);
 assert.equal(sessionAttributionKey(rows[0]),'MATCHED_SESSION|2026-11-13T00:00:00.000Z');
 assert.equal(sessionAttributionKey({...rows[0],sessionMatchCount:2}),'AMBIGUOUS_SESSION_MATCH');
 assert.equal(sessionAttributionKey({...rows[0],sessionMatchCount:0}),'NO_SESSION_MATCH');
});
test('session summaries expose only time-bound labels and retain ambiguous/unmatched groups',()=>{
 const obs={state:'OBSERVED_M1_MIDPOINT_PROXY',outcome:'MTM',netR:0.1};
 const rows=[
  {...row('2026-11-13T01:00:00Z'),sessionMatchCount:1,sessionStartedAt:'2026-11-13T00:00:00Z',sessionEndedAt:'2026-11-13T02:00:00Z',observation:obs},
  {...row('2026-11-13T01:01:00Z'),sessionMatchCount:2,observation:obs},
  {...row('2026-11-13T01:02:00Z'),sessionMatchCount:0,observation:obs},
 ];
 const groups=groupBySession(rows);
 assert.equal(groups.length,3);
 assert.ok(groups.some(x=>x.attribution==='AMBIGUOUS_SESSION_MATCH'));
 assert.ok(groups.some(x=>x.attribution==='NO_SESSION_MATCH'));
 assert.ok(groups.some(x=>x.sessionStartedAt==='2026-11-13T00:00:00.000Z'));
 assert.equal(JSON.stringify(groups).includes('sessionId'),false);
});

test('outcome summaries do not equate missing quotes with trades or allow automatic promotion',()=>{
 const cases=[
  {...row('2026-11-13T01:01:00Z'),observation:{state:'OBSERVED_M1_MIDPOINT_PROXY',outcome:'TP',netR:1.3}},
  {...row('2026-11-13T02:01:00Z'),observation:{state:'OBSERVED_M1_MIDPOINT_PROXY',outcome:'SL',netR:-0.8}},
  {...row('2026-11-13T03:01:00Z'),observation:{state:'MISSING_15_CONSECUTIVE_VERIFIED_BROKER_CANDLES'}},
 ];
 const x=summary(cases);
 assert.equal(x.episodeLeaders,3);
 assert.equal(x.observed,2);
 assert.equal(x.unobservable,1);
 assert.equal(x.wins,1);assert.equal(x.losses,1);
 assert.equal(x.estimatedNetR,0.5);
 assert.equal(x.proxyProfitFactor,1.625);
 assert.equal(x.minimumSampleMature,false);
 assert.equal(x.brokerOrderAuthority,'NONE');
 assert.equal(x.autoPromotionAllowed,false);
});
test('default audit window is rolling, prospective and never exceeds the 48-hour query bound',()=>{
 const now=Date.parse('2026-12-04T12:00:00.000Z');
 const window=resolveAuditWindow({},now);
 assert.equal(window.to,'2026-12-04T12:00:00.000Z');
 assert.equal(Date.parse(window.to)-Date.parse(window.from),48*60*60*1000);
 assert.equal(window.from,'2026-12-02T12:00:00.000Z');
 const beforeActivation=resolveAuditWindow({},Date.parse('2026-11-13T12:00:00.000Z'));
 assert.equal(beforeActivation.from,FIRST_PROSPECTIVE);
 assert.equal(beforeActivation.to,'2026-11-13T12:00:00.000Z');
});
test('explicit audit window overrides remain unchanged for caller-controlled folds',()=>{
 const env={IREXPRO_REVERSAL_SHADOW_START:'2026-12-03T00:00:00Z',
  IREXPRO_REVERSAL_SHADOW_END:'2026-12-04T00:00:00Z'};
 assert.deepEqual(resolveAuditWindow(env,Date.parse('2026-12-05T00:00:00Z')),
  {from:env.IREXPRO_REVERSAL_SHADOW_START,to:env.IREXPRO_REVERSAL_SHADOW_END});
});

test('private report replacement is atomic and enforces owner-only directory and file modes',()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'irexpro-private-report-'));
 const filename=path.join(directory,'latest.json');
 try{
  fs.chmodSync(directory,0o755);
  fs.writeFileSync(filename,'old report',{mode:0o660});
  fs.chmodSync(filename,0o660);
  writePrivateReport(filename,{artifact:'test-only',value:7});
  assert.equal(fs.statSync(directory).mode&0o777,0o700);
  assert.equal(fs.statSync(filename).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(filename,'utf8')),
   {artifact:'test-only',value:7});
  assert.deepEqual(fs.readdirSync(directory),['latest.json']);
 }finally{fs.rmSync(directory,{recursive:true,force:true})}
});

test('rejects pre-freeze, overlong or malformed windows before querying',async()=>{
 const db={query(){throw Error('query should not run')}};
 await assert.rejects(audit(db,USER,'2026-11-12T23:00:00Z','2026-11-13T01:00:00Z'),/INVALID_OWNER/);
 await assert.rejects(audit(db,USER,FIRST_PROSPECTIVE,'2026-11-17T00:00:00Z'),/INVALID_OWNER/);
 await assert.rejects(audit(db,'not-a-user',FIRST_PROSPECTIVE,'2026-11-13T01:00:00Z'),/INVALID_OWNER/);
});
test('read-only query is strictly owner + broker-connection scoped and produces nonauthoritative report',async()=>{
 const queries=[];
 const db={async query(sql,params){
  queries.push([sql,params]);
  if(sql===q.scope)return {rows:[{id:'owner-broker',broker:'pepperstone-ctrader',account:'DEMO',currency:'USD'}]};
  if(sql===q.coverage)return {rows:[{scans:480,fieldSeen:0,validShadowRows:0}]};
  return {rows:[]};
 }};
 const x=await audit(db,USER,FIRST_PROSPECTIVE,'2026-11-13T01:10:00Z',
  Date.parse('2026-11-13T01:20:00Z'));
 assert.equal(x.brokerOrderAuthority,'NONE');
 assert.equal(x.autoPromotionAllowed,false);
 assert.equal(x.rawMismatchDecisions,0);
 assert.deepEqual(x.sessionAttribution,{matchedDecisionRows:0,ambiguousDecisionRows:0,unmatchedDecisionRows:0,unverifiedSessionTimeDecisionRows:0});
 assert.deepEqual(x.bySession,[]);
 assert.deepEqual(x.observerCoverage,{scans:480,fieldSeen:0,validShadowRows:0,
  state:'OBSERVER_NOT_PERSISTED',readyForOutcomeEvaluation:false});
 assert.match(queries[0][0],/^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
 assert.deepEqual(queries.find(v=>v[0]===q.decisions)[1],[USER,'owner-broker',FIRST_PROSPECTIVE,'2026-11-13T01:10:00Z']);
 assert.deepEqual(queries.find(v=>v[0]===q.coverage)[1],[USER,'owner-broker',FIRST_PROSPECTIVE,'2026-11-13T01:10:00Z']);
 assert.ok(queries.find(v=>v[0]===q.fees)[1][0]===USER);
 assert.match(q.decisions,/LEFT JOIN LATERAL[\s\S]*trading\.trading_sessions/);
 assert.match(q.decisions,/session\.match_count AS \"sessionMatchCount\"/);
 assert.ok(queries.find(v=>v[0]==='COMMIT'));
 assert.ok(!queries.some(v=>/\b(INSERT|UPDATE|DELETE)\b|\bALTER\s+TABLE\b/i.test(v[0])));
});
test('existing safe scoring source and immutable observer cannot write broker orders',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/modules/ai/planb-reversal-m1-continuation-shadow.ts'),'utf8');
 assert.match(source,/brokerOrderAuthority: 'NONE'/);
 assert.match(source,/automaticPromotionEligible: false/);
 assert.ok(q.decisions.includes("mismatchObserved"));
 assert.ok(q.quotes.includes("ctrader-broker-native"));
});
