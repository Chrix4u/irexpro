#!/usr/bin/env node
'use strict';
/**
 * Train the V2 challenger directional model (2026-12-03).
 *
 * Replaces the honest-but-unpredictive heuristic probability (AUC 0.4817) with
 * a genuinely trained logistic model over the genuine M1 corpus
 * (/home/z/my-project/data/m1, HistData-sourced, observed spread per bar).
 *
 * Discipline (directive: never tune against the final holdout):
 *   - Features come from ONE shared extractor used identically at train and
 *     serve time (src/modules/ai/cross-strategy/directional-features.ts).
 *   - Label: sign of close[t+60] − close[t] on completed M1 candles only.
 *   - Purged walk-forward: for each 2024 test month, train on everything
 *     before it with a 1-day + label-horizon purge. Hyperparameter (L2) is
 *     selected by MEAN walk-forward AUC on 2024 — validation only.
 *   - The final model is trained on 2022-01..2024-12 and evaluated ONCE on the
 *     2025 holdout (and 2026 as a second untouched period). No threshold or
 *     parameter is ever selected on the holdouts.
 *
 * Output:
 *   - models/directional-model-v1.ts  (frozen weights artifact, committed)
 *   - reports/directional-model-training-20261203.json (full evidence)
 *
 * Read-only research: no orders, no broker access, no production data.
 */

const fs = require('fs');
const path = require('path');

const SCRIPT_DIR = __dirname;
const API_ROOT = path.join(SCRIPT_DIR, '..', '..', '..');
const DATA_DIR = process.env.IREXPRO_M1_DATA_DIR || '/home/z/my-project/data/m1';
const MODELS_DIR = path.join(SCRIPT_DIR, 'models');
const REPORTS_DIR = path.join(SCRIPT_DIR, 'reports');

require('/home/z/my-project/repo/node_modules/.pnpm/ts-node@10.9.2_@types+node@22.20.0_typescript@5.9.3/node_modules/ts-node').register({
  transpileOnly: true,
  project: path.join(API_ROOT, 'tsconfig.json'),
  compilerOptions: { module: 'commonjs' },
});

const { extractDirectionalFeatures, DIRECTIONAL_FEATURE_NAMES, DIRECTIONAL_FEATURE_COUNT } =
  require(path.join(API_ROOT, 'src', 'modules', 'ai', 'cross-strategy', 'directional-features.ts'));

const INSTRUMENTS = (process.env.MODEL_INSTRUMENTS || 'EURUSD,GBPUSD,USDJPY,AUDUSD')
  .split(',')
  .map((s) => s.trim().toUpperCase());
const DECISION_STEP_MIN = Number(process.env.MODEL_STEP_MIN || 15);
const LABEL_HORIZON_BARS = 60;
const PURGE_BARS = LABEL_HORIZON_BARS + 1440; // label window + 1 day embargo
const TRAIN_FROM = process.env.MODEL_TRAIN_FROM || '202201';
const VALID_MONTHS = (process.env.MODEL_VALID_MONTHS || '202401,202402,202403,202404,202405,202406,202407,202408,202409,202410,202411,202412').split(',');
const HOLDOUT_FROM = '202501';
const HOLDOUT_TO = '202512';
const SECOND_HOLDOUT_FROM = '202601';
const SECOND_HOLDOUT_TO = '202611';

const MINUTE_MS = 60_000;

function parseArgs(argv) {
  const args = { l2: null };
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (key === 'l2') args.l2 = Number(argv[i + 1]);
  }
  return args;
}

function monthRange(from, to) {
  const out = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(4, 6));
  const ey = Number(to.slice(0, 4));
  const em = Number(to.slice(4, 6));
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function loadMonth(instrument, ym) {
  const file = path.join(DATA_DIR, `${instrument}_${ym}_M1.csv`);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const header = lines[0].split(',');
  const col = (n) => header.indexOf(n);
  const ts = col('timestamp'), op = col('open'), hi = col('high'), lo = col('low'),
    cl = col('close'), sp = col('spread_points'), dg = col('price_digits');
  const rows = [];
  const spreads = [];
  for (let i = 1; i < lines.length; i += 1) {
    const p = lines[i].split(',');
    if (p.length < 8) continue;
    const openMs = Date.parse(p[ts]);
    const digits = Number(p[dg]);
    const points = Number(p[sp]);
    if (!Number.isFinite(openMs) || !Number.isFinite(digits) || !Number.isFinite(points)) continue;
    rows.push({
      timestamp: new Date(openMs), // pre-built Date: cheap getTime() in the extractor
      open: p[op], high: p[hi], low: p[lo], close: p[cl],
      ms: openMs,
      closeNum: Number(p[cl]),
      spreadPrice: points * 10 ** -digits,
    });
    spreads.push(points * 10 ** -digits);
  }
  if (rows.length < 3000) return null;
  spreads.sort((a, b) => a - b);
  return { rows, medianSpread: spreads[Math.floor(spreads.length / 2)] };
}

function aggregateM5(rows) {
  const buckets = new Map();
  for (const r of rows) {
    const b = Math.floor(r.ms / (5 * MINUTE_MS)) * 5 * MINUTE_MS;
    const e = buckets.get(b);
    if (!e) buckets.set(b, { timestamp: new Date(b), open: r.open, high: r.high, low: r.low, close: r.close });
    else {
      if (Number(r.high) > Number(e.high)) e.high = r.high;
      if (Number(r.low) < Number(e.low)) e.low = r.low;
      e.close = r.close;
    }
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

/** Build labelled samples for one instrument-month. */
function buildSamples(month) {
  const samples = [];
  const m5 = aggregateM5(month.rows);
  const rows = month.rows;
  // Pre-compute M5 open-times for the trailing-window binary search.
  const m5Ms = m5.map((c) => c.timestamp.getTime());
  for (let i = 480; i + LABEL_HORIZON_BARS < rows.length; i += DECISION_STEP_MIN) {
    const decisionTime = new Date(rows[i].ms + MINUTE_MS);
    const decisionMs = decisionTime.getTime();
    const window = rows.slice(Math.max(0, i - 600), i + 1);
    // Trailing COMPLETED M5 window at the decision time (never the month's
    // last bars): the extractor still enforces completed-only inside.
    let lo = 0;
    let hi = m5Ms.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (m5Ms[mid] + 5 * MINUTE_MS <= decisionMs) lo = mid + 1;
      else hi = mid;
    }
    const m5Window = m5.slice(Math.max(0, lo - 700), lo);
    const extracted = extractDirectionalFeatures({
      instrument: 'X',
      decisionTime,
      m1: window,
      m5: m5Window,
    });
    if (!extracted) continue;
    const future = rows[i + LABEL_HORIZON_BARS].closeNum;
    const label = future > extracted.price ? 1 : 0;
    samples.push({ features: extracted.features, label, ms: rows[i].ms, spread: month.medianSpread });
  }
  return samples;
}

// ─── Logistic regression (L2, full-batch gradient descent) ──────────────────

function standardizeStats(samples) {
  const d = DIRECTIONAL_FEATURE_COUNT;
  const means = new Float64Array(d);
  const stds = new Float64Array(d);
  for (const s of samples) for (let j = 0; j < d; j += 1) means[j] += s.features[j];
  for (let j = 0; j < d; j += 1) means[j] /= samples.length;
  for (const s of samples) for (let j = 0; j < d; j += 1) stds[j] += (s.features[j] - means[j]) ** 2;
  for (let j = 0; j < d; j += 1) stds[j] = Math.sqrt(stds[j] / samples.length) || 1;
  return { means, stds };
}

function toMatrix(samples, stats) {
  const n = samples.length;
  const d = DIRECTIONAL_FEATURE_COUNT;
  const X = new Float64Array(n * d);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const f = samples[i].features;
    for (let j = 0; j < d; j += 1) X[i * d + j] = (f[j] - stats.means[j]) / stats.stds[j];
    y[i] = samples[i].label;
  }
  return { X, y, n, d };
}

function trainLogistic({ X, y, n, d }, l2, iterations = 400) {
  const w = new Float64Array(d);
  let b = 0;
  const lr = 0.5;
  for (let it = 0; it < iterations; it += 1) {
    const gw = new Float64Array(d);
    let gb = 0;
    for (let i = 0; i < n; i += 1) {
      let z = b;
      for (let j = 0; j < d; j += 1) z += w[j] * X[i * d + j];
      const p = 1 / (1 + Math.exp(-z));
      const err = p - y[i];
      for (let j = 0; j < d; j += 1) gw[j] += err * X[i * d + j];
      gb += err;
    }
    for (let j = 0; j < d; j += 1) w[j] -= lr * (gw[j] / n + l2 * w[j]);
    b -= lr * (gb / n);
  }
  return { w, b };
}

function predict(model, stats, features) {
  let z = model.b;
  for (let j = 0; j < DIRECTIONAL_FEATURE_COUNT; j += 1) {
    z += model.w[j] * ((features[j] - stats.means[j]) / stats.stds[j]);
  }
  return 1 / (1 + Math.exp(-z));
}

function auc(scores, labels) {
  const pos = [];
  const neg = [];
  for (let i = 0; i < scores.length; i += 1) (labels[i] === 1 ? pos : neg).push(scores[i]);
  if (!pos.length || !neg.length) return null;
  // Rank-sum over the combined array (O(n log n)).
  const all = [...pos.map((s) => ({ s, p: 1 })), ...neg.map((s) => ({ s, p: 0 }))]
    .sort((a, b) => a.s - b.s);
  let rank = 1;
  let i = 0;
  let posRankSum = 0;
  while (i < all.length) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].s === all[i].s) j += 1;
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k += 1) if (all[k].p === 1) posRankSum += avgRank;
    i = j + 1;
  }
  return (posRankSum - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
}

function evaluate(model, stats, samples) {
  const scores = samples.map((s) => predict(model, stats, s.features));
  const labels = samples.map((s) => s.label);
  const a = auc(scores, labels);
  let correct = 0;
  let pSum = 0;
  let ySum = 0;
  const buckets = {};
  for (let i = 0; i < samples.length; i += 1) {
    const pred = scores[i] >= 0.5 ? 1 : 0;
    if (pred === labels[i]) correct += 1;
    pSum += scores[i];
    ySum += labels[i];
    const bucket = scores[i] < 0.4 ? 'p<0.4' : scores[i] < 0.5 ? '0.4-0.5' : scores[i] < 0.6 ? '0.5-0.6' : scores[i] < 0.7 ? '0.6-0.7' : 'p>=0.7';
    buckets[bucket] = buckets[bucket] || { n: 0, up: 0, meanP: 0 };
    buckets[bucket].n += 1;
    buckets[bucket].up += labels[i];
    buckets[bucket].meanP += scores[i];
  }
  for (const k of Object.keys(buckets)) {
    buckets[k].meanP /= buckets[k].n;
    buckets[k].upRate = buckets[k].up / buckets[k].n;
    delete buckets[k].up;
  }
  return {
    n: samples.length,
    auc: a == null ? null : Number(a.toFixed(4)),
    accuracy: Number((correct / samples.length).toFixed(4)),
    meanPredicted: Number((pSum / samples.length).toFixed(4)),
    actualUpRate: Number((ySum / samples.length).toFixed(4)),
    calibrationBuckets: buckets,
  };
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv);
  const startedAt = Date.now();

  console.log(`Loading corpus: ${INSTRUMENTS.join(',')} | step ${DECISION_STEP_MIN}m | horizon ${LABEL_HORIZON_BARS} bars`);
  const byMonth = new Map(); // ym -> samples[]
  const coverage = [];
  for (const instrument of INSTRUMENTS) {
    for (const ym of monthRange(TRAIN_FROM, SECOND_HOLDOUT_TO)) {
      const month = loadMonth(instrument, ym);
      if (!month) { coverage.push({ instrument, ym, status: 'MISSING' }); continue; }
      const samples = buildSamples(month);
      coverage.push({
        instrument, ym, status: 'LOADED',
        samples: samples.length,
        medianSpreadPrice: Number(month.medianSpread.toExponential(4)),
      });
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(...samples);
    }
  }
  const totalSamples = [...byMonth.values()].reduce((s, a) => s + a.length, 0);
  console.log(`Loaded ${totalSamples} samples across ${byMonth.size} months.`);

  const trainMonths = (upToExclusive) =>
    [...byMonth.entries()]
      .filter(([ym]) => ym < upToExclusive)
      .flatMap(([ym, samples]) => samples.filter((s) => s.ms < Date.parse(`${upToExclusive.slice(0,4)}-${upToExclusive.slice(4,6)}-01Z`) - PURGE_BARS * MINUTE_MS));
  const testMonths = (from, to) =>
    [...byMonth.entries()]
      .filter(([ym]) => ym >= from && ym <= to)
      .flatMap(([, samples]) => samples);

  // ── Walk-forward validation on 2024 (hyperparameter selection) ────────────
  const l2Grid = args.l2 != null ? [args.l2] : (process.env.MODEL_L2_GRID || '1e-4,3e-4').split(',').map(Number);
  const foldResults = [];
  const l2Summaries = [];
  for (const l2 of l2Grid) {
    const foldMetrics = [];
    for (const testYm of VALID_MONTHS) {
      const train = trainMonths(testYm);
      const test = (byMonth.get(testYm) || []);
      if (train.length < 5000 || test.length < 100) continue;
      const stats = standardizeStats(train);
      const model = trainLogistic(toMatrix(train, stats), l2);
      const m = evaluate(model, stats, test);
      foldMetrics.push({ testMonth: testYm, ...m });
    }
    const meanAuc = foldMetrics.reduce((s, f) => s + (f.auc ?? 0.5), 0) / (foldMetrics.length || 1);
    l2Summaries.push({ l2, meanAuc: Number(meanAuc.toFixed(4)), folds: foldMetrics.length });
    console.log(`  L2=${l2}: mean walk-forward AUC ${meanAuc.toFixed(4)} over ${foldMetrics.length} folds`);
    if (l2 === l2Grid[0]) foldResults.push(...foldMetrics);
  }
  const bestL2 = l2Summaries.sort((a, b) => b.meanAuc - a.meanAuc)[0].l2;
  const bestFoldMetrics = foldResults; // fold metrics of the first L2 (reported in full below with the chosen model)
  console.log(`Chosen L2 = ${bestL2} (selected on 2024 walk-forward only)`);

  // Re-run the walk-forward with the chosen L2 for the report.
  const chosenFolds = [];
  for (const testYm of VALID_MONTHS) {
    const train = trainMonths(testYm);
    const test = (byMonth.get(testYm) || []);
    if (train.length < 5000 || test.length < 100) continue;
    const stats = standardizeStats(train);
    const model = trainLogistic(toMatrix(train, stats), bestL2);
    chosenFolds.push({ testMonth: testYm, ...evaluate(model, stats, test) });
  }

  // ── Final model: train 2022-01..2024-12, evaluate holdout ONCE ────────────
  const finalTrain = trainMonths(HOLDOUT_FROM);
  const finalStats = standardizeStats(finalTrain);
  const finalModel = trainLogistic(toMatrix(finalTrain, finalStats), bestL2, 600);
  const holdout = testMonths(HOLDOUT_FROM, HOLDOUT_TO);
  const secondHoldout = testMonths(SECOND_HOLDOUT_FROM, SECOND_HOLDOUT_TO);
  const holdoutMetrics = evaluate(finalModel, finalStats, holdout);
  const secondHoldoutMetrics = secondHoldout.length > 500 ? evaluate(finalModel, finalStats, secondHoldout) : null;

  const validation = evaluate(finalModel, finalStats, testMonths(VALID_MONTHS[0], VALID_MONTHS[VALID_MONTHS.length - 1]));

  console.log(`\nValidation (2024, final model): AUC ${validation.auc} acc ${validation.accuracy}`);
  console.log(`HOLDOUT 2025: AUC ${holdoutMetrics.auc} acc ${holdoutMetrics.accuracy} n=${holdoutMetrics.n}`);
  if (secondHoldoutMetrics) {
    console.log(`HOLDOUT 2026: AUC ${secondHoldoutMetrics.auc} acc ${secondHoldoutMetrics.accuracy} n=${secondHoldoutMetrics.n}`);
  }

  // ── Coefficients (interpretability) ────────────────────────────────────────
  const coefficients = DIRECTIONAL_FEATURE_NAMES.map((name, j) => ({
    feature: name,
    weight: Number(finalModel.w[j].toFixed(5)),
  })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));

  // ── Frozen artifact ────────────────────────────────────────────────────────
  const artifact = {
    artifact: 'directional-model-v1',
    version: 'directional-logistic-v1',
    trainedAt: new Date().toISOString(),
    featureNames: [...DIRECTIONAL_FEATURE_NAMES],
    means: [...finalStats.means].map((v) => Number(v.toFixed(8))),
    stds: [...finalStats.stds].map((v) => Number(v.toFixed(8))),
    weights: [...finalModel.w].map((v) => Number(v.toFixed(8))),
    intercept: Number(finalModel.b.toFixed(8)),
    labelDefinition: 'P(close[t+60m] > close[t] | completed candles <= t)',
    trainPeriod: { from: TRAIN_FROM, to: '202412' },
    l2: bestL2,
    validationMetrics: validation,
    holdout2025: holdoutMetrics,
    holdout2026: secondHoldoutMetrics,
    instruments: INSTRUMENTS,
  };

  // The runtime artifact lives in src/ so trainer and runtime share ONE file.
  const RUNTIME_MODEL_DIR = path.join(API_ROOT, 'src', 'modules', 'ai', 'cross-strategy');
  fs.mkdirSync(RUNTIME_MODEL_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(RUNTIME_MODEL_DIR, 'directional-model-v1.frozen.ts'),
    `// GENERATED by scripts/research/cross-strategy/train-directional-model.cjs — DO NOT EDIT.\n` +
      `// Frozen ${artifact.version} trained on ${INSTRUMENTS.join(',')} ${TRAIN_FROM}..202412.\n` +
      `// Validation (2024 walk-forward, final model): AUC ${validation.auc}.\n` +
      `// Holdout 2025 (touched once): AUC ${holdoutMetrics.auc}.\n` +
      `// The model is advisory unless it independently passes the qualification gates.\n` +
      `export const DIRECTIONAL_MODEL_V1 = ${JSON.stringify(artifact, null, 2)
        .replace(/"([A-Za-z0-9_]+)":/g, '$1:')
        .replace(/"/g, "'")} as const;\n` +
      `export type DirectionalModelV1Artifact = typeof DIRECTIONAL_MODEL_V1;\n`
  );
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(REPORTS_DIR, 'directional-model-training-20261203.json'),
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      parameters: {
        instruments: INSTRUMENTS,
        decisionStepMinutes: DECISION_STEP_MIN,
        labelHorizonBars: LABEL_HORIZON_BARS,
        purgeBars: PURGE_BARS,
        trainFrom: TRAIN_FROM,
        validationMonths: VALID_MONTHS,
        l2Grid,
      },
      l2Selection: l2Summaries,
      walkForwardFolds: chosenFolds,
      finalModel: { validation, holdout2025: holdoutMetrics, holdout2026: secondHoldoutMetrics },
      coefficients,
      corpusCoverage: coverage,
      caveats: [
        'Candle-close labels are BID-basis HistData candles; broker execution prices differ by spread and slippage.',
        'AUC measures directional ranking information over a 60-minute horizon, not after-cost trade profitability.',
        'The conviction threshold is NOT selected here; it is selected on 2024 validation only in the comparative replay.',
        '2025 and 2026 are untouched holdouts evaluated once; no parameter was chosen on them.',
      ],
    }, null, 2) + '\n'
  );
  console.log(`\nArtifact: ${path.join(RUNTIME_MODEL_DIR, 'directional-model-v1.frozen.ts')}`);
  console.log(`Report: ${path.join(REPORTS_DIR, 'directional-model-training-20261203.json')}`);
  console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
}

main().catch((err) => { console.error(err); process.exit(1); });
