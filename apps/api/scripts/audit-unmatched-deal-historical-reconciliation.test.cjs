'use strict';
/**
 * Pins the historical-reconciliation structural audit to the SYNTHETIC
 * Pepperstone-style fingerprints corpus (RH-9 completion) — every asserted
 * number is recomputed exactly from
 * apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv, which
 * is byte-identical to the deterministic generator output
 * (v2-synthetic-pepperstone-fixture generator).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { main } = require('./audit-unmatched-deal-historical-reconciliation.cjs');
const {
  buildSyntheticFingerprintsFixture,
} = require('./v2-synthetic-pepperstone-fingerprints-fixture.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'pepperstone-demo-deal-fingerprints.csv');

test('the committed corpus is byte-identical to the deterministic generator output', () => {
  const raw = fs.readFileSync(FIXTURE, 'utf8');
  assert.equal(raw, buildSyntheticFingerprintsFixture());
  // No original account economics appear anywhere in the corpus.
  for (const banned of ['-442.49', '42954.79', '-7045.21', '49999.93', '50000', '158.053']) {
    assert.equal(raw.includes(banned), false, `real value must not appear: ${banned}`);
  }
});

test('the duplicate-fingerprint pair is the corpus head — identical economics, 652 ms apart', () => {
  const result = main();
  assert.equal(result.deals, 424);
  assert.equal(result.distinct_fingerprints, 423);
  assert.equal(result.duplicate_fingerprint_pairs, 1);
  const pairRows = result.unmatched_pair.rows;
  assert.equal(pairRows.length, 2);
  assert.deepEqual(
    pairRows.map((r) => [r.seq, r.symbol, r.quantity_lots, r.net_usd]),
    [
      [1, 'EURUSD', '0.01', '-0.09'],
      [2, 'EURUSD', '0.01', '-0.09'],
    ],
  );
  assert.equal(result.unmatched_pair.interval_ms, 652);
  assert.equal(result.unmatched_pair.combined_net_usd, '-0.18');
  assert.equal(result.unmatched_pair.fingerprints_identical_except_close_time, true);
});

test('the pair economics are CLOSED — exact balance chain, no missing money', () => {
  const result = main();
  assert.equal(result.opening_balance_derived_from_first_row, '100000');
  assert.equal(result.closing_balance, '90846.68');
  assert.equal(result.net_total, '-9153.32');
  assert.equal(result.balance_chain_errors, 0);
  assert.equal(result.deposit_plus_realised_equals_balance, true);
});

test('corpus-derived context: first transactions, commission family, size not unique', () => {
  const result = main();
  const p = result.unmatched_pair;
  assert.equal(p.corpus_position.first_two_transactions, true);
  assert.equal(p.corpus_position.next_deal_after_pair_utc, '2025-09-08T08:12:37.806Z');
  assert.equal(p.commission_family.pair_residual_per_lot_usd, -6);
  assert.equal(p.commission_family.consistent_with_corpus_family, true);
  // Micro-lot size is NOT distinguishing evidence — other micro-lot deals
  // exist in the corpus.
  assert.equal(p.lot_size_context.corpus_micro_lot_0_01_deals_total, 11);
  assert.equal(p.lot_size_context.corpus_micro_lot_deals_excluding_pair, 9);
  assert.equal(p.lot_size_context.corpus_median_lot, 4);
});

test('the 126 generic cTrader records: documented negative — no in-repo native evidence', () => {
  const result = main();
  assert.equal(result.generic_ctrader_126.in_repository_native_deal_evidence, false);
  assert.match(
    result.generic_ctrader_126.standing_decision,
    /no internal records created; attribution stays unknown/,
  );
});
