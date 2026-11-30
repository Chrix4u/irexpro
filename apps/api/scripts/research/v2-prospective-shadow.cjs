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
function mark(row,bucket){
  if(!row||stamp(row.bucket_time)!==bucket||row.source!=='ctrader-broker-native')return null;
  const at=stamp(row.last_quote_sample_at),bid=number(row.bid_close),ask=number(row.ask_close);
  return Number.isFinite(at)&&at>=bucket+45000&&at<bucket+MINUTE&&
    bid>0&&ask>bid&&Number.isFinite(ask)?{at,bid,ask}:null;
}
function settle(d,first,last){
  const entryBucket=Math.ceil(d.registeredAt/MINUTE)*MINUTE;
  const exitBucket=entryBucket+HORIZON;
  const a=mark(first,entryBucket),b=mark(last,exitBucket);
  if(!a||!b)return {status:'MISSING_FORWARD_QUOTE'};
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
function summarize(events){
  const decisions=events.filter(x=>x.kind==='DECISION'),settlements=events.filter(x=>x.kind==='SETTLEMENT');
  const metrics=key=>{const values=settlements.map(x=>x[key]?.netOfSpreadPips).filter(Number.isFinite);
    return {signals:decisions.filter(x=>x[key]).length,settled:values.length,
      positive:values.filter(x=>x>0).length,meanSpreadAdjustedPips:values.length?
      values.reduce((a,b)=>a+b,0)/values.length:null};};
  return {registered:decisions.length,settled: settlements.filter(x=>x.status==='SETTLED_QUOTE_ONLY').length,
    excluded: settlements.filter(x=>x.status!=='SETTLED_QUOTE_ONLY').length,
    pending:decisions.length-settlements.length,v1Mirror:metrics('v1Mirror'),v2:metrics('v2'),
    actualV1BrokerAuthorizedDecisions:decisions.reduce((n,x)=>n+(x.actualV1Authorized||0),0)};
}
module.exports={PAIRS,M5,MINUTE,HORIZON,evaluate,settle,summarize,hash};
