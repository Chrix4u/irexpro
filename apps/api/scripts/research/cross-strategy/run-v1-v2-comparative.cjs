#!/usr/bin/env node
'use strict';
/**
 * V1 vs V2 matched comparative replay runner (2026-12-02 V2 challenger
 * directive, sections 7 and 9).
 *
 * Reads the GENUINE M1 candle corpus already present in this workspace
 * (HistData-sourced, one file per pair-month with the observed spread per
 * bar), reconstructs the identical market state for both engines at every
 * decision time, and writes a public-safe JSON report.
 *
 * What this script does NOT do:
 *   - It does not place, modify or simulate any live/demo broker order.
 *   - It does not read or publish any private ledger, credential or customer
 *     record.
 *   - It does not tune any parameter on the evaluated window: every policy
 *     constant is frozen and printed in the report manifest.
 *
 * Usage:
 *   node apps/api/scripts/research/cross-strategy/run-v1-v2-comparative.cjs \
 *     [--instruments EURUSD,GBPUSD,USDJPY,AUDUSD] \
 *     [--start 2024-01] [--foldEnd 2024-09] [--holdoutEnd 2024-12] \
 *     [--step 15] [--ablation none|mtfAlignment] [--max 100000] [--out <path>]
 */

const fs = require('fs');
const path = require('path');

const SCRIPT_DIR = __dirname;
const API_ROOT = path.join(SCRIPT_DIR, '..', '..', '..');
const DATA_DIR = process.env.IREXPRO_M1_DATA_DIR || '/home/z/my-project/data/m1';
const REPORT_DIR = path.join(SCRIPT_DIR, 'reports');

// Register TypeScript transpilation for the research engine import.
require('ts-node').register({
  transpileOnly: true,
  project: path.join(API_ROOT, 'tsconfig.json'),
  compilerOptions: { module: 'commonjs' },
});

const {
  runComparativeReplay,
  evaluateQualificationGates,
} = require(path.join(API_ROOT, 'src', 'modules', 'ai', 'replay', 'v1-v2-comparative-replay.ts'));

function parseArgs(argv) {
  const args = {
    instruments: 'EURUSD,GBPUSD,USDJPY,AUDUSD',
    start: '2024-01',
    foldEnd: '2024-09',
    holdoutEnd: '2024-12',
    step: '15',
    ablation: 'none',
    max: '100000',
    out: null,
    reverse: 'false',
  };
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (key in args) args[key] = argv[i + 1];
  }
  return args;
}

const {
  incrementMonth,
  decrementMonth,
  monthRange,
  monthBounds,
  loadInstrumentSeries,
} = require('./research-corpus.cjs');

function summarizeGates(report) {
  const gates = {};
  for (const engine of [
    'V1_PRODUCTION_ROUTE',
    'V2_CROSS_STRATEGY_ARBITER',
    'V2_TRAINED_MODEL_GATE',
  ]) {
    const foldMetrics = report.metrics[engine].WALK_FORWARD_FOLD;
    const folds = foldMetrics.byFold;
    const positiveFolds = folds.filter((fold) => fold.positive).length;
    const instruments = foldMetrics.byInstrument;
    const positiveInstruments = instruments.filter((row) => row.netPnlUsd > 0).length;
    const confidentTrades = foldMetrics.calibration.reduce(
      (sum, row) => sum + row.trades,
      0,
    );
    const confidenceShare =
      foldMetrics.simulatedTrades > 0 ? confidentTrades / foldMetrics.simulatedTrades : null;
    gates[engine] = evaluateQualificationGates({
      metrics: foldMetrics,
      positiveFoldRatio: folds.length > 0 ? positiveFolds / folds.length : 0,
      positiveInstrumentRatio:
        instruments.length > 0 ? positiveInstruments / instruments.length : 0,
      calibratedConfidenceShare: confidenceShare,
    }).map((gate) => ({
      ...gate,
      value: gate.value == null ? null : Number(gate.value.toFixed(4)),
    }));
  }
  return gates;
}

function main() {
  const args = parseArgs(process.argv);
  const instruments = args.instruments.split(',').map((s) => s.trim().toUpperCase());
  const step = Number(args.step);
  const maxDecisions = Number(args.max);
  const startedAt = Date.now();

  const foldMonths = monthRange(args.start, args.foldEnd);
  const holdoutStart = incrementMonth(foldMonths[foldMonths.length - 1]);
  // The holdout must be a STRICTLY LATER period than every fold. If the caller
  // asks for an empty holdout, use the single month after the last fold rather
  // than silently expanding the range.
  // Compare NORMALIZED month keys: a dashed caller value ("2024-12") must not
  // be string-compared against an undashed key ("202412").
  const normalizeMonth = (value) => String(value).replace('-', '');
  const requestedHoldoutEnd =
    normalizeMonth(args.holdoutEnd) > holdoutStart ? normalizeMonth(args.holdoutEnd) : holdoutStart;
  const holdoutMonths = monthRange(holdoutStart, requestedHoldoutEnd);
  const folds = foldMonths.map((ym) => ({ label: ym, ...monthBounds(ym) }));
  const holdout = {
    label: `${holdoutMonths[0]}..${holdoutMonths[holdoutMonths.length - 1]}`,
    from: monthBounds(holdoutMonths[0]).from,
    to: monthBounds(holdoutMonths[holdoutMonths.length - 1]).to,
  };

  // One warmup month before the study window supplies higher-timeframe
  // context only; its decision points fall outside every fold and are skipped.
  const warmupMonth = decrementMonth(foldMonths[0]);

  const series = [];
  const coverage = [];
  for (const instrument of instruments) {
    const loaded = loadInstrumentSeries({
      instrument,
      months: [...foldMonths, ...holdoutMonths],
      warmupMonth,
      dataDir: DATA_DIR,
    });
    coverage.push(...loaded.coverage);
    if (loaded.series) series.push(loaded.series);
  }

  if (series.length === 0) {
    console.error('No candle data loaded; check IREXPRO_M1_DATA_DIR.');
    process.exit(1);
  }

  const ablation = args.ablation !== 'none' ? args.ablation : null;
  process.stdout.write(
    `Running V1 vs V2 replay: ${series.length} instruments, folds ${folds[0].label}..${folds[folds.length - 1].label}, holdout ${holdout.label}, step ${step}m, ablation ${ablation ?? 'none'}\n`,
  );

  const report = runComparativeReplay(
    {
      series,
      decisionStepMinutes: step,
      horizonBars: 240,
      commissionPerLotRoundTurnUsd: 6,
      slippagePips: 0.3,
      lots: 1,
      walkForward: { folds, holdout },
      provenance: 'VERIFIED_THIRD_PARTY',
      ablationFeature: ablation,
    },
    {
      maxDecisionsPerInstrument: maxDecisions,
      pairedDirectionStudy: args.reverse === 'true',
      onProgress: (processed, total) => {
        process.stdout.write(`  progress ${processed}/${total}\r`);
      },
    },
  );
  process.stdout.write('\n');

  const gates = summarizeGates(report);
  const output = {
    ...report,
    corpusCoverage: coverage,
    pairedDirectionStudyCaveat: args.reverse === 'true'
      ? 'Offline paired subset only: assumed midpoint, fixed spread, exact once-per-side slippage, commission once, stop-first, excluded gaps/truncations; no swap or portfolio constraints.'
      : undefined,
    qualificationGates: gates,
    elapsedMs: Date.now() - startedAt,
  };

  const outPath =
    args.out ||
    path.join(
      REPORT_DIR,
      `v1-v2-comparative-${args.start}-${args.holdoutEnd}${ablation ? `-ablation-${ablation}` : ''}.json`,
    );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);

  for (const engine of [
    'V1_PRODUCTION_ROUTE',
    'V2_CROSS_STRATEGY_ARBITER',
    'V2_TRAINED_MODEL_GATE',
  ]) {
    const m = report.metrics[engine];
    const fold = m.WALK_FORWARD_FOLD;
    const hold = m.UNTOUCHED_HOLDOUT;
    console.log(
      `${engine}: fold trades=${fold.simulatedTrades} net=$${fold.netPnlUsd} PF=${fold.profitFactor} Sharpe=${fold.sharpeAnnualized} | holdout trades=${hold.simulatedTrades} net=$${hold.netPnlUsd} PF=${hold.profitFactor}`,
    );
    console.log(`  gates: ${gates[engine].map((g) => `${g.gate}=${g.pass}`).join(' ')}`);
  }
  console.log(`Report: ${outPath}`);
}

main();
