/* IREX-APG-006 — F6B stop-priced fill sensitivity study (research script).
 *
 * RESEARCH TOOLING — NOT the pinned engine. The pinned engine
 * (apps/api/scripts/apg-replay-v2.ts, sha256-pinned by the frozen doc-19
 * protocol) is NOT modified by this file and this file must never be run
 * against the doc-19 fresh window. It operates on ALREADY-CONSUMED corpora
 * only (DEV = APG-003 fresh window, EVAL = ATI-001 R2 eval window).
 *
 * QUESTION (independent investigation, instruction item 6): the engine
 * prices F6B's (and C15's / TD30's) trail exit as a BARRIER fill at the
 * trailing-stop level of the confirmation bar:
 *   fillExit(key, m, 'ATR_TRAIL_CONF_3', rOf(stop))            // F6B
 *   fillExit(key, m, 'ATR_TRAIL_1.5', rOf(stop))               // C15
 * At the 3rd consecutive breaching close the close is BY DEFINITION beyond
 * the stop, so the market has ALREADY traded through the stop level when
 * the exit fires; a stop-touch fill at the (current) stop level is the
 * OPTIMISTIC end of the plausible fill range. The engine's own non-barrier
 * exits fill at the NEXT bar's open (fillExit barrierR=null branch).
 *
 * Fill models (the trail exit ONLY; broker SL/TP fills stay engine-identical
 * in every model so the study isolates exactly one assumption):
 *   F0_ENGINE_STOP    barrier fill at the confirmation bar's stop (engine parity)
 *   F1_CONFIRM_CLOSE  market exit at the confirmation bar's close
 *   F2_NEXT_OPEN      fill at the next bar's open (engine's own non-barrier path)
 *   F3_NEXT_OPEN_SLIP F2 plus 0.2 pips EXTRA adverse slippage (conservative stack)
 *
 * Policies: C15 (first breaching close, engine trail-loop order: breach
 * takes precedence over barriers on the same bar — engine parity), TD30
 * (TIME_K k=1.5→1.0@30m, barriers first — research-script parity), F6B
 * (C15_CONF conf=3, barriers first — engine parity). Per-bar semantics are
 * mirrored bar-for-bar from apg-replay-v2.ts (barriers → ATR window → peak
 * → trail) and apg006-profit-preservation-replay.ts (TD30).
 *
 * Usage:
 *   node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
 *     -O '{"module":"commonjs"}' apps/api/scripts/apg006s-f6b-fill-sensitivity.ts \
 *     --input lifecycles.jsonl --label DEV --summary out.json \
 *     [--cost-scale 1]
 *
 * Outputs a deterministic JSON summary: per policy × model stats, paired
 * F6B−C15 / TD30−F6B deltas WITHIN each model, and F6B model deltas
 * (F1−F0, F2−F0, F3−F0) with seeded bootstrap CI95 (10,000 iterations).
 */
import * as fs from 'fs';

// ── cost model (mirrored from apg-replay-v2.ts; constants kept equal) ──────
const INSTRUMENT_SPREAD_PIPS: Record<string, number> = {
  EURUSD: 0.6,
  GBPUSD: 0.9,
  USDJPY: 0.7,
  AUDUSD: 0.8,
  USDCAD: 1.0,
  USDCHF: 1.1,
};
const EXIT_SLIPPAGE_PIPS = 0.2;
const COMMISSION_R = 0.02;
const DECISION_COST_FALLBACK_R = 0.08;
const EXTRA_ADVERSE_SLIP_PIPS = 0.2; // F3 only

let COST_SCALE = 1;

function pipSize(instrument: string): number {
  return instrument.includes('JPY') ? 0.01 : 0.0001;
}

function exitCostR(instrument: string, stopDistancePrice: number): number {
  const spreadPips = (INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0) * COST_SCALE;
  const pip = pipSize(instrument);
  const exitLegPrice = (spreadPips / 2 + EXIT_SLIPPAGE_PIPS * COST_SCALE) * pip;
  if (stopDistancePrice <= 0) return DECISION_COST_FALLBACK_R * COST_SCALE;
  return Math.max(0.03, exitLegPrice / stopDistancePrice + COMMISSION_R * COST_SCALE);
}

// ── fill models ─────────────────────────────────────────────────────────────
type FillModel = 'F0_ENGINE_STOP' | 'F1_CONFIRM_CLOSE' | 'F2_NEXT_OPEN' | 'F3_NEXT_OPEN_SLIP';
const MODELS: FillModel[] = [
  'F0_ENGINE_STOP',
  'F1_CONFIRM_CLOSE',
  'F2_NEXT_OPEN',
  'F3_NEXT_OPEN_SLIP',
];

// ── input ───────────────────────────────────────────────────────────────────
interface Candle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
}
interface Lifecycle {
  lifecycleId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit?: number | null;
  openedAtISO: string;
  candles: Candle[];
}
interface Outcome {
  policy: string;
  model: FillModel;
  lifecycleId: string;
  exitR: number | null;
  reason: string;
  minute: number;
}

function parseArgs(): { input: string; label: string; summary: string; dump: string | null } {
  const a = process.argv;
  const get = (k: string): string | undefined => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const input = get('--input');
  const label = get('--label') ?? 'WINDOW';
  const summary = get('--summary');
  const dump = get('--dump-outcomes') ?? null;
  if (!input || !summary) {
    console.error(
      'usage: ... --input lifecycles.jsonl --label L --summary out.json [--dump-outcomes o.jsonl]',
    );
    process.exit(2);
  }
  return { input, label, summary, dump };
}

const POLICIES = ['C15', 'TD30', 'F6B'] as const;
type Policy = (typeof POLICIES)[number];

interface PState {
  exited: boolean;
  exitR: number | null;
  reason: string;
  minute: number;
  breachBars: number;
}

function runLifecycle(life: Lifecycle, model: FillModel): Record<Policy, Outcome> {
  const sign = life.direction === 'BUY' ? 1 : -1;
  const distance = Math.abs(life.entryPrice - life.stopLoss);
  const exitCost = exitCostR(life.instrument, distance);
  const pip = pipSize(life.instrument);
  const n = life.candles.length;
  const st = Object.fromEntries(
    POLICIES.map((p) => [
      p,
      { exited: false, exitR: 0, reason: '', minute: -1, breachBars: 0 } as PState,
    ]),
  ) as Record<Policy, PState>;
  const peakPrice: Record<Policy, number> = {
    C15: life.direction === 'BUY' ? -Infinity : Infinity,
    TD30: life.direction === 'BUY' ? -Infinity : Infinity,
    F6B: life.direction === 'BUY' ? -Infinity : Infinity,
  };

  const rOf = (price: number): number =>
    ((price - life.entryPrice) * sign) / Math.max(1e-9, distance);

  const finish = (p: Policy, m: number, reason: string, fillR: number): void => {
    st[p].exited = true;
    st[p].exitR = Number((fillR - exitCost).toFixed(4));
    st[p].reason = reason;
    st[p].minute = m;
  };
  const finishNull = (p: Policy, reason: string): void => {
    st[p].exited = true;
    st[p].exitR = null; // engine parity: RUN_TO_END carries exitR = null (counts 0R)
    st[p].reason = reason;
  };

  /** Trail-signal exit at minute m, priced by the active fill model.
   *  Broker SL/TP fills are engine-identical in every model (see header). */
  const trailExit = (
    p: Policy,
    m: number,
    reason: string,
    stopPrice: number,
    raw: Candle,
  ): void => {
    let fillR: number;
    switch (model) {
      case 'F0_ENGINE_STOP':
        fillR = rOf(stopPrice);
        break;
      case 'F1_CONFIRM_CLOSE':
        fillR = rOf(raw.c);
        break;
      case 'F2_NEXT_OPEN': {
        const next = life.candles[m + 1];
        fillR = next ? rOf(next.o) : rOf(life.candles[n - 1].c);
        break;
      }
      case 'F3_NEXT_OPEN_SLIP': {
        const next = life.candles[m + 1];
        const base = next ? next.o : life.candles[n - 1].c;
        // extra 0.2 pips ADVERSE on top of the standard exit-leg cost
        const slipped =
          life.direction === 'BUY'
            ? base - EXTRA_ADVERSE_SLIP_PIPS * pip
            : base + EXTRA_ADVERSE_SLIP_PIPS * pip;
        fillR = rOf(slipped);
        break;
      }
    }
    finish(p, m, reason, fillR);
  };

  const tpR =
    life.takeProfit != null
      ? Math.abs(life.takeProfit - life.entryPrice) / Math.max(1e-9, distance)
      : Infinity;

  for (let m = 0; m < n; m++) {
    const raw = life.candles[m];
    const currentR = distance > 0 ? ((raw.c - life.entryPrice) * sign) / distance : 0;
    const hitTp =
      life.takeProfit != null &&
      (life.direction === 'BUY' ? raw.h >= life.takeProfit : raw.l <= life.takeProfit);
    const hitSl = life.direction === 'BUY' ? raw.l <= life.stopLoss : raw.h >= life.stopLoss;

    for (const p of POLICIES) {
      const s = st[p];
      if (s.exited) continue;

      // ── broker barriers. C15 mirrors the engine's trail-loop order (the
      //    breach check is evaluated BEFORE the barriers — see
      //    apg-replay-v2.ts trail loop); TD30/F6B mirror the engine's
      //    F-family / research-script order (barriers first). This exact
      //    asymmetry is part of engine parity.
      if (p !== 'C15') {
        if (currentR <= -1 || hitSl) {
          finish(p, m, 'STOP', -1);
          continue;
        }
        if (hitTp) {
          finish(p, m, 'TP', tpR);
          continue;
        }
      }

      // ── ATR window + running peak (engine order: after barriers)
      const window = life.candles.slice(Math.max(0, m - 14), m + 1);
      const atr = window.reduce((a, c) => a + (c.h - c.l), 0) / Math.max(1, window.length);
      peakPrice[p] =
        life.direction === 'BUY' ? Math.max(peakPrice[p], raw.h) : Math.min(peakPrice[p], raw.l);
      const k = p === 'TD30' ? (m >= 30 ? 1.0 : 1.5) : 1.5;
      const stopPrice = life.direction === 'BUY' ? peakPrice[p] - k * atr : peakPrice[p] + k * atr;
      const breach =
        m >= 14 && (life.direction === 'BUY' ? raw.c <= stopPrice : raw.c >= stopPrice);

      if (p === 'C15') {
        // engine trail loop: breach first, then barriers (parity asymmetry)
        if (breach) {
          trailExit(p, m, `ATR_TRAIL_${k}`, stopPrice, raw);
        } else if (currentR <= -1 || hitSl) {
          finish(p, m, 'STOP', -1);
        } else if (hitTp) {
          finish(p, m, 'TP', tpR);
        }
        continue;
      }
      if (p === 'TD30') {
        if (breach) trailExit(p, m, `TIME_TRAIL_${k}@30`, stopPrice, raw);
        continue;
      }
      // F6B — C15_CONF conf=3 (engine parity)
      s.breachBars = breach ? s.breachBars + 1 : 0;
      if (s.breachBars >= 3) {
        trailExit(p, m, 'ATR_TRAIL_CONF_3', stopPrice, raw);
      }
    }
  }

  // run-to-end fallback (engine parity: exitR = null, reason RUN_TO_END)
  for (const p of POLICIES) {
    if (!st[p].exited) finishNull(p, 'RUN_TO_END');
  }
  const out = {} as Record<Policy, Outcome>;
  for (const p of POLICIES) {
    out[p] = {
      policy: p,
      model,
      lifecycleId: life.lifecycleId,
      exitR: st[p].exitR,
      reason: st[p].reason,
      minute: st[p].minute,
    };
  }
  return out;
}

// ── statistics ──────────────────────────────────────────────────────────────
function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
function stats(rs: number[]): Record<string, number> {
  const wins = rs.filter((r) => r > 0).length;
  const gains = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const losses = rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  return {
    n: rs.length,
    meanR: Number(mean(rs).toFixed(4)),
    medianR: Number(median(rs).toFixed(4)),
    winRate: Number((wins / Math.max(1, rs.length)).toFixed(4)),
    profitFactor: Number((losses === 0 ? Infinity : gains / Math.abs(losses)).toFixed(4)),
  };
}
const rOr0 = (o: Outcome): number => o.exitR ?? 0; // engine aggregation parity (exitR ?? 0)
/** Deterministic seeded bootstrap CI95 of the mean paired delta. */
function bootstrapDelta(
  a: number[],
  b: number[],
  seed = 20261226,
  iters = 10000,
): Record<string, unknown> {
  if (a.length !== b.length || a.length === 0) throw new Error('paired bootstrap length mismatch');
  const d = a.map((x, i) => x - b[i]);
  let s = seed >>> 0;
  const rnd = (): number => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const means: number[] = [];
  for (let i = 0; i < iters; i++) {
    let acc = 0;
    for (let j = 0; j < d.length; j++) acc += d[Math.floor(rnd() * d.length)];
    means.push(acc / d.length);
  }
  means.sort((x, y) => x - y);
  return {
    n: d.length,
    meanDelta: Number(mean(d).toFixed(4)),
    ci95: [
      Number(means[Math.floor(0.025 * iters)].toFixed(4)),
      Number(means[Math.ceil(0.975 * iters) - 1].toFixed(4)),
    ],
  };
}

// ── main ────────────────────────────────────────────────────────────────────
function main(): void {
  const { input, label, summary, dump } = parseArgs();
  const csIdx = process.argv.indexOf('--cost-scale');
  if (csIdx >= 0) COST_SCALE = Number(process.argv[csIdx + 1]) || 1;

  const lives: Lifecycle[] = fs
    .readFileSync(input, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Lifecycle);

  const outcomes: Outcome[] = [];
  for (const life of lives) {
    for (const model of MODELS) {
      const res = runLifecycle(life, model);
      for (const p of POLICIES) outcomes.push(res[p]);
    }
  }

  const byModel: Record<string, Record<string, Record<string, number>>> = {};
  const exits: Record<string, Record<string, number>> = {};
  const arrs: Record<string, Record<string, number[]>> = {};
  for (const model of MODELS) {
    byModel[model] = {};
    exits[model] = {};
    arrs[model] = {};
    for (const p of POLICIES) {
      const rows = outcomes.filter((o) => o.model === model && o.policy === p);
      byModel[model][p] = stats(rows.map(rOr0));
      arrs[model][p] = rows.map(rOr0);
      exits[model][p] = rows.filter(
        (o) => o.reason.startsWith('ATR_TRAIL') || o.reason.startsWith('TIME_TRAIL'),
      ).length;
    }
  }

  const paired: Record<string, unknown> = {};
  for (const model of MODELS) {
    paired[`${model}:F6B-C15`] = bootstrapDelta(arrs[model].F6B, arrs[model].C15);
    paired[`${model}:TD30-F6B`] = bootstrapDelta(arrs[model].TD30, arrs[model].F6B);
  }
  for (const m of ['F1_CONFIRM_CLOSE', 'F2_NEXT_OPEN', 'F3_NEXT_OPEN_SLIP'] as const) {
    paired[`F6B:${m}-F0`] = bootstrapDelta(arrs[m].F6B, arrs.F0_ENGINE_STOP.F6B);
    paired[`C15:${m}-F0`] = bootstrapDelta(arrs[m].C15, arrs.F0_ENGINE_STOP.C15);
    paired[`TD30:${m}-F0`] = bootstrapDelta(arrs[m].TD30, arrs.F0_ENGINE_STOP.TD30);
  }

  const out = {
    study: 'apg006s-f6b-fill-sensitivity',
    researchOnly: true,
    pinnedEngineUntouched: 'apps/api/scripts/apg-replay-v2.ts (sha256 f0fec3a0…, doc 19 pin)',
    window: label,
    input,
    costScale: COST_SCALE,
    fillModels: MODELS,
    note: 'Research-only sensitivity study on ALREADY-CONSUMED windows; broker SL/TP fills engine-identical in every model; the study isolates the trail-exit fill assumption only. NOT part of the frozen doc-19 protocol; must never run on the doc-19 fresh window.',
    perModel: byModel,
    trailExitCounts: exits,
    pairedDeltas: paired,
  };
  fs.writeFileSync(summary, JSON.stringify(out, null, 2) + '\n');
  if (dump) {
    fs.writeFileSync(
      dump,
      outcomes.map((o) => JSON.stringify({ window: label, ...o })).join('\n') + '\n',
    );
  }
  // console digest
  for (const model of MODELS) {
    const f6 = byModel[model].F6B;
    console.log(
      `${model.padEnd(18)} F6B meanR=${f6.meanR} (trail exits: ${exits[model].F6B})  C15=${byModel[model].C15.meanR}  TD30=${byModel[model].TD30.meanR}`,
    );
  }
}

main();
