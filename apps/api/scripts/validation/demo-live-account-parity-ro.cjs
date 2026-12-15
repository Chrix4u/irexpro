'use strict';
// Operator-run read-only diagnostic, never a trading or deployment command.
const {compareAccountFunnels}=require('./demo-live-funnel-parity-ro.cjs');
const {summarizeLiveEntryDecisions}=require('./pepperstone-live-entry-gates-ro.cjs');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LIMIT=1500;
function validateScope({ownerId,demoId,liveId,now,minutes}){
  if(![ownerId,demoId,liveId].every(x=>typeof x==='string'&&UUID.test(x))||
     demoId.toLowerCase()===liveId.toLowerCase()) throw Error('INVALID_EXACT_ACCOUNT_SCOPE');
  if(!(now instanceof Date)||!Number.isFinite(now.getTime())||
     !Number.isInteger(minutes)||minutes<1||minutes>60)throw Error('INVALID_BOUNDED_WINDOW');
}
function aggregate(rows,countOrders){
  const {latestByPair, ...summary}=summarizeLiveEntryDecisions(rows,{countOrders});
  // Keep only known aggregate stage counters, not arbitrary persisted reason
  // strings, labels, identifiers or error text.
  const keys=['decisionRows','planBAdmitted','m1RouteQualified','admittedWithAnyM1Route',
    'exactModelM1RouteMatch','primaryModelAuthorityGranted','primaryReversalTimingBridges',
    'primaryHeldBeforeBroker','primaryHeldWithoutReason','brokerNativeAuthorityGranted',
    'brokerAuthorizedButRejected','executionSucceeded','authorizedOutcomeUnknown',
    'paperOnlyResearch','recordedLiveOrders'];
  const out=Object.fromEntries(keys.map(k=>[k,summary[k]]));
  out.recordedOrders=out.recordedLiveOrders;
  delete out.recordedLiveOrders;
  return out;
}
async function readParity(db,scope){
  validateScope(scope);
  const {ownerId,demoId,liveId,now,minutes}=scope;
  const since=new Date(now.getTime()-minutes*60000);
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try{
    const accounts=await db.query(
      "SELECT id,account_type FROM broker.broker_connections WHERE user_id=$1 "+
      "AND id IN ($2,$3) AND broker_id='pepperstone-ctrader' "+
      "AND provider_broker_identity='pepperstone' AND deleted_at IS NULL",
      [ownerId,demoId,liveId]);
    if(accounts.rows.length!==2||
       !accounts.rows.some(r=>String(r.id).toLowerCase()===demoId.toLowerCase()&&r.account_type==='DEMO')||
       !accounts.rows.some(r=>String(r.id).toLowerCase()===liveId.toLowerCase()&&r.account_type==='LIVE'))
      throw Error('EXACT_ACCOUNT_BINDING_NOT_PROVEN');
    async function load(id){
      const params=[id,ownerId,since,now];
      const result=await db.query(
        "SELECT bar_time,instrument,direction,route,execution_authority,blockers,"+
        "governance->'routeDecision'->>'reason' m1_reason,"+
        "governance->'multimodelEnsemble'->>'paperAdmitted' plan_b_admitted,"+
        "governance->'multimodelEnsemble'->>'strategyRoute' plan_b_route,"+
        "governance->'multimodelAuthority'->>'authorityPath' primary_authority,"+
        "governance->'multimodelAuthority'->>'reversalTimingBridge' reversal_bridge,"+
        "outcome_state,outcome_reason FROM trading.m1_tactical_decisions "+
        "WHERE broker_connection_id=$1 AND user_id=$2 AND evaluated_at >= $3 AND evaluated_at < $4 "+
        "ORDER BY evaluated_at DESC,created_at DESC LIMIT 1501",params);
      if(result.rows.length>LIMIT)throw Error('DECISION_WINDOW_TRUNCATED');
      const orders=await db.query(
        "SELECT count(*)::int n FROM trading.orders WHERE broker_connection_id=$1 "+
        "AND user_id=$2 AND created_at >= $3 AND created_at < $4",params);
      const count=orders.rows[0]?.n;
      if(!Number.isSafeInteger(count)||count<0)throw Error('ORDER_COUNT_UNPROVEN');
      return {rows:result.rows.map(r=>({...r,bar_time:r.bar_time instanceof Date?r.bar_time.toISOString():r.bar_time})),count};
    }
    const d=await load(demoId),l=await load(liveId);
    return {readOnly:true,window:{since:since.toISOString(),until:now.toISOString()},
      demo:aggregate(d.rows,d.count),live:aggregate(l.rows,l.count),
      comparison:compareAccountFunnels({demo:d.rows,live:l.rows})};
  }finally{await db.query('ROLLBACK');}
}
async function main(){
  const fs=require('node:fs');
  const envPath=process.env.IREXPRO_READONLY_ENV_PATH;
  if(!envPath)throw Error('EXPLICIT_PRIVATE_ENV_PATH_REQUIRED');
  const env=require('dotenv').parse(fs.readFileSync(envPath));
  const scope={ownerId:env.VPS_FOREX_SCANNER_USER_ID,
    demoId:process.env.IREXPRO_PARITY_DEMO_CONNECTION_ID,
    liveId:process.env.IREXPRO_PARITY_LIVE_CONNECTION_ID,
    now:new Date(),minutes:30};
  validateScope(scope);
  const {Client}=require('pg');
  const db=new Client({host:env.DB_HOST,port:Number(env.DB_PORT||5432),
    database:env.DB_NAME,user:env.DB_USER,password:env.DB_PASSWORD,
    ssl:env.DB_SSL==='true'?{rejectUnauthorized:false}:false,
    connectionTimeoutMillis:4000,statement_timeout:8000,
    options:'-c default_transaction_read_only=on',
    application_name:'irexpro_account_parity_readonly'});
  try{await db.connect();console.log(JSON.stringify(await readParity(db,scope),null,2));}
  finally{await db.end().catch(()=>{});}
}
if(require.main===module)main().catch(()=>{console.error('ACCOUNT_PARITY_AUDIT_FAILED');process.exitCode=1;});
module.exports={readParity};
