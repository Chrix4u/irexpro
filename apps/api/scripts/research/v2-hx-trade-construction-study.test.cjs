'use strict';
/** Unit tests for v2-hx-trade-construction-study.cjs core simulators:
 *  Razor cost conversion, rolling-quantile admission, stop/target path
 *  simulation, limit fills. Synthetic data only. */

const test = require('node:test');
const assert = require('node:assert');

const {
  RAZOR_AVG_SPREAD_PIPS,
  COMMISSION_USD_RT,
  SLIPPAGE_PIPS,
  razorRoundTripPips,
  rollingQuantileAdmit,
  simulateStopTargetExit,
  limitFilled,
} = require('./v2-hx-trade-construction-study.cjs');

test('Razor cost conversion: quote-USD pairs are $10/pip; base-USD pairs scale', () => {
  const eur = razorRoundTripPips('EURUSD', 1.10);
  assert.equal(eur.commissionPips, 0.7); // $7 / $10
  assert.equal(eur.roundTripPips, 0.1 + 0.7 + 0.2);
  const jpy = razorRoundTripPips('USDJPY', 157.0);
  const pipValueJpy = (0.01 * 100000) / 157.0; // $6.37/pip/lot
  assert.ok(Math.abs(jpy.commissionPips - 7 / pipValueJpy) < 1e-9);
  assert.ok(Math.abs(jpy.roundTripPips - (0.3 + 7 / pipValueJpy + 0.2)) < 1e-9);
  assert.ok(jpy.roundTripPips > 1.5 && jpy.roundTripPips < 2.0); // ~1.65 at 157
});

test('rolling-quantile admission: cutoff is the (1-q) empirical quantile of the trailing window', () => {
  const scores = [];
  for (let i = 0; i < 30; i += 1) scores.push(0.01 + (i % 10) * 0.01);
  const cutoffs = rollingQuantileAdmit(scores, 0.2, 25);
  // warm-up: first rows with <8 history are not admitted (Infinity)
  assert.equal(cutoffs[0], Infinity);
  assert.equal(cutoffs[7], Infinity);
  // after warm-up the cutoff is finite
  assert.ok(Number.isFinite(cutoffs[10]));
  // no future leakage: cutoff[i] depends only on scores[0..i-1]
  const bumped = [...scores];
  bumped[29] = 0.99;
  const cutoffs2 = rollingQuantileAdmit(bumped, 0.2, 25);
  assert.equal(cutoffs2[29], cutoffs[29]); // last score not in its own window
});

test('stop/target simulation: stop-first pessimism, hit and time-stop paths', () => {
  const t0 = 1_000_000;
  const bars = [
    { t: t0, open: 100, high: 100, low: 100, close: 100 },
    { t: t0 + 60, open: 100.1, high: 100.4, low: 100.05, close: 100.3 },
    { t: t0 + 120, open: 100.3, high: 100.6, low: 99.1, close: 99.2 }, // hits stop 99.5
  ];
  const long = simulateStopTargetExit({
    m1Bars: bars, entryIdx: 0, direction: 1, entryPrice: 100,
    stopPrice: 99.5, targetPrice: 101.5, horizonMinutes: 30,
  });
  assert.equal(long.hit, 'stop');
  assert.equal(long.exitPrice, 99.5);
  // same bar contains both stop and target for the short side: stop wins
  const both = simulateStopTargetExit({
    m1Bars: [{ t: t0, open: 100, high: 100, low: 100, close: 100 },
      { t: t0 + 60, open: 100, high: 101.5, low: 99.5, close: 100 }],
    entryIdx: 0, direction: -1, entryPrice: 100,
    stopPrice: 100.5, targetPrice: 98.5, horizonMinutes: 30,
  });
  assert.equal(both.hit, 'stop'); // pessimistic same-bar rule
  // time-stop: neither level touched
  const time = simulateStopTargetExit({
    m1Bars: [{ t: t0, open: 100, high: 100, low: 100, close: 100 },
      { t: t0 + 60, open: 100, high: 100.2, low: 99.9, close: 100.1 }],
    entryIdx: 0, direction: 1, entryPrice: 100,
    stopPrice: 99.0, targetPrice: 101.0, horizonMinutes: 30,
  });
  assert.equal(time.hit, 'time');
  assert.equal(time.exitPrice, 100.1);
});

test('limit entry: fill requires a touch within half the horizon', () => {
  const t0 = 1_000_000;
  const bars = [
    { t: t0, open: 100, high: 100, low: 100, close: 100 },
    { t: t0 + 60, open: 100, high: 100.3, low: 99.8, close: 100.1 }, // touches 99.9
    { t: t0 + 600, open: 100, high: 100.3, low: 99.8, close: 100.1 },
  ];
  assert.equal(limitFilled({
    m1Bars: bars, entryIdx: 0, limitPrice: 99.9, direction: 1,
    horizonMinutes: 30,
  }), true);
  assert.equal(limitFilled({
    m1Bars: bars, entryIdx: 0, limitPrice: 99.7, direction: 1,
    horizonMinutes: 30,
  }), false); // never touched
  const lateOnly = [
    { t: t0, open: 100, high: 100, low: 100, close: 100 },
    { t: t0 + 1200, open: 100, high: 100.3, low: 99.8, close: 100.1 },
  ];
  assert.equal(limitFilled({
    m1Bars: lateOnly, entryIdx: 0, limitPrice: 99.9, direction: 1,
    horizonMinutes: 30,
  }), false); // touch after half-horizon: not filled
});

test('frozen cost constants match the published Pepperstone schedule', () => {
  assert.equal(COMMISSION_USD_RT, 7.0);
  assert.equal(SLIPPAGE_PIPS, 0.2);
  assert.deepEqual(RAZOR_AVG_SPREAD_PIPS, {
    EURUSD: 0.1, GBPUSD: 0.3, USDJPY: 0.3,
    AUDUSD: 0.1, USDCAD: 0.2, USDCHF: 0.2,
  });
});
