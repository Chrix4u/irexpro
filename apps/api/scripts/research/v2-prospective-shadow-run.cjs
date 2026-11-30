'use strict';
// Dedicated read-only observation runner. Runtime requires explicit operator
// environment path and private state path, not a production application boot.
const fs=require('node:fs'),path=require('node:path');
const {PAIRS,M5,MINUTE,HORIZON,evaluate,settle,summarize,hash,PARALLEL_MARK_POLICY,settleParallel,summarizeParallel}=require('./v2-prospective-shadow.cjs');
const MAX_LEDGER=16*1024*1024;
const required=name=>{const v=process.env[name];if(!v)throw Error('MISSING_RUNTIME_CONFIGURATION');return v;};
function readLedger(p){
  if(!fs.existsSync(p))return [];
  const st=fs.lstatSync(p);
  if(!st.isFile()||(st.mode&0o077)!==0||st.size>MAX_LEDGER)throw Error('LEDGER_INVALID_OR_FULL');
  return fs.readFileSync(p,'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
// Old observations may mature after the selected market source changes.
// Match only the original owner-bound scope, never the currently active
// account's prices. Unresolvable or ambiguous scopes remain pending.
function selectSettlementWork(events,connections,owner,observedAt,limit=100){
  const scopes=new Map();
  for(const c of connections){
    if(!c.id||!['DEMO','LIVE'].includes(c.account_type))continue;
    const k=hash([owner,c.id]);
    if(!scopes.has(k))scopes.set(k,[]);
    scopes.get(k).push(c);
  }
  const settled=new Set(events.filter(e=>e.kind==='SETTLEMENT').map(e=>e.key));
  const seen=new Set(),work=[];
  const counts={notMature:0,unmatched:0,invalid:0,deferredByLimit:0};
  for(const d of events){
    if(d.kind!=='DECISION'||settled.has(d.key)||seen.has(d.key))continue;
    seen.add(d.key);
    if(typeof d.key!=='string'||!PAIRS.includes(d.instrument)||
        !Number.isSafeInteger(d.registeredAt)||d.registeredAt<=0){
      counts.invalid++;continue;
    }
    const start=Math.ceil(d.registeredAt/MINUTE)*MINUTE,finish=start+HORIZON;
    if(observedAt<finish+3*MINUTE){counts.notMature++;continue;}
    const matches=scopes.get(d.scopeHash)||[];
    if(matches.length!==1||matches[0].account_type!==d.accountType){
      counts.unmatched++;continue;
    }
    if(work.length>=limit){counts.deferredByLimit++;continue;}
    work.push({decision:d,connection:matches[0],start,finish});
  }
  return {work,counts};
}
async function main(){
  const envPath=required('V2_SHADOW_API_ENV_PATH'),state=required('V2_SHADOW_STATE_DIR');
  const st=fs.lstatSync(state);
  if(!st.isDirectory()||(st.mode&0o077)!==0||st.uid!==process.getuid())throw Error('STATE_DIR_NOT_PRIVATE');
  const env=require('dotenv').parse(fs.readFileSync(envPath));
  if(!env.VPS_FOREX_SCANNER_USER_ID)throw Error('OWNER_NOT_CONFIGURED');
  const ledger=path.join(state,'observations.jsonl'),report=path.join(state,'report.json');
  const events=readLedger(ledger),keys=new Set(events.map(x=>x.kind+':'+x.key));
  const append=e=>{if(keys.has(e.kind+':'+e.key))return;
    const line=JSON.stringify(e)+'\n';
    const current=fs.existsSync(ledger)?fs.statSync(ledger).size:0;
    if(current+Buffer.byteLength(line)>MAX_LEDGER)throw Error('LEDGER_CAP_REACHED');
    const fd=fs.openSync(ledger,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o600);
    try{fs.writeFileSync(fd,line);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    events.push(e);keys.add(e.kind+':'+e.key);};
  const {Client}=require('pg');
  const db=new Client({host:env.DB_HOST,port:Number(env.DB_PORT||5432),database:env.DB_NAME,user:env.DB_USER,password:env.DB_PASSWORD,
    ssl:env.DB_SSL==='true'?{rejectUnauthorized:false}:false,options:'-c default_transaction_read_only=on',statement_timeout:5000,connectionTimeoutMillis:5000});
  const observedAt=Date.now(),statuses={};
  // Keep every distinct broker connection separate, even within DEMO/LIVE.
  const scopes=()=>[...new Set(events.map(e=>e.scopeHash))].map(k=>{
    const own=events.filter(e=>e.scopeHash===k);
    return {scopeAlias:k.slice(0,16),accountType:own[0].accountType,...summarize(own),parallelQuoteMeasurement:summarizeParallel(own)};
  });
  let accountType=null,sourceStatus='NO_UNIQUE_ACTIVE_SOURCE',settlementDiagnostics=null;
  await db.connect();
  try{
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const scope=(await db.query("SELECT DISTINCT b.id,b.account_type FROM broker.broker_connections b JOIN trading.trading_sessions s ON s.broker_connection_id=b.id AND s.user_id=b.user_id WHERE b.user_id=$1 AND b.broker_id='pepperstone-ctrader' AND b.account_type IN ('DEMO','LIVE') AND b.status='CONNECTED' AND b.deleted_at IS NULL AND s.status='ACTIVE'",[env.VPS_FOREX_SCANNER_USER_ID])).rows;
    const known=(await db.query("SELECT id,account_type FROM broker.broker_connections WHERE user_id=$1 AND broker_id='pepperstone-ctrader' AND account_type IN ('DEMO','LIVE') AND status='CONNECTED' AND deleted_at IS NULL",[env.VPS_FOREX_SCANNER_USER_ID])).rows;
    const selected=selectSettlementWork(events,known,env.VPS_FOREX_SCANNER_USER_ID,observedAt);
    settlementDiagnostics={...selected.counts,processed:selected.work.length};
    for(const {decision:d,connection:c,start,finish} of selected.work){
      const rows=(await db.query("SELECT bucket_time,source,bid_close,ask_close,last_quote_sample_at,last_positive_bid,last_positive_ask,last_positive_sample_at FROM market_data.provider_quote_candles WHERE connection_id=$1 AND instrument=$2 AND timeframe='M1' AND bucket_time=ANY($3::timestamptz[])",[c.id,d.instrument,[new Date(start).toISOString(),new Date(finish).toISOString()]])).rows;
      const first=rows.find(r=>new Date(r.bucket_time).getTime()===start),last=rows.find(r=>new Date(r.bucket_time).getTime()===finish);
      const parallelMark=settleParallel(d,first,last);
      append({kind:'SETTLEMENT',key:d.key,scopeHash:d.scopeHash,accountType:d.accountType,settledAt:Date.now(),
        ...settle(d,first,last),...(parallelMark?{parallelMark}:{})});
    }
    // Data source only. Even if LIVE market quotes are selected, V2 has no
    // account execution capability. Never mix accounts in a paired record.
    if(scope.length===1){
      const c=scope[0],scopeHash=hash([env.VPS_FOREX_SCANNER_USER_ID,c.id]);
      accountType=c.account_type;sourceStatus='ACTIVE_MARKET_SOURCE';
      for(const pair of PAIRS){
        const bars=(await db.query("SELECT bucket_time,open,high,low,close,source FROM market_data.provider_quote_candles WHERE connection_id=$1 AND instrument=$2 AND timeframe='M5' AND bucket_time+INTERVAL '5 minutes'<=$3::timestamptz ORDER BY bucket_time DESC LIMIT 150",[c.id,pair,new Date(observedAt).toISOString()])).rows.reverse();
        const d=evaluate(bars,pair,Date.now());statuses[pair]=d.status;
        if(d.status!=='READY')continue;
        const key=hash([scopeHash,pair,d.barEnd]);
        if(keys.has('DECISION:'+key))continue;
        const actual=(await db.query("SELECT COUNT(*)::int AS n,COUNT(*) FILTER(WHERE execution_authority='BROKER_NATIVE')::int AS authorized FROM trading.m1_tactical_decisions WHERE user_id=$1 AND broker_connection_id=$2 AND instrument=$3 AND evaluated_at>=$4 AND evaluated_at<$5",[env.VPS_FOREX_SCANNER_USER_ID,c.id,pair,new Date(d.barEnd-M5).toISOString(),new Date(d.barEnd).toISOString()])).rows[0];
        append({kind:'DECISION',key,scopeHash,accountType,instrument:pair,registeredAt:Date.now(),actualV1Decisions:actual.n,actualV1Authorized:actual.authorized,parallelMarkPolicy:PARALLEL_MARK_POLICY,...d});
      }
    }
    await db.query('ROLLBACK');
  }finally{await db.end();}
  const result={artifact:'v2-prospective-entry-shadow-v1',generatedAt:new Date().toISOString(),authority:'NONE',researchOnly:true,
    sourceStatus,marketSourceAccountType:accountType,perInstrument:statuses,settlementDiagnostics,
    comparison:'V1 research mirror versus pinned V2 research entry policy; actual V1 authorization counts separate',
    horizon:'30 minute quote-spread-adjusted mark; not realized trades; commissions/swap/slippage excluded',
    comparisonsBySource:scopes()};
  const tmp=report+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  fs.renameSync(tmp,report);
  console.log(JSON.stringify(result));
}
if(require.main===module)main().catch(()=>{console.error('V2_SHADOW_RUN_FAILED');process.exitCode=1;});

module.exports={selectSettlementWork};
