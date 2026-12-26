/**
 * IREX-APG-006 §5 — Profit-preservation challenger study (RESEARCH ONLY).
 *
 * Investigates whether APG can more effectively preserve accumulated floating
 * profit before a significant reversal. Harness-side SHADOW research: NO
 * production code change, NO execution authority, NO qualification claim.
 *
 * Design discipline (pre-registered):
 *   * Every challenger parameter is an a priori ROUND number, fixed before any
 *     run; there is no grid search. The battery is the whole search space.
 *   * Walk-forward: DEV = APG-003 fresh window (35 lifecycles), EVAL = the
 *     ATI-001 R2 eval window (45 lifecycles). Both windows were consumed by
 *     EARLIER studies for earlier questions; results here are reported for
 *     both, paired vs the qualified baselines, with bootstrap CIs. The
 *     2026-12-28 F6B fresh window remains untouched (doc 19 preregistration).
 *   * Cost model identical to apg-replay-v2.ts (spread+slippage+commission
 *     on the exit leg, --cost-scale S for the sensitivity scenarios).
 *   * Exit semantics mirrored exactly from the engine: broker barriers first
 *     (SL wins ties), trails activate at m>=14, ATR = mean(h-l) over the
 *     trailing 15 bars, signal exits fill at next bar open minus exit cost.
 *
 * Challenger battery (all NEW families vs the existing A/B/C/D/F battery):
 *   GB25/GB35/GB50  profit-giveback floor — arm at peak>=0.5R, exit when the
 *                   position has given back 25%/35%/50% of its peak profit.
 *   TE3             trend exhaustion — after peak>=0.5R, exit after 3
 *                   consecutive bars each closing against the position AND
 *                   each making a lower low (BUY) / higher high (SELL).
 *   MD5             momentum deterioration — after peak>=0.5R, exit when the
 *                   5-bar EMA of closes crosses against the position while
 *                   currentR has fallen below 80% of peak.
 *   CR60            candle rejection — a bar that sets a NEW lifecycle peak
 *                   with an adverse wick >= 60% of its range and a close in
 *                   the adverse 40% of the range (rejection at the top).
 *   CP3             continuation-probability hold — widen the C15 trail to
 *                   k=2.0 while 3+ consecutive bars close WITH the position
 *                   (momentum continuation), else k=1.5.
 *   TD30            time-dependent protection — C15 trail with k=1.5 for the
 *                   first 30 minutes, k=1.0 afterwards (aging positions get
 *                   tighter protection).
 *   PP50-075/PP50-100  partial profit realization — realize 50% of the
 *                   position when price TOUCHES +0.75R / +1.0R (barrier
 *                   fill), trail the remainder with C15; each leg pays its
 *                   own exit-leg cost. (cTrader supports partial closes.)
 *   SW25            spread-widening protection — NOT EVALUABLE on these
 *                   corpora (research lifecycles carry no per-candle spread)
 *     [not run]     and NOT fabricated; documented as shadow-only pending
 *                   actual-trade export data (the APG-006 enriched export
 *                   now carries per-candle bid/ask/spread for exactly this).
 *
 * Usage:
 *   node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
 *     -O '{"module":"commonjs"}' apps/api/scripts/apg006-profit-preservation-replay.ts \
 *     --input lifecycles.jsonl --label DEV \
 *     --dump-outcomes out.jsonl --summary out.json [--cost-scale 2]
 */
import * as fs from 'fs';

// ── cost model (mirrored from apg-replay-v2.ts; single source of truth for
//    both engines is the qualification protocol — keep the constants equal) ──
const INSTRUMENT_SPREAD_PIPS: Record<string, number> = {
  EURUSD: 0.6,
  GBPUSD: 0.9,
  USDJPY: 0.7,
  AUDUSD: 0.8,
  USDCAD: 0.9,
  USDCHF: 1.0,
};
const EXIT_SLIPPAGE_PIPS = 0.2;
const COMMISSION_R = 0.02;
const DECISION_COST_FALLBACK_R = 0.08;
let COST_SCALE = 1;

const pipSize = (instrument: string): number => (instrument.includes('JPY') ? 0.01 : 0.0001);

function exitCostR(instrument: string, stopDistancePrice: number): number {
  const spreadPips = (INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0) * COST_SCALE;
  const pip = pipSize(instrument);
  const exitLegPrice = (spreadPips / 2 + EXIT_SLIPPAGE_PIPS * COST_SCALE) * pip;
  if (stopDistancePrice <= 0) return DECISION_COST_FALLBACK_R * COST_SCALE;
  return Math.max(0.03, exitLegPrice / stopDistancePrice + COMMISSION_R * COST_SCALE);
}

// ── lifecycle input ─────────────────────────────────────────────────────────
interface Candle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
}
interface Lifecycle {
  lifecycleId?: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number | null;
  openedAtISO: string;
  initialRiskPnl?: number | null;
  accountType?: string;
  candles: Candle[];
}

interface Outcome {
  policy: string;
  lifecycleId: string;
  instrument: string;
  direction: string;
  exitR: number;
  reason: string;
  minute: number;
  peakR: number;
  censored: boolean;
}

interface PolicyState {
  exited: boolean;
  minute: number | null;
  exitR: number | null;
  reason: string;
  peakPrice: number;
  atr: number;
  // challengers' own state
  armed: boolean;
  streakAgainst: number;
  streakWith: number;
  breachBars: number;
  prevCloses: number[];
  ema5: number | null;
  prevPeakHigh: number; // BUY: highest h so far; SELL: lowest l
  partialFilled: boolean;
  partialR: number | null;
}

type Family =
  | { kind: 'GIVEBACK'; gb: number }
  | { kind: 'EXHAUST'; bars: number }
  | { kind: 'MOMENTUM_EMA'; ema: number; frac: number }
  | { kind: 'REJECT'; wick: number }
  | { kind: 'CONT_HOLD'; kHi: number; kLo: number; mom: number }
  | { kind: 'TIME_K'; kEarly: number; kLate: number; switchMinute: number }
  | { kind: 'PARTIAL'; arm: number; frac: number; k: number };

/** Pre-registered battery — round a priori parameters, edited only before
 *  any run of this script; the whole battery IS the search space. */
const CHALLENGERS: Record<string, Family> = {
  GB25: { kind: 'GIVEBACK', gb: 0.25 },
  GB35: { kind: 'GIVEBACK', gb: 0.35 },
  GB50: { kind: 'GIVEBACK', gb: 0.5 },
  TE3: { kind: 'EXHAUST', bars: 3 },
  MD5: { kind: 'MOMENTUM_EMA', ema: 5, frac: 0.8 },
  CR60: { kind: 'REJECT', wick: 0.6 },
  CP3: { kind: 'CONT_HOLD', kHi: 2.0, kLo: 1.5, mom: 3 },
  TD30: { kind: 'TIME_K', kEarly: 1.5, kLate: 1.0, switchMinute: 30 },
  'PP50-075': { kind: 'PARTIAL', arm: 0.75, frac: 0.5, k: 1.5 },
  'PP50-100': { kind: 'PARTIAL', arm: 1.0, frac: 0.5, k: 1.5 },
};
const POLICY_LABELS: Record<string, string> = {
  GB25: 'GB25:GIVEBACK_25%@0.5R',
  GB35: 'GB35:GIVEBACK_35%@0.5R',
  GB50: 'GB50:GIVEBACK_50%@0.5R',
  TE3: 'TE3:EXHAUST_3BAR@0.5R',
  MD5: 'MD5:EMA5_CROSS@0.8PEAK',
  CR60: 'CR60:PEAK_REJECT_60WICK',
  CP3: 'CP3:CONT_HOLD(k2.0/1.5,m3)',
  TD30: 'TD30:TIME_K(1.5→1.0@30m)',
  'PP50-075': 'PP50-075:PARTIAL50%@0.75R+C15',
  'PP50-100': 'PP50-100:PARTIAL50%@1.0R+C15',
};

function freshState(life: Lifecycle): PolicyState {
  return {
    exited: false,
    minute: null,
    exitR: null,
    reason: 'RUN_TO_END',
    peakPrice: life.direction === 'BUY' ? -Infinity : Infinity,
    atr: 0,
    armed: false,
    streakAgainst: 0,
    streakWith: 0,
    breachBars: 0,
    prevCloses: [],
    ema5: null,
    prevPeakHigh: life.direction === 'BUY' ? -Infinity : Infinity,
    partialFilled: false,
    partialR: null,
  };
}

function replay(life: Lifecycle, key: string, cfg: Family): Outcome | null {
  const n = life.candles.length;
  if (n === 0) return null;
  const distance = Math.abs(life.entryPrice - life.stopLoss);
  if (!(distance > 0)) return null; // no original SL -> not replayable (matches engine skip semantics)
  const exitCost = exitCostR(life.instrument, distance);
  const sign = life.direction === 'BUY' ? 1 : -1;
  const s = freshState(life);
  const tpR =
    life.takeProfit != null
      ? Math.abs(life.takeProfit - life.entryPrice) / Math.max(1e-9, distance)
      : Infinity;

  const markR = (c: Candle): number =>
    distance > 0 ? ((c.c - life.entryPrice) * sign) / distance : 0;

  const fillExit = (m: number, reason: string, barrierR: number | null): void => {
    const next = life.candles[m + 1];
    let r: number;
    if (barrierR !== null) r = barrierR;
    else if (next) r = ((next.o - life.entryPrice) * sign) / distance;
    else {
      const last = life.candles[n - 1];
      r = ((last.c - life.entryPrice) * sign) / distance;
    }
    let totalR = r;
    let why = reason;
    // partial-realization policies: 50% exited earlier at partialR (barrier
    // fill, cost paid at fill); the trail leg pays cost now.
    if (cfg.kind === 'PARTIAL' && s.partialFilled && s.partialR !== null) {
      const frac = 1 - cfg.frac;
      totalR = cfg.frac * (s.partialR - exitCost) + frac * (r - exitCost);
      why = `${reason}+PARTIAL@${cfg.arm}R`;
    } else {
      totalR = r - exitCost;
    }
    s.exited = true;
    s.minute = m;
    s.exitR = Number(totalR.toFixed(4));
    s.reason = why;
  };

  let peakR = 0;
  for (let m = 0; m < n; m++) {
    const raw = life.candles[m];
    const currentR = markR(raw);
    // broker barriers first (identical to every engine policy; SL wins ties)
    const hitTp =
      life.takeProfit != null &&
      (life.direction === 'BUY' ? raw.h >= life.takeProfit : raw.l <= life.takeProfit);
    const hitSl = life.direction === 'BUY' ? raw.l <= life.stopLoss : raw.h >= life.stopLoss;
    if (currentR <= -1 || (hitSl && hitTp) || (hitSl && !hitTp)) {
      // partial policies may already have banked a leg
      if (cfg.kind === 'PARTIAL' && s.partialFilled && s.partialR !== null) {
        s.exitR = Number(
          (cfg.frac * (s.partialR - exitCost) + (1 - cfg.frac) * (-1 - exitCost)).toFixed(4),
        );
        s.reason = 'STOP+PARTIAL';
        s.minute = m;
        s.exited = true;
      } else fillExit(m, 'STOP', -1);
      break;
    }
    if (hitTp && !hitSl) {
      if (cfg.kind === 'PARTIAL' && s.partialFilled && s.partialR !== null) {
        s.exitR = Number(
          (cfg.frac * (s.partialR - exitCost) + (1 - cfg.frac) * (tpR - exitCost)).toFixed(4),
        );
        s.reason = 'TP+PARTIAL';
        s.minute = m;
        s.exited = true;
      } else fillExit(m, 'TP', tpR);
      break;
    }

    // shared trail bookkeeping (identical to C15 in the engine)
    const win = life.candles.slice(Math.max(0, m - 14), m + 1);
    s.atr = win.reduce((a, c) => a + (c.h - c.l), 0) / Math.max(1, win.length);
    s.peakPrice =
      life.direction === 'BUY' ? Math.max(s.peakPrice, raw.h) : Math.min(s.peakPrice, raw.l);
    peakR = Math.max(peakR, currentR);
    const trailStop = (k: number): number =>
      life.direction === 'BUY' ? s.peakPrice - k * s.atr : s.peakPrice + k * s.atr;
    const rOf = (price: number): number =>
      ((price - life.entryPrice) * sign) / Math.max(1e-9, distance);

    switch (cfg.kind) {
      case 'GIVEBACK': {
        if (!s.armed && peakR >= 0.5) s.armed = true;
        if (s.armed && currentR <= peakR * (1 - cfg.gb)) {
          fillExit(m, `GIVEBACK_${cfg.gb * 100}`, null);
        }
        break;
      }
      case 'EXHAUST': {
        if (!s.armed && peakR >= 0.5) s.armed = true;
        const prev = life.candles[m - 1];
        const closedAgainst = life.direction === 'BUY' ? raw.c < raw.o : raw.c > raw.o;
        const madeWorse = prev
          ? life.direction === 'BUY'
            ? raw.l < prev.l
            : raw.h > prev.h
          : false;
        s.streakAgainst = closedAgainst && madeWorse ? s.streakAgainst + 1 : 0;
        if (s.armed && s.streakAgainst >= cfg.bars) {
          fillExit(m, `EXHAUST_${cfg.bars}BAR`, null);
        }
        break;
      }
      case 'MOMENTUM_EMA': {
        if (!s.armed && peakR >= 0.5) s.armed = true;
        const a = 2 / (cfg.ema + 1);
        s.ema5 = s.ema5 === null ? raw.c : s.ema5 + a * (raw.c - s.ema5);
        const crossedAgainst =
          life.direction === 'BUY'
            ? raw.c < s.ema5 + 1e-12 && false // EMA below price in uptrend; cross = close < EMA
            : raw.c > s.ema5 - 1e-12 && false;
        void crossedAgainst;
        const bearishCross = life.direction === 'BUY' ? raw.c < s.ema5 : raw.c > s.ema5;
        if (s.armed && bearishCross && currentR < peakR * cfg.frac) {
          fillExit(m, `EMA${cfg.ema}_CROSS`, null);
        }
        break;
      }
      case 'REJECT': {
        const range = raw.h - raw.l;
        const newPeak = life.direction === 'BUY' ? raw.h > s.prevPeakHigh : raw.l < s.prevPeakHigh;
        if (range > 0 && newPeak) {
          const adverseWick =
            life.direction === 'BUY'
              ? raw.h - Math.max(raw.o, raw.c)
              : Math.min(raw.o, raw.c) - raw.l;
          const adverseClose =
            life.direction === 'BUY' ? (raw.h - raw.c) / range : (raw.c - raw.l) / range;
          if (adverseWick / range >= cfg.wick && adverseClose >= cfg.wick) {
            fillExit(m, `PEAK_REJECT_${cfg.wick * 100}`, null);
          }
        }
        s.prevPeakHigh =
          life.direction === 'BUY'
            ? Math.max(s.prevPeakHigh, raw.h)
            : Math.min(s.prevPeakHigh, raw.l);
        break;
      }
      case 'CONT_HOLD': {
        const prev = life.candles[m - 1];
        if (prev) {
          const withPos = life.direction === 'BUY' ? raw.c > prev.c : raw.c < prev.c;
          s.streakWith = withPos ? s.streakWith + 1 : 0;
        }
        const k = s.streakWith >= cfg.mom ? cfg.kHi : cfg.kLo;
        const stop = trailStop(k);
        if (m >= 14 && (life.direction === 'BUY' ? raw.c <= stop : raw.c >= stop)) {
          fillExit(m, `CONT_HOLD_TRAIL_${k}`, rOf(stop));
        }
        break;
      }
      case 'TIME_K': {
        const k = m >= cfg.switchMinute ? cfg.kLate : cfg.kEarly;
        const stop = trailStop(k);
        if (m >= 14 && (life.direction === 'BUY' ? raw.c <= stop : raw.c >= stop)) {
          fillExit(m, `TIME_TRAIL_${k}@${cfg.switchMinute}`, rOf(stop));
        }
        break;
      }
      case 'PARTIAL': {
        if (!s.partialFilled) {
          const touched =
            life.direction === 'BUY'
              ? raw.h >= life.entryPrice + cfg.arm * distance * sign * 1
              : raw.l <= life.entryPrice - cfg.arm * distance * sign * -1;
          // (BUY: price rises arm*R above entry; SELL: falls arm*R below)
          const hit =
            life.direction === 'BUY'
              ? raw.h - life.entryPrice >= cfg.arm * distance
              : life.entryPrice - raw.l >= cfg.arm * distance;
          void touched;
          if (hit) {
            s.partialFilled = true;
            s.partialR = cfg.arm; // barrier fill at the arm level
          }
        }
        const stop = trailStop(cfg.k);
        if (m >= 14 && (life.direction === 'BUY' ? raw.c <= stop : raw.c >= stop)) {
          fillExit(m, `PARTIAL_TRAIL_${cfg.k}`, rOf(stop));
        }
        break;
      }
    }
    if (s.exited) break;
  }

  if (!s.exited) {
    const last = life.candles[n - 1];
    const r = ((last.c - life.entryPrice) * sign) / distance;
    if (cfg.kind === 'PARTIAL' && s.partialFilled && s.partialR !== null) {
      s.exitR = Number(
        (cfg.frac * (s.partialR - exitCost) + (1 - cfg.frac) * (r - exitCost)).toFixed(4),
      );
      s.reason = 'RUN_TO_END+PARTIAL';
    } else {
      s.exitR = Number((r - exitCost).toFixed(4));
      s.reason = 'RUN_TO_END';
    }
    s.minute = n - 1;
  }

  return {
    policy: key,
    lifecycleId: life.lifecycleId ?? `${life.instrument}-${life.openedAtISO}`,
    instrument: life.instrument,
    direction: life.direction,
    exitR: s.exitR as number,
    reason: s.reason,
    minute: s.minute as number,
    peakR: Number(peakR.toFixed(4)),
    censored:
      s.reason === 'RUN_TO_END' ||
      (s.reason.endsWith('+PARTIAL') === false && s.reason === 'RUN_TO_END+PARTIAL'),
  };
}

// ── metrics ─────────────────────────────────────────────────────────────────
function computeMetrics(rows: Outcome[], label: string) {
  const rs = rows.map((r) => r.exitR);
  const n = rs.length;
  const mean = rs.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const sorted = [...rs].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  let cum = 0;
  let peak = 0;
  let maxDD = 0;
  for (const r of rs) {
    cum += r;
    peak = Math.max(peak, cum);
    maxDD = Math.max(maxDD, peak - cum);
  }
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  return {
    policy: rows[0]?.policy ?? '?',
    label: POLICY_LABELS[rows[0]?.policy ?? ''] ?? rows[0]?.policy ?? '?',
    window: label,
    n,
    meanR: Number(mean.toFixed(4)),
    medianR: Number(median.toFixed(4)),
    winRate: Number(((wins.length / Math.max(1, n)) * 100).toFixed(1)),
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : null,
    avgWinR: Number(avgWin.toFixed(3)),
    avgLossR: Number(avgLoss.toFixed(3)),
    payoff: avgLoss > 0 ? Number((avgWin / avgLoss).toFixed(2)) : null,
    maxDD_R: Number(maxDD.toFixed(2)),
    sharpePerTrade: sd > 0 ? Number((mean / sd).toFixed(3)) : null,
    runToEndPct: Number(
      (
        (rows.filter((r) => r.reason.startsWith('RUN_TO_END')).length / Math.max(1, n)) *
        100
      ).toFixed(1),
    ),
  };
}

function bootstrapMeanCI(pairs: number[], iters = 10000, seed = 20261226): [number, number] {
  // deterministic bootstrap (mulberry32) — day clustering unavailable on
  // anonymized research corpora (no trade dates); iid bootstrap reported.
  let a = seed >>> 0;
  const rand = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const means: number[] = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let j = 0; j < pairs.length; j++) s += pairs[Math.floor(rand() * pairs.length)];
    means.push(s / pairs.length);
  }
  means.sort((x, y) => x - y);
  return [means[Math.floor(iters * 0.025)], means[Math.floor(iters * 0.975)]];
}

// ── main ────────────────────────────────────────────────────────────────────
function main(): void {
  const args = process.argv.slice(2);
  const get = (k: string): string | undefined => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const inputPath = get('input');
  const label = get('label') ?? 'UNLABELED';
  const summaryPath = get('summary');
  const dumpPath = get('dump-outcomes');
  const csArg = get('cost-scale');
  if (!inputPath || !summaryPath) {
    console.error(
      'usage: apg006-profit-preservation-replay.ts --input L.jsonl --label DEV --summary S.json [--dump-outcomes O.jsonl] [--cost-scale 1|2|3]',
    );
    process.exit(2);
  }
  if (csArg) {
    const s = Number(csArg);
    if (![1, 2, 3].includes(s)) {
      console.error('invalid --cost-scale (1|2|3)');
      process.exit(2);
    }
    COST_SCALE = s;
  }

  const lines = fs
    .readFileSync(inputPath, 'utf-8')
    .split('\n')
    .filter((l) => l.trim());
  const outcomes: Outcome[] = [];
  let skipped = 0;
  for (const line of lines) {
    const life = JSON.parse(line) as Lifecycle;
    for (const [key, cfg] of Object.entries(CHALLENGERS)) {
      const o = replay(life, key, cfg);
      if (o) outcomes.push(o);
      else skipped++;
    }
  }

  if (dumpPath) {
    fs.writeFileSync(dumpPath, outcomes.map((o) => JSON.stringify(o)).join('\n') + '\n');
  }

  const metrics = Object.keys(CHALLENGERS)
    .map((k) => {
      const rows = outcomes.filter((o) => o.policy === k);
      return rows.length ? computeMetrics(rows, label) : null;
    })
    .filter(Boolean);

  // paired deltas vs the strongest existing challengers on this window are
  // computed in the report step (baselines come from the canonical engine).
  const summary = {
    study: 'IREX-APG-006 §5 profit-preservation challengers',
    window: label,
    input: inputPath,
    lifecycles: lines.length,
    costScale: COST_SCALE,
    skippedNoSL: skipped / Object.keys(CHALLENGERS).length,
    notEvaluable: [
      {
        policy: 'SW25',
        reason:
          'research corpora carry no per-candle spread; shadow-only pending actual-trade export data (APG-006 enriched export provides it)',
      },
    ],
    preregistration:
      'a priori round parameters only; battery is the whole search space; no tuning on any window',
    metrics,
  };
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

  console.log(
    `\nIREX-APG-006 §5 — ${label} window (${lines.length} lifecycles, cost ${COST_SCALE}x)`,
  );
  for (const m of metrics) {
    console.log(
      `${(m.policy + '          ').slice(0, 9)} meanR=${(m.meanR >= 0 ? ' ' : '') + m.meanR.toFixed(4)} ` +
        `win=${m.winRate}% PF=${m.profitFactor ?? '-'} avgW=${m.avgWinR} avgL=${m.avgLossR} ` +
        `payoff=${m.payoff ?? '-'} dd=${m.maxDD_R} r2e=${m.runToEndPct}% ${m.label}`,
    );
  }
}

void bootstrapMeanCI; // exported for the report generator (kept deterministic)
main();
