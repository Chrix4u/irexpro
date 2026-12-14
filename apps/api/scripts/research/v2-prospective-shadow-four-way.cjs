'use strict';
// Offline-only, fixed-horizon quote comparison. No database, broker, runtime
// import or admission change. Caller must supply original frozen decisions
// and independently verified same-scope quote evidence.
const {PAIRS,M5,MINUTE,HORIZON,hash,settle}=require('./v2-prospective-shadow.cjs');
const ARMS=['v1Original','v1Reversed','v2Original','v2Reversed'];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const sideOK=s=>s===null||(s&&['BUY','SELL'].includes(s.direction)&&Number.isFinite(s.stopDistance)&&s.stopDistance>0);
const flip=s=>s===null?null:{...s,direction:s.direction==='BUY'?'SELL':'BUY'};
const sameScope=(d,q)=>q&&q.scopeHash===d.scopeHash&&q.accountType===d.accountType&&q.instrument===d.instrument;
function validFrozenDecision(d){
 return Boolean(d&&d.kind==='DECISION'&&d.status==='READY'&&hex(d.scopeHash)&&hex(d.inputHash)&&
    ['LIVE','DEMO'].includes(d.accountType)&&PAIRS.includes(d.instrument)&&
    Number.isSafeInteger(d.barEnd)&&d.barEnd>0&&d.barEnd%M5===0&&
    Number.isSafeInteger(d.registeredAt)&&d.registeredAt>=d.barEnd&&d.registeredAt-d.barEnd<=2*MINUTE&&
    d.key===hash([d.scopeHash,d.instrument,d.barEnd])&&sideOK(d.v1Mirror)&&sideOK(d.v2));
}
function scoreFourWay(record){
 const d=record?.decision;
 if(!validFrozenDecision(d))return {status:'INVALID_FROZEN_DECISION'};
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

// Plan timestamps and provenance are supplied by the research operator;
// validating their structure does NOT authenticate preregistration.
function normalizePlan(plan){
 if(!plan||!['EXPLORATORY','FORWARD_HOLDOUT'].includes(plan.studyType)||
    !Number.isSafeInteger(plan.startAt)||!Number.isSafeInteger(plan.endAt)||
    plan.startAt<=0||plan.endAt<=plan.startAt||
    typeof plan.sourceCommit!=='string'||!/^[a-f0-9]{40}$/.test(plan.sourceCommit)||
    !Array.isArray(plan.scopes)||plan.scopes.length===0||
    !Array.isArray(plan.instruments)||plan.instruments.length===0)
   throw Error('INVALID_STUDY_PLAN');
 if(plan.studyType==='FORWARD_HOLDOUT'&&(!Number.isSafeInteger(plan.preregisteredAt)||
    plan.preregisteredAt<=0||plan.preregisteredAt>=plan.startAt))
   throw Error('HOLDOUT_PLAN_MUST_PRECEDE_WINDOW');
 const scopes=plan.scopes.map(s=>{
   if(!s||!hex(s.scopeHash)||!['DEMO','LIVE'].includes(s.accountType))throw Error('INVALID_PLAN_SCOPE');
   return {scopeHash:s.scopeHash,accountType:s.accountType};
 }).sort((a,b)=>a.scopeHash.localeCompare(b.scopeHash));
 if(new Set(scopes.map(x=>x.scopeHash)).size!==scopes.length)throw Error('DUPLICATE_PLAN_SCOPE');
 const instruments=[...plan.instruments].sort();
 if(new Set(instruments).size!==instruments.length||instruments.some(p=>!PAIRS.includes(p)))
   throw Error('INVALID_PLAN_INSTRUMENT');
 const roundTripExtraPips={};
 for(const pair of instruments){
   const cost=plan.roundTripExtraPips?.[pair];
   if(!Number.isFinite(cost)||cost<0)throw Error('INVALID_PLAN_COST');
   roundTripExtraPips[pair]=cost;
 }
 return {studyType:plan.studyType,sourceCommit:plan.sourceCommit,startAt:plan.startAt,endAt:plan.endAt,
  preregisteredAt:plan.studyType==='FORWARD_HOLDOUT'?plan.preregisteredAt:null,scopes,instruments,roundTripExtraPips};
}
function runPlannedFourWay(records,rawPlan){
 if(!Array.isArray(records))throw Error('EXPECTED_RESEARCH_RECORDS');
 const plan=normalizePlan(rawPlan),keyCounts=new Map(),selectionExclusions={},candidates=[];
 const exclude=k=>{selectionExclusions[k]=(selectionExclusions[k]||0)+1;};
 const scopes=new Map(plan.scopes.map(x=>[x.scopeHash,x.accountType]));
 for(const r of records){const k=r?.decision?.key;if(typeof k==='string')keyCounts.set(k,(keyCounts.get(k)||0)+1);}
 for(const r of records){
   const d=r?.decision;
   if(keyCounts.get(d?.key)>1){exclude('DUPLICATE_REGISTERED_KEY');continue;}
   if(!validFrozenDecision(d)){exclude('INVALID_FROZEN_DECISION');continue;}
   if(scopes.get(d.scopeHash)!==d.accountType||!plan.instruments.includes(d.instrument)){exclude('OUTSIDE_PLAN_SCOPE');continue;}
   const entry=Math.ceil(d.registeredAt/MINUTE)*MINUTE,end=entry+HORIZON+MINUTE;
   if(d.registeredAt<plan.startAt||end>plan.endAt){exclude('OUTSIDE_PLAN_WINDOW');continue;}
   candidates.push({record:r,entry,end});
 }
 // Deterministic chronology; no quote outcome or cost-dependent eligibility.
 // Missing quotes still consume the preselected opportunity's time slot.
 candidates.sort((a,b)=>a.record.decision.registeredAt-b.record.decision.registeredAt||
   a.record.decision.key.localeCompare(b.record.decision.key));
 const watermark=new Map(),selected=[],selectedKeys=[];
 for(const {record,entry,end} of candidates){
   const d=record.decision,k=JSON.stringify([d.accountType,d.scopeHash,d.instrument]);
   if(entry<(watermark.get(k)??0)){exclude('OVERLAPPING_HORIZON');continue;}
   watermark.set(k,end);selectedKeys.push(d.key);
   // The plan fixes the cost, rather than accepting an outcome-dependent
   // per-record cost. A mismatched declared cost is an invalid selected row.
   selected.push({...record,roundTripExtraPips:record.roundTripExtraPips===plan.roundTripExtraPips[d.instrument]?
      plan.roundTripExtraPips[d.instrument]:null});
 }
 const report=summarizeFourWay(selected);
 return {...report,plan,planSha256:hash(plan),preregistrationAuthenticated:false,
  selectionPolicy:'FIRST_CHRONOLOGICAL_NONOVERLAPPING_PER_SCOPE_INSTRUMENT',
  inputCount:records.length,selectionExcluded:records.length-selected.length,selectionExclusions,
  selectedKeys,selectedCount:selected.length};
}
module.exports={scoreFourWay,summarizeFourWay,runPlannedFourWay,normalizePlan};
