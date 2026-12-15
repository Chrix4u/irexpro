'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {readParity}=require('./demo-live-account-parity-ro.cjs');
const ownerId='11111111-1111-4111-8111-111111111111';
const demoId='22222222-2222-4222-8222-222222222222';
const liveId='33333333-3333-4333-8333-333333333333';
const now=new Date('2026-12-15T12:30:00Z');
const scope={ownerId,demoId,liveId,now,minutes:30};
const row={bar_time:new Date('2026-12-15T12:15:00Z'),instrument:'EURUSD',direction:'BUY',
  plan_b_admitted:'true',plan_b_route:'TREND_CONTINUATION',route:'M1_TREND_CONTINUATION',
  primary_authority:'PRIMARY_PLAN_B',execution_authority:'BROKER_NATIVE',outcome_reason:'private-error'};
function mock(opts={}){
  const calls=[];
  return {calls,async query(sql,args){
    calls.push({sql,args});
    if(sql.startsWith('BEGIN')||sql==='ROLLBACK')return {rows:[]};
    if(sql.includes('broker.broker_connections'))return {rows:opts.accounts??[{id:demoId,account_type:'DEMO'},{id:liveId,account_type:'LIVE'}]};
    if(sql.includes('trading.m1_tactical_decisions')){
      if(opts.fail)throw Error('fixture error');
      return {rows:opts.rows??[{...row,execution_authority:args[0]===demoId?'BROKER_NATIVE':'NONE'}]};
    }
    if(sql.includes('trading.orders'))return {rows:[{n:args[0]===demoId?1:0}]};
    throw Error('unexpected query');
  }};
}
test('one read-only snapshot, exact account and owner on every scoped query, aggregate output only',async()=>{
  const db=mock(),r=await readParity(db,scope);
  assert.equal(db.calls[0].sql,'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.equal(db.calls.at(-1).sql,'ROLLBACK');
  assert.deepEqual(db.calls[1].args,[ownerId,demoId,liveId]);
  for(const c of db.calls.slice(2,-1)){
    assert.match(c.sql,/broker_connection_id=\$1 AND user_id=\$2/);
    assert.equal(c.args[1],ownerId);
    assert.equal(c.args[2].toISOString(),'2026-12-15T12:00:00.000Z');
    assert.equal(c.args[3],now);
  }
  assert.equal(r.demo.recordedOrders,1);
  assert.equal(r.live.recordedOrders,0);
  assert.equal(r.comparison.matched,1);
  assert.equal(r.comparison.stageCounts.primary_authority.equal,1);
  assert.equal(r.comparison.stageCounts.execution_authority.different,1);
  assert.doesNotMatch(JSON.stringify(r),/private-error|11111111|22222222|33333333/);
});
test('incorrect account type or missing owner binding prevents decision queries',async()=>{
  const db=mock({accounts:[{id:demoId,account_type:'LIVE'},{id:liveId,account_type:'DEMO'}]});
  await assert.rejects(readParity(db,scope),/EXACT_ACCOUNT_BINDING_NOT_PROVEN/);
  assert.equal(db.calls.length,3);
  assert.equal(db.calls.at(-1).sql,'ROLLBACK');
});
test('invalid scope, same account or unbounded window never queries',async()=>{
  for(const patch of [{demoId:liveId},{ownerId:'bad'},{minutes:61}]){
    const db=mock();
    await assert.rejects(readParity(db,{...scope,...patch}));
    assert.equal(db.calls.length,0);
  }
});
test('truncation and query failure roll back without reporting incomplete data',async()=>{
  for(const opts of [{rows:Array(1501).fill(row)},{fail:true}]){
    const db=mock(opts);
    await assert.rejects(readParity(db,scope));
    assert.equal(db.calls.at(-1).sql,'ROLLBACK');
  }
});
