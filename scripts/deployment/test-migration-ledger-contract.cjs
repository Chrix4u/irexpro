const { test } = require('node:test');
const assert = require('node:assert/strict');
const { migrationInventory, planUpgrade, assertLedger } = require('./migration-ledger-contract.cjs');
const a = {name:'Base1000000000000',timestamp:'1000000000000'};
const b = {name:'Second1000000000001',timestamp:'1000000000001'};
const c = {name:'Added1000000000002',timestamp:'1000000000002'};
test('exact old prefix advances by new migration only', () => assert.deepEqual(planUpgrade([a,b,c],[b,a]),[c]));
test('identical revisions need no migration', () => assert.deepEqual(planUpgrade([a,b],[a,b]),[]));
test('old restored schema is not accepted by candidate verify', () => assert.throws(() => assertLedger([a,b,c],[a,b])));
test('fresh and upgraded candidate must have exact compiled ledger', () => assertLedger([a,b,c],[c,a,b]));
test('predecessor accepts only its unchanged prefix with appended migrations', () => assertLedger([a,b],[a,b,c],true));
test('missing predecessor entry, unexpected name and duplicate fail', () => {
  for (const rows of [[a,c],[a,{...b,name:'Wrong1000000000001'}],[a,a]]) assert.throws(() => planUpgrade([a,b,c],rows));
});
test('same timestamp or intervening migration fails', () => {
  assert.throws(() => planUpgrade([a,b,{...b,name:'ZLater1000000000001'}],[a,b]));
  assert.throws(() => planUpgrade([a,b,c],[a,c]));
});
test('unverifiable or empty ledger fails closed', () => {
  assert.throws(() => planUpgrade([a,b,c],[]));
  assert.throws(() => assertLedger([a,b],[a,{...b,timestamp:'1000000000009'}]));
});
test('TypeORM migration names and numeric timestamps normalize consistently', () => assert.deepEqual(migrationInventory([{name:b.name,timestamp:Number(b.timestamp)},{name:a.name}]),[a,b]));
