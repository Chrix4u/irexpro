'use strict';
// Offline tests for the DEMO/LIVE parity inventory. Run with:
//   node --test apps/api/scripts/research-demo-live-parity.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  PARITY_AXES,
  DIFFERENCE_CLASSES,
  PARITY_INVENTORY,
  auditParityInventory,
} = require('./research-demo-live-parity.cjs');

const REQUIRED_AXES = [
  'MODEL_INPUTS_AND_CONFIDENCE',
  'STRATEGY_QUALIFICATION',
  'ENTRY_TIMING',
  'DRIFT_CLASSIFICATION',
  'POSITION_ALLOCATION',
  'ACCOUNT_SPECIFIC_RESTRICTIONS',
  'BROKER_NATIVE_DATA_FRESHNESS',
  'ORDER_LIFECYCLE_AND_RECONCILIATION',
];

test('the inventory covers every required comparison axis', () => {
  for (const axis of REQUIRED_AXES) {
    assert.ok(PARITY_AXES.includes(axis), `missing axis ${axis}`);
    assert.ok(
      PARITY_INVENTORY.some((entry) => entry.axis === axis),
      `no entry for axis ${axis}`,
    );
  }
});

test('the inventory audit passes with zero errors', () => {
  const audit = auditParityInventory();
  assert.equal(audit.valid, true);
  assert.deepEqual(audit.errors, []);
  assert.equal(audit.executionAuthority, 'NONE');
  assert.equal(audit.researchOnly, true);
});

test('the model core (inputs, qualification, timing, drift) is classified identical', () => {
  const audit = auditParityInventory();
  for (const axis of [
    'MODEL_INPUTS_AND_CONFIDENCE',
    'STRATEGY_QUALIFICATION',
    'ENTRY_TIMING',
    'DRIFT_CLASSIFICATION',
  ]) {
    const entries = audit.entries.filter((e) => e.axis === axis);
    assert.ok(entries.length >= 1);
    for (const entry of entries) {
      assert.equal(entry.differenceClass, 'IDENTICAL', `${axis} must be identical`);
    }
  }
  assert.ok(audit.summary.identical >= 4);
});

test('account-specific differences are intentional protections, never accidental', () => {
  const audit = auditParityInventory();
  const restrictions = audit.entries.filter((e) => e.axis === 'ACCOUNT_SPECIFIC_RESTRICTIONS');
  assert.ok(restrictions.length >= 1);
  for (const entry of restrictions) {
    assert.equal(entry.differenceClass, 'INTENTIONAL_PROTECTION');
  }
});

test('exactly one accidental defect is on record: the stop-geometry rebase asymmetry', () => {
  const audit = auditParityInventory();
  assert.equal(audit.summary.accidentalDefects, 1);
  const defect = audit.entries.find((e) => e.differenceClass === 'ACCIDENTAL_DEFECT');
  assert.equal(defect.axis, 'ORDER_LIFECYCLE_AND_RECONCILIATION');
  assert.match(defect.surface, /risk\.service\.ts/);
  assert.match(defect.evidence, /allocationAwarePaperSizing/);
  assert.match(defect.evidence, /4\.0-4\.9/);
  // The accidental defect must point at its separately reviewed LIVE
  // candidate; real-money admission changes are never landed silently.
  assert.match(defect.evidence, /docs\/proposals\/20261216-stop-geometry-rebase-policy\.md/);
});

test('every intentional entry documents its reason in the evidence field', () => {
  const audit = auditParityInventory();
  for (const entry of audit.entries) {
    if (
      entry.differenceClass === 'INTENTIONAL_PROTECTION' ||
      entry.differenceClass === 'INTENTIONAL_ENVIRONMENT'
    ) {
      assert.ok(
        /protect|evidence|policy|environment/i.test(entry.evidence),
        `${entry.axis} lacks a documented reason`,
      );
      // Intentional differences must also state both behaviours.
      assert.ok(entry.demoBehaviour.length > 20);
      assert.ok(entry.liveBehaviour.length > 20);
    }
  }
});

test('difference classes are a closed vocabulary', () => {
  assert.deepEqual(DIFFERENCE_CLASSES, [
    'IDENTICAL',
    'INTENTIONAL_PROTECTION',
    'INTENTIONAL_ENVIRONMENT',
    'ACCIDENTAL_DEFECT',
  ]);
});
