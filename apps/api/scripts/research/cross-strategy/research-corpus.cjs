#!/usr/bin/env node
'use strict';
/**
 * Shared genuine-M1 corpus loader for the cross-strategy research scripts.
 *
 * The corpus is HistData-sourced M1 candles with the observed spread per bar
 * (one file per pair-month). Only public market data is read; no ledger,
 * credential or customer record is touched.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_DATA_DIR = '/home/z/my-project/data/m1';

function incrementMonth(ym) {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(4, 6));
  if (month === 12) return `${year + 1}01`;
  return `${year}${String(month + 1).padStart(2, '0')}`;
}

function decrementMonth(ym) {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(4, 6));
  if (month === 1) return `${year - 1}12`;
  return `${year}${String(month - 1).padStart(2, '0')}`;
}

function monthRange(start, end) {
  const normalize = (ym) => String(ym).replace('-', '');
  const out = [];
  let current = normalize(start);
  const last = normalize(end);
  let guard = 0;
  while (guard < 240) {
    out.push(current);
    if (current === last) break;
    current = incrementMonth(current);
    guard += 1;
  }
  return out;
}

function monthBounds(ym) {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(4, 6));
  return {
    from: new Date(Date.UTC(year, month - 1, 1)).toISOString(),
    to: new Date(Date.UTC(year, month, 1)).toISOString(),
  };
}

function loadMonth(dataDir, instrument, ym) {
  const file = path.join(dataDir, `${instrument}_${ym}_M1.csv`);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const header = lines[0].split(',');
  const col = (name) => header.indexOf(name);
  const ts = col('timestamp');
  const op = col('open');
  const hi = col('high');
  const lo = col('low');
  const cl = col('close');
  const sp = col('spread_points');
  const dg = col('price_digits');
  const rows = [];
  const spreads = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parts = lines[i].split(',');
    if (parts.length < 8) continue;
    const digits = Number(parts[dg]);
    const points = Number(parts[sp]);
    if (!Number.isFinite(digits) || !Number.isFinite(points)) continue;
    rows.push({
      timestamp: parts[ts],
      open: parts[op],
      high: parts[hi],
      low: parts[lo],
      close: parts[cl],
    });
    spreads.push(points * 10 ** -digits);
  }
  if (rows.length === 0) return null;
  spreads.sort((a, b) => a - b);
  return {
    rows,
    medianSpread: spreads[Math.floor(spreads.length / 2)],
    bars: rows.length,
  };
}

/**
 * Load one instrument's chronological series over the requested months plus an
 * optional warmup month (context only, never a decision point).
 */
function loadInstrumentSeries(options) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const months = options.months;
  const warmup = options.warmupMonth ? [options.warmupMonth] : [];
  const all = [];
  let weightedSpread = 0;
  let spreadBars = 0;
  const coverage = [];
  for (const ym of [...warmup, ...months]) {
    const month = loadMonth(dataDir, options.instrument, ym);
    if (!month) {
      coverage.push({
        instrument: options.instrument,
        month: ym,
        role: warmup.includes(ym) ? 'WARMUP_CONTEXT_ONLY' : 'STUDY_WINDOW',
        bars: 0,
        status: 'MISSING',
      });
      continue;
    }
    coverage.push({
      instrument: options.instrument,
      month: ym,
      role: warmup.includes(ym) ? 'WARMUP_CONTEXT_ONLY' : 'STUDY_WINDOW',
      bars: month.bars,
      medianSpreadPrice: Number(month.medianSpread.toExponential(4)),
      status: 'LOADED',
    });
    all.push(...month.rows);
    if (!warmup.includes(ym)) {
      weightedSpread += month.medianSpread * month.bars;
      spreadBars += month.bars;
    }
  }
  if (all.length < 1000) return { series: null, coverage };
  return {
    series: {
      instrument: options.instrument,
      m1: all,
      spreadPrice: spreadBars > 0 ? weightedSpread / spreadBars : 0.00007,
    },
    coverage,
  };
}

module.exports = {
  DEFAULT_DATA_DIR,
  incrementMonth,
  decrementMonth,
  monthRange,
  monthBounds,
  loadMonth,
  loadInstrumentSeries,
};
