/**
 * IREX-ATI-001 §11 — Resource consumption benchmark: MHPE inference.
 *
 * Measures wall-clock latency and memory for the full 10-horizon forecast
 * grid in both tiers (PARAMETRIC fallback and the trained EMPIRICAL_GBT
 * bundle) on this 2-vCPU-class node — the same tier as the production
 * Lightworld VPS (docs/runbooks/production-deployment-vps-webuzo.md: 2 vCPU /
 * 4 GB minimum). The runtime budget per 5s tick across all positions is one
 * SHARED forecast per instrument-minute (§11) — this benchmark prices exactly
 * that unit.
 *
 * Usage:
 *   npx ts-node --transpile-only -O '{"module":"commonjs"}' scripts/ati-benchmark.ts \
 *     [--artifacts-dir artifacts/ati/models/mhpe] [--runs 1000]
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

import { AtiMhpeEngine } from '../src/modules/trading/ati/mhpe/mhpe-engine';
import { loadAtiMhpeModels } from '../src/modules/trading/ati/mhpe/mhpe-models';
import { ApgM1Candle } from '../src/modules/trading/apg/apg-contracts';

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

/** Deterministic pseudo-market series (seeded, reproducible). */
function series(bars: number, seed = 42): ApgM1Candle[] {
  let state = seed | 0;
  const rand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 10000) / 10000 - 0.5;
  };
  let price = 1.1;
  const out: ApgM1Candle[] = [];
  const t0 = Date.UTC(2026, 11, 21, 8, 0, 0);
  for (let i = 0; i < bars; i++) {
    const open = price;
    const close = price + rand() * 0.0004;
    out.push({
      bucketTime: new Date(t0 + i * 60_000),
      open,
      high: Math.max(open, close) + 0.00006,
      low: Math.min(open, close) - 0.00006,
      close,
      spreadClose: 0.00008,
      sampleCount: 12,
      positiveQuoteSampleCount: 12,
      lastQuoteSampleAt: new Date(t0 + i * 60_000),
      source: 'bench',
    });
    price = close;
  }
  return out;
}

function rssMb(): number {
  return process.memoryUsage().rss / 1024 / 1024;
}

function bench(label: string, engine: AtiMhpeEngine, runs: number): void {
  const candles = series(240);
  // Warmup (JIT + first-pass paths).
  for (let i = 0; i < 50; i++) {
    engine.forecast(
      'EURUSD',
      candles,
      new Date(Date.UTC(2026, 11, 21, 8, i + 1, 0)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    );
  }
  const rssBefore = rssMb();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) {
    // Distinct decision minutes so the shared-computation cache never hides
    // the per-minute cost (worst case: every forecast is a fresh minute).
    const iso = new Date(Date.UTC(2026, 11, 21, 8 + Math.floor(i / 60), (i % 60) + 1, 0))
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const f = engine.forecast('EURUSD', candles, iso);
    if (!f) throw new Error('benchmark: null forecast');
  }
  const t1 = process.hrtime.bigint();
  const totalMs = Number(t1 - t0) / 1e6;
  const rssAfter = rssMb();
  console.log(
    `${label}: ${runs} full 10-horizon forecasts in ${totalMs.toFixed(1)} ms ` +
      `(${(totalMs / runs).toFixed(3)} ms/forecast; ${(1000 / (totalMs / runs)).toFixed(0)} forecasts/s) ` +
      `RSS ${rssBefore.toFixed(0)}→${rssAfter.toFixed(0)} MB`,
  );
}

function main(): void {
  const runs = Number(flag('runs') ?? '1000');
  const artifactsDir = flag('artifacts-dir');
  console.log(
    `node ${process.version}; ${os.cpus().length} cores; ${rssMb().toFixed(0)} MB RSS at start`,
  );

  const parametric = new AtiMhpeEngine(null);
  bench('PARAMETRIC tier ', parametric, runs);

  if (artifactsDir) {
    const models = loadAtiMhpeModels(path.resolve(artifactsDir));
    const gbt = new AtiMhpeEngine(models);
    const artifactMb = (() => {
      let bytes = 0;
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = `${d}/${e.name}`;
          if (e.isDirectory()) walk(p);
          else bytes += fs.statSync(p).size;
        }
      };
      walk(path.resolve(artifactsDir));
      return bytes / 1024 / 1024;
    })();
    console.log(
      `artifact bundle on disk: ${artifactMb.toFixed(1)} MB (${Object.keys(models.registry.members).length} members, integrity-verified)`,
    );
    bench('EMPIRICAL_GBT tier', gbt, runs);
  }

  // Shared-computation cache behaviour: same instrument-minute across many
  // positions must be ~free after the first computation.
  const engine = artifactsDir
    ? new AtiMhpeEngine(loadAtiMhpeModels(path.resolve(artifactsDir)))
    : new AtiMhpeEngine(null);
  const candles = series(240);
  const iso = '2026-12-21T09:00:00Z';
  engine.forecast('EURUSD', candles, iso); // prime
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 10_000; i++) engine.forecast('EURUSD', candles, iso);
  const t1 = process.hrtime.bigint();
  console.log(
    `cached same-minute (shared across positions): ${(Number(t1 - t0) / 1e6 / 10_000).toFixed(6)} ms/lookup ` +
      `over 10,000 lookups`,
  );
}

main();
