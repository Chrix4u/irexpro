'use strict';
// Dedicated read-only observation runner. Runtime requires explicit operator
// environment path and private state path, not a production application boot.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {PAIRS,M5,MINUTE,HORIZON,evaluate,settle,summarize,hash,PARALLEL_MARK_POLICY,settleParallel,summarizeParallel}=require('./v2-prospective-shadow.cjs');
const MAX_LEDGER=16*1024*1024;
const RUN_DEADLINE_MS=60_000;
const required=name=>{const v=process.env[name];if(!v)throw Error('MISSING_RUNTIME_CONFIGURATION');return v;};
function fsyncDirectory(dir){
  const fd=fs.openSync(dir,fs.constants.O_RDONLY|(fs.constants.O_DIRECTORY||0));
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function privateLedgerStat(fd){
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||(st.mode&0o077)!==0||st.uid!==process.getuid()||st.size>MAX_LEDGER)throw Error('LEDGER_INVALID_OR_FULL');
  return st;
}
function readLedger(p){
  let fd;
  try{fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==='ENOENT')return [];throw e;}
  try{
    const st=privateLedgerStat(fd),buf=Buffer.alloc(st.size+1);
    let bytes=0;
    while(bytes<buf.length){const n=fs.readSync(fd,buf,bytes,buf.length-bytes,null);if(n===0)break;bytes+=n;}
    if(bytes!==st.size||privateLedgerStat(fd).size!==st.size)throw Error('LEDGER_CHANGED_DURING_READ');
    return buf.subarray(0,bytes).toString('utf8').split('\n').filter(Boolean).map(JSON.parse);
  }finally{fs.closeSync(fd);}
}
function appendLedger({ledger,stateDir,events,keys,event}){
  if(keys.has(event.kind+':'+event.key))return false;
  const line=JSON.stringify(event)+'\n';
  const fd=fs.openSync(ledger,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
  try{
    const st=privateLedgerStat(fd);
    if(st.size+Buffer.byteLength(line)>MAX_LEDGER)throw Error('LEDGER_CAP_REACHED');
    fs.writeFileSync(fd,line);fs.fsyncSync(fd);
  }finally{fs.closeSync(fd);}
  fsyncDirectory(stateDir);
  events.push(event);keys.add(event.kind+':'+event.key);return true;
}
function writeDurableReport(stateDir,report,result){
  // One non-following lookup, including dangling links. The eventual rename
  // replaces the directory entry atomically; it never opens the old target.
  // The state directory is private to the single observation writer.
  const existing=fs.lstatSync(report,{throwIfNoEntry:false});
  if(existing&&(!existing.isFile()||existing.isSymbolicLink()||existing.nlink!==1||(existing.mode&0o077)!==0||existing.uid!==process.getuid()))throw Error('REPORT_INVALID_OR_NOT_PRIVATE');
  const tmp=report+'.'+process.pid+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';
  const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW||0),0o600);
  try{fs.writeFileSync(fd,JSON.stringify(result,null,2)+'\n');fs.fsyncSync(fd);}catch(e){
    try{fs.unlinkSync(tmp);}catch{}
    throw e;
  }finally{fs.closeSync(fd);}
  try{fs.renameSync(tmp,report);fsyncDirectory(stateDir);}catch(e){
    try{fs.unlinkSync(tmp);}catch{}
    throw e;
  }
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
function installSignalHandlers(proc=process){
  let signal=null;
  const handle=name=>{if(signal)return;signal=name;proc.stderr.write(`V2_SHADOW_DRAIN_REQUESTED ${name}\n`);};
  proc.once('SIGTERM',()=>handle('SIGTERM'));
  proc.once('SIGINT',()=>handle('SIGINT'));
  return {get signal(){return signal;},shouldStop:()=>signal!==null};
}
async function run({env,stateDir,Client,shouldStop=()=>false,stopReason=()=>null,deadlineMs=RUN_DEADLINE_MS,now=Date.now,log=console.log}={}){
  if(!env?.VPS_FOREX_SCANNER_USER_ID)throw Error('OWNER_NOT_CONFIGURED');
  if(typeof Client!=='function')throw Error('DATABASE_CLIENT_NOT_CONFIGURED');
  const st=fs.lstatSync(stateDir);
  if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0||st.uid!==process.getuid())throw Error('STATE_DIR_NOT_PRIVATE');
  const ledger=path.join(stateDir,'observations.jsonl'),report=path.join(stateDir,'report.json');
  const events=readLedger(ledger),keys=new Set(events.map(x=>x.kind+':'+x.key));
  const append=event=>appendLedger({ledger,stateDir,events,keys,event});
  const observedAt=now(),deadlineAt=observedAt+deadlineMs;
  const stopping=()=>Boolean(shouldStop())||now()>=deadlineAt;
  const reason=()=>stopReason()||(now()>=deadlineAt?'RUN_DEADLINE':(shouldStop()?'STOP_REQUESTED':null));
  const scopes=()=>[...new Set(events.map(e=>e.scopeHash))].map(k=>{
    const own=events.filter(e=>e.scopeHash===k);
    return {scopeAlias:k.slice(0,16),accountType:own[0].accountType,...summarize(own),parallelQuoteMeasurement:summarizeParallel(own)};
  });
  let accountType=null,sourceStatus='NO_UNIQUE_ACTIVE_SOURCE',settlementDiagnostics=null;
  const statuses={};
  let deferredSettlementWork=0,deferredInstruments=0,db=null,connected=false,transactionOpen=false,failure=null;
  try{
    if(!stopping()){
      db=new Client({host:env.DB_HOST,port:Number(env.DB_PORT||5432),database:env.DB_NAME,user:env.DB_USER,password:env.DB_PASSWORD,
        ssl:env.DB_SSL==='true'?{rejectUnauthorized:false}:false,options:'-c default_transaction_read_only=on',statement_timeout:5000,connectionTimeoutMillis:5000,
        application_name:'irexpro-v2-prospective-shadow-readonly'});
      await db.connect();connected=true;
    }
    if(connected&&!stopping()){
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');transactionOpen=true;
    }
    if(transactionOpen&&!stopping()){
      // Keep every distinct broker connection separate, even within DEMO/LIVE.
      const scope=(await db.query("SELECT DISTINCT b.id,b.account_type FROM broker.broker_connections b JOIN trading.trading_sessions s ON s.broker_connection_id=b.id AND s.user_id=b.user_id WHERE b.user_id=$1 AND b.broker_id='pepperstone-ctrader' AND b.account_type IN ('DEMO','LIVE') AND b.status='CONNECTED' AND b.deleted_at IS NULL AND s.status='ACTIVE'",[env.VPS_FOREX_SCANNER_USER_ID])).rows;
      if(!stopping()){
        const known=(await db.query("SELECT id,account_type FROM broker.broker_connections WHERE user_id=$1 AND broker_id='pepperstone-ctrader' AND account_type IN ('DEMO','LIVE') AND status='CONNECTED' AND deleted_at IS NULL",[env.VPS_FOREX_SCANNER_USER_ID])).rows;
        if(!stopping()){
          const selected=selectSettlementWork(events,known,env.VPS_FOREX_SCANNER_USER_ID,observedAt);
          settlementDiagnostics={...selected.counts,processed:0,deferredByShutdown:0};
          for(let i=0;i<selected.work.length;i++){
            if(stopping()){deferredSettlementWork+=selected.work.length-i;break;}
            const {decision:d,connection:c,start,finish}=selected.work[i];
            const rows=(await db.query("SELECT bucket_time,source,bid_close,ask_close,last_quote_sample_at,last_positive_bid,last_positive_ask,last_positive_sample_at FROM market_data.provider_quote_candles WHERE connection_id=$1 AND instrument=$2 AND timeframe='M1' AND bucket_time=ANY($3::timestamptz[])",[c.id,d.instrument,[new Date(start).toISOString(),new Date(finish).toISOString()]])).rows;
            if(stopping()){deferredSettlementWork+=selected.work.length-i;break;}
            const first=rows.find(r=>new Date(r.bucket_time).getTime()===start),last=rows.find(r=>new Date(r.bucket_time).getTime()===finish);
            const parallelMark=settleParallel(d,first,last);
            append({kind:'SETTLEMENT',key:d.key,scopeHash:d.scopeHash,accountType:d.accountType,settledAt:now(),
              ...settle(d,first,last),...(parallelMark?{parallelMark}:{})});
            settlementDiagnostics.processed++;
          }
          settlementDiagnostics.deferredByShutdown=deferredSettlementWork;
        }
      }
      // Data source only. Even if LIVE market quotes are selected, V2 has no
      // account execution capability. Never mix accounts in a paired record.
      if(!stopping()&&scope.length===1){
        const c=scope[0],scopeHash=hash([env.VPS_FOREX_SCANNER_USER_ID,c.id]);
        accountType=c.account_type;sourceStatus='ACTIVE_MARKET_SOURCE';
        for(let i=0;i<PAIRS.length;i++){
          if(stopping()){deferredInstruments+=PAIRS.length-i;break;}
          const pair=PAIRS[i];
          const bars=(await db.query("SELECT bucket_time,open,high,low,close,source FROM market_data.provider_quote_candles WHERE connection_id=$1 AND instrument=$2 AND timeframe='M5' AND bucket_time+INTERVAL '5 minutes'<=$3::timestamptz ORDER BY bucket_time DESC LIMIT 150",[c.id,pair,new Date(observedAt).toISOString()])).rows.reverse();
          if(stopping()){deferredInstruments+=PAIRS.length-i;break;}
          const d=evaluate(bars,pair,now());statuses[pair]=d.status;
          if(d.status!=='READY')continue;
          const key=hash([scopeHash,pair,d.barEnd]);
          if(keys.has('DECISION:'+key))continue;
          if(stopping()){deferredInstruments+=PAIRS.length-i;break;}
          const actual=(await db.query("SELECT COUNT(*)::int AS n,COUNT(*) FILTER(WHERE execution_authority='BROKER_NATIVE')::int AS authorized FROM trading.m1_tactical_decisions WHERE user_id=$1 AND broker_connection_id=$2 AND instrument=$3 AND evaluated_at>=$4 AND evaluated_at<$5",[env.VPS_FOREX_SCANNER_USER_ID,c.id,pair,new Date(d.barEnd-M5).toISOString(),new Date(d.barEnd).toISOString()])).rows[0];
          if(stopping()){deferredInstruments+=PAIRS.length-i;break;}
          append({kind:'DECISION',key,scopeHash,accountType,instrument:pair,registeredAt:now(),actualV1Decisions:actual.n,actualV1Authorized:actual.authorized,parallelMarkPolicy:PARALLEL_MARK_POLICY,...d});
        }
      }else if(scope.length>1){sourceStatus='AMBIGUOUS_ACTIVE_SOURCE';}
    }
  }catch(e){failure=e;}
  finally{
    if(transactionOpen){try{await db.query('ROLLBACK');}catch(e){if(!failure)failure=e;}}
    if(db){try{await db.end();}catch(e){if(!failure)failure=e;}}
  }
  if(failure)throw failure;
  const stopCause=reason();
  const result={artifact:'v2-prospective-entry-shadow-v1',generatedAt:new Date(now()).toISOString(),authority:'NONE',researchOnly:true,
    shutdownRequested:Boolean(stopCause),stopReason:stopCause,deferredSettlementWork,deferredInstruments,
    sourceStatus,marketSourceAccountType:accountType,perInstrument:statuses,settlementDiagnostics,
    comparison:'V1 research mirror versus pinned V2 research entry policy; actual V1 authorization counts separate',
    horizon:'30 minute quote-spread-adjusted mark; not realized trades; commissions/swap/slippage excluded',
    comparisonsBySource:scopes()};
  writeDurableReport(stateDir,report,result);
  log(JSON.stringify(result));
  return result;
}
async function main(options={}){
  const signalState=installSignalHandlers(options.processRef||process);
  const envPath=options.envPath||(options.env?null:required('V2_SHADOW_API_ENV_PATH'));
  const stateDir=options.stateDir||required('V2_SHADOW_STATE_DIR');
  const env=options.env||require('dotenv').parse(fs.readFileSync(envPath));
  const Client=options.Client||require('pg').Client;
  const result=await run({env,stateDir,Client,shouldStop:signalState.shouldStop,stopReason:()=>signalState.signal,
    deadlineMs:options.deadlineMs||RUN_DEADLINE_MS,now:options.now||Date.now,log:options.log||console.log});
  if(signalState.signal)console.log('V2_SHADOW_DRAINED '+JSON.stringify({signal:signalState.signal,at:new Date().toISOString(),deferredSettlementWork:result.deferredSettlementWork,deferredInstruments:result.deferredInstruments}));
  else if(result.stopReason==='RUN_DEADLINE'){console.error('V2_SHADOW_RUN_DEADLINE');process.exitCode=1;}
  else console.log('V2_SHADOW_RUN_COMPLETE');
  return result;
}
if(require.main===module)main().catch(()=>{console.error('V2_SHADOW_RUN_FAILED');process.exitCode=1;});

module.exports={selectSettlementWork,installSignalHandlers,run,main,writeDurableReport,readLedger,appendLedger};
