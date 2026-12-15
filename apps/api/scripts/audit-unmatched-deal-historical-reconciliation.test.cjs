'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { main, SYNTHETIC_CSV, toBig } = require('./audit-unmatched-deal-historical-reconciliation.cjs');
const run = () => main({ csvPath: SYNTHETIC_CSV, syntheticTestOnly: true });
test('synthetic duplicate structure, exact balance chain, and no authority', () => {
  const result = run();
  assert.equal(result.source, 'SYNTHETIC_TEST_ONLY');
  assert.equal(result.deals, 424);
  assert.equal(result.distinct_fingerprints, 423);
  assert.equal(result.duplicate_fingerprint_pairs, 1);
  assert.equal(result.duplicate_pair.interval_ms, 652);
  assert.equal(result.duplicate_pair.combined_net_usd, '-0.18');
  assert.equal(result.opening_balance_derived_from_first_row, '100000');
  assert.equal(result.balance_chain_errors, 0);
  assert.equal(result.opening_plus_net_equals_computed_balance, true);
  assert.equal(toBig(result.opening_balance_derived_from_first_row) + toBig(result.net_total), toBig(result.closing_balance));
  assert.equal(result.executionAuthority, 'NONE');
  assert.equal(result.brokerIdentityVerified, false);
  assert.equal(result.settlementProven, false);
  assert.equal(result.attribution, 'UNKNOWN_NO_NATIVE_IDENTITY_OR_INTERNAL_MATCH_PROOF');
});
test('the actual private evidence CLI cannot silently fall back to the repository fixture', () => {
  assert.throws(() => main(), /EXPLICIT_EVIDENCE_FILE_REQUIRED/);
  assert.throws(() => main({ csvPath: SYNTHETIC_CSV }), /PRIVATE_EVIDENCE_OUTSIDE_CHECKOUT_REQUIRED/);
});
