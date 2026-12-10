'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {summarize}=require('./settled-strategy-outcomes.cjs');
const base={from:'2026-01-01T00:00:00Z',through:'2026-01-02T00:00:00Z',modelVersion:'fixture-v1'};
const row=(observationKey,extra={})=>({observationKey,ownerScope:'owner-a',accountScope:'account-a',accountType:'LIVE',modelVersion:base.modelVersion,status:'CLOSED',closedAt:'2026-01-01T12:00:00Z',currency:'USD',route:'TC',realisedPnl:'0.30',commission:'-0.10',swap:'0.00',...extra});
test('keeps exact decimal net amounts and signed charges',()=>{
 const r=summarize({...base,rows:[row('1'),row('2',{realisedPnl:'-0.20'}),row('3',{realisedPnl:'0.10'})]});
 const g=r.groups[0];assert.equal(g.net,'-0.10000000');assert.equal(g.positiveNet,'0.20000000');assert.equal(g.negativeNet,'0.30000000');
 assert.deepEqual([g.wins,g.losses,g.flat],[1,1,1]);assert.equal(r.executionAuthority,'NONE');assert.equal(r.modifiesExecution,false);
});
test('separates owner, account, environment, currency and route',()=>{
 const r=summarize({...base,rows:[row('1'),row('2',{ownerScope:'owner-b'}),row('3',{accountScope:'account-b'}),row('4',{accountType:'DEMO'}),row('5',{currency:'EUR'}),row('6',{route:'ET'})]});
 assert.equal(r.groups.length,6);assert.ok(r.groups.every(g=>g.closed===1));
});
test('does not invent zeros for missing or malformed settlement fields',()=>{
 const r=summarize({...base,rows:[row('1',{commission:null}),row('2',{swap:'bad'}),row('3',{currency:null}),row('4',{realisedPnl:'0.000000001'})]});
 assert.equal(r.groups.reduce((n,g)=>n+g.unresolved,0),4);assert.ok(r.groups.every(g=>g.net===null));
});
test('excludes different models and nonclosed records',()=>{
 const r=summarize({...base,rows:[row('1',{modelVersion:'other'}),row('2',{status:'OPEN'}),row('3')]});
 assert.equal(r.excludedVersion,1);assert.equal(r.excludedStatus,1);assert.equal(r.groups[0].closed,1);
});
test('rejects duplicate or out-of-window records',()=>{
 assert.throws(()=>summarize({...base,rows:[row('1'),row('1')]}),/DUPLICATE_TRADE/);
 assert.throws(()=>summarize({...base,rows:[row('1',{closedAt:'2026-01-03T00:00:00Z'})]}),/OUTSIDE_WINDOW/);
});
test('retains unattributed route and partial coverage separately',()=>{
 const r=summarize({...base,rows:[row('1',{route:null}),row('2',{route:null,swap:null})]});
 assert.equal(r.groups[0].route,'UNATTRIBUTED');assert.equal(r.groups[0].complete,1);assert.equal(r.groups[0].unresolved,1);
 assert.match(r.interpretation,/No strategy ranking/);
});
