'use strict';
/** Unit tests for v2-hx-threshold-diagnostic.cjs pure helpers. */

const test = require('node:test');
const assert = require('node:assert');

const {
  absP,
  meanAbsP,
  tradeRateAt,
  quantilePos,
} = require('./v2-hx-threshold-diagnostic.cjs');

test('meanAbsP measures distance from the base rate', () => {
  assert.ok(Math.abs(meanAbsP([{ p: 0.5 }, { p: 0.6 }]) - 0.05) < 1e-12);
  assert.equal(meanAbsP([{ p: 0.5 }]), 0);
  assert.equal(meanAbsP([]), null);
  assert.ok(Math.abs(absP(0.42) - 0.08) < 1e-12);
});

test('tradeRateAt counts non-closure rows beyond the cutoff', () => {
  const preds = [
    { p: 0.6, spansClosure: false },   // beyond 0.05
    { p: 0.55, spansClosure: false },  // at edge (>=)
    { p: 0.53, spansClosure: false },  // inside band
    { p: 0.9, spansClosure: true },    // beyond but closure-excluded
    { p: 0.4, spansClosure: false },   // short side beyond
  ];
  assert.equal(tradeRateAt(preds, 0.05), 3 / 5);
  assert.equal(tradeRateAt(preds, 0.0), 4 / 5);
  assert.equal(tradeRateAt([], 0.05), null);
});

test('quantilePos reports the tail fraction at or beyond the cutoff', () => {
  const preds = [
    { p: 0.5 }, { p: 0.52 }, { p: 0.54 }, { p: 0.56 }, { p: 0.58 },
  ];
  // |p-0.5| = [0, .02, .04, .06, .08]; cutoff .04 -> 3 of 5 at/beyond
  assert.equal(quantilePos(preds, 0.04), 0.6);
  assert.equal(quantilePos(preds, 0.09), 0);
  assert.equal(quantilePos(preds, 0.0), 1);
});
