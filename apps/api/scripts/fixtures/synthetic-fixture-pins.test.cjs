'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { buildSyntheticFingerprintsFixture } = require('../v2-synthetic-pepperstone-fingerprints-fixture.cjs');
const { buildSyntheticStatementFixture } = require('../research/v2-synthetic-broker-statement-fixture.cjs');
const load = (relative) => fs.readFileSync(path.join(__dirname, relative), 'utf8');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const cents = (value) => Math.round(Number(value) * 100);
function gross(symbol, direction, entry, exit, lot) {
  const quote = (Number(exit) - Number(entry)) * Number(lot) * 100000 * (direction === 'Buy' ? 1 : -1);
  return ['USDJPY', 'USDCHF', 'USDCAD'].includes(symbol) ? quote / Number(exit) : quote;
}
test('424 synthetic fingerprints regenerate exactly and reconcile independently', () => {
  const csv = load('pepperstone-demo-deal-fingerprints.csv');
  assert.equal(csv, buildSyntheticFingerprintsFixture());
  assert.equal(digest(csv), '5ac38ffca1e58c978a51d28267c173e9d2d7268dc11356e50afdd49eec15d5d8');
  const rows = csv.trim().split('\n').slice(1);
  assert.equal(rows.length, 424);
  let balance = 10000000, previousTime = 0;
  const keys = new Map();
  for (const [i, row] of rows.entries()) {
    const [seq, symbol, direction, closeDir, at, entry, exit, lots, net, running, reportedGross, residual] = row.split(',');
    assert.equal(Number(seq), i + 1);
    assert.equal(closeDir, direction === 'Buy' ? 'Sell' : 'Buy');
    const timestamp = Date.parse(at);
    assert.ok(timestamp > previousTime);
    assert.ok(![0, 6].includes(new Date(timestamp).getUTCDay()));
    previousTime = timestamp;
    assert.ok(Math.abs(gross(symbol, direction, entry, exit, lots) - Number(reportedGross)) <= 0.00500001);
    assert.equal(cents(net), cents(reportedGross) + cents(residual));
    assert.equal(cents(residual), -Math.round(Number(lots) * 600));
    balance += cents(net);
    assert.equal(cents(running), balance);
    const key = [symbol, direction, entry, exit, lots, net].join(',');
    keys.set(key, (keys.get(key) || 0) + 1);
    if (i === 1) assert.equal(keys.get(key), 2);
  }
  assert.equal(keys.size, 423);
  assert.equal([...keys.values()].filter(n => n === 2).length, 1);
});
test('19 synthetic statement deals regenerate and reconcile the ledger', () => {
  const csv = load('../research/fixtures/v2-synthetic-broker-statement-2026.csv');
  assert.equal(csv, buildSyntheticStatementFixture());
  assert.equal(digest(csv), '7bc6c6d024f6823f956613a28a67548f593826d8f7764af3b17bd3b89e00b3a3');
  const rows = csv.split('\n').filter(line => line.startsWith('DID-S'));
  assert.equal(rows.length, 19);
  let balance = 10000000;
  for (const row of rows) {
    const [deal, order, symbol, direction, opened, closed, entry, exit, quantity, net, running] = row.split(',');
    assert.match(deal, /^DID-S\d{5}$/);
    assert.match(order, /^ORD-S\d{5}$/);
    const lots = parseFloat(quantity);
    assert.ok(Math.abs((gross(symbol, direction, entry, exit, lots) - 5.5 * lots) - Number(net)) <= 0.00500001);
    balance += cents(net);
    assert.equal(cents(running), balance);
  }
  assert.equal(cents(csv.split('\n').find(line => /^,{9}/.test(line)).split(',')[9]), balance - 10000000);
});
