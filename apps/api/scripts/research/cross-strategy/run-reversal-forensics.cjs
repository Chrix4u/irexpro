#!/usr/bin/env node
'use strict';
/**
 * Confirmed-Reversal forensic runner (2026-12-02 V2 challenger directive,
 * section 3).
 *
 * Replays the V2 confirmed-reversal evaluator over genuine M1 history and
 * autopsies every signal: old-trend strength and exhaustion, higher-timeframe
 * opposition, premature/late entry evidence, cost share of losses, regime and
 * session, confidence calibration, and whether the opposing trend-continuation
 * evaluator recommended the opposite direction at the same decision time.
 *
 * Read-only market-data research. No order is placed, no ledger is read and no
 * parameter is tuned on the evaluated window.
 *
 * Usage:
 *   node apps/api/scripts/research/cross-strategy/run-reversal-forensics.cjs \
 *     [--instruments EURUSD,GBPUSD,USDJPY] [--start 2024-01] [--end 2024-06] \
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

const { runReversalForensics } = require(path.join(
  API_ROOT,
  'src',
  'modules',
  'ai',
  'replay',
  'reversal-forensics.ts',
));
const {
  incrementMonth,
  monthRange,
  monthBounds,
  loadInstrumentSeries,
} = require('./research-corpus.cjs');

function parseArgs(argv) {
  const args = {
    instruments: 'EURUSD,GBPUSD,USDJPY,AUDUSD',
    start: '2024-01',
    end: '2024-06',
    step: '15',
    out: null,
  };
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (key in args) args[key] = argv[i + 1];
  }
  return args;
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
  const coverage = [];
  for (const instrument of instruments) {
    const loaded = loadInstrumentSeries({
      instrument,
      months,
      warmupMonth: months.length > 0 ? undefined : undefined,
      dataDir: DATA_DIR,
    });
    coverage.push(...loaded.coverage);
    if (loaded.series) series.push(loaded.series);
  }
  if (series.length === 0) {
    console.error('No candle data loaded.');
    process.exit(1);
  }

  process.stdout.write(
    `Reversal forensics: ${series.length} instruments, window ${window.from}..${window.to}, step ${Number(args.step)}m\n`,
  );
  const startedAt = Date.now();
  const report = runReversalForensics({
    series,
    decisionStepMinutes: Number(args.step),
    horizonBars: 240,
    commissionPerLotRoundTurnUsd: 6,
    slippagePips: 0.3,
    lots: 1,
    window,
  });

  const output = { ...report, corpusCoverage: coverage, elapsedMs: Date.now() - startedAt };
  const outPath =
    args.out ||
    path.join(REPORT_DIR, `reversal-forensics-${args.start}-${args.end}.json`.replace(/-/g, '-'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);

  console.log(JSON.stringify(report.summary, null, 2));
  for (const finding of report.findings) console.log(`- ${finding}`);
  console.log(`Report: ${outPath}`);
}

main();
