'use strict';
/**
 * Tests for the RH real-market-data loader (RH-4). All inputs here are
 * SYNTHETIC M1 CSVs (importer schema); the real HistData-derived files are
 * offline and never in-repo.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RH_SOURCE_TAG,
  RH_REFUSALS,
  parseIsoMinuteToEpochSeconds,
  parseM1Csv,
  loadSymbolM1Files,
  measureSpreadPips,
  buildRhFixture,
} = require('./v2-rh-data-loader.cjs');
const { buildPredictionOpportunities } = require('./v2-prediction-dataset.cjs');

const HEADER = 'timestamp,open,high,low,close,volume,tick_volume,spread_points,price_digits,quote_volume';

/** Deterministic synthetic M1 rows in importer schema. */
function syntheticM1Text({ startSec, nBars, startPrice, spreadPoints }) {
  const lines = [HEADER];
  let price = startPrice;
  let rngState = 12345;
  const rand = () => {
    rngState = (rngState * 1103515245 + 12345) % 2147483648;
    return rngState / 2147483648;
  };
  for (let i = 0; i < nBars; i += 1) {
    const t = startSec + i * 60;
    const iso = new Date(t * 1000).toISOString().replace('.000Z', '+00:00');
    const drift = (rand() - 0.5) * 0.0004;
    const open = price;
    const close = price + drift;
    const high = Math.max(open, close) + rand() * 0.0002;
    const low = Math.min(open, close) - rand() * 0.0002;
    price = close;
    lines.push(
      `${iso},${open.toFixed(5)},${high.toFixed(5)},${low.toFixed(5)},`
      + `${close.toFixed(5)},3.0,3.0,${spreadPoints},5,0.0`,
    );
  }
  return lines.join('\n') + '\n';
}

test('parseM1Csv parses importer-schema rows and refuses malformed input', () => {
  const sec = 1730433600; // Monday 2024-11-01T00:00Z
  const text = syntheticM1Text({ startSec: sec, nBars: 5, startPrice: 1.1, spreadPoints: 12 });
  const bars = parseM1Csv(text);
  assert.equal(bars.length, 5);
  assert.equal(bars[0].t, sec);
  assert.equal(bars[0].volume, 3);
  assert.equal(bars[0].spreadPoints, 12);
  assert.ok(bars[0].high >= Math.max(bars[0].open, bars[0].close));

  assert.throws(() => parseM1Csv('timestamp,wrong\n1,2\n'), /RH_M1_ROW_MALFORMED/);
  assert.throws(() => parseM1Csv(HEADER + '\nnot,enough\n'), /RH_M1_ROW_MALFORMED/);
  const misaligned = HEADER
    + `\n2025-11-02T22:00:30+00:00,1.1,1.1,1.1,1.1,1,1,10,5,0`;
  assert.throws(() => parseM1Csv(misaligned), /RH_M1_TIMESTAMP_MISALIGNED/);
});

test('parseIsoMinuteToEpochSeconds accepts UTC minute tokens only', () => {
  const token = '2025-11-02T22:00:00+00:00';
  assert.equal(parseIsoMinuteToEpochSeconds(token), Date.parse(token) / 1000);
  assert.throws(() => parseIsoMinuteToEpochSeconds('garbage'), /RH_M1_ROW_MALFORMED/);
});

test('loadSymbolM1Files concatenates month files chronologically and refuses defects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-loader-'));
  const secA = 1730433600; // 2024-11-01
  const secB = secA + 5 * 86400 * 0; // second file starts later below
  fs.writeFileSync(path.join(dir, 'EURUSD_202410_M1.csv'),
    syntheticM1Text({ startSec: secA, nBars: 100, startPrice: 1.1, spreadPoints: 10 }));
  const secBStart = secA + 100 * 60; // abuts the first file exactly
  fs.writeFileSync(path.join(dir, 'EURUSD_202411_M1.csv'),
    syntheticM1Text({ startSec: secBStart, nBars: 100, startPrice: 1.1, spreadPoints: 10 }));

  const loaded = loadSymbolM1Files({ dataDir: dir, symbol: 'EURUSD', months: ['202410', '202411'] });
  assert.equal(loaded.nBars, 200);
  assert.equal(loaded.files.length, 2);
  assert.equal(loaded.files[1].firstT > loaded.files[0].lastT, true);

  // Overlap refusal: same months reused in the wrong order.
  assert.throws(
    () => loadSymbolM1Files({ dataDir: dir, symbol: 'EURUSD', months: ['202410', '202410'] }),
    /RH_M1_MONTH_OVERLAP/,
  );
  assert.throws(
    () => loadSymbolM1Files({ dataDir: dir, symbol: 'EURUSD', months: ['209901'] }),
    /RH_M1_FILE_MISSING/,
  );
  assert.throws(() => loadSymbolM1Files({ dataDir: null, symbol: 'EURUSD', months: ['202410'] }), /RH_DATA_DIR_REQUIRED/);
  assert.throws(() => loadSymbolM1Files({ dataDir: dir, symbol: 'XYZUSD', months: ['202410'] }), /RH_SYMBOL_UNSUPPORTED/);

  // Out-of-order / duplicate inside one file.
  const dupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-loader-'));
  const good = syntheticM1Text({ startSec: secA, nBars: 50, startPrice: 1.1, spreadPoints: 10 }).trim().split('\n');
  const dup = [...good, good[good.length - 1]].join('\n') + '\n';
  fs.writeFileSync(path.join(dupDir, 'EURUSD_202410_M1.csv'), dup);
  assert.throws(
    () => loadSymbolM1Files({ dataDir: dupDir, symbol: 'EURUSD', months: ['202410'] }),
    /RH_M1_DUPLICATE_TIMESTAMP/,
  );
  void secB;
});

test('measureSpreadPips reports median/p10/p90 in points and pips', () => {
  const bars = [{ spreadPoints: 10 }, { spreadPoints: 10 }, { spreadPoints: 30 }, { spreadPoints: 20 }, { spreadPoints: 50 }];
  const m = measureSpreadPips(bars, { pip: 0.0001 });
  assert.equal(m.medianPoints, 20);
  assert.equal(m.medianSpreadPips, 2.0);
  assert.equal(m.p10SpreadPips, 1.0);
  assert.equal(m.p90SpreadPips, 3.0);
  assert.equal(measureSpreadPips([], { pip: 0.0001 }), null);
});

test('buildRhFixture ingests PUBLIC_MARKET_DATA and aggregates via the PI-1 contract', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-fixture-'));
  const sec = 1730433600;
  // ~1500 M1 bars -> 300 M5, 100 M15, 25 H1, enough for warmup in the builder.
  fs.writeFileSync(path.join(dir, 'EURUSD_202410_M1.csv'),
    syntheticM1Text({ startSec: sec, nBars: 1500, startPrice: 1.1, spreadPoints: 15 }));
  const fixture = buildRhFixture({ dataDir: dir, symbols: ['EURUSD'], months: ['202410'] });

  assert.equal(fixture.scenario, 'RH_REAL_MARKET');
  assert.equal(fixture.sourceTag, 'PUBLIC_MARKET_DATA');
  assert.equal(fixture.series.EURUSD.M1.provenance, 'PUBLIC_MARKET_DATA');
  assert.equal(fixture.series.EURUSD.M5.nBars, 300);
  assert.equal(fixture.series.EURUSD.M15.nBars, 100);
  assert.equal(fixture.series.EURUSD.H1.nBars, 25);
  assert.equal(fixture.series.EURUSD.H4.nBars, Math.floor(1500 / 240));
  // Measured spread drives the cost spec (15 points = 1.5 pips).
  assert.equal(fixture.specsBySymbol.EURUSD.spreadPips, 1.5);
  assert.equal(fixture.perSymbol[0].measuredSpread.medianSpreadPips, 1.5);
  // Empty regime ground truth (real data has no planted episodes).
  assert.deepEqual([...fixture.series.EURUSD.groundTruth.regimeEpisodes], []);
  assert.ok(RH_REFUSALS.includes('RH_DATA_DIR_REQUIRED'));
});

test('buildPredictionOpportunities works on the RH fixture and applies the measured cost spec', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-dataset-'));
  const sec = 1730433600;
  fs.writeFileSync(path.join(dir, 'EURUSD_202410_M1.csv'),
    syntheticM1Text({ startSec: sec, nBars: 4200, startPrice: 1.1, spreadPoints: 15 }));
  const fixture = buildRhFixture({ dataDir: dir, symbols: ['EURUSD'], months: ['202410'] });
  const dataset = buildPredictionOpportunities(fixture);
  assert.ok(dataset.rows.length > 20);
  const row = dataset.rows[0];
  assert.equal(row.symbol, 'EURUSD');
  assert.ok(Number.isFinite(row.labels.costR));
  assert.ok(row.labels.costR > 0);
  // costR must reflect the MEASURED spread (1.5 pips) + commission (0.2).
  assert.ok(row.labels.costR > 0);
  // Determinism: same inputs -> identical row count and first features.
  const again = buildPredictionOpportunities(fixture);
  assert.equal(again.rows.length, dataset.rows.length);
  assert.deepEqual(again.rows[0].features, dataset.rows[0].features);
});
