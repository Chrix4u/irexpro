'use strict';
/**
 * V2 RH campaign: predictive-candidate evaluation on GENUINE unseen
 * historical market data (directive 2026-11-28, RH-5..RH-7).
 *
 * Reuses the entire PI evaluation stack (audit-and-reuse directive):
 *  - v2-rh-data-loader (real M1 CSVs -> PI fixture shape, measured spreads)
 *  - v2-prediction-dataset (common prediction-opportunity grid, identical
 *    fixed-horizon outcome definitions, walk-forward splits with purge +
 *    embargo, train-only scaler)
 *  - v2-pi-models (prior/logistic/recency/ridge/AR/boosted-stumps)
 *  - v2-pi-campaign primitives (layerA/layerB/thresholds)
 *  - v2-statistical-evaluation (after-cost performance, calibration)
 *
 * Chronological partitions on the real data:
 *  dev  (development; walk-forward folds live here)
 *  val  (validation; complexity-vs-value, no selection loop)
 *  test (untouched, sealed from all tuning; ONE final evaluation of every
 *        candidate, multiplicity disclosed, family-wise control reported)
 *
 * The after-cost Layer B uses REAL measured spreads from the tick data
 * plus a parameterized commission schedule; a high-commission sensitivity
 * run is reported alongside the baseline.
 *
 * Model families evaluated are the PI-phase candidates. The v-series
 * families that previously failed to generalize are NOT repeated (see
 * AI_ENGINE_V2_RH_FAILURE_ANALYSIS_20261128.md): this campaign's new
 * hypothesis is "classical low-complexity baselines with leakage-controlled
 * chronological evaluation on real multi-instrument market data".
 *
 * Research-only; never order authority. No LIVE promotion; no broker
 * provisioning. The gate recommends at most broker-CONNECTED DEMO
 * evaluation (which itself stays operator-blocked per P4/P5).
 */

const {
  buildPredictionOpportunities,
  buildChronologicalSplits,
  fitScaler,
  applyScaler,
} = require('./v2-prediction-dataset.cjs');
const {
  createPriorDirectionModel,
  createPriorRegressionModel,
  createLogisticL2,
  createRecencyWeightedLogistic,
  createRidgeRegression,
  createARp,
  createBoostedStumps,
  createBoostedStumpsRegression,
} = require('./v2-pi-models.cjs');
const {
  layerA,
  layerB,
  breakevenThresholds,
  tradesStats,
  layerBRegression,
  regressionThresholds,
  regressionLayerA,
  buildLagMap,
} = require('./v2-pi-campaign.cjs');
const {
  evaluateAfterCostPerformance,
  evaluateCalibration,
} = require('./v2-statistical-evaluation.cjs');
const { buildRhFixture } = require('./v2-rh-data-loader.cjs');

const Z95_ONE_SIDED = 1.644854;

const RH_CAMPAIGN_REFUSALS = Object.freeze([
  'RH_DATA_DIR_REQUIRED',
  'RH_SPLIT_INVALID',
  'RH_TASK_UNSUPPORTED',
  'RH_ROWS_REQUIRED',
]);

// Explicit 12-month acquisition window 2025-11 .. 2026-10 (complete months).
const ACQUISITION_MONTHS = Object.freeze([
  '202511', '202512', '202601', '202602', '202603', '202604',
  '202605', '202606', '202607', '202608', '202609', '202610',
]);

const TASK_CAVEATS = Object.freeze({
  direction: 'Label = forward 60-minute return > 0 (pure forward outcome); '
    + 'gate-eligible.',
  trendContinuation: 'CAVEAT: continuation label embeds the past return sign; '
    + 'Layer-A AUC partially feature-determined — reported for completeness '
    + 'only, excluded from gate claims.',
  reversal: 'CAVEAT: reversal label embeds the |past| > 0.5*sigma_W '
    + 'threshold — partially tautological — reported for completeness only, '
    + 'excluded from gate claims.',
  volExpansion: 'Label = forward 24h realized vol exceeds trailing 24h '
    + 'realized vol (pure forward outcome), computed from the same M5 '
    + 'closes; rows sampled every 12 M5 bars overlap within the 288-bar '
    + 'label window — statistics are autocorrelated through overlapping '
    + 'labels; reported with caveat, excluded from gate claims.',
});

function defaultConfig(userConfig = {}) {
  const cfg = {
    dataDir: userConfig.dataDir ?? null,
    symbols: userConfig.symbols ?? ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'],
    months: userConfig.months ?? ACQUISITION_MONTHS,
    commissionPips: userConfig.commissionPips ?? 0.2,
    commissionPipsHigh: userConfig.commissionPipsHigh ?? 0.6,
    devEndSec: userConfig.devEndSec ?? Math.floor(Date.UTC(2026, 6, 1) / 1000),
    valEndSec: userConfig.valEndSec ?? Math.floor(Date.UTC(2026, 8, 1) / 1000),
    nFolds: userConfig.nFolds ?? 5,
    stumpsSmall: userConfig.stumpsSmall ?? 25,
    stumpsLarge: userConfig.stumpsLarge ?? 100,
  };
  if (!cfg.dataDir || typeof cfg.dataDir !== 'string') {
    throw new Error('RH_DATA_DIR_REQUIRED');
  }
  return Object.freeze(cfg);
}

function directionModelSpecs(cfg) {
  return Object.freeze([
    Object.freeze({ id: 'prior-baseline', family: 'classical', paramCount: 1, create: () => createPriorDirectionModel() }),
    Object.freeze({ id: 'logistic-l2', family: 'classical', paramCount: 13, create: () => createLogisticL2({ iterations: 250 }) }),
    Object.freeze({ id: 'recency-logistic', family: 'temporal', paramCount: 13, create: () => createRecencyWeightedLogistic({ decay: 0.999, iterations: 250 }) }),
    Object.freeze({ id: `stumps-${cfg.stumpsSmall}`, family: 'boosted', paramCount: cfg.stumpsSmall * 3, create: () => createBoostedStumps({ rounds: cfg.stumpsSmall }) }),
    Object.freeze({ id: `stumps-${cfg.stumpsLarge}`, family: 'boosted', paramCount: cfg.stumpsLarge * 3, create: () => createBoostedStumps({ rounds: cfg.stumpsLarge }) }),
  ]);
}

function regressionModelSpecs(cfg) {
  return Object.freeze([
    Object.freeze({ id: 'prior-mean', family: 'classical', paramCount: 1, create: () => createPriorRegressionModel() }),
    Object.freeze({ id: 'ridge', family: 'classical', paramCount: 13, create: () => createRidgeRegression({ lambda: 1.0 }) }),
    Object.freeze({ id: 'ar-5', family: 'temporal', paramCount: 6, create: () => createARp({ p: 5 }) }),
    Object.freeze({ id: `stumps-reg-${cfg.stumpsSmall}`, family: 'boosted', paramCount: cfg.stumpsSmall * 3, create: () => createBoostedStumpsRegression({ rounds: cfg.stumpsSmall }) }),
  ]);
}

function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i += 1) {
    out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

function stdevWindow(values) {
  if (values.length < 2) return null;
  const m = values.reduce((s, v) => s + v, 0) / values.length;
  const v = values.reduce((s, x) => s + (x - m) ** 2, 0) / values.length;
  return Math.sqrt(v);
}

/**
 * Attach the forward vol-expansion regime label (pure forward outcome,
 * computed identically for every candidate) from the M5 close series.
 * volExp = stdev(log ret over next 288 M5 closes) > stdev(last 288 M5
 * log returns). Rows without a complete 24h trailing/forward window keep
 * volExp = null and are excluded from the regime task only.
 */
function attachVolExpansionLabels(dataset, fixture) {
  const closesBySymbol = {};
  for (const symbol of dataset.symbols) {
    closesBySymbol[symbol] = fixture.series[symbol].M5.bars.map((b) => b.close);
  }
  const WINDOW = 288; // 24h of M5 bars
  const rows = dataset.rows.map((row) => {
    const closes = closesBySymbol[row.symbol];
    const i = row.m5Index;
    if (i === undefined || i === null || i < WINDOW || i + WINDOW >= closes.length) {
      return Object.freeze({ ...row, labels: Object.freeze({ ...row.labels, volExp: null }) });
    }
    const trailing = stdevWindow(logReturns(closes.slice(i - WINDOW + 1, i + 1)));
    const forward = stdevWindow(logReturns(closes.slice(i + 1, i + WINDOW + 1)));
    const volExp = trailing !== null && forward !== null && forward > trailing ? 1 : 0;
    return Object.freeze({ ...row, labels: Object.freeze({ ...row.labels, volExp }) });
  });
  return Object.freeze({ ...dataset, rows: Object.freeze(rows) });
}

function splitRowsByTime(rows, cfg) {
  const dev = [];
  const val = [];
  const test = [];
  for (const r of rows) {
    if (r.t < cfg.devEndSec) dev.push(r);
    else if (r.t < cfg.valEndSec) val.push(r);
    else test.push(r);
  }
  if (dev.length === 0 || val.length === 0 || test.length === 0) {
    throw new Error('RH_SPLIT_INVALID');
  }
  return Object.freeze({
    dev: Object.freeze(dev),
    val: Object.freeze(val),
    test: Object.freeze(test),
    boundaries: Object.freeze({
      devEndSec: cfg.devEndSec, valEndSec: cfg.valEndSec,
      devRows: dev.length, valRows: val.length, testRows: test.length,
      devRange: [dev[0].t, dev[dev.length - 1].t],
      valRange: [val[0].t, val[val.length - 1].t],
      testRange: [test[0].t, test[test.length - 1].t],
    }),
  });
}

/** Walk-forward Layer-A evaluation of one binary task on dev rows. */
function evaluateBinaryTaskWalkForward(devRows, { labelKey, specs, nFolds }) {
  const splits = buildChronologicalSplits({ rows: devRows }, { nFolds });
  if (splits.folds.length === 0) {
    throw new Error('RH_ROWS_REQUIRED');
  }
  const pooled = new Map(specs.map((s) => [s.id, []]));
  const perFold = [];
  for (const fold of splits.folds) {
    const scaler = fitScaler(fold.train);
    const foldBlock = { fold: fold.fold, trainRows: fold.train.length, testRows: fold.test.length, models: {} };
    for (const spec of specs) {
      const model = spec.create();
      model.fit(fold.train, { labelKey, scaler });
      const rows = fold.test.map((row) => {
        const s = applyScaler(scaler, row.features);
        return { p: model.predict(s).p, y: row.labels[labelKey], symbol: row.symbol, t: row.t };
      });
      pooled.get(spec.id).push(...rows);
      foldBlock.models[spec.id] = Object.freeze({ layerA: layerA(rows) });
    }
    perFold.push(Object.freeze(foldBlock));
  }
  const summary = {};
  for (const spec of specs) {
    summary[spec.id] = Object.freeze({ layerA: layerA(pooled.get(spec.id)) });
  }
  return Object.freeze({ perFold: Object.freeze(perFold), pooledSummary: Object.freeze(summary) });
}

/** Single fit on trainRows, single evaluation on evalRows (no peeking). */
function evaluateBinaryTaskFinal(trainRows, evalRows, { labelKey, specs }) {
  const scaler = fitScaler(trainRows);
  const out = {};
  for (const spec of specs) {
    const model = spec.create();
    model.fit(trainRows, { labelKey, scaler });
    const rows = evalRows.map((row) => {
      const s = applyScaler(scaler, row.features);
      return {
        p: model.predict(s).p, y: row.labels[labelKey], symbol: row.symbol, t: row.t,
        fwdR: row.labels.fwdR, costR: row.labels.costR,
      };
    });
    out[spec.id] = Object.freeze({
      layerA: layerA(rows),
      calibration: evaluateCalibration(rows.map((r) => ({ probability: r.p, outcome: r.y }))),
      rows: Object.freeze(rows),
    });
  }
  return Object.freeze(out);
}

function evaluateRegressionFinal(trainRows, evalRows, { specs }) {
  const scaler = fitScaler(trainRows);
  const thresholds = regressionThresholds(trainRows);
  const lagMap = buildLagMap([...trainRows, ...evalRows], 5);
  const out = {};
  for (const spec of specs) {
    const model = spec.create();
    if (spec.id === 'ar-5') {
      model.fit(trainRows, { labelKey: 'fwdR' });
    } else {
      model.fit(trainRows, { labelKey: 'fwdR', scaler });
    }
    const rows = evalRows.map((row) => {
      if (spec.id === 'ar-5') {
        const lags = (lagMap.get(row) || []).slice(-5);
        if (lags.length < 5) {
          return { v: null, fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol };
        }
        return {
          v: model.predictFeatures(lags).value,
          fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol,
        };
      }
      const s = applyScaler(scaler, row.features);
      return {
        v: model.predict(s).value,
        fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol,
      };
    });
    const lb = layerBRegression(rows, thresholds);
    out[spec.id] = Object.freeze({
      layerA: regressionLayerA(rows),
      layerB: Object.freeze({
        stats: tradesStats(lb.tradeRs),
        afterCost: lb.tradeRs.length > 0
          ? evaluateAfterCostPerformance(lb.tradeRs.map((netR) => ({ netR }))) : null,
      }),
    });
  }
  return Object.freeze(out);
}

function monthKeyOf(tSec) {
  return new Date(tSec * 1000).toISOString().slice(0, 7); // YYYY-MM
}

/** After-cost Layer B for direction models on one row set + thresholds. */
function layerBDirection(rowsWithP, thresholdsBySymbol) {
  const byModel = {};
  for (const [modelId, entries] of Object.entries(rowsWithP)) {
    const lb = layerB(entries, thresholdsBySymbol);
    byModel[modelId] = Object.freeze({
      stats: tradesStats(lb.tradeRs),
      afterCost: lb.tradeRs.length > 0
        ? evaluateAfterCostPerformance(lb.tradeRs.map((netR) => ({ netR }))) : null,
      tradeRs: Object.freeze(lb.tradeRs),
    });
  }
  return Object.freeze(byModel);
}

function stabilityBlocks(rowsWithP, thresholdsBySymbol) {
  const bySymbol = {};
  const byMonth = {};
  for (const [modelId, entries] of Object.entries(rowsWithP)) {
    const groupsSymbol = new Map();
    const groupsMonth = new Map();
    for (const r of entries) {
      if (!groupsSymbol.has(r.symbol)) groupsSymbol.set(r.symbol, []);
      groupsSymbol.get(r.symbol).push(r);
      const mk = monthKeyOf(r.t);
      if (!groupsMonth.has(mk)) groupsMonth.set(mk, []);
      groupsMonth.get(mk).push(r);
    }
    const symOut = {};
    for (const [symbol, rows] of groupsSymbol) {
      const lb = layerB(rows, thresholdsBySymbol);
      symOut[symbol] = Object.freeze({
        nTrades: lb.tradeRs.length,
        meanRPerTrade: lb.tradeRs.length ? lb.tradeRs.reduce((s, v) => s + v, 0) / lb.tradeRs.length : null,
      });
    }
    const monthOut = {};
    for (const [mk, rows] of groupsMonth) {
      const lb = layerB(rows, thresholdsBySymbol);
      monthOut[mk] = Object.freeze({
        nTrades: lb.tradeRs.length,
        meanRPerTrade: lb.tradeRs.length ? lb.tradeRs.reduce((s, v) => s + v, 0) / lb.tradeRs.length : null,
      });
    }
    bySymbol[modelId] = Object.freeze(symOut);
    byMonth[modelId] = Object.freeze(monthOut);
  }
  return Object.freeze({ bySymbol, byMonth });
}

function complexityVsValue(testDirection, testRegression, dirSpecs, regSpecs) {
  const rows = [];
  const dirRegistry = new Map(dirSpecs.map((s) => [s.id, s]));
  const regRegistry = new Map(regSpecs.map((s) => [s.id, s]));
  for (const [task, held] of Object.entries({ direction: testDirection, expectedReturn: null })) {
    if (held === null) continue;
    const prior = held['prior-baseline'].layerA.auc;
    for (const [modelId, block] of Object.entries(held)) {
      const auc = block.layerA.auc;
      const spec = dirRegistry.get(modelId);
      const delta = auc.value !== null && prior.value !== null ? auc.value - prior.value : null;
      const deltaZ = delta !== null && auc.se !== null && auc.se > 0 ? delta / auc.se : null;
      rows.push(Object.freeze({
        task, modelId, family: spec ? spec.family : null,
        paramCount: spec ? spec.paramCount : null,
        testAuc: auc.value, testAucSe: auc.se,
        deltaVsPriorAuc: delta, deltaVsPriorZ: deltaZ,
        gateEligible: task === 'direction' && modelId !== 'prior-baseline',
      }));
    }
  }
  const priorReg = testRegression['prior-mean'].layerA;
  for (const [modelId, block] of Object.entries(testRegression)) {
    const spec = regRegistry.get(modelId);
    rows.push(Object.freeze({
      task: 'expectedReturn', modelId, family: spec ? spec.family : null,
      paramCount: spec ? spec.paramCount : null,
      testIc: block.layerA.ic, testIcSe: block.layerA.icSe, testIcZ: block.layerA.icZ,
      deltaVsPriorIc: block.layerA.ic !== null && priorReg.ic !== null
        ? block.layerA.ic - priorReg.ic : null,
      gateEligible: modelId !== 'prior-mean',
    }));
  }
  return Object.freeze(rows);
}

function rhGate(complexityRows, layerBByModel) {
  const conditions = Object.freeze([
    'C1 untouched-test after-cost mean R/trade > 0 AND 95% CI excludes zero (Layer B, baseline commission)',
    'C2 untouched-test Layer-A AUC improvement vs prior-baseline significant at one-sided alpha=0.05',
    'C3 evaluation on genuine unseen PUBLIC historical market data (PUBLIC_MARKET_DATA provenance) — satisfied by construction in this phase; the operator-authorized PRIVATE export remains a separate blocked path',
  ]);
  const evaluated = [];
  for (const row of complexityRows) {
    if (!row.gateEligible) continue;
    const lb = layerBByModel[row.modelId];
    const stats = lb ? lb.stats : null;
    const c1 = stats && stats.meanRPerTrade !== null && stats.meanRPerTrade > 0
      && stats.ci95 !== null && stats.ci95[0] > 0;
    const c2 = row.task === 'direction'
      ? (row.deltaVsPriorZ !== null && row.deltaVsPriorZ > Z95_ONE_SIDED)
      : (row.testIcZ !== null && row.testIcZ > Z95_ONE_SIDED);
    evaluated.push(Object.freeze({
      task: row.task, modelId: row.modelId,
      c1AfterCostExpectancy: Boolean(c1),
      c2PredictionImprovement: Boolean(c2),
      pass: Boolean(c1) && Boolean(c2),
    }));
  }
  const anyPass = evaluated.some((e) => e.pass);
  return Object.freeze({
    conditions,
    evaluated: Object.freeze(evaluated),
    anyModelPasses: anyPass,
    recommendation: anyPass ? 'RECOMMENDED_FOR_BROKER_CONNECTED_EVALUATION' : 'NOT_RECOMMENDED',
    multiplicityNote: 'The untouched test partition is evaluated ONCE for '
      + 'every candidate; per-model C1/C2 evaluations are multiple '
      + 'comparisons. Any single pass must be treated as a family-wise '
      + 'candidate requiring replication before it can support a '
      + 'recommendation.',
    antiGateSubstitution: 'Improvement claims are evaluated ONLY on Layer A '
      + 'prediction quality on the FULL common grid. No confidence gate, '
      + 'abstention rule or frequency reduction is counted as intelligence '
      + 'improvement. Layer B uses one identical standardized fixed-horizon '
      + 'policy for every candidate — direction quality differences only.',
    reason: anyPass
      ? 'At least one candidate passes C1+C2 on the untouched test '
      + 'partition of genuine public historical data. This is a family-wise '
      + 'candidate, not a promotion: broker-connected DEMO evaluation '
      + 'requires separate operator approval (P4/P5) and LIVE promotion '
      + 'remains out of scope for V2 research.'
      : 'No candidate demonstrates statistically credible positive '
      + 'after-cost expectancy with prediction-quality improvement on the '
      + 'untouched test partition. Broker-connected evaluation is NOT '
      + 'recommended from this phase; V2 remains research-only with no LIVE '
      + 'authority.',
  });
}

function runRhCampaign(userConfig = {}) {
  const cfg = defaultConfig(userConfig);
  const fixture = buildRhFixture({
    dataDir: cfg.dataDir, symbols: cfg.symbols, months: cfg.months,
    commissionPips: cfg.commissionPips,
  });
  const dataset = attachVolExpansionLabels(
    buildPredictionOpportunities(fixture), fixture,
  );
  const splits = splitRowsByTime(dataset.rows, cfg);

  const dirSpecs = directionModelSpecs(cfg);
  const regSpecs = regressionModelSpecs(cfg);
  const binaryTasks = Object.freeze([
    { task: 'direction', labelKey: 'up' },
    { task: 'trendContinuation', labelKey: 'cont' },
    { task: 'reversal', labelKey: 'rev' },
    { task: 'volExpansion', labelKey: 'volExp' },
  ]);

  // --- Layer A: walk-forward on dev; single-shot on val; single-shot on test ---
  const devWalkForward = {};
  const valEvaluation = {};
  const testEvaluation = {};
  for (const { task, labelKey } of binaryTasks) {
    if (task === 'volExpansion') {
      const rowsWithLabel = splits.dev.filter((r) => r.labels.volExp !== null);
      const valRows = splits.val.filter((r) => r.labels.volExp !== null);
      const testRows = splits.test.filter((r) => r.labels.volExp !== null);
      if (rowsWithLabel.length < 50 || valRows.length < 10 || testRows.length < 10) {
        devWalkForward[task] = null;
        valEvaluation[task] = null;
        testEvaluation[task] = null;
        continue;
      }
      devWalkForward[task] = evaluateBinaryTaskWalkForward(rowsWithLabel, { labelKey, specs: dirSpecs, nFolds: cfg.nFolds });
      valEvaluation[task] = evaluateBinaryTaskFinal(rowsWithLabel, valRows, { labelKey, specs: dirSpecs });
      testEvaluation[task] = evaluateBinaryTaskFinal(
        [...rowsWithLabel, ...valRows], testRows, { labelKey, specs: dirSpecs },
      );
    } else {
      devWalkForward[task] = evaluateBinaryTaskWalkForward(splits.dev, { labelKey, specs: dirSpecs, nFolds: cfg.nFolds });
      valEvaluation[task] = evaluateBinaryTaskFinal(splits.dev, splits.val, { labelKey, specs: dirSpecs });
      testEvaluation[task] = evaluateBinaryTaskFinal(
        [...splits.dev, ...splits.val], splits.test, { labelKey, specs: dirSpecs },
      );
    }
  }

  // Regression (expected return) task.
  const regressionDev = (function regressionWalkForward(devRows, { specs, nFolds }) {
    const splitsR = buildChronologicalSplits({ rows: devRows }, { nFolds });
    const pooled = new Map(specs.map((s) => [s.id, []]));
    const perFold = [];
    for (const fold of splitsR.folds) {
      const scaler = fitScaler(fold.train);
      const thresholds = regressionThresholds(fold.train);
      const lagMap = buildLagMap([...fold.train, ...fold.test], 5);
      const foldBlock = { fold: fold.fold, trainRows: fold.train.length, testRows: fold.test.length, models: {} };
      for (const spec of specs) {
        const model = spec.create();
        if (spec.id === 'ar-5') {
          model.fit(fold.train, { labelKey: 'fwdR' });
        } else {
          model.fit(fold.train, { labelKey: 'fwdR', scaler });
        }
        const rows = fold.test.map((row) => {
          if (spec.id === 'ar-5') {
            const lags = (lagMap.get(row) || []).slice(-5);
            if (lags.length < 5) {
              return { v: null, fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol };
            }
            return {
              v: model.predictFeatures(lags).value,
              fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol,
            };
          }
          const s = applyScaler(scaler, row.features);
          return {
            v: model.predict(s).value,
            fwdR: row.labels.fwdR, costR: row.labels.costR, symbol: row.symbol,
          };
        });
        const lb = layerBRegression(rows, thresholds);
        pooled.get(spec.id).push(...rows);
        foldBlock.models[spec.id] = Object.freeze({
          layerA: regressionLayerA(rows), layerB: tradesStats(lb.tradeRs),
        });
      }
      perFold.push(Object.freeze(foldBlock));
    }
    const summary = {};
    for (const spec of specs) {
      summary[spec.id] = Object.freeze({ layerA: regressionLayerA(pooled.get(spec.id)) });
    }
    return Object.freeze({ perFold: Object.freeze(perFold), pooledSummary: Object.freeze(summary) });
  })(splits.dev, { specs: regSpecs, nFolds: cfg.nFolds });

  const testRegression = evaluateRegressionFinal(
    [...splits.dev, ...splits.val], splits.test, { specs: regSpecs },
  );

  // --- Layer B on the untouched test (direction models, real costs) ---
  const trainAll = [...splits.dev, ...splits.val];
  const thresholds = breakevenThresholds(trainAll);
  const rowsWithPByModel = {};
  {
    const scaler = fitScaler(trainAll);
    for (const spec of dirSpecs) {
      const model = spec.create();
      model.fit(trainAll, { labelKey: 'up', scaler });
      rowsWithPByModel[spec.id] = splits.test.map((row) => {
        const s = applyScaler(scaler, row.features);
        return {
          p: model.predict(s).p, y: row.labels.up, symbol: row.symbol, t: row.t,
          fwdR: row.labels.fwdR, costR: row.labels.costR,
        };
      });
    }
  }
  const layerBByModel = layerBDirection(rowsWithPByModel, thresholds);
  const stability = stabilityBlocks(rowsWithPByModel, thresholds);

  // --- Cost sensitivity: high commission schedule ---
  const fixtureHigh = buildRhFixture({
    dataDir: cfg.dataDir, symbols: cfg.symbols, months: cfg.months,
    commissionPips: cfg.commissionPipsHigh,
  });
  const datasetHigh = buildPredictionOpportunities(fixtureHigh);
  const splitsHigh = splitRowsByTime(datasetHigh.rows, cfg);
  const thresholdsHigh = breakevenThresholds([...splitsHigh.dev, ...splitsHigh.val]);
  const rowsWithPByModelHigh = {};
  {
    const trainHigh = [...splitsHigh.dev, ...splitsHigh.val];
    const scaler = fitScaler(trainHigh);
    for (const spec of dirSpecs) {
      const model = spec.create();
      model.fit(trainHigh, { labelKey: 'up', scaler });
      rowsWithPByModelHigh[spec.id] = splitsHigh.test.map((row) => {
        const s = applyScaler(scaler, row.features);
        return {
          p: model.predict(s).p, y: row.labels.up, symbol: row.symbol, t: row.t,
          fwdR: row.labels.fwdR, costR: row.labels.costR,
        };
      });
    }
  }
  const layerBByModelHigh = layerBDirection(rowsWithPByModelHigh, thresholdsHigh);

  // --- Complexity vs value + gate ---
  const complexityRows = complexityVsValue(testEvaluation.direction, testRegression, dirSpecs, regSpecs);
  const gate = rhGate(complexityRows, layerBByModel);

  const stripRows = (evalObj) => {
    const out = {};
    for (const [modelId, block] of Object.entries(evalObj)) {
      const { rows, ...rest } = block;
      out[modelId] = Object.freeze({ ...rest });
    }
    return Object.freeze(out);
  };

  return Object.freeze({
    phase: 'RH real historical market intelligence campaign',
    campaignDate: '2026-11-28',
    config: Object.freeze({
      dataDir: cfg.dataDir, symbols: Object.freeze([...cfg.symbols]),
      months: Object.freeze([...cfg.months]),
      commissionPips: cfg.commissionPips, commissionPipsHigh: cfg.commissionPipsHigh,
      devEndSec: cfg.devEndSec, valEndSec: cfg.valEndSec, nFolds: cfg.nFolds,
      stumpsSmall: cfg.stumpsSmall, stumpsLarge: cfg.stumpsLarge,
    }),
    provenance: Object.freeze({
      sourceTag: 'PUBLIC_MARKET_DATA',
      description: 'HistData.com Generic ASCII tick archives (legitimately '
        + 'free; no subscription; no account), imported by the in-repo '
        + 'import_histdata_ticks.py into canonical UTC M1, aggregated '
        + 'through the PI-1 contract. Offline data directory; not part of '
        + 'the repository. Operator private broker-account records NOT used.',
      perSymbol: fixture.perSymbol,
    }),
    taskCaveats: TASK_CAVEATS,
    splits: splits.boundaries,
    layerSemantics: Object.freeze({
      layerA: 'prediction quality on the FULL common grid (identical '
        + 'outcome definitions; 100% coverage; the only layer where '
        + 'improvement claims may be made)',
      layerB: 'one identical standardized fixed-horizon policy for every '
        + 'candidate — direction-quality differences only, constant '
        + 'sizing, train-only breakeven thresholds, REAL measured spreads',
    }),
    devWalkForward: Object.freeze({
      direction: devWalkForward.direction.pooledSummary,
      trendContinuation: devWalkForward.trendContinuation.pooledSummary,
      reversal: devWalkForward.reversal.pooledSummary,
      volExpansion: devWalkForward.volExpansion ? devWalkForward.volExpansion.pooledSummary : null,
      perFoldDirection: devWalkForward.direction.perFold,
      regression: regressionDev.pooledSummary,
    }),
    valEvaluation: Object.freeze({
      direction: stripRows(valEvaluation.direction),
      trendContinuation: stripRows(valEvaluation.trendContinuation),
      reversal: stripRows(valEvaluation.reversal),
      volExpansion: valEvaluation.volExpansion ? stripRows(valEvaluation.volExpansion) : null,
    }),
    testEvaluation: Object.freeze({
      direction: stripRows(testEvaluation.direction),
      trendContinuation: stripRows(testEvaluation.trendContinuation),
      reversal: stripRows(testEvaluation.reversal),
      volExpansion: testEvaluation.volExpansion ? stripRows(testEvaluation.volExpansion) : null,
      regression: testRegression,
    }),
    layerBAfterCost: Object.freeze({
      baselineCommission: layerBByModel,
      highCommissionSensitivity: layerBByModelHigh,
      thresholdsBySymbol: Object.fromEntries(thresholds),
    }),
    stability: Object.freeze({
      perSymbol: stability.bySymbol,
      perMonth: stability.byMonth,
    }),
    complexityVsValue: complexityRows,
    gate,
    refusals: RH_CAMPAIGN_REFUSALS,
  });
}

module.exports = {
  RH_CAMPAIGN_REFUSALS,
  ACQUISITION_MONTHS,
  Z95_ONE_SIDED,
  runRhCampaign,
  attachVolExpansionLabels,
  splitRowsByTime,
};
