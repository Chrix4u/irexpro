'use strict';
/**
 * V2 RH data loader (directive 2026-11-28, RH-3/RH-4).
 *
 * Loads the canonical M1 CSVs produced by the in-repo importer
 * (services/ai-engine/app/domain/training/import_histdata_ticks.py) from
 * legitimately free public market-data archives (HistData.com Generic
 * ASCII ticks; provenance PUBLIC_MARKET_DATA) and shapes them into the
 * PI-phase fixture structure so the ENTIRE PI evaluation stack
 * (v2-prediction-dataset, v2-pi-models, statistical evaluation) is
 * reused on real data without duplication.
 *
 * Strict controls:
 *  - chronological ordering enforced (duplicate / out-of-order refusal),
 *  - month files must abut without overlap (RH_M1_MONTH_OVERLAP refusal),
 *  - minute-aligned timestamps only,
 *  - M1 -> M5/M15/H1/H4 aggregation exclusively through the PI-1
 *    historical-data contract (full-window buckets only, trailing partial
 *    bucket dropped, gap accounting, closedBarAt no-future-peek),
 *  - real measured spreads (median tick spread) reported per symbol.
 *
 * The data directory is OFFLINE (workspace) — never part of the
 * repository. Research-only; never order authority.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  SYMBOL_SPECS,
  ingestBarSeries,
  aggregateTimeframe,
} = require('./v2-historical-data-contract.cjs');

const RH_SOURCE_TAG = 'PUBLIC_MARKET_DATA';
const RH_SCENARIO = 'RH_REAL_MARKET';
const M1_COLUMNS = [
  'timestamp', 'open', 'high', 'low', 'close', 'volume',
  'tick_volume', 'spread_points', 'price_digits', 'quote_volume',
];

const RH_REFUSALS = Object.freeze([
  'RH_DATA_DIR_REQUIRED',
  'RH_M1_FILE_MISSING',
  'RH_M1_DUPLICATE_TIMESTAMP',
  'RH_M1_OUT_OF_ORDER',
  'RH_M1_MONTH_OVERLAP',
  'RH_M1_TIMESTAMP_MISALIGNED',
  'RH_M1_ROW_MALFORMED',
  'RH_SYMBOL_UNSUPPORTED',
]);

function parseIsoMinuteToEpochSeconds(token) {
  const ms = Date.parse(token);
  if (!Number.isFinite(ms)) {
    throw new Error(`RH_M1_ROW_MALFORMED:timestamp ${String(token)}`);
  }
  const sec = Math.round(ms / 1000);
  if (sec * 1000 !== ms) {
    throw new Error(`RH_M1_TIMESTAMP_MISALIGNED:${String(token)}`);
  }
  if (sec % 60 !== 0) {
    throw new Error(`RH_M1_TIMESTAMP_MISALIGNED:${String(token)}`);
  }
  return sec;
}

/** Parse one canonical importer M1 CSV text into bar objects. */
function parseM1Csv(text, { file = 'inline' } = {}) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) {
    throw new Error(`RH_M1_ROW_MALFORMED:${file}`);
  }
  const header = lines[0].split(',');
  for (let c = 0; c < M1_COLUMNS.length; c += 1) {
    if (header[c] !== M1_COLUMNS[c]) {
      throw new Error(`RH_M1_ROW_MALFORMED:header ${file}`);
    }
  }
  const bars = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parts = lines[i].split(',');
    if (parts.length < 8) {
      throw new Error(`RH_M1_ROW_MALFORMED:row ${i} ${file}`);
    }
    bars.push(Object.freeze({
      t: parseIsoMinuteToEpochSeconds(parts[0]),
      open: Number(parts[1]),
      high: Number(parts[2]),
      low: Number(parts[3]),
      close: Number(parts[4]),
      volume: Number(parts[6]),
      spreadPoints: Number(parts[7]),
    }));
  }
  return bars;
}

function readM1CsvFile(filePath) {
  return parseM1Csv(fs.readFileSync(filePath, 'utf8'), { file: path.basename(filePath) });
}

/**
 * Load and concatenate the month files for one symbol, enforcing strict
 * chronological integrity and non-overlapping month windows.
 */
function loadSymbolM1Files({ dataDir, symbol, months }) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('RH_DATA_DIR_REQUIRED');
  }
  if (!Object.prototype.hasOwnProperty.call(SYMBOL_SPECS, symbol)) {
    throw new Error(`RH_SYMBOL_UNSUPPORTED:${symbol}`);
  }
  const bars = [];
  const files = [];
  let lastT = -Infinity;
  for (const ym of months) {
    const p = path.join(dataDir, `${symbol}_${ym}_M1.csv`);
    if (!fs.existsSync(p)) {
      throw new Error(`RH_M1_FILE_MISSING:${path.basename(p)}`);
    }
    const monthBars = readM1CsvFile(p);
    if (monthBars.length === 0) {
      throw new Error(`RH_M1_FILE_MISSING:${path.basename(p)}`);
    }
    if (monthBars[0].t <= lastT) {
      throw new Error(`RH_M1_MONTH_OVERLAP:${ym}`);
    }
    let prevT = -Infinity;
    for (const b of monthBars) {
      if (b.t === prevT) {
        throw new Error(`RH_M1_DUPLICATE_TIMESTAMP:${b.t}`);
      }
      if (b.t < prevT) {
        throw new Error(`RH_M1_OUT_OF_ORDER:${b.t}`);
      }
      prevT = b.t;
    }
    lastT = monthBars[monthBars.length - 1].t;
    bars.push(...monthBars);
    files.push(Object.freeze({
      month: ym, file: path.basename(p), rows: monthBars.length,
      firstT: monthBars[0].t, lastT,
    }));
  }
  return Object.freeze({ symbol, bars, files, nBars: bars.length });
}

/** Median (and p10/p90) of spread points across M1 bars, in pips. */
function measureSpreadPips(bars, { pip }) {
  const points = bars.map((b) => b.spreadPoints).filter((v) => Number.isFinite(v) && v >= 0);
  if (points.length === 0) return null;
  const sorted = [...points].sort((a, b) => a - b);
  const quant = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  // 10 price points per pip for both 5-digit majors and 3-digit JPY pairs.
  const pointsPerPip = 10;
  return Object.freeze({
    n: sorted.length,
    medianPoints: quant(0.5),
    p10Points: quant(0.1),
    p90Points: quant(0.9),
    medianSpreadPips: quant(0.5) / pointsPerPip,
    p10SpreadPips: quant(0.1) / pointsPerPip,
    p90SpreadPips: quant(0.9) / pointsPerPip,
  });
}

/**
 * Build the real-data fixture structure consumed by
 * buildPredictionOpportunities (PI stack) — series per symbol with the
 * PI-1-contract M1 series and its M5/M15/H1/H4 aggregates.
 */
function buildRhFixture({ dataDir, symbols, months, commissionPips = 0.2 }) {
  if (!Array.isArray(symbols) || symbols.length === 0) {
    throw new Error('RH_SYMBOL_UNSUPPORTED:empty');
  }
  const series = {};
  const specsBySymbol = {};
  const perSymbol = [];
  for (const symbol of symbols) {
    const loaded = loadSymbolM1Files({ dataDir, symbol, months });
    const base = SYMBOL_SPECS[symbol];
    const spread = measureSpreadPips(loaded.bars, { pip: base.pip });
    const m1 = ingestBarSeries({
      symbol, timeframe: 'M1', bars: loaded.bars, sourceTag: RH_SOURCE_TAG,
    });
    const m5 = aggregateTimeframe(m1, 'M5');
    const m15 = aggregateTimeframe(m1, 'M15');
    const h1 = aggregateTimeframe(m1, 'H1');
    const h4 = aggregateTimeframe(m1, 'H4');
    series[symbol] = Object.freeze({
      M1: m1, M5: m5, M15: m15, H1: h1, H4: h4,
      groundTruth: Object.freeze({ regimeEpisodes: Object.freeze([]) }),
    });
    specsBySymbol[symbol] = Object.freeze({
      pip: base.pip,
      spreadPips: spread !== null ? spread.medianSpreadPips : base.spreadPips,
      commissionPips,
    });
    perSymbol.push(Object.freeze({
      symbol,
      m1Bars: loaded.nBars,
      firstT: m1.firstT,
      lastT: m1.lastT,
      monthFiles: Object.freeze(loaded.files.map((f) => Object.freeze({ ...f }))),
      aggregates: Object.freeze({
        M5: m5.nBars, M15: m15.nBars, H1: h1.nBars, H4: h4.nBars,
      }),
      gapBuckets: Object.freeze({
        M5: m5.gapBuckets, M15: m15.gapBuckets, H1: h1.gapBuckets, H4: h4.gapBuckets,
      }),
      measuredSpread: spread,
    }));
  }
  return Object.freeze({
    scenario: RH_SCENARIO,
    sourceTag: RH_SOURCE_TAG,
    symbols: Object.freeze([...symbols]),
    series,
    specsBySymbol: Object.freeze(specsBySymbol),
    perSymbol: Object.freeze(perSymbol),
  });
}

module.exports = {
  RH_SOURCE_TAG,
  RH_SCENARIO,
  RH_REFUSALS,
  M1_COLUMNS,
  parseIsoMinuteToEpochSeconds,
  parseM1Csv,
  readM1CsvFile,
  loadSymbolM1Files,
  measureSpreadPips,
  buildRhFixture,
};
