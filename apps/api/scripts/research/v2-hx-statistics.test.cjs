'use strict';
/** Unit tests for v2-hx-statistics.cjs (dependence-aware CIs, Holm/BH). */

const test = require('node:test');
const assert = require('node:assert');

const {
  HX_STAT_REFUSALS,
  HX_STAT_MIN_NBOOT,
  chooseBlockLength,
  lag1Autocorrelation,
  mbbMeanCi,
  movingBlockBootstrap,
  holmAdjust,
  bhAdjust,
  mulberry32,
} = require('./v2-hx-statistics.cjs');

function iidSeries(n, { seed = 7 } = {}) {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, () => rnd() - 0.5);
}

test('mbbMeanCi default bootstrap resolution is at least 9,999 replicates', () => {
  // Directive 2026-11-29: dependence-aware intervals must be reported at
  // >= 9,999 bootstrap replicates. The DEFAULT must satisfy it without any
  // caller argument, and the exported floor must match.
  assert.ok(HX_STAT_MIN_NBOOT >= 9999, `floor ${HX_STAT_MIN_NBOOT} < 9999`);
  const x = iidSeries(500);
  const ci = mbbMeanCi(x);
  assert.strictEqual(ci.nBoot, HX_STAT_MIN_NBOOT);
  assert.ok(ci.nBoot >= 9999, `default nBoot ${ci.nBoot} < 9999`);
  const custom = movingBlockBootstrap(x, (s) => s[0]);
  assert.strictEqual(custom.length, HX_STAT_MIN_NBOOT);
});

test('mbbMeanCi is deterministic across identical runs', () => {
  const x = iidSeries(500);
  const a = mbbMeanCi(x, { nBoot: 500, seed: 12345 });
  const b = mbbMeanCi(x, { nBoot: 500, seed: 12345 });
  assert.deepStrictEqual(a, b);
});

test('mbbMeanCi brackets the point estimate and widens with dependence', () => {
  const x = iidSeries(2000);
  const ci = mbbMeanCi(x, { nBoot: 1000 });
  assert.ok(ci.low < ci.point && ci.point < ci.high, 'point inside CI');
  // Same VALUES, different ORDER: a deterministic shuffle of a persistent
  // series destroys the dependence, and the MBB interval of the persistent
  // ordering must be WIDER than the shuffled ordering (dependence must
  // not be assumed away).
  const ar = [];
  const rndAr = mulberry32(31);
  let prev = 0;
  for (let i = 0; i < 2000; i += 1) {
    prev = 0.9 * prev + (rndAr() - 0.5);
    ar.push(prev);
  }
  const shuffled = [];
  for (let block = 0; block < 200; block += 1) {
    for (let k = 0; k < 10; k += 1) shuffled.push(ar[(k * 200 + block) % 2000]);
  }
  const ciAr = mbbMeanCi(ar, { nBoot: 1000 });
  const ciSh = mbbMeanCi(shuffled, { nBoot: 1000 });
  assert.ok(
    ciAr.high - ciAr.low > ciSh.high - ciSh.low,
    `persistent width ${ciAr.high - ciAr.low} must exceed shuffled ${ciSh.high - ciSh.low}`,
  );
});

test('mbbMeanCi withholds the interval for degenerate short series', () => {
  const one = mbbMeanCi([0.3], { nBoot: 500 });
  assert.strictEqual(one.point, 0.3);
  assert.strictEqual(one.ci, null);
  assert.strictEqual(one.degenerate, true);
  assert.ok(one.method.includes('insufficient observations'));
  const few = mbbMeanCi([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7], { nBoot: 500 });
  assert.strictEqual(few.ci, null);
  assert.strictEqual(few.degenerate, true);
});

test('mbbMeanCi on a constant series yields a zero-width interval', () => {
  const ci = mbbMeanCi(Array(600).fill(2.5), { nBoot: 500 });
  assert.strictEqual(ci.point, 2.5);
  assert.ok(Math.abs(ci.high - ci.low) < 1e-12);
});

test('mbbMeanCi rejects empty, non-finite, and invalid bootstrap settings', () => {
  assert.throws(() => mbbMeanCi([]), /HX_STAT_SERIES_EMPTY/);
  assert.throws(() => mbbMeanCi([1, NaN]), /HX_STAT_SERIES_NOT_FINITE/);
  assert.throws(() => mbbMeanCi([1, 2, 3], { nBoot: 10 }), /HX_STAT_BOOT_INVALID/);
  assert.throws(
    () => mbbMeanCi(Array.from({ length: 10 }, () => 1), { blockLength: 0 }),
    /HX_STAT_BLOCK_INVALID/,
  );
});

test('chooseBlockLength grows with n and with measured dependence', () => {
  const small = chooseBlockLength(64);
  const large = chooseBlockLength(4096);
  assert.ok(large > small);
  const dependent = chooseBlockLength(4096, { observedLag1: 0.8 });
  assert.ok(dependent > large);
  assert.throws(() => chooseBlockLength(1), /HX_STAT_BLOCK_INVALID/);
});

test('lag1Autocorrelation measures the sign and strength of dependence', () => {
  const persistent = [];
  for (let i = 0; i < 3000; i += 1) persistent.push(i % 8 < 4 ? 1 : -1);
  assert.ok(lag1Autocorrelation(persistent) > 0.3, 'measured persistence');
  const alternating = Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 1 : -1));
  assert.ok(lag1Autocorrelation(alternating) < -0.3, 'measured anti-persistence');
  assert.strictEqual(lag1Autocorrelation([1.0]), 0);
});

test('movingBlockBootstrap supports custom statistics deterministically', () => {
  const x = iidSeries(300);
  const median = (sample) => {
    const s = [...sample].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const a = movingBlockBootstrap(x, median, { nBoot: 400, seed: 99 });
  const b = movingBlockBootstrap(x, median, { nBoot: 400, seed: 99 });
  assert.deepStrictEqual(a, b);
  assert.ok(a.length > 0);
  assert.throws(() => movingBlockBootstrap(x, 'not-a-function'), /HX_STAT_BOOT_INVALID/);
});

test('holmAdjust matches the Holm-Bonferroni step-down reference example', () => {
  const p = [0.01, 0.04, 0.03, 0.005];
  const adj = holmAdjust(p);
  // Sorted 0.005, 0.01, 0.03, 0.04 -> scaled 0.02, 0.03, 0.06, 0.04
  // with running max 0.02, 0.03, 0.06, 0.06.
  assert.deepStrictEqual([...adj], [0.03, 0.06, 0.06, 0.02]);
});

test('holmAdjust enforces monotone step-down and caps at 1', () => {
  const adj = holmAdjust([0.9, 0.9, 0.9, 0.9]);
  assert.deepStrictEqual([...adj], [1, 1, 1, 1]);
  assert.deepStrictEqual([...holmAdjust([0.001])], [0.001]);
});

test('bhAdjust matches the Benjamini-Hochberg step-up reference example', () => {
  const p = [0.01, 0.04, 0.03, 0.005];
  const adj = bhAdjust(p);
  // Sorted 0.005, 0.01, 0.03, 0.04 -> raw (4/1)0.005=0.02, (4/2)0.01=0.02,
  // (4/3)0.03=0.04, (4/4)0.04=0.04; step-up running min from the right.
  assert.ok(Math.abs(adj[0] - 0.02) < 1e-12, `adj[0]=${adj[0]}`);
  assert.ok(Math.abs(adj[1] - 0.04) < 1e-12, `adj[1]=${adj[1]}`);
  assert.ok(Math.abs(adj[2] - 0.04) < 1e-12, `adj[2]=${adj[2]}`);
  assert.ok(Math.abs(adj[3] - 0.02) < 1e-12, `adj[3]=${adj[3]}`);
});

test('holmAdjust is at least as conservative as bhAdjust', () => {
  const p = [0.01, 0.04, 0.03, 0.005, 0.02, 0.5];
  const holm = holmAdjust(p);
  const bh = bhAdjust(p);
  for (let i = 0; i < p.length; i += 1) {
    assert.ok(holm[i] >= bh[i] - 1e-12, `holm[${i}] must dominate bh[${i}]`);
  }
});

test('both corrections preserve order and reject invalid inputs', () => {
  const p = [0.1, 0.2, 0.3];
  const h = holmAdjust(p);
  const b = bhAdjust(p);
  assert.strictEqual(h.length, 3);
  assert.strictEqual(b.length, 3);
  assert.throws(() => holmAdjust([]), /HX_STAT_PVALUES_INVALID/);
  assert.throws(() => bhAdjust([0.1, 1.5]), /HX_STAT_PVALUES_INVALID/);
  assert.throws(() => holmAdjust([0.1, -0.01]), /HX_STAT_PVALUES_INVALID/);
});

test('HX_STAT_REFUSALS enumerates the failure vocabulary', () => {
  assert.ok(HX_STAT_REFUSALS.includes('HX_STAT_SERIES_EMPTY'));
  assert.ok(HX_STAT_REFUSALS.includes('HX_STAT_PVALUES_INVALID'));
  assert.ok(Object.isFrozen(HX_STAT_REFUSALS));
});
