'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {writeDurableReport}=require('./v2-prospective-shadow-run.cjs');

function privateTempDir(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'irexpro-v2-shadow-'));
 fs.chmodSync(dir,0o700);
 return dir;
}

test('report is private, atomically installed and leaves no temporary file',()=>{
 const dir=privateTempDir();
 const report=path.join(dir,'report.json');
 writeDurableReport(dir,report,{authority:'NONE',researchOnly:true,sourceStatus:'NO_UNIQUE_ACTIVE_SOURCE'});
 const st=fs.statSync(report);
 assert.equal(st.mode&0o777,0o600);
 assert.deepEqual(fs.readdirSync(dir),['report.json']);
 assert.equal(JSON.parse(fs.readFileSync(report,'utf8')).authority,'NONE');
 fs.rmSync(dir,{recursive:true,force:true});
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
  const report=JSON.parse(fs.readFileSync(path.join(dir,'report.json'),'utf8'));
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
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'report.json'),'utf8')).shutdownRequested,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
