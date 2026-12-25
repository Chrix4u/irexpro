/**
 * IREX-ATI-001 — Replay harness for the ATI strategy layer.
 *
 * Runs the EXACT production modules (zero-drift discipline, apg-replay-v2):
 *  - mhpe/mhpe-engine      the shared multi-horizon forecast (same artifacts,
 *                          same PARAMETRIC fallback)
 *  - ati-strategies        the MPH / ATH / PST family policies
 *  - ati-strategy-selector the ISS (dynamic selection + transitions)
 *  - ati-counter-engine    the ICPE churn guards (sequence accounting)
 *
 * Semantics parity with apg-replay-v2 v2.2.0:
 *  - cost model identical (spread table / 0.2 pip slip / 0.02R commission,
 *    every exit pays the exit leg; counter entries additionally pay the
 *    entry half-spread — "both sets of costs", §6)
 *  - barrier exits: SL wins same-bar ties, fills at the barrier
 *  - signal exits fill at the NEXT bar's open
 *  - decision at minute t uses only candles with bucket+60s <= t
 *  - policies are stateless per call (recomputed from the closed-candle view)
 *
 * New in the ATI harness:
 *  - the instrument M1 STREAM (continuous corpus) feeds market features —
 *    pre-entry context included (§11 shared computation), while family
 *    policies see the post-entry slice only
 *  - ISS dynamic policy: selection at open + evidence-gated transitions
 *  - ICPE counter sequences evaluated on the corpus beyond the primary exit
 *
 * Usage:
 *   npx ts-node --transpile-only -O '{"module":"commonjs"}' scripts/ati-replay.ts \
 *     --lifecycles lifecycles.jsonl \
 *     --corpus-dir /path/to/ati-corpus \
 *     --out-dir results/ \
 *     [--artifacts-dir artifacts/ati/models/mhpe] \
 *     [--cost-scale S] [--policies MPH,ATH,PST,ISS,ISS_COUNTER] \
 *     [--user-mode INTELLIGENT_AUTOMATIC]
 */
import * as fs from 'fs';
import * as path from 'path';

import { AtiMhpeEngine } from '../src/modules/trading/ati/mhpe/mhpe-engine';
import { loadAtiMhpeModels } from '../src/modules/trading/ati/mhpe/mhpe-models';
import {
  atiExitCostR,
  atiPipSize,
  ATI_INSTRUMENT_SPREAD_PIPS,
  ATI_EXIT_SLIPPAGE_PIPS,
  ATI_COMMISSION_R,
} from '../src/modules/trading/ati/mhpe/market-features';
import { ATI_FAMILY_MANAGERS } from '../src/modules/trading/ati/ati-strategies';
import { selectStrategy } from '../src/modules/trading/ati/ati-strategy-selector';
import { evaluateCounterPosition } from '../src/modules/trading/ati/ati-counter-engine';
import {
  ATI_REASON_CODES,
  AtiHorizonMinutes,
  AtiManagementAction,
  AtiManagementInput,
  AtiRuntimeSettings,
  AtiStrategyFamily,
  AtiUserStrategyMode,
} from '../src/modules/trading/ati/ati-contracts';
import { atiSettingsFromEnv } from '../src/modules/trading/ati/ati-settings';
import { ApgM1Candle } from '../src/modules/trading/apg/apg-contracts';

const ENGINE_VERSION = 'ati-replay-v1.0.0';

// ─── CLI ────────────────────────────────────────────────────────────────────

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

interface CorpusCandle { openTime: string; open: number; high: number; low: number; close: number; spread?: number }
interface ReplayLifecycle {
  lifecycleId?: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  openedAtISO: string;
  initialRiskPnl: number | null;
  strategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null;
  accountType?: 'DEMO' | 'LIVE';
  accountCurrency?: string;
  candles: Array<{ t: string; o: number; h: number; l: number; c: number; spread?: number }>;
}

type PolicyKey = 'MPH' | 'MPH_P2L' | 'ATH' | 'PST' | 'ISS' | 'ISS_COUNTER';

interface PolicyState {
  exited: boolean;
  exitR: number | null;        // NET of exit cost (engine convention)
  exitMinute: number | null;
  reason: string;
  stopPrice: number;           // current protective stop (starts at original SL)
  family: AtiStrategyFamily | null; // for ISS policies
  halfRealizedR?: number;      // blended half-exit bookkeeping
  lastReversalMinute: number | null;
  reversalsToday: number;
  reentriesToday: number;
  consecutiveFlips: number;
  counterNetR?: number | null; // ISS_COUNTER: the counter leg result
  counterKind?: string | null;
}

interface Outcome {
  policy: string;
  lifecycleId: string;
  instrument: string;
  openedAtISO: string;
  accountType: string;
  direction: string;
  exited: boolean;
  exitMinute: number | null;
  exitR: number | null;        // primary net R (counter excluded)
  totalNetR: number | null;    // primary + counter (ISS_COUNTER)
  exitReason: string;
  counterKind?: string | null;
  selectedFamily?: string | null;
}

// ─── Cost model (engine parity) ─────────────────────────────────────────────

let COST_SCALE = 1;

function exitCostR(instrument: string, stopDistance: number): number {
  const spreadPips = (ATI_INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0) * COST_SCALE;
  const pip = atiPipSize(instrument);
  const exitLegPrice = (spreadPips / 2 + ATI_EXIT_SLIPPAGE_PIPS * COST_SCALE) * pip;
  if (stopDistance <= 0) return 0.08 * COST_SCALE;
  return Math.max(0.03, exitLegPrice / stopDistance + ATI_COMMISSION_R * COST_SCALE);
}

function entryCostR(instrument: string, stopDistance: number): number {
  const spreadPips = (ATI_INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0) * COST_SCALE;
  return ((spreadPips / 2) * atiPipSize(instrument)) / Math.max(1e-9, stopDistance);
}

// ─── Corpus ─────────────────────────────────────────────────────────────────

/** Loads the continuous M1 corpus per instrument (sorted, indexed by minute). */
class Corpus {
  private byInstrument = new Map<string, CorpusCandle[]>();
  private indexByInstrument = new Map<string, Map<string, number>>();

  constructor(dir: string) {
    for (const file of fs.readdirSync(dir)) {
      const m = file.match(/^([A-Za-z]+)-m1\.jsonl$/);
      if (!m) continue;
      const inst = m[1].toUpperCase();
      const rows: CorpusCandle[] = [];
      for (const line of fs.readFileSync(path.join(dir, file), 'utf-8').split('\n')) {
        if (line.trim()) rows.push(JSON.parse(line) as CorpusCandle);
      }
      rows.sort((a, b) => a.openTime.localeCompare(b.openTime));
      const idx = new Map<string, number>();
      rows.forEach((r, i) => idx.set(r.openTime, i));
      this.byInstrument.set(inst, rows);
      this.indexByInstrument.set(inst, idx);
    }
  }

  has(instrument: string): boolean {
    return this.byInstrument.has(instrument.toUpperCase());
  }

  /** Candle array [startISO, endISO] inclusive (clamped). */
  slice(instrument: string, startISO: string, endISO: string): CorpusCandle[] {
    const rows = this.byInstrument.get(instrument.toUpperCase());
    if (!rows) return [];
    const idx = this.indexByInstrument.get(instrument.toUpperCase())!;
    let lo = idx.get(startISO);
    if (lo === undefined) {
      lo = rows.findIndex((r) => r.openTime >= startISO);
      if (lo < 0) return [];
    }
    let hi = idx.get(endISO);
    if (hi === undefined) {
      hi = rows.findIndex((r) => r.openTime > endISO);
      hi = hi < 0 ? rows.length - 1 : hi - 1;
    }
    return rows.slice(lo, hi + 1);
  }

  /** The last `count` closed buckets at or before decisionISO. */
  closedBefore(instrument: string, decisionISO: string, count: number): ApgM1Candle[] {
    const rows = this.slice(instrument, '0000-01-01T00:00:00Z', decisionISO);
    const view = rows.slice(-count);
    return view.map((r) => ({
      bucketTime: new Date(r.openTime),
      open: r.open, high: r.high, low: r.low, close: r.close,
      spreadClose: r.spread ?? null,
      sampleCount: 12, positiveQuoteSampleCount: 12,
      lastQuoteSampleAt: new Date(r.openTime), source: 'corpus',
    }));
  }
}

// ─── Deterministic bootstrap CI (engine parity) ─────────────────────────────

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapPairedCi(deltas: number[], seed = 20261225, n = 1000): { mean: number; ci95: [number, number] } {
  if (deltas.length === 0) return { mean: 0, ci95: [0, 0] };
  const rand = mulberry32(seed);
  const means: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < deltas.length; j++) s += deltas[Math.floor(rand() * deltas.length)];
    means.push(s / deltas.length);
  }
  means.sort((a, b) => a - b);
  return {
    mean: deltas.reduce((a, b) => a + b, 0) / deltas.length,
    ci95: [means[Math.floor(0.025 * n)], means[Math.floor(0.975 * n) - 1]],
  };
}

// ─── Family policy evaluation per lifecycle ─────────────────────────────────

function buildManagementInput(
  family: AtiStrategyFamily,
  life: ReplayLifecycle,
  postEntryCandles: ApgM1Candle[],
  decisionMinute: number,
  forecast: ReturnType<AtiMhpeEngine['forecast']>,
  settings: AtiRuntimeSettings,
  exitCost: number,
  stopDistance: number,
): AtiManagementInput {
  const sign = life.direction === 'BUY' ? 1 : -1;
  let currentR = 0;
  let peakR = -Infinity;
  for (const c of postEntryCandles) {
    const rClose = (sign * (c.close - life.entryPrice)) / stopDistance;
    const rFav = (sign * ((sign === 1 ? c.high : c.low) - life.entryPrice)) / stopDistance;
    currentR = rClose;
    if (rFav > peakR) peakR = rFav;
  }
  const input: AtiManagementInput = {
    facts: {
      positionId: life.lifecycleId ?? 'replay',
      tradeId: life.lifecycleId ?? 'replay',
      userId: 'replay',
      brokerConnectionId: 'replay',
      accountKey: 'replay',
      accountType: life.accountType ?? 'DEMO',
      accountCurrency: life.accountCurrency ?? 'USD',
      brokerId: 'pepperstone-ctrader',
      instrument: life.instrument,
      direction: life.direction,
      lotSize: 0.05,
      entryPrice: life.entryPrice,
      originalStopLoss: life.stopLoss,
      originalTakeProfit: life.takeProfit,
      openedAt: new Date(life.openedAtISO),
      initialRiskPnl: life.initialRiskPnl,
      strategyRoute: life.strategyRoute ?? null,
      isM1Strategy: true,
    },
    candles: postEntryCandles,
    mark: {
      observedAt: new Date(life.openedAtISO + 60_000 * (decisionMinute + 1)),
      netPnl: 0,
      currentPrice: postEntryCandles[postEntryCandles.length - 1].close,
      stopLoss: life.stopLoss,
      takeProfit: life.takeProfit,
      markIsStale: false,
      markObservedAt: null,
      commission: 0.03,
      swap: 0,
    },
    forecast,
    config: settings.families,
    currentR,
    peakR: Number.isFinite(peakR) ? peakR : currentR,
    exitCostR: exitCost,
    stopDistance,
  };
  return input;
}

// ─── R3 research challenger: MPH_P2L (profit-to-loss repair; doc 20) ───────
// Harness-side challenger in the APG E-family tradition (research policies
// live in the engine; production families stay in ati-strategies.ts). The
// helpers below are EXACT copies of the module-private ati-strategies.ts
// helpers (verified side-by-side); the manager is stateless per call.

const MPH_P2L_PARAMS = {
  /** Momentum-scaled target: target rises by up to this much (R) when the
   *  short-horizon forecast agrees with the position (hold into strength). */
  momTargetBonusR: 0.25,
  /** Hard cap on the scaled target (R). */
  targetCapR: 0.60,
  /** Target FLOOR (R) — the registered repair. The production target is
   *  cost-driven (~0.18–0.20R): costs consume ~30% of every win and the
   *  payoff ratio lands at 0.25–0.27 vs the ~2.0 breakeven requirement at
   *  a 0.67 win rate. The 0.5R floor (DEV sweep, doc 20 §3) raises meanWin
   *  +0.24→+0.32R, payoff 0.34→0.44 and net −0.136→−0.118R/trade while the
   *  win rate DROPS 0.607→0.582 — a profit-to-loss repair, not a win-rate
   *  patch. 0.8/1.2 floors saturate (identical means) — 0.5 is the knee. */
  minTargetR: 0.50,
  /** Bar-close adverse R that ARMS the hard early stop (stateless re-arm). */
  armAdverseR: 0.40,
  /** The armed hard stop sits at this adverse-R PRICE level — a barrier
   *  fill realizes ≈ −0.55R − cost instead of the next-open early cut that
   *  realized −0.71R on average (DEV anatomy, doc 20 §2). */
  cutLevelR: 0.55,
  /** Remainder trail: C15-family 1.5×ATR(15) from the favourable peak. */
  trailAtrMult: 1.5,
  trailActivationBars: 15,
};

function atrOfH(candles: AtiManagementInput['candles'], bars: number): number {
  const n = candles.length;
  const win = candles.slice(Math.max(0, n - bars));
  return win.reduce((a, c) => a + (c.high - c.low), 0) / Math.max(1, win.length);
}

function rOfPriceH(input: AtiManagementInput, price: number): number {
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  return ((price - input.facts.entryPrice) * sign) / Math.max(1e-12, input.stopDistance);
}

function momentumAgreementH(input: AtiManagementInput): number {
  const f = input.forecast;
  if (!f) return 0;
  const h1 = f.horizons[1];
  const h5 = f.horizons[5];
  if (!h1 || !h5) return 0;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  const bull = (h1.bullishProbability + h5.bullishProbability) / 2;
  const bear = (h1.bearishProbability + h5.bearishProbability) / 2;
  return sign * (bull - bear);
}

/** MPH_P2L — the R3 profit-to-loss repair of MPH (doc 20). Every change
 *  targets the payoff ratio, NOT the win rate:
 *  P1 momentum-scaled target (hold into agreement, harvest into opposition);
 *  P2 half-harvest at target + 1.5×ATR(15) trail on the remainder (adds the
 *     right tail MPH structurally lacks; the harness locks the realized
 *     half and stops the remainder at the fill);
 *  P3 barrier-level hard early stop (armed at −0.40R close, stop at the
 *     −0.55R price level) replacing the next-open early cut.
 *  It reuses the production MPH config for the base target geometry. */
function manageMphP2L(input: AtiManagementInput): AtiManagementAction {
  const cfg = input.config.mph;
  const n = input.candles.length;
  const atr15 = n ? atrOfH(input.candles, 15) : 0;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  // R3 doc 20 §3 sweep hooks (research only; defaults = the registered v2)
  const p2lBonusR = Number(flag('p2l-target-bonus') ?? MPH_P2L_PARAMS.momTargetBonusR);
  const p2lCapR = Number(flag('p2l-target-cap') ?? MPH_P2L_PARAMS.targetCapR);
  const p2lBaseCapR = Number(flag('p2l-base-cap') ?? cfg.maxTargetR);
  const p2lMinTargetR = Number(flag('p2l-min-target') ?? MPH_P2L_PARAMS.minTargetR);

  // P3: barrier-level hard early stop (stateless: re-armed every tick while
  // the close is between the arm level and the cut level; the harness
  // never-widens, so the proposal sticks once accepted).
  if (input.currentR <= -MPH_P2L_PARAMS.armAdverseR) {
    const cutPrice = input.facts.entryPrice
      - sign * MPH_P2L_PARAMS.cutLevelR * input.stopDistance;
    if (sign === 1 ? cutPrice < input.candles[n - 1].close
                   : cutPrice > input.candles[n - 1].close) {
      return {
        kind: 'TIGHTEN_STOP',
        proposedStopPrice: cutPrice,
        reason: ATI_REASON_CODES.MPH_EARLY_CUT,
        explanation:
          `P2L hard early stop armed: close ${input.currentR.toFixed(2)}R ≤ ` +
          `−${MPH_P2L_PARAMS.armAdverseR}R; stop placed at the −${MPH_P2L_PARAMS.cutLevelR}R ` +
          `level (barrier fill, not next-open cut).`,
      };
    }
    // bar already closed beyond the level — fall back to an immediate cut
    return {
      kind: 'CLOSE_FULL',
      reason: ATI_REASON_CODES.MPH_EARLY_CUT,
      explanation:
        `Adverse close ${input.currentR.toFixed(2)}R beyond the ` +
        `−${MPH_P2L_PARAMS.cutLevelR}R level — immediate cut (barrier missed).`,
    };
  }

  // Base target: production MPH geometry (cost-adjusted + volatility floor).
  const costTarget = input.exitCostR * cfg.targetCostMultiple + cfg.minNetHarvestR;
  const volFloor = 0.12 * (atr15 / Math.max(1e-12, input.stopDistance));
  const baseTarget = Math.min(p2lBaseCapR < 1 ? Math.max(p2lBaseCapR, p2lMinTargetR) : p2lBaseCapR,
    Math.max(costTarget, volFloor, cfg.minNetHarvestR + input.exitCostR, p2lMinTargetR));

  // P1: momentum-scaled target — hold into agreement (bigger target),
  // harvest at the base target into opposition/neutral.
  const mom = momentumAgreementH(input);
  const target = Math.min(p2lCapR, baseTarget + Math.max(0, mom) * p2lBonusR);

  // P2 (v2): FULL harvest at the momentum-scaled target. The R3 v1
  //  (half-harvest + 1.5×ATR remainder trail) DID repair the loss side
  //  (payoff 0.27→0.35, mean loss −0.89R→−0.72R, full stops 52→4 on DEV)
  //  but the micro-target + wide-trail remainder structurally exits at
  //  breakeven, giving back the win side (win rate 0.67→0.60, net −49.1R→
  //  −50.8R). v2 keeps the loss-side repair (P3) and the momentum-scaled
  //  target (P1) with FULL harvest — measured in doc 20 §3.
  if (input.currentR >= target) {
    return {
      kind: 'HARVEST_FULL',
      reason: ATI_REASON_CODES.MPH_TARGET_REACHED,
      explanation:
        `P2L harvest at ${input.currentR.toFixed(2)}R ≥ target ${target.toFixed(2)}R ` +
        `(base ${baseTarget.toFixed(2)}R${mom > 0 ? ` + momentum bonus ${mom.toFixed(2)}` : ''}).`,
    };
  }

  // Momentum-opposed small-profit harvest (production MPH rule 3, kept —
  // harvesting into opposition protects the small win).
  if (mom <= -0.25 && input.currentR >= input.exitCostR + 0.01) {
    return {
      kind: 'HARVEST_FULL',
      reason: ATI_REASON_CODES.MPH_TARGET_REACHED,
      explanation:
        `Short-horizon momentum against the position (${mom.toFixed(2)}) while net ` +
        `positive — harvesting the small profit.`,
    };
  }

  // Small-profit protective trail pre-target (production MPH rule 4, kept):
  // tight 0.9×ATR(15) trail from the peak once net-profitable — locks partial
  // gains on pullbacks that never reach the target.
  if (input.currentR >= cfg.trailActivationR + input.exitCostR && atr15 > 0) {
    const peak = sign === 1
      ? Math.max(input.facts.entryPrice, ...input.candles.map((c) => c.high))
      : Math.min(input.facts.entryPrice, ...input.candles.map((c) => c.low));
    const trail = sign === 1
      ? peak - cfg.trailAtrFraction * atr15
      : peak + cfg.trailAtrFraction * atr15;
    const trailR = rOfPriceH(input, trail);
    if (trailR >= input.exitCostR) {
      return {
        kind: 'TIGHTEN_STOP',
        proposedStopPrice: trail,
        reason: ATI_REASON_CODES.MPH_TRAIL,
        explanation:
          `P2L small-profit trail: peak − ${cfg.trailAtrFraction}×ATR(15) = ` +
          `${trailR.toFixed(2)}R (net floor ${input.exitCostR.toFixed(2)}R).`,
      };
    }
  }

  return {
    kind: 'HOLD',
    reason: ATI_REASON_CODES.HOLD_NO_ACTION,
    explanation:
      `MPH_P2L holding: gross ${input.currentR.toFixed(2)}R below target ${target.toFixed(2)}R.`,
  };
}

// ─── Main replay loop ───────────────────────────────────────────────────────

async function main() {
  const lifecyclesPath = flag('lifecycles') ?? '';
  const corpusDir = flag('corpus-dir') ?? '';
  const outDir = flag('out-dir') ?? '';
  const artifactsDir = flag('artifacts-dir');
  const costScale = Number(flag('cost-scale') ?? '1');
  const policiesArg = (flag('policies') ?? 'MPH,MPH_P2L,ATH,PST,ISS,ISS_COUNTER').split(',').map((s) => s.trim().toUpperCase());
  const userMode = (flag('user-mode') ?? 'INTELLIGENT_AUTOMATIC') as AtiUserStrategyMode;
  if (!lifecyclesPath || !corpusDir || !outDir) {
    console.error('usage: --lifecycles --corpus-dir --out-dir [--artifacts-dir] [--cost-scale] [--policies] [--user-mode]');
    process.exit(2);
  }
  COST_SCALE = costScale;

  const settings = atiSettingsFromEnv({});
  let engine: AtiMhpeEngine;
  if (artifactsDir) {
    try {
      engine = new AtiMhpeEngine(loadAtiMhpeModels(artifactsDir));
      console.log(`MHPE artifacts: ${engine.registryVersion} (tier ${engine.tier})`);
    } catch (e) {
      console.warn(`MHPE artifact load failed (${(e as Error).message}) — PARAMETRIC tier`);
      engine = new AtiMhpeEngine(null);
    }
  } else {
    engine = new AtiMhpeEngine(null);
  }

  const corpus = new Corpus(corpusDir);
  const policyKeys = policiesArg.filter((p): p is PolicyKey =>
    ['MPH', 'MPH_P2L', 'ATH', 'PST', 'ISS', 'ISS_COUNTER'].includes(p));

  const outcomes: Outcome[] = [];
  const forecastCache = new Map<string, ReturnType<AtiMhpeEngine['forecast']>>();
  const forecastStats = { computed: 0, cacheHits: 0 };
  let lifecycles = 0;
  let missingCorpus = 0;

  const lines = fs.readFileSync(lifecyclesPath, 'utf-8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const life = JSON.parse(line) as ReplayLifecycle;
    lifecycles += 1;
    const lifecycleId = life.lifecycleId ?? `${life.instrument}-${life.openedAtISO}`;
    if (!corpus.has(life.instrument)) { missingCorpus += 1; continue; }

    const sign = life.direction === 'BUY' ? 1 : -1;
    const distance = Math.abs(life.entryPrice - life.stopLoss);
    if (distance <= 0) continue;
    const exitCost = exitCostR(life.instrument, distance);
    const tpR = Math.abs(life.takeProfit - life.entryPrice) / distance;
    const n = life.candles.length;
    const openedMin = new Date(life.openedAtISO).getTime();
    const bucketISO = (m: number) => new Date(openedMin + m * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

    const states = new Map<PolicyKey, PolicyState>();
    for (const p of policyKeys) {
      states.set(p, {
        exited: false, exitR: null, exitMinute: null, reason: 'RUN_TO_END',
        stopPrice: life.stopLoss, family: p === 'MPH' || p === 'MPH_P2L' ? 'MPH' : p === 'ATH' ? 'ATH' : p === 'PST' ? 'PST' : null,
        lastReversalMinute: null, reversalsToday: 0, reentriesToday: 0, consecutiveFlips: 0,
        counterNetR: null, counterKind: null,
      });
    }

    for (let m = 0; m < n && !allExited(states); m++) {
      const raw = life.candles[m];
      const decisionISO = bucketISO(m + 1); // close of bar m is known at its bucket end

      // Barrier checks FIRST (broker-owned; engine parity: SL wins ties).
      const barrier = (() => {
        const hitTp = sign === 1 ? raw.h >= life.takeProfit : raw.l <= life.takeProfit;
        const hitSl = sign === 1 ? raw.l <= life.stopLoss : raw.h >= life.stopLoss;
        if (hitSl) return 'SL' as const;
        if (hitTp) return 'TP' as const;
        return null;
      })();

      for (const [key, st] of states) {
        if (st.exited) continue;
        if (barrier === 'SL') {
          st.exited = true; st.exitMinute = m; st.exitR = -1 - exitCost; st.reason = 'STOP';
          continue;
        }
        if (barrier === 'TP') {
          st.exited = true; st.exitMinute = m; st.exitR = tpR - exitCost; st.reason = 'TP';
          continue;
        }
        // Protective-stop touch (tightened stops fill at the stop).
        const hitStop = sign === 1 ? raw.l <= st.stopPrice : raw.h >= st.stopPrice;
        if (hitStop && st.stopPrice !== life.stopLoss) {
          const r = ((st.stopPrice - life.entryPrice) * sign) / distance;
          st.exited = true; st.exitMinute = m; st.exitR = r - exitCost;
          st.reason = key.startsWith('ISS') ? `ATI_${st.family}_STOP` : `ATI_${key}_STOP`;
          continue;
        }

        // ── ATI decision on this closed bar ──────────────────────────────
        const postEntry = life.candles.slice(0, m + 1).map((c) => ({
          bucketTime: new Date(c.t), open: c.o, high: c.h, low: c.l, close: c.c,
          spreadClose: c.spread ?? null, sampleCount: 12, positiveQuoteSampleCount: 12,
          lastQuoteSampleAt: new Date(c.t), source: 'replay',
        })) as ApgM1Candle[];

        // Shared forecast from the instrument stream (with pre-entry context).
        const cacheKey = `${life.instrument}|${decisionISO}`;
        let forecast = forecastCache.get(cacheKey) ?? null;
        if (!forecast) {
          const stream = corpus.closedBefore(life.instrument, decisionISO, 240);
          if (stream.length >= 20) {
            forecast = engine.forecast(life.instrument, stream, decisionISO);
            forecastCache.set(cacheKey, forecast);
            forecastStats.computed += 1;
            if (forecastCache.size > 4096) {
              const keep = Array.from(forecastCache.entries()).slice(-2048);
              forecastCache.clear();
              for (const [k, v] of keep) forecastCache.set(k, v);
            }
          }
        } else {
          forecastStats.cacheHits += 1;
        }

        // ISS: selection at open, evidence-gated transitions afterwards.
        if (key === 'ISS' || key === 'ISS_COUNTER') {
          if (st.family === null || m === 0) {
            const selection = selectStrategy({
              facts: {
                positionId: lifecycleId, tradeId: lifecycleId, userId: 'replay',
                brokerConnectionId: 'replay', accountKey: 'replay',
                accountType: life.accountType ?? 'DEMO', accountCurrency: life.accountCurrency ?? 'USD',
                brokerId: 'pepperstone-ctrader', instrument: life.instrument,
                direction: life.direction, lotSize: 0.05, entryPrice: life.entryPrice,
                originalStopLoss: life.stopLoss, originalTakeProfit: life.takeProfit,
                openedAt: new Date(life.openedAtISO), initialRiskPnl: life.initialRiskPnl,
                strategyRoute: life.strategyRoute ?? null, isM1Strategy: true,
              },
              forecast,
              regime: 'RANGE',
              exitCostR: exitCost,
              slippageMultiplier: 1,
              familyPerformance: {},
              availableMarginUsable: true,
              currentExposureWithinLimits: true,
              userStrategyMode: userMode,
            });
            st.family = selection.family;
          }
        }

        const family = st.family ?? 'ATH';
        const managementInput = buildManagementInput(
          family, life, postEntry, m, forecast, settings, exitCost, distance,
        );
        const action = key === 'MPH_P2L'
          ? manageMphP2L(managementInput)
          : ATI_FAMILY_MANAGERS[family](managementInput);

        if (action.kind === 'CLOSE_FULL' || action.kind === 'HARVEST_FULL') {
          const next = life.candles[m + 1];
          const fillPrice = next ? next.o : life.candles[n - 1].c;
          const r = (sign * (fillPrice - life.entryPrice)) / distance - exitCost;
          st.exited = true; st.exitMinute = m; st.exitR = r;
          st.reason = `ATI_${family}_${action.reason}`;
        } else if (action.kind === 'HARVEST_HALF') {
          // Blended half-realized + half-continues (engine CLOSE_HALF parity).
          if (st.halfRealizedR === undefined) {
            const next = life.candles[m + 1];
            const fillPrice = next ? next.o : life.candles[n - 1].c;
            st.halfRealizedR = ((sign * (fillPrice - life.entryPrice)) / distance - exitCost) / 2;
            // Lock the realized half at breakeven-ish: stop at the fill.
            st.stopPrice = sign === 1 ? Math.max(st.stopPrice, fillPrice) : Math.min(st.stopPrice, fillPrice);
            st.reason = `ATI_${family}_HALF`;
          }
        } else if (action.kind === 'TIGHTEN_STOP' && action.proposedStopPrice !== undefined) {
          // Never-widen (proposal must move the stop toward the price).
          const tighter = sign === 1
            ? action.proposedStopPrice > st.stopPrice && action.proposedStopPrice < raw.c
            : action.proposedStopPrice < st.stopPrice && action.proposedStopPrice > raw.c;
          if (tighter) st.stopPrice = action.proposedStopPrice;
        }
      }
    }

    // Run-to-end close-out + half-realized blending + counter evaluation.
    for (const [key, st] of states) {
      if (!st.exited) {
        const last = life.candles[n - 1];
        const r = (sign * (last.c - life.entryPrice)) / distance - exitCost;
        st.exited = true; st.exitMinute = n - 1; st.exitR = r; st.reason = 'RUN_TO_END';
      }
      if (st.halfRealizedR !== undefined) {
        st.exitR = (st.exitR ?? 0) / 2 + st.halfRealizedR;
        st.reason = st.reason === 'RUN_TO_END' ? 'HALF_THEN_RUN' : st.reason;
      }

      // ISS_COUNTER: evaluate the close-and-reverse sequence at the exit.
      if (key === 'ISS_COUNTER') {
        const exitMinute = st.exitMinute ?? n - 1;
        const counterISO = bucketISO(exitMinute + 1);
        const stream = corpus.closedBefore(life.instrument, counterISO, 240);
        const forecast = stream.length >= 20 ? engine.forecast(life.instrument, stream, counterISO) : null;
        const evaluation = evaluateCounterPosition({
          facts: {
            positionId: lifecycleId, tradeId: lifecycleId, userId: 'replay',
            brokerConnectionId: 'replay', accountKey: 'replay',
            accountType: life.accountType ?? 'DEMO', accountCurrency: life.accountCurrency ?? 'USD',
            brokerId: 'pepperstone-ctrader', instrument: life.instrument,
            direction: life.direction, lotSize: 0.05, entryPrice: life.entryPrice,
            originalStopLoss: life.stopLoss, originalTakeProfit: life.takeProfit,
            openedAt: new Date(life.openedAtISO), initialRiskPnl: life.initialRiskPnl,
            strategyRoute: life.strategyRoute ?? null, isM1Strategy: true,
          },
          forecast,
          primaryRealizedNetR: st.exitR ?? 0,
          guards: settings.counterGuards,
          exitCostR: exitCost,
          lastReversalMinuteAgo: null,
          reversalsToday: 0,
          reentriesToday: 0,
          consecutiveFlips: 0,
        });
        st.counterKind = evaluation.kind;
        if (evaluation.counterQualified && evaluation.counterDirection) {
          // Simulate the counter on the corpus (30-min horizon + SL at 1R,
          // both cost sets). Entry at the next corpus bar's open.
          const cSign = evaluation.counterDirection === 'BUY' ? 1 : -1;
          const afterExit = corpus.slice(life.instrument, counterISO, bucketISO(exitMinute + 31));
          const entryBar = afterExit[0];
          if (entryBar) {
            const cEntry = entryBar.open;
            const cStop = cEntry - cSign * distance;
            const cCost = entryCostR(life.instrument, distance) + exitCostR(life.instrument, distance);
            let counterR: number | null = null;
            for (let i = 1; i < Math.min(31, afterExit.length); i++) {
              const b = afterExit[i];
              const hitSl = cSign === 1 ? b.low <= cStop : b.high >= cStop;
              if (hitSl) { counterR = -1 - cCost; break; }
            }
            if (counterR === null) {
              const exitBar = afterExit[Math.min(30, afterExit.length - 1)] ?? entryBar;
              counterR = (cSign * (exitBar.close - cEntry)) / distance - cCost;
            }
            st.counterNetR = counterR;
          }
        }
      }

      outcomes.push({
        policy: key,
        lifecycleId,
        instrument: life.instrument,
        openedAtISO: life.openedAtISO,
        accountType: life.accountType ?? 'DEMO',
        direction: life.direction,
        exited: st.exited,
        exitMinute: st.exitMinute,
        exitR: Number((st.exitR ?? 0).toFixed(4)),
        totalNetR: st.counterNetR !== null && st.counterNetR !== undefined
          ? Number(((st.exitR ?? 0) + st.counterNetR).toFixed(4))
          : Number((st.exitR ?? 0).toFixed(4)),
        exitReason: st.reason,
        counterKind: st.counterKind ?? null,
        selectedFamily: st.family ?? null,
      });
    }
  }

  function allExited(map: Map<PolicyKey, PolicyState>): boolean {
    for (const p of policyKeys) {
      const st = map.get(p);
      if (st && !st.exited) return false;
    }
    return true;
  }

  // ─── Summary ──────────────────────────────────────────────────────────────
  fs.mkdirSync(outDir, { recursive: true });
  const outcomesPath = path.join(outDir, 'ati-outcomes.jsonl');
  const fd = fs.openSync(outcomesPath, 'w');
  for (const o of outcomes) fs.writeSync(fd, JSON.stringify(o) + '\n');
  fs.closeSync(fd);

  const summary: Record<string, unknown> = {
    engineVersion: ENGINE_VERSION,
    mhpeTier: engine.tier,
    mhpeRegistryVersion: engine.registryVersion,
    policies: policyKeys,
    lifecycles,
    missingCorpus,
    costScale: COST_SCALE,
    userMode,
    forecastStats,
    costModel: {
      instrumentSpreadPips: ATI_INSTRUMENT_SPREAD_PIPS,
      exitSlippagePips: ATI_EXIT_SLIPPAGE_PIPS,
      commissionR: ATI_COMMISSION_R,
      counterEntryLeg: 'half-spread entry leg charged on counter entries',
    },
    perPolicy: {},
  };

  for (const p of policyKeys) {
    const rows = outcomes.filter((o) => o.policy === p);
    const rs = rows.map((o) => o.exitR ?? 0);
    const totals = rows.map((o) => o.totalNetR ?? o.exitR ?? 0);
    const gains = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
    const losses = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
    const mean = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : 0;
    // Drawdown on the chronological cumulative curve.
    let cum = 0; let peak = 0; let mdd = 0;
    for (const o of [...rows].sort((a, b) => a.openedAtISO.localeCompare(b.openedAtISO))) {
      cum += o.exitR ?? 0;
      if (cum > peak) peak = cum;
      if (peak - cum > mdd) mdd = peak - cum;
    }
    const byInstrument: Record<string, { n: number; meanR: number; totalR: number }> = {};
    for (const o of rows) {
      byInstrument[o.instrument] ??= { n: 0, meanR: 0, totalR: 0 };
      byInstrument[o.instrument].n += 1;
      byInstrument[o.instrument].totalR += o.exitR ?? 0;
    }
    for (const k of Object.keys(byInstrument)) {
      byInstrument[k].totalR = Number(byInstrument[k].totalR.toFixed(2));
      byInstrument[k].meanR = Number((byInstrument[k].totalR / byInstrument[k].n).toFixed(4));
    }
    const familyCounts: Record<string, number> = {};
    for (const o of rows) {
      if (o.selectedFamily) familyCounts[o.selectedFamily] = (familyCounts[o.selectedFamily] ?? 0) + 1;
    }
    const counterKinds: Record<string, number> = {};
    for (const o of rows) {
      if (o.counterKind) counterKinds[o.counterKind] = (counterKinds[o.counterKind] ?? 0) + 1;
    }
    (summary.perPolicy as Record<string, unknown>)[p] = {
      n: rows.length,
      meanNetR: Number(mean.toFixed(4)),
      totalNetR: Number(rs.reduce((a, b) => a + b, 0).toFixed(2)),
      totalNetRWithCounter: Number(totals.reduce((a, b) => a + b, 0).toFixed(2)),
      winRate: Number((rs.filter((r) => r > 0).length / Math.max(1, rs.length)).toFixed(4)),
      profitFactor: losses > 0 ? Number((gains / losses).toFixed(4)) : null,
      maxDrawdownR: Number(mdd.toFixed(2)),
      byInstrument,
      selectedFamilyCounts: familyCounts,
      counterKinds,
    };
  }

  fs.writeFileSync(path.join(outDir, 'ati-summary.json'), JSON.stringify(summary, null, 2));
  console.log(`lifecycles=${lifecycles} missingCorpus=${missingCorpus} outcomes=${outcomes.length}`);
  console.log(`forecasts: computed=${forecastStats.computed} cacheHits=${forecastStats.cacheHits}`);
  for (const p of policyKeys) {
    const s = (summary.perPolicy as Record<string, { n: number; meanNetR: number; totalNetR: number }>)[p];
    console.log(`  ${p}: n=${s.n} meanR=${s.meanNetR} totalR=${s.totalNetR}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
