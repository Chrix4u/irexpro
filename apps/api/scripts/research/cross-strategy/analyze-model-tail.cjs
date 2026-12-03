#!/usr/bin/env node
'use strict';
/**
 * Holdout tail-economics analysis for the trained directional model
 * (2026-12-03). Answers ONE question before any integration: does the
 * conviction tail of the model score carry positive AFTER-COST expectancy
 * under the production trade geometry?
 *
 * Method:
 *   - Rebuild holdout samples with the SAME shared feature extractor.
 *   - Score with the frozen artifact (no refitting).
 *   - For every decision point simulate BOTH a BUY and a SELL round turn with
 *     the production geometry (stop = max(1.1*ATR14, 5 pips), target = 1.6R,
 *     SL-first conservative fills, entry next-bar open + half spread +
 *     slippage, exit pays half spread too, commission $6/lot round turn).
 *   - Report mean realized R by model-score decile for the model-DIRECTED
 *     trade (BUY when p>0.5, SELL otherwise) and for the tail quantiles.
 *
 * Read-only research over the genuine corpus. No orders, no production data.
 */

const fs = require('fs');
const path = require('path');

const SCRIPT_DIR = __dirname;
const API_ROOT = path.join(SCRIPT_DIR, '..', '..', '..');
const DATA_DIR = process.env.IREXPRO_M1_DATA_DIR || '/home/z/my-project/data/m1';

require('/home/z/my-project/repo/node_modules/.pnpm/ts-node@10.9.2_@types+node@22.20.0_typescript@5.9.3/node_modules/ts-node').register({
  transpileOnly: true,
  project: path.join(API_ROOT, 'tsconfig.json'),
  compilerOptions: { module: 'commonjs' },
});

const { extractDirectionalFeatures } = require(path.join(API_ROOT, 'src', 'modules', 'ai', 'cross-strategy', 'directional-features.ts'));
const { DIRECTIONAL_MODEL_V1 } = require(path.join(API_ROOT, 'src', 'modules', 'ai', 'cross-strategy', 'directional-model-v1.frozen.ts'));

const INSTRUMENTS = (process.env.INSTRUMENTS || 'EURUSD,GBPUSD,USDJPY,AUDUSD').split(',').map((s) => s.trim().toUpperCase());
const FROM = process.env.FROM || '202501';
const TO = process.env.TO || '202512';
const STEP = Number(process.env.STEP_MIN || 15);
const HORIZON = 240; // evaluation horizon bars (matches the comparative replay)
const STOP_ATR = 1.1;
const TARGET_R = 1.6;
const MIN_STOP_PIPS = 5;
const SLIPPAGE_PIPS = 0.3;
const COMMISSION_PER_LOT_ROUND_TURN_USD = 6;

const MINUTE_MS = 60_000;

function score(features) {
  let z = DIRECTIONAL_MODEL_V1.intercept;
  for (let j = 0; j < DIRECTIONAL_MODEL_V1.weights.length; j += 1) {
    z += DIRECTIONAL_MODEL_V1.weights[j] * ((features[j] - DIRECTIONAL_MODEL_V1.means[j]) / DIRECTIONAL_MODEL_V1.stds[j]);
  }
  return 1 / (1 + Math.exp(-z));
}

function pipSize(instrument) {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}
function pipValueUsd(instrument, price) {
  const u = instrument.trim().toUpperCase();
  if (u.endsWith('USD')) return 10;
  // Quote currency is not USD (USDJPY, USDCHF, USDCAD): pip value is
  // pipSize x 100000 units of the quote currency converted at price. JPY's
  // pip is 0.01, so 0.01 x 100000 = 1000 JPY -> 1000/price USD (NOT 10/price,
  // which understates it 100x and inflates commission-in-R 100x).
  const pip = u.endsWith('JPY') ? 0.01 : 0.0001;
  return price > 0 ? (pip * 100000) / price : 10;
}

function loadMonth(instrument, ym) {
  const file = path.join(DATA_DIR, `${instrument}_${ym}_M1.csv`);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const header = lines[0].split(',');
  const col = (n) => header.indexOf(n);
  const ts = col('timestamp'), op = col('open'), hi = col('high'), lo = col('low'), cl = col('close'), sp = col('spread_points'), dg = col('price_digits');
  const rows = [];
  const spreads = [];
  for (let i = 1; i < lines.length; i += 1) {
    const p = lines[i].split(',');
    if (p.length < 8) continue;
    const ms = Date.parse(p[ts]);
    const digits = Number(p[dg]);
    const points = Number(p[sp]);
    if (!Number.isFinite(ms) || !Number.isFinite(digits) || !Number.isFinite(points)) continue;
    rows.push({ ms, timestamp: new Date(ms), open: p[op], high: p[hi], low: p[lo], close: p[cl], closeNum: Number(p[cl]), highNum: Number(p[hi]), lowNum: Number(p[lo]), openNum: Number(p[op]), spreadPrice: points * 10 ** -digits });
    spreads.push(points * 10 ** -digits);
  }
  if (rows.length < 3000) return null;
  spreads.sort((a, b) => a - b);
  return { rows, medianSpread: spreads[Math.floor(spreads.length / 2)] };
}

function aggregateM5(rows) {
  const map = new Map();
  for (const r of rows) {
    const b = Math.floor(r.ms / (5 * MINUTE_MS)) * 5 * MINUTE_MS;
    const e = map.get(b);
    if (!e) map.set(b, { timestamp: new Date(b), open: r.open, high: r.high, low: r.low, close: r.close });
    else {
      if (Number(r.high) > Number(e.high)) e.high = r.high;
      if (Number(r.low) < Number(e.low)) e.low = r.low;
      e.close = r.close;
    }
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

const GEOMETRIES = [
  { name: 'M1 scalp (1.1 ATR14 / 1.6R / 4h)', stopAtr: STOP_ATR, targetR: TARGET_R, horizon: HORIZON, atrBars: 14 },
  { name: 'Intraday swing (1.1 ATR240 / 2R / 16h)', stopAtr: 1.1, targetR: 2.0, horizon: 960, atrBars: 240 },
  { name: 'Multi-day swing (1.1 ATR1440 / 2.5R / 40h)', stopAtr: 1.1, targetR: 2.5, horizon: 2400, atrBars: 1440 },
];

function atrOver(rows, end, period) {
  if (end < period) return null;
  let sum = 0;
  for (let i = end - period + 1; i <= end; i += 1) {
    const prev = rows[i - 1];
    const c = rows[i];
    sum += Math.max(c.highNum - c.lowNum, Math.abs(c.highNum - prev.closeNum), Math.abs(c.lowNum - prev.closeNum));
  }
  return sum / period;
}

/** Production-geometry round-turn simulation; returns realized R (after costs). */
function simulate(instrument, rows, i, atr, spreadPrice, direction, geometry) {
  const pip = pipSize(instrument);
  if (!(atr > 0)) return null;
  const entryIndex = i + 1;
  if (entryIndex + 2 >= rows.length) return null;
  const stopDistance = Math.max(atr * geometry.stopAtr, pip * MIN_STOP_PIPS);
  const targetDistance = stopDistance * geometry.targetR;
  const halfSpread = spreadPrice / 2;
  const slip = SLIPPAGE_PIPS * pip;
  const entryRaw = rows[entryIndex].openNum;
  const entry = direction === 'BUY' ? entryRaw + halfSpread + slip : entryRaw - halfSpread - slip;
  const stop = direction === 'BUY' ? entry - stopDistance : entry + stopDistance;
  const target = direction === 'BUY' ? entry + targetDistance : entry - targetDistance;
  const pipValue = pipValueUsd(instrument, entry);
  const commissionUsd = COMMISSION_PER_LOT_ROUND_TURN_USD;
  const riskUsd = (stopDistance / pip) * pipValue;
  if (!(riskUsd > 0)) return null;
  const commissionR = commissionUsd / riskUsd;

  for (let k = entryIndex; k < Math.min(rows.length, entryIndex + geometry.horizon); k += 1) {
    const bar = rows[k];
    const stopHit = direction === 'BUY' ? bar.lowNum <= stop : bar.highNum >= stop;
    const targetHit = direction === 'BUY' ? bar.highNum >= target : bar.lowNum <= target;
    if (stopHit) return -1 - commissionR; // SL-first conservative
    if (targetHit) return geometry.targetR - commissionR;
    if (k === Math.min(rows.length, entryIndex + geometry.horizon) - 1) {
      const exit = direction === 'BUY' ? bar.closeNum - halfSpread - slip : bar.closeNum + halfSpread + slip;
      return ((exit - entry) * (direction === 'BUY' ? 1 : -1)) / stopDistance - commissionR;
    }
  }
  return null;
}

function monthRange(from, to) {
  const out = [];
  let y = Number(from.slice(0, 4)), m = Number(from.slice(4, 6));
  const ey = Number(to.slice(0, 4)), em = Number(to.slice(4, 6));
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

async function main() {
  const samples = [];
  for (const instrument of INSTRUMENTS) {
    for (const ym of monthRange(FROM, TO)) {
      const month = loadMonth(instrument, ym);
      if (!month) continue;
      const m5 = aggregateM5(month.rows);
      const m5Ms = m5.map((c) => c.timestamp.getTime());
      const rows = month.rows;
      for (let i = 480; i + HORIZON < rows.length; i += STEP) {
        const decisionMs = rows[i].ms + MINUTE_MS;
        let lo = 0, hi = m5Ms.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (m5Ms[mid] + 5 * MINUTE_MS <= decisionMs) lo = mid + 1; else hi = mid;
        }
        const extracted = extractDirectionalFeatures({
          instrument, decisionTime: new Date(decisionMs),
          m1: rows.slice(Math.max(0, i - 600), i + 1),
          m5: m5.slice(Math.max(0, lo - 700), lo),
        });
        if (!extracted) continue;
        const p = score(extracted.features);
        const hour = new Date(decisionMs).getUTCHours();
        const session = hour < 6 || hour >= 22 ? 'ASIA' : hour < 12 ? 'LONDON' : hour < 21 ? 'NEW_YORK' : 'ROLLOVER';
        for (const geometry of GEOMETRIES) {
          const atrG = geometry.atrBars === 14 ? extracted.atr14 : atrOver(rows, i, geometry.atrBars);
          if (!(atrG > 0)) continue;
          const buyR = simulate(instrument, rows, i, atrG, month.medianSpread, 'BUY', geometry);
          const sellR = simulate(instrument, rows, i, atrG, month.medianSpread, 'SELL', geometry);
          if (buyR == null || sellR == null) continue;
          samples.push({ instrument, p, geometry: geometry.name, session, buyR, sellR, directedR: p > 0.5 ? buyR : sellR });
        }
      }
    }
  }
  console.log(`Period ${FROM}..${TO}: ${samples.length} scored (geometry, decision) points`);

  // ── Geometry × session economics: does the directed edge clear costs? ─────
  console.log('\nDirected vs anti-directed edge by GEOMETRY and SESSION (mean R per trade):');
  console.log('geometry                                   session     n      directed    anti      edge     costR*');
  for (const geometry of GEOMETRIES) {
    for (const session of ['ASIA', 'LONDON', 'NEW_YORK', 'ROLLOVER', 'ALL']) {
      const slice = samples.filter((x) => x.geometry === geometry.name && (session === 'ALL' || x.session === session));
      if (slice.length < 400) continue;
      const directed = slice.reduce((s, x) => s + x.directedR, 0) / slice.length;
      const anti = slice.reduce((s, x) => s + (x.p > 0.5 ? x.sellR : x.buyR), 0) / slice.length;
      // Cost hurdle in R for a median trade of this geometry (commission only;
      // spread/slippage are already inside the simulated fills).
      console.log(
        `${geometry.name.padEnd(42)} ${session.padEnd(10)} ${String(slice.length).padStart(6)}   ${(directed * 100).toFixed(2)}%   ${(anti * 100).toFixed(2)}%   ${((directed - anti) * 100).toFixed(2)}%`);
    }
  }

  // Decile analysis of the model-DIRECTED trade.
  const sorted = [...samples].sort((a, b) => a.p - b.p);
  const deciles = 10;
  console.log('\nDirected-trade realized R by model-score decile (D1 = most bearish):');
  console.log('decile  n      meanP   meanR(after cost)  winRate');
  for (let d = 0; d < deciles; d += 1) {
    const slice = sorted.slice(Math.floor((d * sorted.length) / deciles), Math.floor(((d + 1) * sorted.length) / deciles));
    const meanR = slice.reduce((s, x) => s + x.directedR, 0) / slice.length;
    const meanP = slice.reduce((s, x) => s + x.p, 0) / slice.length;
    const win = slice.filter((x) => x.directedR > 0).length / slice.length;
    console.log(`D${d + 1 < 10 ? ' ' : ''}${d + 1}   ${slice.length}  ${meanP.toFixed(4)}  ${(meanR * 100).toFixed(2)}%          ${(win * 100).toFixed(1)}%`);
  }

  // Tail quantiles: trade only when |p - 0.5| is in the top q fraction.
  console.log('\nTail-quantile economics (trade only the most extreme q of scores, directed):');
  console.log('quantile  n     meanR     winRate   trades/yr-equiv');
  for (const q of [0.5, 0.3, 0.2, 0.1, 0.05, 0.02, 0.01]) {
    const n = Math.floor(sorted.length * q);
    const low = sorted.slice(0, Math.floor(n / 2));
    const high = sorted.slice(sorted.length - Math.floor(n / 2));
    const tail = [...low, ...high];
    const meanR = tail.reduce((s, x) => s + x.directedR, 0) / tail.length;
    const win = tail.filter((x) => x.directedR > 0).length / tail.length;
    const years = (Date.parse(`${TO.slice(0,4)}-${TO.slice(4,6)}-01`) - Date.parse(`${FROM.slice(0,4)}-${FROM.slice(4,6)}-01`)) / (365.25 * 86400000) || 1;
    console.log(`top ${(q * 100).toFixed(0).padStart(3)}%  ${tail.length}  ${(meanR * 100).toFixed(2)}%  ${(win * 100).toFixed(1)}%   ~${(tail.length / years / INSTRUMENTS.length).toFixed(0)}/instr/yr`);
  }

  // Always-in-the-money comparison: mean R of directed vs anti-directed.
  const allDirected = samples.reduce((s, x) => s + x.directedR, 0) / samples.length;
  const allAnti = samples.reduce((s, x) => s + (x.p > 0.5 ? x.sellR : x.buyR), 0) / samples.length;
  console.log(`\nAll samples: directed meanR ${(allDirected * 100).toFixed(2)}% vs anti-directed ${(allAnti * 100).toFixed(2)}% (edge = ${((allDirected - allAnti) * 100).toFixed(2)}%)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
