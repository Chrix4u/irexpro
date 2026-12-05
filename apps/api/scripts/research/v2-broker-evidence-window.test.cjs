'use strict';
/**
 * Tests for the V1 evidence window on the SYNTHETIC statement fixture
 * (RH-9 completion). The fixture is generated deterministically by
 * v2-synthetic-broker-statement-fixture.cjs; these tests pin BOTH the
 * generator determinism and the parser statistics.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const {
  EVIDENCE_FILE,
  loadBrokerEvidenceWindow,
} = require('./v2-broker-evidence-window.cjs');
const {
  buildSyntheticStatementFixture,
} = require('./v2-synthetic-broker-statement-fixture.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

test('the committed fixture is byte-identical to the deterministic generator output', () => {
  const fixture = path.join(repoRoot, 'apps/api/scripts/research', EVIDENCE_FILE);
  assert.ok(fs.existsSync(fixture));
  const raw = fs.readFileSync(fixture, 'utf8');
  assert.strictEqual(raw, buildSyntheticStatementFixture());
  assert.strictEqual(raw.includes('\r'), false, 'fixture must be LF-normalized');
  const dealRows = raw.split('\n').filter((l) => l.startsWith('DID'));
  assert.strictEqual(dealRows.length, 19);
  for (const row of dealRows) {
    const cols = row.split(',');
    assert.match(cols[0], /^DID-S\d{5}$/, `synthetic deal id: ${cols[0]}`);
    assert.match(cols[1], /^DID-S\d{5}$|^ORD-S\d{5}$/, `synthetic order id: ${cols[1]}`);
    // Synthetic window date only — the original 2026 window never appears.
    assert.ok(cols[4].startsWith('15 Jan 2025'), `synthetic timestamp: ${cols[4]}`);
  }
  // No real-account economics appear anywhere in the fixture.
  for (const banned of ['-442.49', '42404.16', '49999.93', '49557.51', '50000', '-7153.35']) {
    assert.strictEqual(raw.includes(banned), false, `real value must not appear: ${banned}`);
  }
});

test('the window parses to exactly 19 deals on the synthetic date', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  assert.strictEqual(e.dealCount, 19);
  assert.ok(e.deals.every((d) => d.openedAt.startsWith('15 Jan 2025')));
  assert.ok(e.deals.every((d) => d.lots === 0.01 || d.lots === 4));
});

test('synthetic totals reconcile exactly (generator model: commission per lot)', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  // Net USD of the synthetic window: total row == sum of deals == realized.
  assert.strictEqual(Math.round(e.netUsd * 100) / 100, -528.2);
  assert.strictEqual(e.windowNetTotalRow, -528.2);
  assert.strictEqual(e.summaryRealisedUsd, -528.2);
  assert.strictEqual(e.wins, 6);
  assert.strictEqual(e.losses, 13);
  assert.strictEqual(Math.round(e.winRate * 10000) / 10000, 0.3158);
  assert.strictEqual(Math.round(e.profitFactor * 10000) / 10000, 0.502);
  assert.strictEqual(Math.round(e.expectancyUsdPerTrade * 100) / 100, -27.8);
  assert.strictEqual(e.firstBalanceUsd, 100000);
  assert.strictEqual(Math.round(e.lastBalanceUsd * 100) / 100, 99471.8);
  assert.strictEqual(Math.round(e.summaryBalanceUsd * 100) / 100, 96344.3);
  assert.strictEqual(Math.round(e.summaryEquityUsd * 100) / 100, 96344.3);
});

test('all four verification checks pass on the synthetic window', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  assert.strictEqual(e.verification.netTotalMatchesDeals, true);
  assert.strictEqual(e.verification.balanceChainContinuous, true);
  assert.strictEqual(e.verification.realizedMatches, true);
  assert.strictEqual(e.verification.duplicateDealIds, false);
});

test('the window-vs-account gap is recorded, not silently reconciled', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  // The deals section covers only the synthetic window; the summary block
  // is the synthetic account state at the synthetic export. The gap is a
  // generator constant (window-vs-account scope difference).
  assert.strictEqual(Math.round(e.windowVsAccountGapUsd * 100) / 100, -3127.5);
});

test('the split-second EURUSD pair is identified with identical economics', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  assert.deepStrictEqual(e.splitSecondPair, ['DID-S00001', 'DID-S00002']);
  assert.strictEqual(e.deals[0].openedAt, e.deals[1].openedAt);
  assert.strictEqual(e.deals[0].entryPrice, e.deals[1].entryPrice);
  assert.strictEqual(e.deals[0].closingPrice, e.deals[1].closingPrice);
  assert.strictEqual(e.deals[0].netUsd, e.deals[1].netUsd);
});

test('implied round-turn friction per lot follows the generator commission model', () => {
  const e = loadBrokerEvidenceWindow(repoRoot);
  // Median implied friction (theoretical mid P&L minus statement Net) in
  // pips per lot across the 19 deals — the generator's 5.5 USD/lot round
  // turn commission on 10-USD-per-pip pairs lands at 0.55.
  assert.ok(e.medianImpliedFrictionPipsPerLot > 0.3 &&
    e.medianImpliedFrictionPipsPerLot < 1.0,
  `median friction ${e.medianImpliedFrictionPipsPerLot}`);
  assert.strictEqual(Math.round(e.medianImpliedFrictionPipsPerLot * 100) / 100, 0.55);
});

test('malformed evidence is refused, never guessed', () => {
  assert.throws(() => loadBrokerEvidenceWindow(repoRoot, 'does-not-exist.csv'),
    /EVIDENCE_FILE_NOT_FOUND/);
});
