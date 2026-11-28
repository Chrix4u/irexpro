'use strict';
/**
 * Byte-identical pins for the SYNTHETIC broker-statement and
 * Pepperstone-fingerprints fixtures (privacy remediation, directive
 * 2026-11-29 item 10).
 *
 * These fixtures are generated deterministically by the in-repo
 * generators (v2-synthetic-broker-statement-fixture.cjs,
 * v2-synthetic-pepperstone-fingerprints-fixture.cjs). The pins below
 * prove that the checked-in files contain ONLY the synthetic economics
 * (structure-preserving, fully synthetic values; nothing derived from
 * any real account) and that regeneration is byte-identical. The
 * original real-value files are preserved offline by the operator and
 * never enter the repository.
 */

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..', '..');

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test('synthetic Pepperstone fingerprints fixture is byte-identical to its generator', () => {
  const csvPath = path.join(ROOT, 'scripts', 'fixtures', 'pepperstone-demo-deal-fingerprints.csv');
  const { buildSyntheticFingerprintsFixture } = require(
    path.join(ROOT, 'scripts', 'v2-synthetic-pepperstone-fingerprints-fixture.cjs'),
  );
  const onDisk = fs.readFileSync(csvPath, 'utf8');
  const regenerated = buildSyntheticFingerprintsFixture();
  assert.equal(onDisk, regenerated);
  assert.equal(
    sha256(csvPath),
    '9f3b2497a9e611ec15697a116037cfb2c9f12fd93e162b0401ab2b3ba7bd45f8',
  );
  const lines = onDisk.split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 425); // header + 424 rows
  const header = lines[0].split(',');
  assert.equal(header[0], 'seq');
  // synthetic economics: opening balance 100,000.00 (not any real account);
  // running_balance_usd is field index 9
  const first = lines[1].split(',');
  assert.equal(Number(first[9]), 99999.91);
});

test('synthetic broker statement fixture is byte-identical to its generator', () => {
  const csvPath = path.join(ROOT, 'scripts', 'research', 'fixtures', 'v2-synthetic-broker-statement-2026.csv');
  const { buildSyntheticStatementFixture } = require(
    path.join(ROOT, 'scripts', 'research', 'v2-synthetic-broker-statement-fixture.cjs'),
  );
  const onDisk = fs.readFileSync(csvPath, 'utf8');
  const regenerated = buildSyntheticStatementFixture();
  assert.equal(onDisk, regenerated);
  // synthetic-only markers: DID-S/ORD-S identifiers and the synthetic
  // 100,000.00 opening balance (never any real account value)
  assert.ok(onDisk.includes('DID-S') && onDisk.includes('ORD-S'));
  assert.ok(onDisk.includes('99999.92'));
  assert.ok(!onDisk.includes('49999.93'));
});
