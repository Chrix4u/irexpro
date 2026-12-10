'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { inventory } = require('./qualification-evidence-coverage.cjs');
const base = {
  from:'2026-01-01T00:00:00Z', through:'2026-01-02T00:00:00Z',
  engineCode:'fixture-engine', modelVersion:'fixture-model', outcomeVersion:'fixture-outcome',
};
const row = (observationKey, extra={}) => ({
  observationKey, ownerScope:'owner-a', accountScope:'account-a', accountType:'DEMO',
  instrument:'EURUSD', direction:'BUY', evaluatedAt:'2026-01-01T09:00:00Z',
  engineCode:base.engineCode, modelVersion:base.modelVersion, paperExecutionEligible:true,
  outcome:{version:base.outcomeVersion,status:'WIN',netR:1,resolvedAt:'2026-01-01T10:00:00Z'},
  ...extra,
});
test('separates exact owners, accounts, environments and sides', () => {
  const result = inventory({...base,rows:[
    row('a'),row('b',{accountType:'LIVE'}),row('c',{accountScope:'account-b'}),
    row('d',{ownerScope:'owner-b'}),row('e',{direction:'SELL'}),
    row('f',{instrument:'USDJPY'}),
  ]});
  assert.equal(result.groups.length,6);
  assert.ok(result.groups.every(g=>g.observations===1));
  assert.equal(result.executionAuthority,'NONE');
  assert.equal(result.modifiesExecution,false);
});
test('distinguishes missing eligibility from explicit false', () => {
  const [g] = inventory({...base,rows:[row('a'),row('b',{paperExecutionEligible:false}),
    row('c',{paperExecutionEligible:null}),row('d',{paperExecutionEligible:'true'})]}).groups;
  assert.equal(g.eligibleFlagTrue,1);
  assert.equal(g.eligibilityFalse,1);
  assert.equal(g.eligibilityUnknown,2);
  assert.equal(g.outcomeRecorded,4);
  assert.equal(g.eligibleRecordedOutcomeRows,1);
});
test('never pools another engine, model or outcome version', () => {
  const [g] = inventory({...base,rows:[row('a'),row('b',{modelVersion:'other'}),
    row('c',{engineCode:'other'}),row('d',{outcome:{...row('x').outcome,version:'other'}})]}).groups;
  assert.equal(g.differentVersion,2);
  assert.equal(g.outcomeVersionMismatch,1);
  assert.equal(g.eligibleRecordedOutcomeRows,1);
});
test('excludes missing, ambiguous, nonfinite and future outcomes', () => {
  const [g] = inventory({...base,rows:[
    row('a',{outcome:null}),
    row('b',{outcome:{...row('x').outcome,status:'AMBIGUOUS'}}),
    row('c',{outcome:{...row('x').outcome,netR:null}}),
    row('d',{outcome:{...row('x').outcome,resolvedAt:'2026-01-03T00:00:00Z'}}),
    row('e',{outcome:{...row('x').outcome,resolvedAt:'2026-01-01T08:00:00Z'}}),
    row('f'),
  ]}).groups;
  assert.equal(g.outcomeMissing,1);
  assert.equal(g.ambiguous,1);
  assert.equal(g.outcomeTimeUnverified,3);
  assert.equal(g.eligibleRecordedOutcomeRows,1);
});
test('rejects duplicate observations, invalid scopes and rows outside window', () => {
  assert.throws(()=>inventory({...base,rows:[row('a'),row('a')]}),/DUPLICATE_OBSERVATION/);
  assert.throws(()=>inventory({...base,rows:[row('a',{ownerScope:''})]}),/INVALID_OWNER_SCOPE/);
  assert.throws(()=>inventory({...base,rows:[row('a',{accountType:'UNKNOWN'})]}),/INVALID_ACCOUNT_TYPE/);
  assert.throws(()=>inventory({...base,rows:[row('a',{evaluatedAt:'2025-12-31T00:00:00Z'})]}),/ROW_OUTSIDE_WINDOW/);
});
test('retains empty inventory without asserting qualification', () => {
  const result=inventory({...base,rows:[]});
  assert.equal(result.rowCount,0);
  assert.deepEqual(result.groups,[]);
  assert.match(result.interpretation,/not independent episodes/);
});
