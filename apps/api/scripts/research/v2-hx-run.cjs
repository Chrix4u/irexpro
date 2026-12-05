#!/usr/bin/env node
'use strict';
/**
 * V2 HX chunked campaign runner (directive 2026-11-29, HX-2..HX-9).
 *
 * Chunked, checkpointed execution over the five-year six-pair corpus
 * (2021-11 .. 2026-10 + fresh 2026-11 segment):
 *
 *   node v2-hx-run.cjs --symbol EURUSD [--data DIR] [--state DIR]
 *   node v2-hx-run.cjs --symbol GBPUSD ...
 *   node v2-hx-run.cjs --assemble [--state DIR]
 *
 * Per symbol: loads the canonical M1 month files through the audited RH
 * loader, builds the elapsed-time HX dataset (5 horizons), partitions by
 * outcome availability (synchronized UTC boundaries), evaluates every
 * (model x horizon) cell (walk-forward OOF + sealed val/test + fresh)
 * and writes a checkpoint JSON. --assemble pools the checkpoints,
 * applies the corrections, gates, and writes hx-results.json plus
 * usdjpy-fresh-diagnostic.json.
 *
 * The offline M1 directory is REQUIRED (real data is never in-repo).
 * Deterministic: identical inputs produce identical JSON.
 * Research-only; never order authority.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { buildRhFixture } = require('./v2-rh-data-loader.cjs');
const {
  buildHxDataset,
  defaultHxPartitionBoundaries,
  partitionByAvailability,
  synchronizedFoldBoundaries,
  HX_HORIZON_MINUTES,
} = require('./v2-hx-dataset.cjs');
const { evaluateHxCell, assembleHxCampaign } = require('./v2-hx-campaign.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const SYMBOLS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'];
const PIP = {
  EURUSD: 0.0001, GBPUSD: 0.0001, USDJPY: 0.01,
  AUDUSD: 0.0001, USDCAD: 0.0001, USDCHF: 0.0001,
};

function argValue(name, fallback) {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  return fallback;
}

function monthsOnDisk(dataDir, symbol) {
  // Security: never build a RegExp from command-line input (CodeQL
  // js/regexp-injection). Match by prefix/suffix and validate the month
  // component with a constant pattern instead.
  const prefix = `${symbol}_`;
  const suffix = '_M1.csv';
  return fs.readdirSync(dataDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix)
      && f.length === prefix.length + 6 + suffix.length
      && /^\d{6}$/.test(f.slice(prefix.length, prefix.length + 6)))
    .map((f) => f.slice(prefix.length, prefix.length + 6))
    .sort();
}

function utcSec(iso) {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / 1000);
}

function runSymbol(symbol, dataDir, stateDir, nFolds) {
  if (!SYMBOLS.includes(symbol)) {
    console.error('[hx-run] REFUSED: unsupported symbol %s (expected one of %s)',
      symbol, SYMBOLS.join(', '));
    process.exit(2);
  }
  const months = monthsOnDisk(dataDir, symbol);
  if (months.length === 0) {
    console.error('[hx-run] REFUSED: no M1 files for %s in %s', symbol, dataDir);
    process.exit(2);
  }
  console.log('[hx-run] %s: %d month files (%s .. %s)',
    symbol, months.length, months[0], months[months.length - 1]);

  const fixture = buildRhFixture({ dataDir, symbols: [symbol], months });
  const provenance = fixture.perSymbol[0];
  console.log('[hx-run] %s: %d M1 bars, measured median spread %s pips',
    symbol, provenance.m1Bars, provenance.measuredSpread.medianSpreadPips.toFixed(2));

  const dataset = buildHxDataset(fixture, { horizons: HX_HORIZON_MINUTES });
  console.log('[hx-run] %s: %d hourly decision rows', symbol, dataset.rows.length);

  const boundaries = defaultHxPartitionBoundaries();
  const partitions = partitionByAvailability(dataset, boundaries);
  const foldBoundaries = synchronizedFoldBoundaries(
    utcSec('2021-11-01'), boundaries.devEnd, nFolds,
  );
  const entryPrice = dataset.rows[Math.floor(dataset.rows.length / 2)].entryPrice;

  const cells = [];
  for (const h of HX_HORIZON_MINUTES) {
    const parts = partitions[h];
    const cell = evaluateHxCell({
      symbol,
      horizonMinutes: h,
      devRows: parts.dev,
      valRows: parts.val,
      testRows: parts.test,
      freshRows: parts.fresh,
      nFolds,
      foldBoundaries,
      measuredSpreadPips: provenance.measuredSpread.medianSpreadPips,
      pip: PIP[symbol],
      entryPrice,
    });
    cells.push(cell);
    console.log('[hx-run] %s h=%dm: dev=%d val=%d test=%d fresh=%d',
      symbol, h, parts.dev.length, parts.val.length, parts.test.length, parts.fresh.length);
  }

  const checkpoint = {
    symbol,
    months: Object.freeze(months),
    provenance,
    boundaries,
    foldBoundaries,
    partitions: {
      dev: partitions[HX_HORIZON_MINUTES[0]].dev.length,
      val: partitions[HX_HORIZON_MINUTES[0]].val.length,
      test: partitions[HX_HORIZON_MINUTES[0]].test.length,
      fresh: partitions[HX_HORIZON_MINUTES[0]].fresh.length,
    },
    cells,
  };
  const out = path.join(stateDir, `symbol-${symbol}.json`);
  fs.writeFileSync(out, `${JSON.stringify(checkpoint, null, 1)}\n`);
  console.log('[hx-run] checkpoint: %s (%d bytes)',
    path.relative(repoRoot, out), fs.statSync(out).size);
}

function runAssemble(stateDir) {
  const perSymbolCells = [];
  const provenance = [];
  for (const symbol of SYMBOLS) {
    const p = path.join(stateDir, `symbol-${symbol}.json`);
    if (!fs.existsSync(p)) {
      console.error('[hx-run] REFUSED: missing checkpoint %s', p);
      process.exit(2);
    }
    const checkpoint = JSON.parse(fs.readFileSync(p, 'utf8'));
    perSymbolCells.push(...checkpoint.cells);
    provenance.push({
      symbol: checkpoint.symbol,
      months: checkpoint.months.length,
      m1Bars: checkpoint.provenance.m1Bars,
      measuredSpreadPips: checkpoint.provenance.measuredSpread.medianSpreadPips,
    });
  }

  const assembled = assembleHxCampaign(perSymbolCells);
  const results = {
    scenario: 'HX_ELAPSED_TIME_CAMPAIGN',
    runDate: '2026-11-29',
    corpus: {
      span: '2021-11 .. 2026-10 (60 months) + fresh 2026-11 segment',
      symbols: SYMBOLS,
      horizons: HX_HORIZON_MINUTES,
      provenance,
    },
    assembled,
  };
  const outResults = path.join(stateDir, 'hx-results.json');
  const json = JSON.stringify(results, null, 1);
  fs.writeFileSync(outResults, `${json}\n`);
  const sha = crypto.createHash('sha256').update(json).digest('hex');
  console.log('[hx-run] artifact: %s', path.relative(repoRoot, outResults));
  console.log('[hx-run] bytes: %d sha256: %s', Buffer.byteLength(json), sha);

  // USDJPY fresh-unseen diagnostic (directive 6).
  const usdjpy = perSymbolCells
    .filter((c) => c.symbol === 'USDJPY')
    .map((c) => ({
      horizonMinutes: c.horizonMinutes,
      models: Object.fromEntries(Object.entries(c.models).map(([id, m]) => [
        id,
        {
          fresh: m.fresh && m.fresh.trades ? {
            n: m.fresh.n,
            auc: m.fresh.auc ? m.fresh.auc.auc : null,
            baseline: m.fresh.trades.baseline,
          } : null,
          test: m.test && m.test.trades ? {
            auc: m.test.auc ? m.test.auc.auc : null,
            baseline: m.test.trades.baseline,
          } : null,
        },
      ])),
    }));
  const diagnostic = {
    scenario: 'USDJPY_FRESH_UNSEEN_DIAGNOSTIC',
    runDate: '2026-11-29',
    question: 'Does the RH-phase USDJPY advantage replicate on the fresh 2026-11 segment the campaign never trains or tunes on?',
    trainingPool: 'all rows with outcome availability <= 2026-11-01 (the already-evaluated test partition is never optimized against)',
    rhPhaseReference: {
      testAuc: 0.5185,
      testAucNote: 'RH phase (2026-09..2026-10 test partition, 12-month corpus)',
    },
    cells: usdjpy,
  };
  const outDiag = path.join(stateDir, 'usdjpy-fresh-diagnostic.json');
  const diagJson = JSON.stringify(diagnostic, null, 1);
  fs.writeFileSync(outDiag, `${diagJson}\n`);
  const diagSha = crypto.createHash('sha256').update(diagJson).digest('hex');
  console.log('[hx-run] artifact: %s', path.relative(repoRoot, outDiag));
  console.log('[hx-run] bytes: %d sha256: %s', Buffer.byteLength(diagJson), diagSha);

  const gate = assembled.gate;
  console.log('[hx-run] gate: %s (anyFamilyPass=%s usdjpyFreshReplicated=%s)',
    gate.recommendation, gate.anyFamilyPass, gate.usdjpyFreshReplicated);
  for (const c of assembled.pooled.testCells) {
    if (c.modelId === 'logistic-l2') {
      const fmt = (v) => (v === null || v === undefined ? 'null' : v.toFixed(4));
      console.log('[hx-run] test %s h=%dm meanR=%s ci=[%s, %s] holmP=%s pass=%s',
        c.cell.symbol, c.cell.horizonMinutes,
        c.stats.meanR === null ? 'null' : c.stats.meanR.toFixed(4),
        c.stats.ci95 === null ? 'null' : fmt(c.stats.ci95[0]),
        c.stats.ci95 === null ? 'null' : fmt(c.stats.ci95[1]),
        c.holmAdjustedP === null ? 'null' : c.holmAdjustedP.toFixed(4),
        c.passesFamilywise);
    }
  }
  console.log('[hx-run] done.');
}

function main() {
  const dataDir = argValue('data', '/home/z/my-project/data/m1');
  const stateDir = argValue('state', path.join(repoRoot, 'runs', 'v2-hx-campaign-20261129'));
  const symbol = argValue('symbol', null);
  const assemble = process.argv.includes('--assemble');
  const nFolds = Number(argValue('folds', '5'));

  if (!assemble && !symbol) {
    console.error('usage: node v2-hx-run.cjs --symbol EURUSD | --assemble');
    process.exit(2);
  }
  fs.mkdirSync(stateDir, { recursive: true });

  if (assemble) {
    runAssemble(stateDir);
    return;
  }
  if (!fs.existsSync(dataDir)) {
    console.error('[hx-run] REFUSED: data directory not found: %s', dataDir);
    process.exit(2);
  }
  runSymbol(symbol.toUpperCase(), dataDir, stateDir, nFolds);
}

main();
