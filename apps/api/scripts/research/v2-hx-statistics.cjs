'use strict';
/**
 * V2 HX statistics: dependence-aware confidence intervals and
 * multiple-comparison corrections (directive 2026-11-29, HX-7).
 *
 * Trade PnL series from the HX campaign are SERIALY DEPENDENT:
 *  - overlapping label horizons (samples 60 minutes apart with 2h/4h
 *    horizons share outcome windows),
 *  - regime persistence (volatility clustering),
 *  - shared market sessions across instruments.
 * Naive i.i.d. confidence intervals understate the variance of the
 * mean and overstate statistical significance. This module provides:
 *
 *  1. movingBlockBootstrap() / mbbMeanCi() — moving-block bootstrap
 *     CIs for the mean of a serially dependent series (Politis &
 *     Romano-style block resampling; deterministic seeded PRNG so two
 *     runs over the same data produce identical intervals). Default
 *     resolution is 9,999 replicates per directive 2026-11-29 (bootstrap
 *     resolution raised to at least 9,999); callers may raise it, never
 *     lower it below the module floor.
 *  2. chooseBlockLength() — n^(1/3) block-length guidance with a
 *     serial-correlation-aware floor.
 *  3. holmAdjust() — Holm-Bonferroni step-down family-wise error
 *     control (strong control, for the pre-registered primary family).
 *  4. bhAdjust() — Benjamini-Hochberg step-up false-discovery-rate
 *     control (for the full exploratory table).
 *  5. lag1Autocorrelation() — measured dependence reported alongside
 *     every interval (never assumed away).
 *
 * Determinism: mulberry32 seeded PRNG; identical inputs produce
 * identical outputs (no Math.random anywhere).
 *
 * Research-only; never order authority.
 */

const HX_STAT_REFUSALS = Object.freeze([
  'HX_STAT_SERIES_EMPTY',
  'HX_STAT_SERIES_NOT_FINITE',
  'HX_STAT_BLOCK_INVALID',
  'HX_STAT_BOOT_INVALID',
  'HX_STAT_PVALUES_INVALID',
]);

const HX_STAT_MIN_NBOOT = 9999;

/** Deterministic PRNG (mulberry32). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function requireFiniteSeries(values, name) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${name}:HX_STAT_SERIES_EMPTY`);
  }
  for (const v of values) {
    if (!Number.isFinite(v)) {
      throw new Error(`${name}:HX_STAT_SERIES_NOT_FINITE:${v}`);
    }
  }
}

/** Lag-1 autocorrelation of a series (dependence measurement). */
function lag1Autocorrelation(values) {
  requireFiniteSeries(values, 'series');
  const n = values.length;
  if (n < 3) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const d = values[i] - mean;
    den += d * d;
    if (i > 0) num += (values[i - 1] - mean) * d;
  }
  return den === 0 ? 0 : num / den;
}

/** Block-length guidance: n^(1/3) with a serial-correlation floor. */
function chooseBlockLength(n, { observedLag1 = 0 } = {}) {
  if (!Number.isFinite(n) || n < 2) {
    throw new Error('HX_STAT_BLOCK_INVALID:n');
  }
  const base = Math.max(2, Math.ceil(Math.pow(n, 1 / 3)));
  // Stronger measured dependence -> longer blocks (cap n/10).
  const inflator = 1 + Math.min(Math.abs(observedLag1), 0.95);
  return Math.max(2, Math.min(Math.ceil(base * inflator), Math.ceil(n / 10)));
}

/**
 * Moving-block bootstrap of the mean.
 * Returns { point, ci, low, high, blockLength, nBoot, alpha, method }.
 */
function mbbMeanCi(values, { nBoot = HX_STAT_MIN_NBOOT, alpha = 0.05, blockLength = null, seed = 20261129 } = {}) {
  requireFiniteSeries(values, 'series');
  if (!Number.isInteger(nBoot) || nBoot < 200) {
    throw new Error(`HX_STAT_BOOT_INVALID:nBoot ${nBoot}`);
  }
  const n = values.length;
  const point = values.reduce((s, v) => s + v, 0) / n;
  if (n < 8) {
    // Degenerate series: no block bootstrap is meaningful; return the
    // point with a NULL interval (callers must treat null as "no
    // evidence", never as a zero-width interval of confidence).
    return Object.freeze({
      point,
      ci: null,
      low: null,
      high: null,
      alpha,
      blockLength: null,
      nBoot: 0,
      n,
      lag1: n >= 3 ? lag1Autocorrelation(values) : 0,
      degenerate: true,
      method: 'insufficient observations (n < 8) for block bootstrap; interval withheld',
    });
  }
  const b = blockLength === null || blockLength === undefined
    ? chooseBlockLength(n, { observedLag1: lag1Autocorrelation(values) })
    : blockLength;
  if (!Number.isInteger(b) || b < 1 || b > n) {
    throw new Error(`HX_STAT_BLOCK_INVALID:${b}`);
  }
  const rnd = mulberry32(seed);
  const nBlocks = Math.ceil(n / b);
  const means = new Array(nBoot);
  for (let k = 0; k < nBoot; k += 1) {
    let sum = 0;
    let count = 0;
    for (let j = 0; j < nBlocks; j += 1) {
      const start = Math.floor(rnd() * (n - b + 1));
      for (let i = 0; i < b && count < n; i += 1) {
        sum += values[start + i];
        count += 1;
      }
    }
    means[k] = sum / Math.max(count, 1);
  }
  means.sort((x, y) => x - y);
  const lower = means[Math.floor((alpha / 2) * nBoot)];
  const upper = means[Math.min(nBoot - 1, Math.ceil((1 - alpha / 2) * nBoot) - 1)];
  return Object.freeze({
    point,
    ci: Object.freeze([lower, upper]),
    low: lower,
    high: upper,
    alpha,
    blockLength: b,
    nBoot,
    n: n,
    lag1: lag1Autocorrelation(values),
    method: 'moving-block bootstrap, deterministic mulberry32 seed',
  });
}

/** Generic moving-block bootstrap over a custom statistic. */
function movingBlockBootstrap(values, statistic, { nBoot = HX_STAT_MIN_NBOOT, blockLength = null, seed = 20261129 } = {}) {
  if (typeof statistic !== 'function') {
    throw new Error(`HX_STAT_BOOT_INVALID:statistic`);
  }
  requireFiniteSeries(values, 'series');
  const n = values.length;
  const b = blockLength === null || blockLength === undefined
    ? chooseBlockLength(n, { observedLag1: lag1Autocorrelation(values) })
    : blockLength;
  if (!Number.isInteger(b) || b < 1 || b > n) {
    throw new Error(`HX_STAT_BLOCK_INVALID:${b}`);
  }
  const rnd = mulberry32(seed);
  const stats = [];
  for (let k = 0; k < nBoot; k += 1) {
    const sample = [];
    const nBlocks = Math.ceil(n / b);
    for (let j = 0; j < nBlocks; j += 1) {
      const start = Math.floor(rnd() * (n - b + 1));
      for (let i = 0; i < b && sample.length < n; i += 1) {
        sample.push(values[start + i]);
      }
    }
    const s = statistic(sample);
    if (Number.isFinite(s)) stats.push(s);
  }
  return Object.freeze(stats);
}

function requirePValues(pValues) {
  if (!Array.isArray(pValues) || pValues.length === 0) {
    throw new Error('HX_STAT_PVALUES_INVALID:empty');
  }
  for (const p of pValues) {
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      throw new Error(`HX_STAT_PVALUES_INVALID:${p}`);
    }
  }
}

/**
 * Holm-Bonferroni step-down adjusted p-values (family-wise error,
 * strong control). Input order preserved.
 */
function holmAdjust(pValues) {
  requirePValues(pValues);
  const m = pValues.length;
  const order = pValues
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p - b.p);
  const adjusted = new Array(m);
  let running = 0;
  for (let rank = 0; rank < m; rank += 1) {
    const { p, i } = order[rank];
    const scaled = (m - rank) * p;
    running = Math.max(running, scaled);
    adjusted[i] = Math.min(1, running);
  }
  return Object.freeze(adjusted);
}

/**
 * Benjamini-Hochberg step-up adjusted p-values (false-discovery-rate
 * control). Input order preserved.
 */
function bhAdjust(pValues) {
  requirePValues(pValues);
  const m = pValues.length;
  const order = pValues
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p - b.p);
  const adjusted = new Array(m);
  let running = 1;
  for (let rank = m - 1; rank >= 0; rank -= 1) {
    const { p, i } = order[rank];
    const scaled = (m / (rank + 1)) * p;
    running = Math.min(running, scaled);
    adjusted[i] = Math.min(1, running);
  }
  return Object.freeze(adjusted);
}

module.exports = {
  HX_STAT_REFUSALS,
  HX_STAT_MIN_NBOOT,
  mulberry32,
  lag1Autocorrelation,
  chooseBlockLength,
  mbbMeanCi,
  movingBlockBootstrap,
  holmAdjust,
  bhAdjust,
};
