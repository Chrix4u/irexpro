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
// Only the disposable, exact legacy-source rehearsal may use this exception.
// Production planUpgrade/assertLedger intentionally retain their strict prefix contract.
// This exact compiled migration is the reviewed no-op compatibility placeholder.
// It cannot stand in for an arbitrary missing or mutated predecessor migration.
const legacyCompatibilityName = 'BackfillBrokerCloseBarrierReasons1793495100000';
function planLegacyRehearsalUpgrade(inventory, rows) {
  const expected = normalize(inventory);
  const before = normalize(rows);
  const compatibility = expected.find(row => row.name === legacyCompatibilityName);
  if (!compatibility || before.some(row => row.name === legacyCompatibilityName)
      || !before.length || before.at(-1).timestamp < compatibility.timestamp) {
    return planUpgrade(expected, before);
  }
  // Require the *entire* legacy ledger to be an exact prefix after excluding
  // only the named placeholder. No other missing/intervening record is allowed.
  const withoutCompatibility = expected.filter(row => row.name !== legacyCompatibilityName);
  const suffix = planUpgrade(withoutCompatibility, before);
  assert.ok(before.some(row => row.timestamp < compatibility.timestamp),
    'legacy predecessor must span compatibility migration timestamp');
  // Execute the actual no-op migration via TypeORM, never insert a synthetic
  // record or delete/rewrite the predecessor ledger.
  return normalize([compatibility, ...suffix]);
}
function assertLegacyRehearsalRollbackLedger(inventory, rows) {
  // Prove the exact rebuilt predecessor's inventory is the approved historical
  // prefix of the upgraded ledger under the same one-placeholder rule.
  planLegacyRehearsalUpgrade(rows, inventory);
}
module.exports = { migrationInventory, planUpgrade, assertLedger, planLegacyRehearsalUpgrade, assertLegacyRehearsalRollbackLedger };
