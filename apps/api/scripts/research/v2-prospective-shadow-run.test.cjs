'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {writeDurableReport}=require('./v2-prospective-shadow-run.cjs');
const {hash}=require('./v2-prospective-shadow.cjs');

function privateTempDir(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'irexpro-v2-shadow-'));
 fs.chmodSync(dir,0o700);
 return dir;
}

function readPrivateReport(reportPath){
 const fd=fs.openSync(reportPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const st=fs.fstatSync(fd);
  assert.equal(st.isFile(),true);
  assert.equal(st.nlink,1);
  assert.equal(st.mode&0o777,0o600);
  assert.equal(st.uid,process.getuid());
  return JSON.parse(fs.readFileSync(fd,'utf8'));
 }finally{fs.closeSync(fd);}
}
test('report is private, atomically installed and leaves no temporary file',()=>{
 const dir=privateTempDir();
 const report=path.join(dir,'report.json');
 try{
  writeDurableReport(dir,report,{authority:'NONE',researchOnly:true,sourceStatus:'NO_UNIQUE_ACTIVE_SOURCE'});
  assert.deepEqual(fs.readdirSync(dir),['report.json']);
  assert.equal(readPrivateReport(report).authority,'NONE');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('SIGTERM waits for the active read-only query, rolls back, closes DB and durably reports drain',async()=>{
 const dir=privateTempDir();
 const runner=path.join(__dirname,'v2-prospective-shadow-run.cjs');
 const childCode=`
  const {main}=require(${JSON.stringify(runner)});
  class FakeClient{
   async connect(){process.stdout.write('FAKE_CONNECT\\n');}
   async query(sql){
    if(sql.startsWith('BEGIN')){process.stdout.write('FAKE_BEGIN\\n');return {rows:[]};}
    if(sql.includes('SELECT DISTINCT')){
     process.stdout.write('FAKE_QUERY_STARTED\\n');
     await new Promise(resolve=>setTimeout(resolve,250));
     process.stdout.write('FAKE_QUERY_FINISHED\\n');
     return {rows:[]};
    }
    if(sql.startsWith('ROLLBACK')){process.stdout.write('FAKE_ROLLBACK\\n');return {rows:[]};}
    throw new Error('UNEXPECTED_QUERY');
   }
   async end(){process.stdout.write('FAKE_DB_END\\n');}
  }
  main({stateDir:process.env.TEST_STATE_DIR,env:{VPS_FOREX_SCANNER_USER_ID:'test-owner',DB_HOST:'127.0.0.1',DB_PORT:'5432',DB_NAME:'test',DB_USER:'test',DB_PASSWORD:'',DB_SSL:'false'},Client:FakeClient,deadlineMs:5000})
   .catch(error=>{process.stderr.write('CHILD_ERROR '+String(error&&error.message||error)+'\\n');process.exitCode=1;});
 `;
 const child=spawn(process.execPath,['-e',childCode],{env:{...process.env,TEST_STATE_DIR:dir},stdio:['ignore','pipe','pipe']});
 let output='';let signalled=false;
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 const collect=chunk=>{output+=chunk;};
 child.stdout.on('data',chunk=>{
  collect(chunk);
  if(!signalled&&output.includes('FAKE_QUERY_STARTED')){signalled=true;child.kill('SIGTERM');}
 });
 child.stderr.on('data',collect);
 const exit=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('V2 shadow child did not drain within 8 seconds'));},8000);
  child.once('error',error=>{clearTimeout(timer);reject(error);});
  child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});
 });
 try{
  assert.equal(signalled,true,output);
  assert.equal(exit.code,0,output);
  const index=s=>output.indexOf(s);
  assert.ok(index('FAKE_QUERY_STARTED')>=0,output);
  assert.ok(index('FAKE_QUERY_FINISHED')>index('FAKE_QUERY_STARTED'),output);
  assert.ok(index('FAKE_ROLLBACK')>index('FAKE_QUERY_FINISHED'),output);
  assert.ok(index('FAKE_DB_END')>index('FAKE_ROLLBACK'),output);
  assert.ok(index('V2_SHADOW_DRAINED')>index('FAKE_DB_END'),output);
  assert.equal(output.includes('UNEXPECTED_QUERY'),false,output);
  const report=readPrivateReport(path.join(dir,'report.json'));
  assert.equal(report.shutdownRequested,true);
  assert.equal(report.stopReason,'SIGTERM');
  assert.equal(report.authority,'NONE');
  assert.deepEqual(fs.readdirSync(dir),['report.json']);
  assert.equal(fs.statSync(path.join(dir,'report.json')).mode&0o777,0o600);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a drain already requested before startup prevents new database admission',async()=>{
 const dir=privateTempDir();let connected=false;
 class NeverConnectClient{async connect(){connected=true;}async query(){throw new Error('QUERY_MUST_NOT_RUN');}async end(){}}
 const {run}=require('./v2-prospective-shadow-run.cjs');
 try{
  const result=await run({env:{VPS_FOREX_SCANNER_USER_ID:'test-owner'},stateDir:dir,Client:NeverConnectClient,
   shouldStop:()=>true,stopReason:()=> 'SIGTERM'});
  assert.equal(connected,false);
  assert.equal(result.shutdownRequested,true);
  assert.equal(result.stopReason,'SIGTERM');
  assert.equal(readPrivateReport(path.join(dir,'report.json')).shutdownRequested,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('SIGINT during the final decision-count query does not append a new decision',async()=>{
 const dir=privateTempDir();
 const runner=path.join(__dirname,'v2-prospective-shadow-run.cjs');
 const childCode=`
  const {main}=require(${JSON.stringify(runner)});
  const fixedNow=Math.floor(Date.now()/300000)*300000+60000,last=Math.floor(fixedNow/300000)*300000-300000;
  const bars=Array.from({length:150},(_,i)=>({bucket_time:new Date(last-(149-i)*300000).toISOString(),open:'1.1000',high:'1.1010',low:'1.0990',close:'1.1000',source:'ctrader-broker-native'}));
  class FakeClient{
   async connect(){}
   async query(sql){
    if(sql.startsWith('BEGIN')||sql.startsWith('ROLLBACK'))return {rows:[]};
    if(sql.includes('SELECT DISTINCT'))return {rows:[{id:'connection-1',account_type:'DEMO'}]};
    if(sql.includes('SELECT id,account_type FROM broker.broker_connections'))return {rows:[{id:'connection-1',account_type:'DEMO'}]};
    if(sql.includes("timeframe='M1'"))return {rows:[]};
    if(sql.includes("timeframe='M5'"))return {rows:bars.slice().reverse()};
    if(sql.includes('FROM trading.m1_tactical_decisions')){
     process.stdout.write('ACTUAL_COUNT_STARTED\\n');
     await new Promise(resolve=>setTimeout(resolve,250));
     process.stdout.write('ACTUAL_COUNT_FINISHED\\n');
     return {rows:[{n:0,authorized:0}]};
    }
    throw new Error('UNEXPECTED_QUERY '+sql.slice(0,80));
   }
   async end(){process.stdout.write('FAKE_DB_END\\n');}
  }
  main({stateDir:process.env.TEST_STATE_DIR,env:{VPS_FOREX_SCANNER_USER_ID:'test-owner',DB_HOST:'127.0.0.1',DB_PORT:'5432',DB_NAME:'test',DB_USER:'test',DB_PASSWORD:'',DB_SSL:'false'},Client:FakeClient,deadlineMs:5000,now:()=>fixedNow})
   .catch(error=>{process.stderr.write('CHILD_ERROR '+String(error&&error.message||error)+'\\n');process.exitCode=1;});
 `;
 const child=spawn(process.execPath,['-e',childCode],{env:{...process.env,TEST_STATE_DIR:dir},stdio:['ignore','pipe','pipe']});
 let output='',signalled=false;
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',chunk=>{output+=chunk;if(!signalled&&output.includes('ACTUAL_COUNT_STARTED')){signalled=true;child.kill('SIGINT');}});
 child.stderr.on('data',chunk=>{output+=chunk;});
 const exit=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('V2 decision query did not drain within 8 seconds'));},8000);
  child.once('error',error=>{clearTimeout(timer);reject(error);});
  child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});
 });
 try{
  assert.equal(signalled,true,output);assert.equal(exit.code,0,output);
  assert.ok(output.indexOf('ACTUAL_COUNT_FINISHED')>output.indexOf('ACTUAL_COUNT_STARTED'),output);
  assert.ok(output.indexOf('FAKE_DB_END')>output.indexOf('ACTUAL_COUNT_FINISHED'),output);
  assert.ok(output.includes('V2_SHADOW_DRAINED'),output);
  assert.equal(fs.existsSync(path.join(dir,'observations.jsonl')),false,'must not register decision after drain request');
  const report=readPrivateReport(path.join(dir,'report.json'));
  assert.equal(report.stopReason,'SIGINT');assert.equal(report.deferredInstruments,4);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('SIGTERM during matured quote settlement query leaves the settlement pending',async()=>{
 const dir=privateTempDir();
 const owner='test-owner',connection='connection-1',fixedNow=Math.floor(Date.now()/60000)*60000;
 const decision={kind:'DECISION',key:'matured-decision-1',scopeHash:hash([owner,connection]),accountType:'DEMO',instrument:'AUDUSD',registeredAt:fixedNow-40*60000,v1Mirror:null,v2:null};
 fs.writeFileSync(path.join(dir,'observations.jsonl'),JSON.stringify(decision)+'\n',{mode:0o600});
 const runner=path.join(__dirname,'v2-prospective-shadow-run.cjs');
 const childCode=`
  const {main}=require(${JSON.stringify(runner)});
  class FakeClient{
   async connect(){}
   async query(sql){
    if(sql.startsWith('BEGIN')||sql.startsWith('ROLLBACK'))return {rows:[]};
    if(sql.includes('SELECT DISTINCT'))return {rows:[{id:'connection-1',account_type:'DEMO'}]};
    if(sql.includes('SELECT id,account_type FROM broker.broker_connections'))return {rows:[{id:'connection-1',account_type:'DEMO'}]};
    if(sql.includes("timeframe='M1'")){
     process.stdout.write('SETTLEMENT_QUERY_STARTED\\n');
     await new Promise(resolve=>setTimeout(resolve,250));
     process.stdout.write('SETTLEMENT_QUERY_FINISHED\\n');
     return {rows:[]};
    }
    throw new Error('UNEXPECTED_QUERY '+sql.slice(0,80));
   }
   async end(){process.stdout.write('FAKE_DB_END\\n');}
  }
  main({stateDir:process.env.TEST_STATE_DIR,env:{VPS_FOREX_SCANNER_USER_ID:'test-owner',DB_HOST:'127.0.0.1',DB_PORT:'5432',DB_NAME:'test',DB_USER:'test',DB_PASSWORD:'',DB_SSL:'false'},Client:FakeClient,deadlineMs:5000})
   .catch(error=>{process.stderr.write('CHILD_ERROR '+String(error&&error.message||error)+'\\n');process.exitCode=1;});
 `;
 const child=spawn(process.execPath,['-e',childCode],{env:{...process.env,TEST_STATE_DIR:dir},stdio:['ignore','pipe','pipe']});
 let output='',signalled=false;
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',chunk=>{output+=chunk;if(!signalled&&output.includes('SETTLEMENT_QUERY_STARTED')){signalled=true;child.kill('SIGTERM');}});
 child.stderr.on('data',chunk=>{output+=chunk;});
 const exit=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('V2 settlement query did not drain within 8 seconds'));},8000);
  child.once('error',error=>{clearTimeout(timer);reject(error);});
  child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});
 });
 try{
  assert.equal(signalled,true,output);assert.equal(exit.code,0,output);
  assert.ok(output.indexOf('SETTLEMENT_QUERY_FINISHED')>output.indexOf('SETTLEMENT_QUERY_STARTED'),output);
  assert.ok(output.indexOf('FAKE_DB_END')>output.indexOf('SETTLEMENT_QUERY_FINISHED'),output);
  assert.ok(output.includes('V2_SHADOW_DRAINED'),output);
  const ledger=fs.readFileSync(path.join(dir,'observations.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(ledger.length,1);assert.equal(ledger[0].kind,'DECISION');
  const report=readPrivateReport(path.join(dir,'report.json'));
  assert.equal(report.stopReason,'SIGTERM');assert.equal(report.deferredSettlementWork,1);
  assert.equal(report.settlementDiagnostics.processed,0);
  assert.equal(report.settlementDiagnostics.deferredByShutdown,1);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('ledger operations validate the opened descriptor and reject symlinks, hardlinks and broad permissions',()=>{
 const {readLedger,appendLedger}=require('./v2-prospective-shadow-run.cjs');
 const dir=privateTempDir(),ledger=path.join(dir,'observations.jsonl'),other=path.join(dir,'other.jsonl');
 const events=[],keys=new Set(),event={kind:'DECISION',key:'test'};
 const append=()=>appendLedger({ledger,stateDir:dir,events,keys,event});
 try{
  assert.deepEqual(readLedger(ledger),[]);
  fs.writeFileSync(other,'{\"sentinel\":true}\n',{mode:0o600});
  fs.symlinkSync(other,ledger);assert.throws(()=>readLedger(ledger));assert.throws(append);
  assert.equal(fs.readFileSync(other,'utf8'),'{\"sentinel\":true}\n');fs.unlinkSync(ledger);
  fs.linkSync(other,ledger);assert.throws(()=>readLedger(ledger),/LEDGER_INVALID/);assert.throws(append,/LEDGER_INVALID/);fs.unlinkSync(ledger);
  fs.writeFileSync(ledger,'',{mode:0o644});fs.chmodSync(ledger,0o644);
  assert.throws(()=>readLedger(ledger),/LEDGER_INVALID/);assert.throws(append,/LEDGER_INVALID/);fs.chmodSync(ledger,0o600);
  assert.equal(append(),true);assert.equal(append(),false);assert.deepEqual(readLedger(ledger),[event]);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('descriptor-validated append refuses the ledger size cap without modifying evidence',()=>{
 const {readLedger,appendLedger}=require('./v2-prospective-shadow-run.cjs');
 const dir=privateTempDir(),ledger=path.join(dir,'observations.jsonl');
 try{
  fs.writeFileSync(ledger,'',{mode:0o600});fs.truncateSync(ledger,16*1024*1024);
  const events=[],keys=new Set();assert.throws(()=>appendLedger({ledger,stateDir:dir,events,keys,event:{kind:'DECISION',key:'test'}}),/LEDGER_CAP_REACHED/);
  assert.equal(fs.statSync(ledger).size,16*1024*1024);assert.equal(events.length,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('report replacement rejects unsafe existing entries without touching their targets',()=>{
 const dir=privateTempDir(),report=path.join(dir,'report.json'),other=path.join(dir,'sentinel.json');
 const result={authority:'NONE',researchOnly:true};
 try{
  fs.writeFileSync(other,'sentinel',{mode:0o600});
  fs.symlinkSync(other,report);
  assert.throws(()=>writeDurableReport(dir,report,result),/REPORT_INVALID_OR_NOT_PRIVATE/);
  assert.equal(fs.readFileSync(other,'utf8'),'sentinel');
  fs.unlinkSync(report);
  fs.symlinkSync(path.join(dir,'absent.json'),report);
  assert.throws(()=>writeDurableReport(dir,report,result),/REPORT_INVALID_OR_NOT_PRIVATE/);
  fs.unlinkSync(report);
  fs.linkSync(other,report);
  assert.throws(()=>writeDurableReport(dir,report,result),/REPORT_INVALID_OR_NOT_PRIVATE/);
  assert.equal(fs.readFileSync(other,'utf8'),'sentinel');
  fs.unlinkSync(report);
  fs.writeFileSync(report,'old',{mode:0o600});
  fs.chmodSync(report,0o644);
  assert.throws(()=>writeDurableReport(dir,report,result),/REPORT_INVALID_OR_NOT_PRIVATE/);
  assert.equal(fs.readFileSync(report,'utf8'),'old');
  fs.chmodSync(report,0o600);
  writeDurableReport(dir,report,result);
  assert.deepEqual(readPrivateReport(report),result);
  assert.deepEqual(fs.readdirSync(dir).sort(),['report.json','sentinel.json']);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
