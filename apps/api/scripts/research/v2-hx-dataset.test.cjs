'use strict';
/** Unit tests for v2-hx-dataset.cjs (elapsed-time outcomes, availability
 *  partitions, synchronized UTC folds). */

const test = require('node:test');
const assert = require('node:assert');

const {
  HX_HORIZON_MINUTES,
  defaultHxPartitionBoundaries,
  elapsedTimeOutcome,
  lastClosedBarIndex,
  partitionForAvailability,
  synchronizedFoldBoundaries,
  buildHxDataset,
  partitionByAvailability,
  fixtureFromM1Bars,
} = require('./v2-hx-dataset.cjs');

const T0 = Math.round(Date.parse('2026-07-06T00:00:00Z') / 1000); // Monday

/** Synthetic M1 bars with a deterministic zig-zag close path. */
function makeM1Bars(startSec, nBars, { zig = 3 } = {}) {
  const bars = [];
  let close = 1.2;
  for (let i = 0; i < nBars; i += 1) {
    const t = startSec + i * 60;
    const drift = Math.sin((i % (zig * 2)) / zig) * 0.0004;
    const open = close;
    close += drift;
    bars.push(Object.freeze({
      t, open, high: Math.max(open, close) + 0.0002,
      low: Math.min(open, close) - 0.0002,
      close, volume: 10, spreadPoints: 2,
    }));
  }
  return bars;
}

test('lastClosedBarIndex returns the newest fully-closed bar at a target time', () => {
  const bars = makeM1Bars(T0, 10);
  // Target exactly at the close of bar 3 (T0 + 4*60): bar 3 is the
  // rightmost bar with t+60 <= target.
  assert.strictEqual(lastClosedBarIndex(bars, T0 + 4 * 60), 3);
  // Target 30s BEFORE bar 3 closes: bar 2 is the newest fully-closed.
  assert.strictEqual(lastClosedBarIndex(bars, T0 + 4 * 60 - 30), 2);
  // Before any bar closes -> -1.
  assert.strictEqual(lastClosedBarIndex(bars, T0 - 1), -1);
});

test('elapsedTimeOutcome is exact in continuous trading and flags closures', () => {
  const bars = makeM1Bars(T0, 600);
  const decision = T0 + 5 * 60; // decision at close of bar 4.
  const out15 = elapsedTimeOutcome(bars, decision, 15);
  assert.strictEqual(out15.targetSec, decision + 15 * 60);
  assert.strictEqual(out15.availableAt, out15.targetSec); // 15m of continuous bars
  assert.strictEqual(out15.gapSeconds, 0);
  assert.strictEqual(out15.spansClosure, false);

  // Target inside a 5-minute data hole (bars missing 12:00-12:04):
  const hole = makeM1Bars(T0, 12); // 00:00..00:11
  const withHole = makeM1Bars(T0 + 17 * 60, 6); // next bar starts 00:17
  const spliced = [...hole, ...withHole];
  const outGap = elapsedTimeOutcome(spliced, T0 + 12 * 60, 30);
  // Target 00:42; the newest fully closed bar by then is the 00:16 bar
  // (gap 00:17..00:41 has no bars), availability 00:17, gap > 2min.
  assert.ok(outGap.gapSeconds >= 2 * 60 && outGap.spansClosure === true);
  assert.ok(outGap.availableAt < outGap.targetSec);
});

test('partitionForAvailability assigns labels by computability, not decision time', () => {
  const b = defaultHxPartitionBoundaries();
  // A decision at 23:50 on devEnd's last day with a 4h horizon becomes
  // computable AFTER devEnd -> must be assigned to val (HX-3: no forward
  // label crosses a boundary).
  const decision = b.devEnd - 10 * 60;
  const avail = decision + 240 * 60;
  assert.strictEqual(partitionForAvailability(avail, b), 'val');
  // Early dev decision: solidly dev.
  assert.strictEqual(partitionForAvailability(b.devEnd - 10 * 24 * 3600, b), 'dev');
  assert.strictEqual(partitionForAvailability(b.valEnd - 60, b), 'val');
  assert.strictEqual(partitionForAvailability(b.testEnd - 60, b), 'test');
  assert.strictEqual(partitionForAvailability(b.testEnd + 24 * 3600, b), 'fresh');
  assert.throws(() => partitionForAvailability(0, null), /HX_DATASET_BOUNDARIES_REQUIRED/);
  assert.throws(
    () => partitionForAvailability(0, { devEnd: 5, valEnd: 2, testEnd: 9 }),
    /HX_DATASET_BOUNDARY_ORDER/,
  );
});

test('synchronizedFoldBoundaries produces shared UTC instants', () => {
  const t0 = Date.UTC(2022, 0, 1) / 1000;
  const t1 = Date.UTC(2025, 0, 1) / 1000;
  const bounds = synchronizedFoldBoundaries(t0, t1, 5);
  assert.strictEqual(bounds.length, 4);
  // Equal TIME blocks: every boundary is t0 + k*(t1-t0)/5 (identical for
  // every instrument — the synchronization requirement).
  const span = t1 - t0;
  for (let k = 1; k <= 4; k += 1) {
    const expected = Math.round(t0 + (span * k) / 5);
    assert.strictEqual(bounds[k - 1], expected, `boundary ${k}`);
  }
  assert.ok(bounds.every((b) => b > t0 && b < t1));
  assert.throws(() => synchronizedFoldBoundaries(10, 10, 5), /HX_DATASET_FOLDS_INVALID/);
  assert.throws(() => synchronizedFoldBoundaries(0, 100, 1), /HX_DATASET_FOLDS_INVALID/);
});

test('buildHxDataset produces hourly rows with per-horizon elapsed labels', () => {
  const bars = makeM1Bars(T0, 6 * 24 * 60); // 6 days of continuous M1
  const fixture = fixtureFromM1Bars({ EURUSD: bars });
  const dataset = buildHxDataset(fixture, { horizons: [15, 30, 60, 120, 240] });
  assert.deepStrictEqual([...dataset.horizons], [15, 30, 60, 120, 240]);
  // 6 days of M5 bars ~ 1728; hourly sampling ~ (1728-14)/12 -> ~142 rows.
  assert.ok(dataset.rows.length > 100 && dataset.rows.length < 160, dataset.rows.length);
  const first = dataset.rows[0];
  assert.ok(first.features && Number.isFinite(first.features.m5Mom));
  for (const h of dataset.horizons) {
    const label = first.horizons[h];
    // Continuous synthetic market: label available exactly at t + h.
    assert.strictEqual(label.availableAt, first.t + h * 60);
    assert.strictEqual(label.gapSeconds, 0);
    assert.strictEqual(label.spansClosure, false);
    // up must agree with the sign of fwdRet.
    assert.strictEqual(label.up, label.fwdRet > 0 ? 1 : 0);
  }
  // Decision grid cadence is one hour and monotone.
  for (let i = 1; i < dataset.rows.length; i += 1) {
    assert.ok(dataset.rows[i].t > dataset.rows[i - 1].t, 'monotone decisions');
    assert.strictEqual(dataset.rows[i].t - dataset.rows[i - 1].t, 3600);
  }
});

test('weekend target lands on the Friday close and is flagged', () => {
  // Friday 2026-07-03: trading 00:00..21:00 (true NY close, EDT season),
  // then the market is closed until Sunday 22:00.
  const friday = Date.UTC(2026, 6, 3) / 1000;
  const sunday = friday + 2 * 24 * 3600 + 22 * 3600;
  const withWeekend = [
    ...makeM1Bars(friday, 21 * 60),   // Friday 00:00..20:59
    ...makeM1Bars(sunday, 6 * 60),    // Sunday 22:00..04:00 Monday-side bars
  ];
  const decision = friday + 20 * 3600; // Friday 20:00 (closed-bar grid point)
  const out240 = elapsedTimeOutcome(withWeekend, decision, 240);
  // Target Saturday 00:00; the last bar closed by then is Friday 20:59's
  // bar -> the outcome is the Friday-side price with a 3h closure gap.
  assert.strictEqual(out240.targetSec, decision + 240 * 60);
  assert.ok(out240.spansClosure === true, 'weekend target must be flagged');
  assert.strictEqual(out240.gapSeconds, 3 * 3600, `gap = 3h: ${out240.gapSeconds}`);
  assert.strictEqual(out240.availableAt, friday + 21 * 3600);
  // Price is the Friday-side bar (20:59, the last of the 1260 Friday bars),
  // not a fabricated Saturday price.
  assert.strictEqual(out240.outcomePrice, withWeekend[21 * 60 - 1].close);
});

test('partitionByAvailability never lets a label cross a boundary', () => {
  // Build data spanning 2025-12-31 evening so 4h labels from dev-era
  // decisions become computable after 2026-01-01 (devEnd).
  const newYearEve = Date.UTC(2025, 11, 31) / 1000;
  const bars = makeM1Bars(newYearEve - 6 * 3600, 48 * 60); // 2 days continuous
  const fixture = fixtureFromM1Bars({ EURUSD: bars });
  const dataset = buildHxDataset(fixture, { horizons: [240] });
  const b = defaultHxPartitionBoundaries();
  const parts = partitionByAvailability(dataset, b);
  for (const p of ['dev', 'val', 'test', 'fresh']) {
    for (const row of parts[240][p]) {
      const label = row.horizons[240];
      const inRange = (label.availableAt <= b.devEnd && p === 'dev')
        || (label.availableAt > b.devEnd && label.availableAt <= b.valEnd && p === 'val')
        || (label.availableAt > b.valEnd && label.availableAt <= b.testEnd && p === 'test')
        || (label.availableAt > b.testEnd && p === 'fresh');
      assert.ok(inRange, `row availability must match partition ${p}`);
    }
  }
  // Some rows straddle midnight: dev decisions whose labels land after
  // devEnd must be counted in val, not dev.
  const devRows = parts[240].dev;
  for (const row of devRows) {
    assert.ok(row.horizons[240].availableAt <= b.devEnd, 'no dev label crosses devEnd');
  }
});

test('HX_HORIZON_MINUTES matches the directive set and rows refuse bad inputs', () => {
  assert.deepStrictEqual([...HX_HORIZON_MINUTES], [15, 30, 60, 120, 240]);
  assert.throws(() => buildHxDataset(null), /HX_DATASET_FIXTURE_REQUIRED/);
  assert.throws(
    () => buildHxDataset(fixtureFromM1Bars({ EURUSD: makeM1Bars(T0, 2000) }), { horizons: [0] }),
    /HX_DATASET_HORIZON_INVALID/,
  );
  assert.throws(() => elapsedTimeOutcome([], 0, 15), /HX_DATASET_M1_REQUIRED/);
});
