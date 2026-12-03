#!/usr/bin/env node
'use strict';
/**
 * Continuation-feature ablation harness (2026-12-02 V2 challenger directive,
 * section 4: "Test the incremental predictive value of every new feature
 * through ablation experiments").
 *
 * For every decision on a chronological grid this harness measures whether the
 * continuation heuristic probability separates winning from losing forward
 * moves, and how that separation changes when ONE feature's weight is zeroed.
 * The metric is AUC: the probability that a randomly chosen winning move scores
 * higher than a randomly chosen losing move (0.5 = no information).
 *
 * Why AUC and not P&L: the heuristic probability is ADVISORY — it does not gate
 * authorization (a calibrated model is required before it may). Measuring its
 * incremental predictive value is the honest way to ablate a feature without
 * tuning the trading rules on the evaluated window.
 *
 * Read-only market-data research. No order is placed and no parameter of the
 * trading rules is changed.
 *
 * Usage:
 *   node apps/api/scripts/research/cross-strategy/run-feature-ablation.cjs \
 *     [--instruments EURUSD,GBPUSD] [--start 2024-01] [--end 2024-03] \
 *     [--step 15] [--out <path>]
 */

const fs = require('fs');
const path = require('path');

const SCRIPT_DIR = __dirname;
const API_ROOT = path.join(SCRIPT_DIR, '..', '..', '..');
const DATA_DIR = process.env.IREXPRO_M1_DATA_DIR || '/home/z/my-project/data/m1';
const REPORT_DIR = path.join(SCRIPT_DIR, 'reports');

require('ts-node').register({
  transpileOnly: true,
  project: path.join(API_ROOT, 'tsconfig.json'),
  compilerOptions: { module: 'commonjs' },
});

const { buildCrossStrategySnapshot } = require(path.join(
  API_ROOT,
  'src',
  'modules',
  'ai',
  'cross-strategy',
  'cross-strategy-snapshot.ts',
));
const { assessMarketRegime, REGIME_POLICY_V1 } = require(path.join(
  API_ROOT,
  'src',
  'modules',
  'ai',
  'cross-strategy',
  'market-regime.ts',
));
const {
  analyzeContinuation,
  CONTINUATION_POLICY_V1,
} = require(path.join(
  API_ROOT,
  'src',
  'modules',
  'ai',
  'cross-strategy',
  'continuation-intelligence.ts',
));
const { monthRange, monthBounds, loadInstrumentSeries } = require('./research-corpus.cjs');

const MINUTE_MS = 60_000;
const FORWARD_BARS = 60;

function parseArgs(argv) {
  const args = {
    instruments: 'EURUSD,GBPUSD',
    start: '2024-01',
    end: '2024-03',
    step: '15',
    out: null,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (key in args) args[key] = argv[i + 1];
  }
  return args;
}

function aggregateM1(m1, minutes) {
  const stepMs = minutes * MINUTE_MS;
  const buckets = new Map();
  for (const row of m1) {
    const openMs = new Date(row.timestamp).getTime();
    if (!Number.isFinite(openMs)) continue;
    const bucket = Math.floor(openMs / stepMs) * stepMs;
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const existing = buckets.get(bucket);
    if (!existing) buckets.set(bucket, { open, high, low, close });
    else {
      existing.high = Math.max(existing.high, high);
      existing.low = Math.min(existing.low, low);
      existing.close = close;
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([openMs, candle]) => ({
      timestamp: new Date(openMs),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    }));
}

function tailBefore(rows, decisionMs, count) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const openMs = new Date(rows[mid].timestamp).getTime();
    if (openMs <= decisionMs) low = mid + 1;
    else high = mid;
  }
  return rows.slice(Math.max(0, low - count), low);
}

/** AUC via rank sum (Mann-Whitney U / (n1*n2)); ties count half. */
function auc(scores, labels) {
  const positives = [];
  const negatives = [];
  for (let i = 0; i < scores.length; i += 1) {
    if (labels[i]) positives.push(scores[i]);
    else negatives.push(scores[i]);
  }
  if (positives.length === 0 || negatives.length === 0) return null;
  let wins = 0;
  for (const p of positives) {
    for (const n of negatives) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return wins / (positives.length * negatives.length);
}

const FEATURES = [
  'mtfAlignment',
  'momentumPersistence',
  'momentumAcceleration',
  'breakoutQuality',
  'pullbackHealth',
  'volatilityRegime',
];

function ablatedPolicy(feature) {
  return {
    ...CONTINUATION_POLICY_V1,
    weights: { ...CONTINUATION_POLICY_V1.weights, [feature]: 0 },
  };
}

function main() {
  const args = parseArgs(process.argv);
  const instruments = args.instruments.split(',').map((s) => s.trim().toUpperCase());
  const months = monthRange(args.start, args.end);
  const window = {
    from: monthBounds(months[0]).from,
    to: monthBounds(months[months.length - 1]).to,
  };

  const series = [];
  for (const instrument of instruments) {
    const loaded = loadInstrumentSeries({ instrument, months, dataDir: DATA_DIR });
    if (loaded.series) series.push(loaded.series);
  }
  if (series.length === 0) {
    console.error('No candle data loaded.');
    process.exit(1);
  }

  process.stdout.write(
    `Feature ablation: ${series.length} instruments, ${window.from}..${window.to}, step ${Number(args.step)}m\n`,
  );

  const policies = { full: CONTINUATION_POLICY_V1 };
  for (const feature of FEATURES) policies[`ablate_${feature}`] = ablatedPolicy(feature);

  const scores = Object.fromEntries(Object.keys(policies).map((key) => [key, []]));
  const labels = [];
  const fromMs = Date.parse(window.from);
  const toMs = Date.parse(window.to);
  const researchRegimePolicy = { ...REGIME_POLICY_V1, allowMissingSpreadEvidence: true };
  let decisions = 0;

  for (const item of series) {
    const { instrument, m1, spreadPrice } = item;
    const m5All = aggregateM1(m1, 5);
    const m15All = aggregateM1(m1, 15);
    const h1All = aggregateM1(m1, 60);
    const h4All = aggregateM1(m1, 240);

    for (let index = 480; index < m1.length - FORWARD_BARS; index += Number(args.step)) {
      const decisionTime = new Date(new Date(m1[index].timestamp).getTime() + MINUTE_MS);
      const decisionMs = decisionTime.getTime();
      if (decisionMs < fromMs || decisionMs >= toMs) continue;
      const candleWindow = m1.slice(Math.max(0, index - 480), index + 1);
      if (candleWindow.length < 480) continue;

      const snapshot = buildCrossStrategySnapshot({
        instrument,
        decisionTime,
        m1: candleWindow,
        m5: tailBefore(m5All, decisionMs, 160),
        m15: tailBefore(m15All, decisionMs, 120),
        h1: tailBefore(h1All, decisionMs, 120),
        h4: tailBefore(h4All, decisionMs, 120),
        provenance: 'BROKER_NATIVE',
        spreadEvidence: { spreadPrice, sampleCount: 30 },
      });
      if (!snapshot.features) continue;

      const forwardClose = Number(m1[index + FORWARD_BARS].close);
      const up = forwardClose > snapshot.features.price;
      const regime = assessMarketRegime(snapshot, researchRegimePolicy);
      decisions += 1;

      for (const side of ['BULLISH', 'BEARISH']) {
        const label = side === 'BULLISH' ? up : !up;
        for (const [key, policy] of Object.entries(policies)) {
          const analysis = analyzeContinuation(snapshot, side, regime, policy);
          const probability = analysis.features.continuationProbability;
          if (probability == null) continue;
          scores[key].push(probability);
          if (key === 'full') labels.push(label);
        }
      }
    }
  }

  // Every policy produced the same number of scored decisions in the same
  // order, so one label array aligns with every score array.
  const baseCounts = scores.full.length;
  for (const [key, list] of Object.entries(scores)) {
    if (list.length !== baseCounts) {
      console.error(`Score alignment broken for ${key}: ${list.length} vs ${baseCounts}`);
      process.exit(1);
    }
  }

  const fullAuc = auc(scores.full, labels);
  const ablations = FEATURES.map((feature) => {
    const ablatedAuc = auc(scores[`ablate_${feature}`], labels);
    return {
      feature,
      aucWithout: ablatedAuc == null ? null : Number(ablatedAuc.toFixed(4)),
      deltaAuc:
        ablatedAuc == null || fullAuc == null
          ? null
          : Number((fullAuc - ablatedAuc).toFixed(4)),
      verdict:
        ablatedAuc == null || fullAuc == null
          ? 'INSUFFICIENT_SAMPLE'
          : fullAuc - ablatedAuc > 0.005
            ? 'POSITIVE_INCREMENTAL_VALUE'
            : Math.abs(fullAuc - ablatedAuc) <= 0.005
              ? 'NO_MEASURABLE_INCREMENTAL_VALUE'
              : 'NEGATIVE_INCREMENTAL_VALUE',
    };
  }).sort((a, b) => (b.deltaAuc ?? -1) - (a.deltaAuc ?? -1));

  const report = {
    artifact: 'continuation-feature-ablation-v1',
    generatedAt: new Date().toISOString(),
    parameters: {
      instruments,
      window,
      decisionStepMinutes: Number(args.step),
      forwardBars: FORWARD_BARS,
      decisionsScored: baseCounts,
      decisions,
      policy: 'CONTINUATION_POLICY_V1',
    },
    fullPolicyAuc: fullAuc == null ? null : Number(fullAuc.toFixed(4)),
    ablations,
    caveats: [
      'The continuation probability is ADVISORY and does not gate authorization; a calibrated model is required before it may.',
      'AUC measures ranking information against the forward 60-bar move, not profitability after costs.',
      'A feature with no measurable incremental value here may still matter through the rule-based confirmation gates.',
      'Chronological single window; no parameter was fitted on this data.',
    ],
  };

  const outPath =
    args.out || path.join(REPORT_DIR, `continuation-ablation-${args.start}-${args.end}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Full-policy AUC: ${report.fullPolicyAuc} over ${baseCounts} scored sides`);
  for (const row of ablations) {
    console.log(
      `  ${row.feature}: AUC without=${row.aucWithout} delta=${row.deltaAuc} -> ${row.verdict}`,
    );
  }
  console.log(`Report: ${outPath}`);
}

main();
