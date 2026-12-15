'use strict';
// Research-only: classify persisted evidence, never grant or modify execution.
const FAMILIES=new Set(['TREND_CONTINUATION','EARLY_TRANSITION','CONFIRMED_REVERSAL']);
const PAIRS=new Set(['EURUSD','USDCHF','AUDUSD','USDCAD','USDJPY','GBPUSD']);
const ROUTES=new Set(['M1_TREND_CONTINUATION','M1_EARLY_TRANSITION','M1_CONFIRMED_REVERSAL']);
const LIMIT=10000;
const minute=60000;
function time(v){return typeof v==='string'||v instanceof Date?new Date(v).getTime():NaN;}
function validate(row,asOf){
  const o=row.shadow;
  if(!o||o.artifact!=='m1-shadow-outcome-15m-v1'||o.modifiesExecution!==false||
    row.execution_authority!=='NONE'||o.episodeLeaderDecisionId!==row.id||
    !row.id||o.route!==row.route||o.instrument!==row.instrument||
    o.direction!==row.direction||!row.policy_version||o.policyVersion!==row.policy_version||
    time(o.episodeStartBarTime)!==time(row.bar_time)) return 'LINEAGE_MISMATCH';
  if(!PAIRS.has(row.instrument)||!ROUTES.has(row.route)||!['BUY','SELL'].includes(row.direction))
    return 'INVALID_SCOPE_FIELDS';
  if(o.source!=='COMPLETED_M1_OHLC'||!['TP','SL','MTM'].includes(o.outcome))
    return 'UNOBSERVABLE_OR_AMBIGUOUS';
  const evaluated=time(row.evaluated_at),entry=time(o.entryBarOpenTime),observed=time(o.observedAt),
    terminal=time(o.terminalBarOpenTime);
  if(![evaluated,entry,observed,terminal].every(Number.isFinite)||
    entry!==evaluated+minute||observed!==entry+15*minute||
    terminal<entry||terminal>=observed||(terminal-entry)%minute!==0||observed>asOf||
    time(row.bar_time)>evaluated) return 'INVALID_CAUSAL_WINDOW';
  const cost=o.estimatedExecutionCostR,gross=o.grossRMultiple,net=o.netRMultiple;
  if(![cost,gross,net].every(Number.isFinite)||cost<0||
    Math.abs(gross-cost-net)>1e-8) return 'INVALID_COST_ARITHMETIC';
  return null;
}
function summarize(rows,asOf){
  if(!Array.isArray(rows)||rows.length>LIMIT||!Number.isFinite(time(asOf)))throw Error('INVALID_OR_TRUNCATED_INPUT');
  const counts=new Map(); for(const r of rows) counts.set(r.id,(counts.get(r.id)||0)+1);
  const rejected={},groups=new Map();let accepted=0;
  for(const r of rows){
    const reason=counts.get(r.id)>1?'DUPLICATE_EPISODE':validate(r,time(asOf));
    if(reason){rejected[reason]=(rejected[reason]||0)+1;continue;}
    // Unknown family stays explicitly unknown; never infer from timing route.
    const family=FAMILIES.has(r.model_family)?r.model_family:'UNKNOWN';
    const k=[family,r.route,r.instrument,r.direction].join('|');
    const g=groups.get(k)||{family,route:r.route,instrument:r.instrument,direction:r.direction,samples:0};
    g.samples++;groups.set(k,g);accepted++;
  }
  return {diagnosticOnly:true,modifiesExecution:false,source:'HYPOTHETICAL_SHADOW_NOT_BROKER_FILLS',
    asOf:new Date(time(asOf)).toISOString(),rows:rows.length,accepted,rejected,
    cohorts:[...groups.values()].sort((a,b)=>[a.family,a.route,a.instrument,a.direction].join('|').localeCompare([b.family,b.route,b.instrument,b.direction].join('|'))),
    actualProfitabilityProven:false,falseRejectionProven:false};
}
module.exports={summarize};
