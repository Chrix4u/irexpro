'use strict';
// Forward-only market observation. No order adapter, no trading API, no
// production engine mutation. Compare the pinned research V1 mirror and V2
// entry policy; actual V1 decisions are separately counted, never conflated.
const {createFeatureWindow}=require('./v2-engine-features.cjs');
const {createEnginePolicy}=require('./v2-intelligence-engine.cjs');
const crypto=require('node:crypto');
const PAIRS=['AUDUSD','EURUSD','USDCAD','USDJPY'];
const M5=300000, MINUTE=60000, HORIZON=30*MINUTE;
const number=v=>v===null||v===undefined||v===''?NaN:Number(v);
const stamp=v=>new Date(v).getTime();
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
function evaluate(bars,pair,now){
  if(!PAIRS.includes(pair)||!Array.isArray(bars)||bars.length<150)return {status:'WARMUP_INCOMPLETE'};
  const p=pair.endsWith('JPY')?.01:.0001;
  const clean=bars.slice(-150).map(b=>({t:stamp(b.bucket_time),open:number(b.open),
    high:number(b.high),low:number(b.low),close:number(b.close),source:b.source}));
  if(clean.some((b,i)=>!Number.isSafeInteger(b.t)||b.t%M5!==0||
      (i>0&&b.t!==clean[i-1].t+M5)||b.source!=='ctrader-broker-native'||
      ![b.open,b.high,b.low,b.close].every(x=>Number.isFinite(x)&&x>0)||
      b.low>Math.min(b.open,b.close)||b.high<Math.max(b.open,b.close)))return {status:'BAR_GAP_OR_INVALID'};
  const end=clean.at(-1).t+M5;
  if(end>now||now-end>2*MINUTE)return {status:'STALE_OR_FUTURE_BAR'};
  const window=createFeatureWindow({pip:p});
  const policies=['CHAMPION','CHALLENGER'].map(kind=>createEnginePolicy(kind,{
    engineIdentity:{executionAuthority:'RESEARCH_SHADOW'},pip:p}));
  let decisions;
  for(let i=0;i<clean.length;i++){
    const snapshot=window.update(clean[i]);
    if(!snapshot)continue;
    if(Object.values(snapshot).some(v=>typeof v==='number'&&!Number.isFinite(v)))return {status:'INVALID_FEATURE'};
    decisions=policies.map(policy=>policy.decide({bar:clean[i],barIndex:i,
      snapshot,position:null,equityUsd:50000,lastClose:clean[i].close}));
  }
  if(!decisions)return {status:'WARMUP_INCOMPLETE'};
  const sides=decisions.map(d=>d.entry?{direction:d.entry.direction,
    confidence:d.entry.confidence,stopDistance:d.entry.stopDistance}:null);
  if(sides.some(d=>d&&(!['BUY','SELL'].includes(d.direction)||
    !Number.isFinite(d.confidence)||!(d.stopDistance>0))))return {status:'INVALID_DECISION'};
  return {status:'READY',barEnd:end,inputHash:hash(clean),v1Mirror:sides[0],v2:sides[1]};
}
// Use quote samples from the SAME connection and exactly the declared
// future minute buckets. No backward fill, hindsight registration or
// fallback across accounts. Missing marks remain excluded, never losses.
function inspectMark(row,bucket){
  if(!row)return {reason:'BUCKET_ABSENT',mark:null};
  if(stamp(row.bucket_time)!==bucket)return {reason:'BUCKET_MISMATCH',mark:null};
  if(row.source!=='ctrader-broker-native')return {reason:'SOURCE_MISMATCH',mark:null};
  if(row.bid_close==null||row.ask_close==null||row.bid_close===''||row.ask_close==='')return {reason:'QUOTE_ABSENT',mark:null};
  const at=stamp(row.last_quote_sample_at),bid=number(row.bid_close),ask=number(row.ask_close);
  if(!(bid>0&&ask>bid&&Number.isFinite(ask)))return {reason:'INVALID_SPREAD',mark:null};
  if(row.last_quote_sample_at==null||!Number.isFinite(at))return {reason:'SAMPLE_TIME_ABSENT_OR_INVALID',mark:null};
  if(at<bucket+45000||at>=bucket+MINUTE)return {reason:'SAMPLE_OUTSIDE_FINAL_15S',mark:null};
  return {reason:'VALID',mark:{at,bid,ask}};
}
function settle(d,first,last){
  const entryBucket=Math.ceil(d.registeredAt/MINUTE)*MINUTE;
  const exitBucket=entryBucket+HORIZON;
  const entry=inspectMark(first,entryBucket),exit=inspectMark(last,exitBucket);
  const a=entry.mark,b=exit.mark;
  if(!a||!b)return {status:'MISSING_FORWARD_QUOTE',quoteDiagnostics:{entry:entry.reason,exit:exit.reason}};
  const pip=d.instrument.endsWith('JPY')?.01:.0001;
  const score=s=>{
    if(!s)return null;
    // Fixed-horizon quote-spread-adjusted price outcome, not broker P&L.
    // Excludes commission, swap, latency and slippage; no lot or risk sizing.
    const move=s.direction==='BUY'?b.bid-a.ask:a.bid-b.ask;
    return {netOfSpreadPips:move/pip,netOfSpreadR:move/s.stopDistance};
  };
  return {status:'SETTLED_QUOTE_ONLY',entryAt:a.at,exitAt:b.at,
    v1Mirror:score(d.v1Mirror),v2:score(d.v2)};
}
// Frozen parallel measurement, not a replacement for the primary mark.
// Register BEFORE the observation horizon; never rescore legacy exclusions.
const PARALLEL_MARK_POLICY='LATEST_POSITIVE_NATIVE_FINAL15S_V1';
function settleParallel(d,first,last){
  if(d.parallelMarkPolicy!==PARALLEL_MARK_POLICY)return null;
  const positive=row=>row?{...row,
    bid_close:row.last_positive_bid,ask_close:row.last_positive_ask,
    last_quote_sample_at:row.last_positive_sample_at}:null;
  return {...settle(d,positive(first),positive(last)),markPolicy:PARALLEL_MARK_POLICY};
}
function summarizeParallel(events){
  const decisions=events.filter(d=>d.kind==='DECISION'&&d.parallelMarkPolicy===PARALLEL_MARK_POLICY);
  const keys=new Set(decisions.map(d=>d.key));
  const original=events.filter(x=>x.kind==='SETTLEMENT'&&keys.has(x.key));
  const alternate=original.filter(x=>x.parallelMark?.markPolicy===PARALLEL_MARK_POLICY)
    .map(x=>({...x,...x.parallelMark}));
  const originalSummary=summarize([...decisions,...original]);
  const alternateSummary=summarize([...decisions,...alternate]);
  return {markPolicy:PARALLEL_MARK_POLICY,registered:decisions.length,
    primary:originalSummary,alternate:alternateSummary,
    settlementCoverageOnly:true,notBrokerExecutions:true,fullCostsIncluded:false};
}
function summarize(events){
  const decisions=events.filter(x=>x.kind==='DECISION'),settlements=events.filter(x=>x.kind==='SETTLEMENT');
  const metrics=key=>{const values=settlements.map(x=>x[key]?.netOfSpreadPips).filter(Number.isFinite);
    return {signals:decisions.filter(x=>x[key]).length,settled:values.length,
      positive:values.filter(x=>x>0).length,meanSpreadAdjustedPips:values.length?
      values.reduce((a,b)=>a+b,0)/values.length:null};};
  // Treat a verified abstention as zero only for opportunity-level paired
  // comparison. Never score missing quotes as zero, or mix unrelated cohorts.
  const counts={sameDirection:0,oppositeDirection:0,v1Only:0,v2Only:0,bothAbstain:0};
  const missingReasons={};
  const byKey=new Map(),duplicates=new Set();
  for(const d of decisions){if(byKey.has(d.key))duplicates.add(d.key);byKey.set(d.key,d);}
  const settlementCounts=new Map();
  for(const x of settlements)settlementCounts.set(x.key,(settlementCounts.get(x.key)||0)+1);
  let pairedN=0,v1Pips=0,v2Pips=0,v2Better=0,v1Better=0,tied=0,invalidPairs=0;
  for(const x of settlements){
    if(x.status!=='SETTLED_QUOTE_ONLY'){
      const q=x.quoteDiagnostics;
      const reason=q?q.entry+' / '+q.exit:'LEGACY_UNCLASSIFIED';
      missingReasons[reason]=(missingReasons[reason]||0)+1;continue;
    }
    const d=byKey.get(x.key);
    if(!d||duplicates.has(x.key)||settlementCounts.get(x.key)!==1||
       d.scopeHash!==x.scopeHash||d.accountType!==x.accountType){invalidPairs++;continue;}
    const valid=k=>d[k] ? ['BUY','SELL'].includes(d[k].direction)&&Number.isFinite(x[k]?.netOfSpreadPips) : x[k]===null;
    if(!valid('v1Mirror')||!valid('v2')){invalidPairs++;continue;}
    const a=d.v1Mirror?x.v1Mirror.netOfSpreadPips:0,b=d.v2?x.v2.netOfSpreadPips:0;
    if(d.v1Mirror&&d.v2)counts[d.v1Mirror.direction===d.v2.direction?'sameDirection':'oppositeDirection']++;
    else if(d.v1Mirror)counts.v1Only++;
    else if(d.v2)counts.v2Only++;
    else counts.bothAbstain++;
    pairedN++;v1Pips+=a;v2Pips+=b;
    if(b-a>1e-9)v2Better++;else if(a-b>1e-9)v1Better++;else tied++;
  }
  const pairedOpportunityComparison={measured:pairedN,invalidPairs,...counts,
    v1TotalPips:v1Pips,v2TotalPips:v2Pips,meanDeltaPips:pairedN?(v2Pips-v1Pips)/pairedN:null,
    v2Better,v1Better,tied,abstentionScoredAsZero:true,fullCostsIncluded:false,
    actualBrokerComparison:false};
  return {pairedOpportunityComparison,missingQuoteReasons:missingReasons,registered:decisions.length,settled: settlements.filter(x=>x.status==='SETTLED_QUOTE_ONLY').length,
    excluded: settlements.filter(x=>x.status!=='SETTLED_QUOTE_ONLY').length,
    pending:decisions.length-settlements.length,v1Mirror:metrics('v1Mirror'),v2:metrics('v2'),
    actualV1BrokerAuthorizedDecisions:decisions.reduce((n,x)=>n+(x.actualV1Authorized||0),0)};
}
module.exports={PAIRS,M5,MINUTE,HORIZON,evaluate,settle,summarize,hash,PARALLEL_MARK_POLICY,settleParallel,summarizeParallel};
