'use strict';
/**
 * V2 HX campaign: validated, cost-real evaluation of the PI candidate
 * families on the five-year six-pair elapsed-time corpus (directive
 * 2026-11-29, HX-2..HX-9).
 *
 * Evals per (symbol x horizon in {15m, 30m, 1h, 2h, 4h}):
 *  - candidates: prior (constant train-rate), logistic-L2, recency-
 *    weighted logistic (all reused PI models), and a VOL-intelligence
 *    arm (local logistic over the PI features plus three measured
 *    volatility-regime extras: short/long vol ratio, momentum Sharpe,
 *    microstructure vol ratio) — HX-9.
 *  - chronological walk-forward (5 folds) on dev with SYNCHRONIZED UTC
 *    fold boundaries and availability-based purge; out-of-fold dev
 *    predictions select the frozen trade threshold per cell;
 *  - sealed one-shot val (train: dev) and test (train: dev+val)
 *    evaluations; fresh segment (2026-11) evaluated only by a model
 *    trained on ALL pre-fresh rows — the USDJPY investigation never
 *    touches the already-evaluated test partition (HX-6);
 *  - full cost grid (HX-8): measured round-trip spread + commission
 *    (0.2 baseline / 0.6 high) + slippage (0 / 0.5 / 1.0 pips) +
 *    financing sensitivity (0.5R/24h); closure-spanning (weekend-hold)
 *    outcomes are EXCLUDED from trades in the main evaluation and
 *    reported separately with a financed-inclusive sensitivity arm;
 *  - dependence-aware statistics (HX-7): moving-block bootstrap CIs
 *    (v2-hx-statistics, 9,999-replicate resolution per the 2026-11-29
 *    directive) on every mean-R; Holm-Bonferroni family-wise
 *    control over the pre-registered primary family (logistic-L2 test
 *    cells); Benjamini-Hochberg over the full exploratory table.
 *
 * The gate is honest by construction: it can recommend at most
 * broker-CONNECTED DEMO evaluation, and only when a cell survives
 * after-cost MBB CIs AND family-wise correction. Research-only; never
 * order authority; no LIVE promotion; no broker provisioning.
 */

const {
  FEATURE_NAMES,
  fitScaler,
  applyScaler,
} = require('./v2-prediction-dataset.cjs');
const {
  createPriorDirectionModel,
  createLogisticL2,
  createRecencyWeightedLogistic,
  createRidgeRegression,
} = require('./v2-pi-models.cjs');
const { fastAuc } = require('./v2-pi-campaign.cjs');
const {
  HX_STAT_MIN_NBOOT,
  mbbMeanCi,
  holmAdjust,
  bhAdjust,
} = require('./v2-hx-statistics.cjs');

const HX_CAMPAIGN_REFUSALS = Object.freeze([
  'HX_CAMPAIGN_SYMBOL_REQUIRED',
  'HX_CAMPAIGN_ROWS_EMPTY',
  'HX_CAMPAIGN_PARTITIONS_EMPTY',
  'HX_CAMPAIGN_SIGMA_INVALID',
  'HX_CAMPAIGN_MODEL_UNKNOWN',
  'HX_CAMPAIGN_COST_VARIANT_UNKNOWN',
  'HX_CAMPAIGN_SEED_INVALID',
]);

const HX_MODEL_IDS = Object.freeze(['prior', 'logistic-l2', 'recency-logistic', 'logistic-vol']);

const HX_VOL_EXTRA_KEYS = Object.freeze(['volRatio', 'momSharp', 'microVolRatio']);

const HX_VOL_FEATURE_KEYS = Object.freeze([...FEATURE_NAMES, ...HX_VOL_EXTRA_KEYS]);

function volExtras(features) {
  const safe = (v) => (Number.isFinite(v) && v !== 0 ? v : 1e-9);
  return {
    volRatio: safe(features.m5Vol) / safe(features.h4Vol),
    momSharp: Math.abs(features.m5Mom) / safe(features.m5Vol),
    microVolRatio: safe(features.m1Vol) / safe(features.m5Vol),
  };
}

/** Local logistic-L2 over an explicit feature-key list (vol arm). */
function createExtendedLogisticL2(featureKeys, { lambda = 0.01, iterations = 300, learningRate = 0.5 } = {}) {
  const d = featureKeys.length;
  let w = null;
  let bias = 0;
  const sigmoid = (z) => 1 / (1 + Math.exp(-z));
  return Object.freeze({
    id: 'logistic-vol',
    task: 'direction',
    fit(trainRows, { labelKey = 'up' } = {}) {
      const X = trainRows.map((r) => {
        const base = r.features;
        const full = base.volRatio === undefined
          ? { ...base, ...volExtras(base) } : base;
        return featureKeys.map((k) => full[k]);
      });
      const y = trainRows.map((r) => r.labels[labelKey]);
      const n = X.length;
      w = new Array(d).fill(0);
      bias = 0;
      for (let it = 0; it < iterations; it += 1) {
        const grad = new Array(d).fill(0);
        let gradBias = 0;
        for (let i = 0; i < n; i += 1) {
          const x = X[i];
          let z = bias;
          for (let j = 0; j < d; j += 1) z += w[j] * x[j];
          const err = sigmoid(z) - y[i];
          for (let j = 0; j < d; j += 1) grad[j] += err * x[j];
          gradBias += err;
        }
        for (let j = 0; j < d; j += 1) {
          w[j] -= learningRate * (grad[j] / n + lambda * w[j]);
        }
        bias -= learningRate * (gradBias / n);
      }
      return this;
    },
    predict(features) {
      const full = features.volRatio === undefined
        ? { ...features, ...volExtras(features) } : features;
      let z = bias;
      for (let j = 0; j < d; j += 1) z += w[j] * full[featureKeys[j]];
      return Object.freeze({ p: 1 / (1 + Math.exp(-z)) });
    },
  });
}

/** Adapt HX rows (horizons labels) to the PI model row contract. */
function adaptRows(rows, horizonMinutes) {
  return rows.map((row) => Object.freeze({
    features: row.features,
    labels: Object.freeze({
      up: row.horizons[horizonMinutes].up,
      fwd: row.horizons[horizonMinutes].fwdRet,
    }),
    t: row.t,
    spansClosure: row.horizons[horizonMinutes].spansClosure,
    fwdRet: row.horizons[horizonMinutes].fwdRet,
  }));
}

function createHxModel(modelId, { iterations = 300 } = {}) {
  switch (modelId) {
    case 'prior':
      return createPriorDirectionModel();
    case 'logistic-l2':
      return createLogisticL2({ iterations });
    case 'recency-logistic':
      return createRecencyWeightedLogistic({ iterations });
    case 'logistic-vol':
      return createExtendedLogisticL2(HX_VOL_FEATURE_KEYS, { iterations });
    default:
      throw new Error(`HX_CAMPAIGN_MODEL_UNKNOWN:${modelId}`);
  }
}

function stdevValues(values) {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const acc = values.reduce((s, v) => s + (v - mean) * (v - mean), 0);
  return Math.sqrt(acc / (n - 1));
}

/** Walk-forward out-of-fold predictions on dev (synchronized UTC folds,
 *  availability-based purge: a train row must have its horizon label
 *  COMPUTABLE before the fold boundary). Returns { preds, folds } where
 *  folds discloses per-fold train/eval counts (leakage audit). */
function walkForwardOof(devRows, { nFolds, horizonMinutes, modelId, foldBoundaries }) {
  const byTime = [...devRows].sort((a, b) => a.t - b.t);
  const preds = [];
  const folds = [];
  for (let k = 0; k < nFolds; k += 1) {
    const from = k === 0 ? -Infinity : foldBoundaries[k - 1];
    const to = k === nFolds - 1 ? Infinity : foldBoundaries[k];
    const evalRows = byTime.filter((r) => r.t > from && r.t <= to);
    const labelReady = (r) => r.horizons[horizonMinutes].availableAt <= from;
    const trainRows = byTime.filter((r) => r.t <= from && labelReady(r));
    folds.push(Object.freeze({
      k, boundary: from === -Infinity ? null : from,
      nTrain: trainRows.length, nEval: evalRows.length,
      purgedByAvailability: byTime.filter((r) => r.t <= from && !labelReady(r)).length,
    }));
    if (trainRows.length < 50 || evalRows.length === 0) {
      folds[folds.length - 1] = Object.freeze({ ...folds[folds.length - 1], skipped: 'insufficient rows' });
      continue;
    }
    const model = createHxModel(modelId);
    const scaler = modelId === 'logistic-vol' ? null
      : fitScaler(adaptRows(trainRows, horizonMinutes));
    model.fit(adaptRows(trainRows, horizonMinutes), { scaler });
    for (const row of evalRows) {
      preds.push(Object.freeze({
        t: row.t,
        p: model.predict(scaler ? applyScaler(scaler, row.features) : row.features).p,
        fwdRet: row.horizons[horizonMinutes].fwdRet,
        up: row.horizons[horizonMinutes].up,
        spansClosure: row.horizons[horizonMinutes].spansClosure,
      }));
    }
  }
  return Object.freeze({ preds: Object.freeze(preds), folds: Object.freeze(folds) });
}

function tradesFromPreds(preds, { threshold, sigma, costRet, includeClosure = false }) {
  const trades = [];
  for (const pred of preds) {
    if (pred.spansClosure && !includeClosure) continue;
    const dir = pred.p >= 0.5 + threshold ? 1 : (pred.p <= 0.5 - threshold ? -1 : 0);
    if (dir === 0) continue;
    trades.push((dir * pred.fwdRet - costRet) / sigma);
  }
  return trades;
}

function tradeStats(trades, { nBoot = HX_STAT_MIN_NBOOT, seed = 20261129 } = {}) {
  if (trades.length === 0) {
    return Object.freeze({
      nTrades: 0, meanR: null, ci95: null, hitRate: null,
      lag1: null, blockLength: null,
    });
  }
  const ci = mbbMeanCi(trades, { nBoot, seed });
  const hits = trades.filter((r) => r > 0).length;
  return Object.freeze({
    nTrades: trades.length,
    meanR: ci.point,
    ci95: ci.ci === null ? null : Object.freeze([ci.low, ci.high]),
    degenerate: ci.degenerate === true,
    hitRate: hits / trades.length,
    lag1: ci.lag1,
    blockLength: ci.blockLength,
  });
}

function aucStats(rows, horizonMinutes) {
  const items = rows.map((r) => ({
    score: r.p,
    y: r.horizons ? r.horizons[horizonMinutes].up : r.up,
  }));
  const result = fastAuc(items);
  const auc = result.auc;
  const se = auc === null ? null : Math.sqrt(
    (auc * (1 - auc) + (result.n1 - 1) * (0.25 - auc * (1 - auc))
      + (result.n0 - 1) * (0.25 - auc * (1 - auc))) / (result.n1 * result.n0),
  );
  return Object.freeze({
    auc, se, n1: result.n1, n0: result.n0,
    note: 'Hanley-McNeil SE (i.i.d.); dependence-aware intervals are the MBB mean-R CIs',
  });
}

/** Cost variants for the full cost grid (HX-8). */
function hxhxCostVariants({ measuredSpreadPips, pip, sigmaRet, entryPrice }) {
  const spread = Number.isFinite(measuredSpreadPips) ? measuredSpreadPips : 0.2;
  const roundTripPips = 2 * spread;
  const asCostRet = (pips) => (pips * pip) / entryPrice;
  return {
    baseline: { roundTripPips: roundTripPips + 0.2, label: 'measured spread x2 + commission 0.2 + slippage 0' },
    highCommission: { roundTripPips: roundTripPips + 0.6, label: 'commission 0.6' },
    slippage0_5: { roundTripPips: roundTripPips + 0.2 + 0.5, label: 'slippage 0.5 pips' },
    slippage1_0: { roundTripPips: roundTripPips + 0.2 + 1.0, label: 'slippage 1.0 pips' },
  };
}

/** Predict with a model trained on `trainRows` over `evalRows`. */
function predictRows(modelId, trainRows, evalRows, horizonMinutes) {
  if (trainRows.length === 0 || evalRows.length === 0) {
    throw new Error('HX_CAMPAIGN_ROWS_EMPTY');
  }
  const model = createHxModel(modelId);
  const adaptedTrain = adaptRows(trainRows, horizonMinutes);
  const scaler = modelId === 'logistic-vol' ? null : fitScaler(adaptedTrain);
  model.fit(adaptedTrain, { scaler });
  return evalRows.map((row) => Object.freeze({
    t: row.t,
    p: model.predict(scaler ? applyScaler(scaler, row.features) : row.features).p,
    horizonMinutes,
    up: row.horizons[horizonMinutes].up,
    fwdRet: row.horizons[horizonMinutes].fwdRet,
    spansClosure: row.horizons[horizonMinutes].spansClosure,
    features: row.features,
  }));
}

/**
 * Full evaluation of one (symbol, horizon) cell: OOF threshold selection,
 * sealed val/test, fresh-segment evaluation, cost grid, vol-gate arm.
 */
function evaluateHxCell({
  symbol, horizonMinutes, devRows, valRows, testRows, freshRows,
  nFolds = 5, foldBoundaries, measuredSpreadPips, pip, entryPrice,
  thresholdGrid = [0.0, 0.05, 0.10, 0.15], seed = 20261129,
}) {
  if (!symbol) throw new Error('HX_CAMPAIGN_SYMBOL_REQUIRED');
  const sigma = stdevValues(devRows.map((r) => r.horizons[horizonMinutes].fwdRet));
  if (sigma === null || sigma <= 0) throw new Error(`HX_CAMPAIGN_SIGMA_INVALID:${symbol}:${horizonMinutes}`);
  const variants = hxhxCostVariants({ measuredSpreadPips, pip, sigmaRet: sigma, entryPrice });
  const costRetOf = (v) => (variants[v].roundTripPips * pip) / entryPrice;
  const finPerHour = 0.5 / 24; // 0.5R per 24h financing sensitivity (R units)

  const cell = {
    symbol, horizonMinutes, sigmaRet: sigma, nRows: {
      dev: devRows.length, val: valRows.length, test: testRows.length,
      fresh: freshRows.length,
    },
    models: {},
  };

  for (const modelId of HX_MODEL_IDS) {
    const oof = walkForwardOof(devRows, {
      nFolds, horizonMinutes, modelId, foldBoundaries,
    });
    // Threshold selection on dev OOF only (baseline cost), then FROZEN.
    let bestThr = 0;
    let bestMeanR = -Infinity;
    for (const thr of thresholdGrid) {
      const trades = tradesFromPreds(oof.preds, {
        threshold: thr, sigma, costRet: costRetOf('baseline'),
      });
      if (trades.length === 0) continue;
      const meanR = trades.reduce((s, v) => s + v, 0) / trades.length;
      if (meanR > bestMeanR) { bestMeanR = meanR; bestThr = thr; }
    }
    const threshold = bestThr;

    const models = {
      oof: {
        n: oof.preds.length,
        auc: aucStats(oof.preds, horizonMinutes),
        trades: tradeStats(tradesFromPreds(oof.preds, {
          threshold, sigma, costRet: costRetOf('baseline'),
        }), { seed }),
        folds: oof.folds,
        threshold,
      },
    };

    for (const [partition, rows, trainPool] of [
      ['val', valRows, devRows],
      ['test', testRows, [...devRows, ...valRows]],
      ['fresh', freshRows, [...devRows, ...valRows, ...testRows]],
    ]) {
      if (rows.length === 0 || trainPool.length === 0) {
        models[partition] = { n: rows.length, skipped: 'empty partition' };
        continue;
      }
      const preds = predictRows(modelId, trainPool, rows, horizonMinutes);
      const costResults = {};
      for (const variantName of Object.keys(variants)) {
        costResults[variantName] = tradeStats(tradesFromPreds(preds, {
          threshold, sigma, costRet: costRetOf(variantName),
        }), { seed });
      }
      // Financing sensitivity: include closure-spanning trades and
      // deduct 0.5R/24h of held time.
      const financedTrades = preds
        .filter((p) => Math.abs(p.p - 0.5) >= threshold)
        .map((p) => {
          const dir = p.p >= 0.5 ? 1 : -1;
          // Financing is already in R units (0.5R per 24h of held time),
          // so it is deducted AFTER the sigma normalization, never inside it.
          return (dir * p.fwdRet - costRetOf('baseline')) / sigma
            - finPerHour * (horizonMinutes / 60);
        });
      costResults.financedAllHolds = tradeStats(financedTrades, { seed });
      const closureHolds = preds.filter((p) => p.spansClosure
        && Math.abs(p.p - 0.5) >= threshold).length;
      models[partition] = {
        n: preds.length,
        auc: aucStats(preds, horizonMinutes),
        trades: costResults,
        closureSpanningSignals: closureHolds,
        threshold,
        note: 'threshold frozen from dev OOF; sealed one-shot evaluation',
      };
    }

    // Vol-gated trade management arm (HX-9): restrict trades to the
    // train (dev) middle band of m5Vol quantiles [0.2, 0.8].
    const devVol = devRows.map((r) => r.features.m5Vol).sort((a, b) => a - b);
    const q = (p) => devVol[Math.min(devVol.length - 1, Math.floor(p * (devVol.length - 1)))];
    const volBand = Object.freeze([q(0.2), q(0.8)]);
    const testPreds = predictRows(modelId, [...devRows, ...valRows], testRows, horizonMinutes);
    const gated = testPreds.filter((p) => {
      const v = p.features.m5Vol;
      return v >= volBand[0] && v <= volBand[1];
    });
    models.volGate = {
      band: volBand,
      testTrades: tradeStats(tradesFromPreds(gated, {
        threshold, sigma, costRet: costRetOf('baseline'),
      }), { seed }),
      nTradesGated: gated.length,
    };
    cell.models[modelId] = models;
  }
  return Object.freeze(cell);
}

function erfApprox(x) {
  // Abramowitz & Stegun 7.1.26-based erf approximation (|eps| < 1.5e-7).
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

/** Assemble cross-symbol results: pooled series, corrections, gate. */
function assembleHxCampaign(perSymbolCells, { primaryModelId = 'logistic-l2' } = {}) {
  const testCells = [];
  const valCells = [];
  const freshCells = [];
  for (const cell of perSymbolCells) {
    for (const modelId of HX_MODEL_IDS) {
      const m = cell.models[modelId];
      if (!m) continue;
      if (m.test && m.test.trades && m.test.trades.baseline) {
        testCells.push({ cell, modelId, stats: m.test.trades.baseline, auc: m.test.auc });
      }
      if (m.val && m.val.trades && m.val.trades.baseline) {
        valCells.push({ cell, modelId, stats: m.val.trades.baseline, auc: m.val.auc });
      }
      if (m.fresh && m.fresh.trades && m.fresh.trades.baseline) {
        freshCells.push({ cell, modelId, stats: m.fresh.trades.baseline, auc: m.fresh.auc });
      }
    }
  }

  // P-values from MBB CIs (one-sided: meanR > 0). Normal approx of the
  // bootstrap distribution for the correction inputs.
  const pValue = (stats) => {
    if (!stats || stats.meanR === null || stats.ci95 === null) return 1;
    const [lo, hi] = stats.ci95;
    if (hi <= 0 || lo >= 0) {
      // Outside the CI on one side: p ~ 0/1 by CI sign; use tail proxy.
      return stats.meanR > 0 ? 0.0005 : 0.9995;
    }
    const se = (hi - lo) / (2 * 1.96);
    const z = stats.meanR / se;
    // one-sided p for z>0 (upper tail of null)
    return 0.5 * (1 - erfApprox(z / Math.SQRT2));
  };

  const family = testCells.filter((c) => c.modelId === primaryModelId);
  const familyP = family.map((c) => pValue(c.stats));
  const holm = holmAdjust(familyP);
  const allP = testCells.map((c) => pValue(c.stats));
  const bh = bhAdjust(allP);

  family.forEach((c, i) => {
    c.holmAdjustedP = holm[i];
    c.passesFamilywise = holm[i] < 0.05 && c.stats.meanR > 0 && c.stats.ci95[1] > 0;
  });
  testCells.forEach((c, i) => {
    c.bhAdjustedP = bh[i];
    c.passesFdr = bh[i] < 0.05 && c.stats.meanR > 0 && c.stats.ci95[1] > 0;
  });

  const anyFamilyPass = family.some((c) => c.passesFamilywise);
  const usdjpyFresh = freshCells.filter((c) => c.cell.symbol === 'USDJPY');
  // Replication requires the MBB interval to EXCLUDE zero (lower bound
  // above zero) AND an above-chance AUC on the fresh segment.
  const usdjpyReplicated = usdjpyFresh.some(
    (c) => c.stats.meanR !== null && c.stats.meanR > 0
      && c.stats.ci95 !== null && c.stats.ci95[0] > 0,
  ) && usdjpyFresh.some((c) => c.auc && c.auc.auc !== null && c.auc.auc > 0.5);

  const recommendation = anyFamilyPass && usdjpyReplicated
    ? 'BROKER_CONNECTED_DEMO_EVALUATION_ONLY'
    : 'NOT_RECOMMENDED';

  return Object.freeze({
    pooled: Object.freeze({
      testCells: Object.freeze(testCells),
      valCells: Object.freeze(valCells),
      freshCells: Object.freeze(freshCells),
    }),
    corrections: Object.freeze({
      primaryFamily: `Holm-Bonferroni over ${primaryModelId} test cells`,
      holmFamilySize: family.length,
      bhTableSize: allP.length,
    }),
    gate: Object.freeze({
      anyFamilyPass,
      usdjpyFreshReplicated: usdjpyReplicated,
      recommendation,
      semantics: 'at most broker-CONNECTED DEMO evaluation (operator-blocked per P4/P5); never LIVE promotion',
    }),
  });
}

module.exports = {
  HX_CAMPAIGN_REFUSALS,
  HX_MODEL_IDS,
  HX_STAT_MIN_NBOOT,
  HX_VOL_EXTRA_KEYS,
  HX_VOL_FEATURE_KEYS,
  volExtras,
  createExtendedLogisticL2,
  createHxModel,
  adaptRows,
  walkForwardOof,
  tradesFromPreds,
  tradeStats,
  aucStats,
  predictRows,
  evaluateHxCell,
  assembleHxCampaign,
};
