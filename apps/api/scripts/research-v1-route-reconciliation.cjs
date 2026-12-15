'use strict';
// Offline evidence normalization, never imported by the execution scheduler.
const ROUTES = Object.freeze({TREND_CONTINUATION:'M1_TREND_CONTINUATION',EARLY_TRANSITION:'M1_EARLY_TRANSITION',CONFIRMED_REVERSAL:'M1_CONFIRMED_REVERSAL'});
const TIMING = new Set(['MULTIMODEL_CONTINUATION_TIMING_NOT_READY','MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED','MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED']);
const validSide = v => v==='BUY'||v==='SELL';
const validBlockers = v => Array.isArray(v)&&v.every(x=>typeof x==='string'&&x.length>0);
const finite = v => typeof v==='number'&&Number.isFinite(v);
const fixed = Object.freeze({researchOnly:true,executionAuthority:'NONE',modifiesExecution:false,promotionEligible:false,qualificationEvidence:false});

function reconcile(row) {
  const r = row && typeof row==='object' ? row : {};
  const plan = typeof r.planRoute==='string'&&Object.hasOwn(ROUTES,r.planRoute)?r.planRoute:null;
  const timing = [...Object.values(ROUTES),'ABSTAIN'].includes(r.m1Route)?r.m1Route:null;
  const side=validSide(r.direction)?r.direction:null;
  const valid=Boolean(plan&&timing&&side&&validBlockers(r.finalBlockers)&&validBlockers(r.authorityBlockers)&&typeof r.planAdmitted==='boolean'&&typeof r.governanceEligible==='boolean'&&typeof r.portfolioSnapshotAvailable==='boolean'&&['NONE','BROKER_NATIVE','PAPER_ONLY_RESEARCH'].includes(r.originalAuthority));
  const originalBlockers=valid?[...new Set([...r.finalBlockers,...r.authorityBlockers])]:null;
  // Both route labels are evaluated on a shared candidate. Do not invent two independent votes.
  const relation=!side||!plan||!timing?'UNKNOWN':timing==='ABSTAIN'?'M1_ABSTAIN':ROUTES[plan]===timing?'SAME_CANDIDATE_SAME_ROUTE':'SAME_CANDIDATE_DIFFERENT_ROUTE';
  const e=r.expert&&typeof r.expert==='object'?r.expert:{};
  const recordedExpertSide=validSide(e.direction)?e.direction:null;
  const expertSideRelation=!side||!recordedExpertSide?'UNKNOWN':recordedExpertSide===side?'SAME_SIDE':'OPPOSITE_SIDE';
  const t=typeof r.evaluatedAt==='string'?Date.parse(r.evaluatedAt):NaN;
  const et=typeof e.decisionTime==='string'?Date.parse(e.decisionTime):NaN;
  const age=Number.isFinite(t)&&Number.isFinite(et)?(t-et)/1000:null;
  // Freshness is descriptive, not a new admission threshold. Preserve the
  // recorded overlay state and causal time instead of relabeling ABSTAIN as CONFIRM.
  const provenance=!recordedExpertSide?'MISSING_SIDE':e.allBrokerNative!==true?'UNVERIFIED_NATIVE':age===null?'MISSING_TIME':age<0?'FUTURE_TIMESTAMP':!finite(e.freshnessSeconds)||e.freshnessSeconds<0?'MISSING_RECORDED_AGE':age!==e.freshnessSeconds?'AGE_MISMATCH':'RECORDED_CAUSAL_EVIDENCE';
  const expertState=['CONFIRM','CONFLICT','ABSTAIN','STALE','UNAVAILABLE'].includes(e.state)?e.state:'UNKNOWN';
  const votes=Number.isSafeInteger(e.longVotes)&&Number.isSafeInteger(e.shortVotes)&&e.longVotes>=0&&e.shortVotes>=0?{buy:e.longVotes,sell:e.shortVotes}:null;
  return {...fixed,recordValid:valid,proposedDirection:side,planRoute:plan,m1Route:timing,routeRelation:relation,independentDirectionVotesEstablished:false,expert:{recordedSide:recordedExpertSide,sideRelation:expertSideRelation,state:expertState,provenance,ageSeconds:age,votes,confidence:finite(e.ensembleConfidence)&&e.ensembleConfidence>=0&&e.ensembleConfidence<=1?e.ensembleConfidence:null},planAdmitted:typeof r.planAdmitted==='boolean'?r.planAdmitted:null,governanceEligible:typeof r.governanceEligible==='boolean'?r.governanceEligible:null,portfolioSnapshotAvailable:typeof r.portfolioSnapshotAvailable==='boolean'?r.portfolioSnapshotAvailable:null,originalAuthority:valid?r.originalAuthority:null,originalBlockers,timingBlockers:valid?originalBlockers.filter(x=>TIMING.has(x)):null,otherBlockers:valid?originalBlockers.filter(x=>!TIMING.has(x)):null};
}
function summarize(rows){
  if(!Array.isArray(rows)||rows.length>10000)throw Error('bounded evidence array required');
  const counts={};let malformed=0;
  for(const row of rows){const v=reconcile(row);if(!v.recordValid){malformed++;continue}const k=[v.routeRelation,v.planRoute,v.m1Route,v.expert.sideRelation,v.expert.state].join(' / ');counts[k]=(counts[k]||0)+1;}
  return {...fixed,records:rows.length,malformed,counts};
}
module.exports={reconcile,summarize};
