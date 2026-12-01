// Disposable hosted database rehearsal only; no runtime or broker authority.
'use strict';
const assert = require('node:assert/strict');
function normalize(rows) {
  assert.ok(Array.isArray(rows));
  const seen = new Set();
  return rows.map(({ name, timestamp }) => {
    assert.ok(typeof name === 'string' && /[0-9]{13}$/.test(name), 'invalid migration name');
    assert.equal(String(timestamp), name.slice(-13), 'migration timestamp mismatch');
    assert.ok(!seen.has(name), 'duplicate migration name');
    seen.add(name);
    return { timestamp: String(timestamp), name };
  }).sort((a, b) => a.timestamp.localeCompare(b.timestamp) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
function migrationInventory(migrations) {
  return normalize(migrations.map(m => {
    const name = m.name || m.constructor.name;
    return { name, timestamp: m.timestamp ?? name.slice(-13) };
  }));
}
function planUpgrade(inventory, rows) {
  const expected = normalize(inventory);
  const before = normalize(rows);
  assert.ok(before.length > 0, 'upgrade requires predecessor ledger');
  assert.deepEqual(before, expected.slice(0, before.length), 'predecessor ledger is not exact candidate prefix');
  const suffix = expected.slice(before.length);
  assert.ok(!suffix.length || suffix[0].timestamp > before.at(-1).timestamp, 'new migrations must follow predecessor timestamps');
  return suffix;
}
function assertLedger(inventory, rows, allowAppended = false) {
  const expected = normalize(inventory);
  const actual = normalize(rows);
  if (allowAppended) {
    planUpgrade(actual, expected);
  } else {
    assert.deepEqual(actual, expected, 'ledger must match exact compiled inventory');
  }
}
module.exports = { migrationInventory, planUpgrade, assertLedger };
