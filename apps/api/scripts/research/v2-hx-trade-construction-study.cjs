'use strict';
/**
 * V2 HX cost-aware trade-construction study (operator directive 2026-11-29
 * items 4-5: can entry timing, exit intelligence and cost-aware trade
 * construction convert the mild direction signal into positive after-cost
 * expectancy, under realistic Pepperstone costs?).
 *
 * Pre-specified construction arms (structural, parameters selected on DEV
 * OOF ONLY, sealed evaluation on the TEST partition, fresh segment
 * untouched):
 *
 *   A0 baseline      — campaign construction: |p-0.5| >= dev-frozen thr,
 *                       market entry at the decision close, exit at the
 *                       horizon-end close. Reference only.
 *   A1 quantileAdmission — fixes the threshold-transfer defect (threshold
 *                       diagnostic): trade iff |p-0.5| >= the empirical
 *                       q-quantile of the trailing K=200 scores (rolling
 *                       rank — adapts to score-scale drift); q selected
 *                       on dev OOF among {5,10,20}% with a minimum-n>=50
 *                       constraint; exit at horizon end.
 *   A2 spreadGate    — A1 admission + trade only when the current M1
 *                       spread is <= the DEV median spread (cost-aware
 *                       admission).
 *   A3 asymmetricExits — A1 trades, M1-path-simulated stop/target
 *                       (stop 1.0 sigma, target 1.5 sigma, dev-scaled,
 *                       pessimistic same-bar rule, time-stop at horizon
 *                       end).
 *   A4 limitEntry    — A1 signals; limit order at entry - 0.25 sigma
 *                       (long) filled only if touched within half the
 *                       horizon, else no trade; exit at horizon end.
 *   A5 combined      — A2 admission + A3 exits.
 *
 * Cost model (primary): Pepperstone Razor realistic — published average
 * spread crossed ONCE per round trip + commission $7.00 round trip per
 * lot converted to pips at the live pip value + 0.2 pips slippage;
 * financing sensitivity arm (+2.5% p.a. on holds crossing the 22:00 UTC
 * overnight line). Secondary variant: measured tick spread (once) +
 * same commission/slippage. Selection never touches TEST.
 *
 * Deterministic. Research-only; never order authority; no LIVE promotion.
 */

const fs = require('node:fs');
const path = require('node:path');

const { buildRhFixture } = require('./v2-rh-data-loader.cjs');
const {
  buildHxDataset,
  defaultHxPartitionBoundaries,
  partitionByAvailability,
  synchronizedFoldBoundaries,
  lastClosedBarIndex,
  HX_HORIZON_MINUTES,
} = require('./v2-hx-dataset.cjs');
const {
  walkForwardOof,
  predictRows,
  tradeStats,
} = require('./v2-hx-campaign.cjs');
const { readM1CsvFile } = require('./v2-rh-data-loader.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const SYMBOLS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'];
const PIP = {
  EURUSD: 0.0001, GBPUSD: 0.0001, USDJPY: 0.01,
  AUDUSD: 0.0001, USDCAD: 0.0001, USDCHF: 0.0001,
};
// Pepperstone Razor published average spreads (pips), fetched 2026-11-29
// from pepperstone.com/en/markets/forex/pairs-and-spreads.
const RAZOR_AVG_SPREAD_PIPS = {
  EURUSD: 0.1, GBPUSD: 0.3, USDJPY: 0.3,
  AUDUSD: 0.1, USDCAD: 0.2, USDCHF: 0.2,
};
const COMMISSION_USD_RT = 7.0; // $3.50/lot/side (Razor), $7 round trip
const SLIPPAGE_PIPS = 0.2;     // disclosed assumption, 0-slip sensitivity below
const THRESHOLD_GRID = [0.0, 0.05, 0.10, 0.15];
const Q_GRID = [0.05, 0.10, 0.20];
const ROLLING_K = 200;
const MIN_N = 50;

const STUDY_REFUSALS = Object.freeze([
  'STUDY_DATA_DIR_REQUIRED',
  'STUDY_PIP_VALUE_INVALID',
  'STUDY_EMPTY_ADMISSION',
]);

function argValue(name, fallback) {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  return fallback;
}

function stdevValues(values) {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const acc = values.reduce((s, v) => s + (v - mean) * (v - mean), 0);
  return Math.sqrt(acc / (n - 1));
}

const absP = (p) => Math.abs(p - 0.5);

/** Pepperstone Razor round-trip cost in pips for one symbol at price Q. */
function razorRoundTripPips(symbol, quotePrice) {
  // Pip value in USD per standard lot:
  //  quote-USD pairs (EURUSD/GBPUSD/AUDUSD): pipSize x 100,000 (USD);
  //  base-USD pairs (USDJPY/USDCAD/USDCHF): pipSize x 100,000 / price
  //  (e.g. USDJPY at 157: 0.01 x 100k / 157 = $6.37/pip).
  const isQuoteUSD = ['EURUSD', 'GBPUSD', 'AUDUSD'].includes(symbol);
  const pipValueUsd = isQuoteUSD
    ? PIP[symbol] * 100000
    : (PIP[symbol] * 100000) / quotePrice;
  if (!Number.isFinite(pipValueUsd) || pipValueUsd <= 0) {
    throw new Error(`STUDY_PIP_VALUE_INVALID:${symbol}`);
  }
  const commissionPips = COMMISSION_USD_RT / pipValueUsd;
  return {
    spreadPips: RAZOR_AVG_SPREAD_PIPS[symbol],
    commissionPips,
    slippagePips: SLIPPAGE_PIPS,
    roundTripPips: RAZOR_AVG_SPREAD_PIPS[symbol] + commissionPips + SLIPPAGE_PIPS,
    zeroSlippagePips: RAZOR_AVG_SPREAD_PIPS[symbol] + commissionPips,
  };
}

/** Rolling-quantile admission: |p-0.5| must exceed the empirical q-quantile
 *  of the trailing K scores (inclusive window, no future data). */
function rollingQuantileAdmit(scores, q, k = ROLLING_K) {
  const cutoffs = new Array(scores.length);
  const history = [];
  for (let i = 0; i < scores.length; i += 1) {
    if (history.length >= 8) {
      const sorted = [...history].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1,
        Math.floor((1 - q) * sorted.length));
      cutoffs[i] = sorted[idx];
    } else {
      cutoffs[i] = Infinity; // warm-up: no admission
    }
    history.push(scores[i]);
    if (history.length > k) history.shift();
  }
  return cutoffs;
}

/** A3/A5 exit simulation over M1 bars (pessimistic same-bar rule).
 *  Returns exit price and whether stop/target hit. */
function simulateStopTargetExit({ m1Bars, entryIdx, direction, entryPrice,
  stopPrice, targetPrice, horizonMinutes }) {
  const t0 = m1Bars[entryIdx].t;
  const tEnd = t0 + horizonMinutes * 60;
  for (let i = entryIdx + 1; i < m1Bars.length; i += 1) {
    const bar = m1Bars[i];
    if (bar.t + 60 > tEnd + 60) break; // horizon fully elapsed
    if (direction === 1) {
      if (bar.low <= stopPrice) return { exitPrice: stopPrice, hit: 'stop' };
      if (bar.high >= targetPrice) return { exitPrice: targetPrice, hit: 'target' };
    } else {
      if (bar.high >= stopPrice) return { exitPrice: stopPrice, hit: 'stop' };
      if (bar.low <= targetPrice) return { exitPrice: targetPrice, hit: 'target' };
    }
  }
  // Time-stop: last closed bar within the horizon.
  let lastIdx = entryIdx;
  for (let i = entryIdx; i < m1Bars.length; i += 1) {
    if (m1Bars[i].t + 60 <= tEnd) lastIdx = i; else break;
  }
  return { exitPrice: m1Bars[lastIdx].close, hit: 'time' };
}

/** A4 limit fill: touched within half the horizon? */
function limitFilled({ m1Bars, entryIdx, limitPrice, direction, horizonMinutes }) {
  const t0 = m1Bars[entryIdx].t;
  const tMid = t0 + (horizonMinutes * 60) / 2;
  for (let i = entryIdx + 1; i < m1Bars.length; i += 1) {
    const bar = m1Bars[i];
    if (bar.t > tMid) break;
    if (direction === 1 && bar.low <= limitPrice) return true;
    if (direction === -1 && bar.high >= limitPrice) return true;
  }
  return false;
}

/** Spread-points lookup for the minutes the study touches. The audited
 *  fixture ingests OHLCV only (no spread), so spreads are read directly
 *  from the canonical month CSVs for the needed minutes. */
function spreadPointsByMinute(dataDir, symbol, months, neededMinutes) {
  const map = new Map();
  for (const ym of months) {
    const file = path.join(dataDir, `${symbol}_${ym}_M1.csv`);
    if (!fs.existsSync(file)) continue;
    const bars = readM1CsvFile(file);
    for (const bar of bars) {
      if (neededMinutes.has(bar.t)) map.set(bar.t, bar.spreadPoints);
    }
  }
  return map;
}
/** Direction decision per arm's admission rule. */
function admit({ p, cutoff, spreadOk }) {
  if (cutoff === Infinity || cutoff === undefined) return 0;
  if (!spreadOk) return 0;
  return absP(p) >= cutoff ? (p >= 0.5 ? 1 : -1) : 0;
}

function main() {
  const dataDir = argValue('data', '/home/z/my-project/data/m1');
  const outDir = argValue('out',
    path.join(repoRoot, 'runs', 'v2-hx-trade-construction-study-20261129'));
  if (!fs.existsSync(dataDir)) {
    console.error('[study] REFUSED: %s', STUDY_REFUSALS[0]);
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const months = [];
  for (let y = 2021, m = 11; months.length < 61;) {
    months.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1;
    if (m === 13) { y += 1; m = 1; }
  }
  const boundaries = defaultHxPartitionBoundaries();
  const foldBoundaries = synchronizedFoldBoundaries(
    Math.round(Date.parse('2021-11-01T00:00:00Z') / 1000), boundaries.devEnd, 5,
  );

  const perCell = [];
  const pooledByArm = {}; // arm -> { trades: [], t: [], overnightCross: [] }
  const ARMS = ['A0_baseline', 'A1_quantileAdmission', 'A2_spreadGate',
    'A3_asymmetricExits', 'A4_limitEntry', 'A5_combined'];
  for (const arm of ARMS) pooledByArm[arm] = { trades: [], ts: [] };

  for (const symbol of SYMBOLS) {
    const fixture = buildRhFixture({ dataDir, symbols: [symbol], months });
    const prov = fixture.perSymbol[0];
    const dataset = buildHxDataset(fixture, { horizons: HX_HORIZON_MINUTES });
    const m1Bars = fixture.series[symbol].M1.bars;
    const barIdxByT = new Map();
    m1Bars.forEach((b, i) => barIdxByT.set(b.t, i));
    const measuredSpreadPips = prov.measuredSpread.medianSpreadPips;
    // Audited loader-measured median spread in provider points (the
    // ingested fixture carries no spread column).
    const devSpreadPoints = prov.measuredSpread.medianPoints;
    // The ingested fixture carries no spread column: read canonical month
    // CSVs for the spread at every decision/entry minute this pair needs.
    const neededMinutes = new Set();
    for (const row of dataset.rows) {
      const idx = lastClosedBarIndex(m1Bars, row.t);
      if (idx >= 0) neededMinutes.add(m1Bars[idx].t);
    }
    const spreadByMinute = spreadPointsByMinute(dataDir, symbol, months, neededMinutes);

    const partitionsAll = partitionByAvailability(dataset, boundaries);
    for (const h of HX_HORIZON_MINUTES) {
      const parts = partitionsAll[h];
      const sigma = stdevValues(parts.dev.map((r) => r.horizons[h].fwdRet));
      if (sigma === null || sigma <= 0) continue;
      const entryPriceRef = dataset.rows[Math.floor(dataset.rows.length / 2)].entryPrice;
      const razor = razorRoundTripPips(symbol, entryPriceRef);
      const pip = PIP[symbol];

      // ---- DEV OOF: threshold (A0) and q (A1 family) selection ----
      const oof = walkForwardOof(parts.dev, {
        nFolds: 5, horizonMinutes: h, modelId: 'logistic-l2', foldBoundaries,
      });
      const costRetRazor = (razor.roundTripPips * pip) / entryPriceRef;
      let bestThr = 0; let bestMeanR = -Infinity;
      for (const thr of THRESHOLD_GRID) {
        const trades = oof.preds.filter((p) => !p.spansClosure
          && absP(p.p) >= thr)
          .map((p) => (p.p >= 0.5 ? 1 : -1) * p.fwdRet);
        const net = trades.map((g) => (g - costRetRazor) / sigma);
        if (net.length === 0) continue;
        const mr = net.reduce((s, v) => s + v, 0) / net.length;
        if (mr > bestMeanR) { bestMeanR = mr; bestThr = thr; }
      }
      let bestQ = Q_GRID[0]; let bestQMeanR = -Infinity;
      for (const q of Q_GRID) {
        const scores = oof.preds.map((p) => absP(p.p));
        const cutoffs = rollingQuantileAdmit(scores, q);
        const net = [];
        oof.preds.forEach((p, i) => {
          if (p.spansClosure || cutoffs[i] === Infinity) return;
          if (absP(p.p) < cutoffs[i]) return;
          const dir = p.p >= 0.5 ? 1 : -1;
          net.push((dir * p.fwdRet - costRetRazor) / sigma);
        });
        if (net.length < MIN_N) continue;
        const mr = net.reduce((s, v) => s + v, 0) / net.length;
        if (mr > bestQMeanR) { bestQMeanR = mr; bestQ = q; }
      }
      if (bestQMeanR === -Infinity) bestQ = Q_GRID[0]; // dev admitted nothing: fall back

      // ---- SEALED: predictions on TEST (model trained on dev+val) ----
      const trainPool = [...parts.dev, ...parts.val];
      const testPreds = predictRows('logistic-l2', trainPool, parts.test, h);
      // Rolling cutoffs seeded with the last ROLLING_K dev-OOF scores.
      const seedScores = oof.preds.slice(-ROLLING_K).map((p) => absP(p.p));
      const testScores = testPreds.map((p) => absP(p.p));
      const cutoffs = rollingQuantileAdmit(
        [...seedScores, ...testScores], bestQ).slice(seedScores.length);

      // Per-row M1 context for path simulation and spread gating.
      const rowsCtx = testPreds.map((pred) => {
        const t = pred.t;
        const entryIdx = lastClosedBarIndex(m1Bars, t);
        const entryPrice = m1Bars[entryIdx].close;
        const spreadPoints = spreadByMinute.get(m1Bars[entryIdx].t);
        const spreadOk = spreadPoints !== undefined
          && spreadPoints <= devSpreadPoints;
        return {
          pred, entryIdx, entryPrice, spreadOk,
          spansClosure: pred.spansClosure,
        };
      });

      const cellResult = {
        symbol, horizonMinutes: h,
        thresholdFrozen: bestThr, qSelected: bestQ,
        razorCostPips: Number(razor.roundTripPips.toFixed(2)),
        measuredCostPips: Number((measuredSpreadPips + razor.commissionPips
          + SLIPPAGE_PIPS).toFixed(2)),
        arms: {},
      };

      const horizonEndPrice = (ctx) => {
        let lastIdx = ctx.entryIdx;
        const tEnd = m1Bars[ctx.entryIdx].t + h * 60;
        for (let i = ctx.entryIdx; i < m1Bars.length; i += 1) {
          if (m1Bars[i].t + 60 <= tEnd) lastIdx = i; else break;
        }
        return m1Bars[lastIdx].close;
      };

      for (const arm of ARMS) {
        const trades = [];
        for (let i = 0; i < rowsCtx.length; i += 1) {
          const ctx = rowsCtx[i];
          if (ctx.spansClosure) continue; // weekend holds excluded (campaign policy)
          let dir = 0; let entryPrice = ctx.entryPrice; let exitPrice = null;
          if (arm === 'A0_baseline') {
            dir = absP(ctx.pred.p) >= bestThr
              ? (ctx.pred.p >= 0.5 ? 1 : -1) : 0;
            exitPrice = dir !== 0 ? horizonEndPrice(ctx) : null;
          } else {
            dir = absP(ctx.pred.p) >= cutoffs[i]
              ? (ctx.pred.p >= 0.5 ? 1 : -1) : 0;
            if (dir !== 0
              && (arm === 'A2_spreadGate' || arm === 'A5_combined')
              && !ctx.spreadOk) {
              dir = 0;
            }
            if (dir !== 0) {
              const sigmaPrice = sigma * ctx.entryPrice;
              if (arm === 'A1_quantileAdmission' || arm === 'A2_spreadGate') {
                exitPrice = horizonEndPrice(ctx);
              } else if (arm === 'A3_asymmetricExits' || arm === 'A5_combined') {
                const sim = simulateStopTargetExit({
                  m1Bars, entryIdx: ctx.entryIdx, direction: dir,
                  entryPrice: ctx.entryPrice,
                  stopPrice: ctx.entryPrice - dir * 1.0 * sigmaPrice,
                  targetPrice: ctx.entryPrice + dir * 1.5 * sigmaPrice,
                  horizonMinutes: h,
                });
                exitPrice = sim.exitPrice;
              } else if (arm === 'A4_limitEntry') {
                const limit = ctx.entryPrice - dir * 0.25 * sigmaPrice;
                const filled = limitFilled({
                  m1Bars, entryIdx: ctx.entryIdx, limitPrice: limit,
                  direction: dir, horizonMinutes: h,
                });
                if (!filled) dir = 0;
                else { entryPrice = limit; exitPrice = horizonEndPrice(ctx); }
              }
            }
          }
          if (dir === 0 || exitPrice === null) continue;
          // Financing sensitivity: 240m holds crossing 22:00 UTC.
          let overnight = 0;
          if (h === 240) {
            const tEntry = m1Bars[ctx.entryIdx].t;
            const dayCross = Math.floor(tEntry / 86400) !== Math.floor((tEntry + h * 60) / 86400)
              || (tEntry % 86400) < 79200 && ((tEntry + h * 60) % 86400) >= 79200;
            if (dayCross) overnight = 1;
          }
          const gross = (exitPrice - entryPrice) / entryPrice;
          const netR = (dir * gross - costRetRazor) / sigma
            - overnight * (0.025 / 365) / sigma;
          trades.push(netR);
          pooledByArm[arm].trades.push(netR);
        }
        const stats = tradeStats(trades, { seed: 20261129 });
        cellResult.arms[arm] = {
          nTrades: stats.nTrades,
          meanR: stats.meanR,
          ci95: stats.ci95,
          hitRate: stats.hitRate,
        };
      }
      perCell.push(cellResult);
      console.log('[study] %s h=%dm q=%.2f cost=%.2fp | %s',
        symbol, h, bestQ, razor.roundTripPips,
        ARMS.map((a) => `${a}=${cellResult.arms[a].nTrades}/`
          + (cellResult.arms[a].meanR === null ? 'null'
            : cellResult.arms[a].meanR.toFixed(3))).join(' '));
    }
  }

  // ---- Pooled per-arm results with MBB CIs ----
  const pooled = {};
  for (const arm of ARMS) {
    const stats = tradeStats(pooledByArm[arm].trades, { seed: 20261129 });
    pooled[arm] = {
      nTrades: stats.nTrades,
      meanR: stats.meanR,
      ci95: stats.ci95,
      hitRate: stats.hitRate,
      lag1: stats.lag1,
      blockLength: stats.blockLength,
    };
  }

  const artifact = {
    scenario: 'HX_TRADE_CONSTRUCTION_STUDY',
    runDate: '2026-11-29',
    question: 'Can entry timing, exit intelligence and cost-aware admission convert the mild direction signal (test AUC ~0.53) into positive after-cost expectancy under realistic Pepperstone costs?',
    protocol: {
      selection: 'A0 threshold and A1 q selected on dev OOF only (q grid 5/10/20%, min-n 50); sealed evaluation on test 2026-05..10; fresh segment untouched',
      arms: {
        A0_baseline: 'campaign construction (dev-frozen absolute threshold, market entry, horizon-end exit)',
        A1_quantileAdmission: 'rolling-quantile admission over trailing 200 scores (directive-6 fix), horizon-end exit',
        A2_spreadGate: 'A1 + trade only when current M1 spread <= dev median',
        A3_asymmetricExits: 'A1 + stop 1.0 sigma / target 1.5 sigma, pessimistic same-bar rule, time-stop at horizon end',
        A4_limitEntry: 'A1 signals with limit at 0.25 sigma adverse, fill within half-horizon else no trade',
        A5_combined: 'A2 admission + A3 exits',
      },
      costModel: {
        primary: 'Pepperstone Razor: published avg spread (crossed once) + $7.00 RT commission converted at live pip value + 0.2 pips slippage',
        razorSpreadsPips: RAZOR_AVG_SPREAD_PIPS,
        commissionUsdRt: COMMISSION_USD_RT,
        slippagePips: SLIPPAGE_PIPS,
        financingSensitivity: '2.5% p.a. on 240m holds crossing the 22:00 UTC overnight line',
        secondary: 'measured tick spread + same commission/slippage (per-cell measuredCostPips)',
      },
      family: '6 pre-specified arms, pooled test trades, 9,999-replicate MBB CIs',
    },
    perCell,
    pooled,
  };
  const out = path.join(outDir, 'trade-construction-study.json');
  const json = JSON.stringify(artifact, null, 1);
  fs.writeFileSync(out, `${json}\n`);
  console.log('[study] artifact: %s (%d bytes)', path.relative(repoRoot, out),
    Buffer.byteLength(json));
  for (const arm of ARMS) {
    const s = pooled[arm];
    console.log('[study] POOLED %s: n=%d meanR=%s ci=%s',
      arm, s.nTrades,
      s.meanR === null ? 'null' : s.meanR.toFixed(4),
      s.ci95 === null ? 'null' : `[${s.ci95[0].toFixed(4)}, ${s.ci95[1].toFixed(4)}]`);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  RAZOR_AVG_SPREAD_PIPS,
  COMMISSION_USD_RT,
  SLIPPAGE_PIPS,
  razorRoundTripPips,
  rollingQuantileAdmit,
  simulateStopTargetExit,
  limitFilled,
  STUDY_REFUSALS,
};
