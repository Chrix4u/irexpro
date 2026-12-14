'use strict';
// Offline-only, fixed-horizon quote comparison. No database, broker, runtime
// import or admission change. Caller must supply original frozen decisions
// and independently verified same-scope quote evidence.
const {PAIRS,M5,MINUTE,hash,settle}=require('./v2-prospective-shadow.cjs');
const ARMS=['v1Original','v1Reversed','v2Original','v2Reversed'];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const sideOK=s=>s===null||(s&&['BUY','SELL'].includes(s.direction)&&Number.isFinite(s.stopDistance)&&s.stopDistance>0);
const flip=s=>s===null?null:{...s,direction:s.direction==='BUY'?'SELL':'BUY'};
const sameScope=(d,q)=>q&&q.scopeHash===d.scopeHash&&q.accountType===d.accountType&&q.instrument===d.instrument;
function scoreFourWay(record){
 const d=record?.decision;
 if(!d||d.kind!=='DECISION'||d.status!=='READY'||!hex(d.scopeHash)||!hex(d.inputHash)||
    !['LIVE','DEMO'].includes(d.accountType)||!PAIRS.includes(d.instrument)||
    !Number.isSafeInteger(d.barEnd)||d.barEnd<=0||d.barEnd%M5!==0||
    !Number.isSafeInteger(d.registeredAt)||d.registeredAt<d.barEnd||d.registeredAt-d.barEnd>2*MINUTE||
    d.key!==hash([d.scopeHash,d.instrument,d.barEnd])||!sideOK(d.v1Mirror)||!sideOK(d.v2))
   return {status:'INVALID_FROZEN_DECISION'};
 if(!Number.isFinite(record.roundTripExtraPips)||record.roundTripExtraPips<0)
   return {status:'MISSING_OR_INVALID_COST_ASSUMPTION'};
 if(!sameScope(d,record.first)||!sameScope(d,record.last))return {status:'QUOTE_SCOPE_MISMATCH'};
 const original=settle(d,record.first.quote,record.last.quote);
 const reverse=settle({...d,v1Mirror:flip(d.v1Mirror),v2:flip(d.v2)},record.first.quote,record.last.quote);
 if(original.status!=='SETTLED_QUOTE_ONLY'||reverse.status!=='SETTLED_QUOTE_ONLY')
   return {status:'MISSING_FORWARD_QUOTE',quoteDiagnostics:original.quoteDiagnostics};
 const pip=d.instrument.endsWith('JPY')?.01:.0001;
 const cost=record.roundTripExtraPips;
 const net=(s,v)=>{
   if(s===null)return null;
   const pips=v.netOfSpreadPips-cost;
   return {pips,r:pips*pip/s.stopDistance};
 };
 const arms={v1Original:net(d.v1Mirror,original.v1Mirror),v1Reversed:net(d.v1Mirror,reverse.v1Mirror),
  v2Original:net(d.v2,original.v2),v2Reversed:net(d.v2,reverse.v2)};
 if(Object.values(arms).some(x=>x!==null&&(!Number.isFinite(x.pips)||!Number.isFinite(x.r))))return {status:'INVALID_SCORE'};
 return {status:'MEASURED',key:d.key,scopeHash:d.scopeHash,accountType:d.accountType,
  instrument:d.instrument,barEnd:d.barEnd,registeredAt:d.registeredAt,inputHash:d.inputHash,
  entryAt:original.entryAt,exitAt:original.exitAt,roundTripExtraPips:cost,arms};
}
function summarizeFourWay(records){
 if(!Array.isArray(records))throw Error('EXPECTED_RESEARCH_RECORDS');
 // Every duplicated registered key is excluded, including its first copy.
 const keyCounts=new Map();
 for(const r of records){const k=r?.decision?.key;if(typeof k==='string')keyCounts.set(k,(keyCounts.get(k)||0)+1);}
 const exclusions={},groups=new Map();let measured=0;
 const exclude=k=>{exclusions[k]=(exclusions[k]||0)+1;};
 for(const r of records){
   if(keyCounts.get(r?.decision?.key)>1){exclude('DUPLICATE_REGISTERED_KEY');continue;}
   const result=scoreFourWay(r);if(result.status!=='MEASURED'){exclude(result.status);continue;}
   measured++;
   const key=JSON.stringify([result.accountType,result.scopeHash,result.instrument]);
   if(!groups.has(key))groups.set(key,{accountType:result.accountType,scopeHash:result.scopeHash,instrument:result.instrument,rows:[]});
   groups.get(key).rows.push(result);
 }
 const totals=Array.from(groups.values(),g=>{
   const arms={};
   for(const arm of ARMS){
     const values=g.rows.map(x=>x.arms[arm]).filter(x=>x!==null);
     const win=values.filter(x=>x.pips>0),loss=values.filter(x=>x.pips<0);
     const profit=win.reduce((s,x)=>s+x.pips,0),lossAbs=-loss.reduce((s,x)=>s+x.pips,0);
     const totalPips=values.reduce((s,x)=>s+x.pips,0);
     arms[arm]={signals:values.length,abstentions:g.rows.length-values.length,
       positive:win.length,negative:loss.length,flat:values.length-win.length-loss.length,
       totalPips,meanPipsPerOpportunity:totalPips/g.rows.length,
       meanPipsPerSignal:values.length?totalPips/values.length:null,
       positiveRate:values.length?win.length/values.length:null,
       profitFactorPips:lossAbs>0?profit/lossAbs:null,
       totalR:values.reduce((s,x)=>s+x.r,0)};
   }
   return {accountType:g.accountType,scopeHash:g.scopeHash,instrument:g.instrument,measured:g.rows.length,arms};
 });
 return {artifact:'v2-four-way-fixed-horizon-quote-research-v1',authority:'NONE',researchOnly:true,
  actualBrokerComparison:false,fullCostsVerified:false,portfolioSimulation:false,
  abstentionScoredAsZeroAtOpportunityLevel:true,
  attempted:records.length,measured,excluded:records.length-measured,exclusions,groups:totals};
}
module.exports={scoreFourWay,summarizeFourWay};
