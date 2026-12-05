'use strict';
/** Unit tests for v2-hx-fresh2-replication.cjs (pre-registered decision
 *  rule, trade rule, frozen constants). Synthetic data only. */

const test = require('node:test');
const assert = require('node:assert');

const {
  FROZEN,
  FRESH2_REPLICATION_REFUSALS,
  fresh2Verdict,
  tradesUntouched,
} = require('./v2-hx-fresh2-replication.cjs');

test('frozen constants match the pre-registered protocol exactly', () => {
  assert.equal(FROZEN.symbol, 'USDJPY');
  assert.equal(FROZEN.horizonMinutes, 240);
  assert.equal(FROZEN.modelId, 'recency-logistic');
  assert.equal(FROZEN.threshold, 0.05);
  assert.equal(FROZEN.sigmaRet240, 0.0026058214673987984);
  assert.equal(FROZEN.entryPrice, 156.6945);
  assert.equal(FROZEN.costRet, 0.00008934582898570146);
  assert.equal(FROZEN.roundTripPipsBaseline, 1.4);
  assert.equal(FROZEN.nBoot, 9999);
  assert.equal(FROZEN.seed, 20261129);
  assert.equal(FROZEN.minTrades, 30);
  assert.deepEqual(FROZEN.nRows, { dev: 25139, val: 2038, test: 3140 });
  assert.equal(FROZEN.untouchedBoundarySec,
    Math.round(Date.parse('2026-11-13T21:59:00Z') / 1000));
  // costRet must be exactly derivable from the frozen components.
  const derived = (FROZEN.roundTripPipsBaseline * 0.01) / FROZEN.entryPrice;
  assert.equal(derived, FROZEN.costRet);
});

test('decision rule: REPLICATED only when n>=30, meanR>0, CI lower bound>0', () => {
  assert.equal(fresh2Verdict({ nTrades: 64, meanR: 0.1733, ci95: [0.0337, 0.3597] }), 'REPLICATED');
  assert.equal(fresh2Verdict({ nTrades: 64, meanR: 0.1733, ci95: [-0.0337, 0.3597] }),
    'REPLICATION_NOT_ESTABLISHED');
  assert.equal(fresh2Verdict({ nTrades: 64, meanR: -0.17, ci95: [-0.3, -0.03] }),
    'REPLICATION_NOT_ESTABLISHED');
  assert.equal(fresh2Verdict({ nTrades: 64, meanR: 0.1733, ci95: null }),
    'REPLICATION_NOT_ESTABLISHED');
});

test('decision rule: insufficient sample is INCONCLUSIVE, not a failure', () => {
  assert.equal(fresh2Verdict({ nTrades: 29, meanR: 0.5, ci95: [0.1, 0.9] }),
    'INCONCLUSIVE_INSUFFICIENT_SAMPLE');
  assert.equal(fresh2Verdict({ nTrades: 0, meanR: null, ci95: null }),
    'INCONCLUSIVE_INSUFFICIENT_SAMPLE');
  assert.equal(fresh2Verdict(null), 'INCONCLUSIVE_INSUFFICIENT_SAMPLE');
});

test('trade rule: threshold band, closure exclusion, frozen cost/sigma', () => {
  const preds = [
    { p: 0.58, fwdRet: 0.001, spansClosure: false }, // long trade
    { p: 0.42, fwdRet: -0.0005, spansClosure: false }, // short trade
    { p: 0.51, fwdRet: 0.002, spansClosure: false }, // abstain (inside band)
    { p: 0.58, fwdRet: 0.001, spansClosure: true }, // excluded closure
  ];
  const trades = tradesUntouched(preds);
  assert.equal(trades.length, 2);
  const rLong = (1 * 0.001 - FROZEN.costRet) / FROZEN.sigmaRet240;
  const rShort = (-1 * -0.0005 - FROZEN.costRet) / FROZEN.sigmaRet240;
  assert.ok(Math.abs(trades[0] - rLong) < 1e-12);
  assert.ok(Math.abs(trades[1] - rShort) < 1e-12);
});

test('refusals list is frozen and non-empty', () => {
  assert.ok(Array.isArray(FRESH2_REPLICATION_REFUSALS));
  assert.ok(FRESH2_REPLICATION_REFUSALS.length >= 5);
});
