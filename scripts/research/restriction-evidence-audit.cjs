'use strict';
// Offline inventory of existing decisions and their recorded observations.
// No market replay, predictions, execution decisions, broker or DB access.
const {readFileSync}=require('node:fs');
const VERSION='restriction-evidence-audit-v1';
const accountTypes=new Set(['LIVE','DEMO','PAPER']);
const driftStates=new Set(['NORMAL','STRESSED','OUT_OF_DISTRIBUTION']);
const knownOutcomes=new Set(['TP','SL','MTM']);
const ARTIFACT='m1-shadow-outcome-15m-v1';
const validText=v=>typeof v==='string'&&v.trim().length>0;
const ts=v=>typeof v==='string'?Date.parse(v):NaN;
function audit(input){
 if(!input||!Array.isArray(input.rows)||!validText(input.policyVersion))throw Error('INVALID_INPUT');
 const from=ts(input.from),through=ts(input.through);
 if(!Number.isFinite(from)||!Number.isFinite(through)||from>=through)throw Error('INVALID_WINDOW');
 const seen=new Set(),groups=new Map(),episodes=new Map(),blockerCounts=new Map();
 for(const r of input.rows){
  if(!r||!validText(r.decisionKey)||!validText(r.accountScope)||!accountTypes.has(r.accountType)||!validText(r.instrument)||!['BUY','SELL'].includes(r.direction)||!validText(r.route)||!validText(r.policyVersion))throw Error('INVALID_ROW');
  if(seen.has(r.decisionKey))throw Error('DUPLICATE_DECISION');
  seen.add(r.decisionKey);
  const at=ts(r.evaluatedAt);
  if(!Number.isFinite(at)||at<from||at>=through)throw Error('OUTSIDE_WINDOW');
  if(!Array.isArray(r.blockers)||r.blockers.some(x=>!validText(x)))throw Error('INVALID_BLOCKERS');
  const drift=driftStates.has(r.driftState)?r.driftState:'UNKNOWN';
  const key=JSON.stringify([r.accountScope,r.accountType,r.route,drift]);
  if(!groups.has(key))groups.set(key,{accountScope:r.accountScope,accountType:r.accountType,route:r.route,driftState:drift,rows:0,policyMismatch:0,authorityNone:0,recordedExecutionSuccess:0,missingOutcome:0,unverifiedOutcome:0,validOutcomeRows:0,uniqueObservedEpisodes:0,duplicateEpisodeRows:0,conflictingEpisodes:0,reliabilityRows:0,reliabilityUnknown:0,sameAccountOnly:0,crossConnectionEvidence:0,demoNamedBlockerRows:0});
  const g=groups.get(key);g.rows++;
  if(r.policyVersion!==input.policyVersion){g.policyMismatch++;continue}
  if(r.executionAuthority==='NONE')g.authorityNone++;
  if(r.outcomeState==='EXECUTION_SUCCEEDED')g.recordedExecutionSuccess++;
  for(const code of new Set(r.blockers)){
   const b=JSON.stringify([r.accountType,code]);blockerCounts.set(b,(blockerCounts.get(b)||0)+1);
  }
  if(r.blockers.includes('M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED'))g.demoNamedBlockerRows++;
  if(r.reliability!=null){
   g.reliabilityRows++;
   const ev=r.reliability;
   if(!Array.isArray(ev.evidenceAccountScopes)||!ev.evidenceAccountScopes.length||ev.evidenceAccountScopes.some(x=>!validText(x))||!Number.isSafeInteger(ev.bootstrapSampleCount)||ev.bootstrapSampleCount<0)g.reliabilityUnknown++;
   else if(ev.evidenceAccountScopes.some(x=>x!==r.accountScope))g.crossConnectionEvidence++;
   else if(ev.bootstrapSampleCount===0)g.sameAccountOnly++;
   else g.reliabilityUnknown++;
  }
  const o=r.shadowOutcome;
  if(o==null){g.missingOutcome++;continue}
  const observed=ts(o.observedAt);
  if(o.artifact!==ARTIFACT||o.modifiesExecution!==false||o.source!=='COMPLETED_M1_OHLC'||!knownOutcomes.has(o.outcome)||o.policyVersion!==r.policyVersion||o.instrument!==r.instrument||o.direction!==r.direction||o.route!==r.route||!validText(o.episodeKey)||!Number.isFinite(o.netRMultiple)||!Number.isFinite(observed)||observed<at||observed>=through||r.executionAuthority!=='NONE'){
   g.unverifiedOutcome++;continue;
  }
  g.validOutcomeRows++;
  // Episode identity is scoped to account, route, instrument, direction and
  // policy. No cross-account merging or implicit independent sample claim.
  const ekey=JSON.stringify([r.accountScope,r.accountType,r.route,r.instrument,r.direction,r.policyVersion,o.episodeKey]);
  const fingerprint=JSON.stringify([key,o.outcome,o.netRMultiple,o.observedAt]);
  if(!episodes.has(ekey))episodes.set(ekey,{key,fingerprint,conflict:false});
  else{g.duplicateEpisodeRows++;const e=episodes.get(ekey);if(e.fingerprint!==fingerprint)e.conflict=true}
 }
 for(const e of episodes.values()){
  const g=groups.get(e.key);if(e.conflict)g.conflictingEpisodes++;else g.uniqueObservedEpisodes++;
 }
 return {artifact:VERSION,executionAuthority:'NONE',modifiesExecution:false,from:input.from,through:input.through,policyVersion:input.policyVersion,rowCount:seen.size,interpretation:'Descriptive recorded evidence only. Missing outcomes are not losses or wins; episode counts are not independent samples. No calibration, qualification, or order authorization.',groups:[...groups.values()].sort((a,b)=>JSON.stringify([a.accountType,a.accountScope,a.route,a.driftState]).localeCompare(JSON.stringify([b.accountType,b.accountScope,b.route,b.driftState]))),blockers:[...blockerCounts].map(([key,count])=>{const [accountType,code]=JSON.parse(key);return{accountType,code,count}}).sort((a,b)=>a.accountType.localeCompare(b.accountType)||b.count-a.count||a.code.localeCompare(b.code))};
}
module.exports={audit};
if(require.main===module){try{if(process.argv.length!==3)throw Error('USAGE: node restriction-evidence-audit.cjs <local-redacted-json>');console.log(JSON.stringify(audit(JSON.parse(readFileSync(process.argv[2],'utf8'))),null,2))}catch(e){console.error(e.message);process.exitCode=1}}
