/**
 * IREX-APG-002 — Replay & qualification engine v2.
 *
 * Replays the EXACT v2 production decision pipeline (six-class discriminator
 * + EV-authoritative arbitration) over historical M1 lifecycles and compares
 * the challenger family against the deployed baseline and simple alternatives:
 *
 *   Baselines
 *     A      deployed paper profit-lock ladder (0.395R arm, 0.40–0.90)
 *     B      fixed 50% peak capture
 *     C15    1.5×ATR trailing stop   (APG-001's strongest simple alternative)
 *     C20    2.0×ATR trailing stop   (vol-adjusted challenger baselines)
 *     C25    2.5×ATR trailing stop
 *     D      breakeven move at +1R
 *     C15R   regime-adaptive ATR trailing stop (IREX-APG-003): per-regime k
 *            from a FROZEN map (train-window coordinate ascent + 1-SE rule),
 *            regime latched every 2 minutes from decision-time features
 *   Challengers (all use the corrected arbitration of §2)
 *     E1     deterministic v2 guardian (parametric recovery probabilities)
 *     E2     + LightGBM recovery model override
 *     E2R    + LightGBM with per-regime isotonic calibration (IREX-APG-003)
 *     E3     + CatBoost taxonomy adverse-evidence override
 *     E4     + discrete-time hazard survival model override (monotone)
 *     E5     calibrated hybrid ensemble override
 *
 * EXECUTION REALISM (§5): every policy decision at minute t fills at the
 * NEXT bar's open with adverse slippage; barrier exits fill at the barrier
 * with slippage; every exit pays the exit-leg cost (half-spread + slippage +
 * commission). Decision-time EVs use the production cost estimate (more
 * conservative); realized outcomes use the realistic fill cost.
 *
 * CAUSALITY: decisions at minute t use only candles with bucket+60s <= t.
 *
 * Modes:
 *   --dump-features PATH  write per-minute decision-time feature rows (the
 *                         Python trainer's input — zero cross-language drift)
 *   --models-dir DIR      challenger model artifacts: {PEAK,TP,STOP,BREAKEVEN}.json
 *                         + taxonomy.json (missing files => that challenger
 *                         degrades to E1 with an explicit marker)
 *   --e2r-models DIR      IREX-APG-003 E2R artifacts (per-regime calibration)
 *   --c15r-map PATH       IREX-APG-003 frozen C15R k-map JSON
 *                         ({stressedVolR, k: {regime -> k}})
 *
 * Usage:
 *   npx ts-node --transpile-only -O '{"module":"commonjs"}' scripts/apg-replay-v2.ts \
 *     --input lifecycles.jsonl --out decisions.jsonl --summary summary.json \
 *     [--dump-features features.jsonl] [--models-dir artifacts/apg/models/apg-e2]
 */
import * as fs from 'fs';
import * as path from 'path';
import { ApgPositionLifecycle } from '../src/modules/trading/apg/position-lifecycle';
import { buildApgFeatureVector } from '../src/modules/trading/apg/feature-engine';
import {
  runDeterministicDetectors,
  adverseEvidenceProbability,
} from '../src/modules/trading/apg/detectors';
import { evaluateThesisInvalidation } from '../src/modules/trading/apg/thesis-invalidation';
import { predictRecoveryProbabilities } from '../src/modules/trading/apg/recovery-predictor';
import { computeDynamicGivebackFloor } from '../src/modules/trading/apg/giveback-controller';
import { evaluateExpectedExitValue } from '../src/modules/trading/apg/expected-exit-value';
import { decideExit } from '../src/modules/trading/apg/decision-ensemble';
import { estimateCloseCostR } from '../src/modules/trading/apg/apg-guardian.service';
import {
  apgModelFeatureRow,
  apgMarketRegime,
  loadRecoveryModelArtifact,
  loadTaxonomyModelArtifact,
} from '../src/modules/trading/apg/model-adapters';
import { evaluatePaperProfitLock } from '../src/modules/broker/adapters/paper-broker.adapter';
import {
  ApgBrokerMark,
  ApgDecision,
  ApgFeatureVector,
  ApgM1Candle,
  ApgPathTelemetry,
  ApgPositionFacts,
  ApgRecoveryProbabilities,
} from '../src/modules/trading/apg/apg-contracts';

// ─── Input types ────────────────────────────────────────────────────────────

interface ReplayCandle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  spread?: number;
}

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
  candles: ReplayCandle[];
}

// ─── Instrument cost table (research defaults; pips) ────────────────────────

const INSTRUMENT_SPREAD_PIPS: Record<string, number> = {
  EURUSD: 0.6, GBPUSD: 0.9, USDJPY: 0.7, AUDUSD: 0.8, USDCAD: 1.0, USDCHF: 1.1,
};
const EXIT_SLIPPAGE_PIPS = 0.2;
const COMMISSION_R = 0.02;
/** Decision-time cost fallback when no spread is observable (production). */
const DECISION_COST_FALLBACK_R = 0.08;

function pipSize(instrument: string): number {
  return instrument.includes('JPY') ? 0.01 : 0.0001;
}

/** Realized exit-leg cost in R for one lifecycle (half spread + slip + commission). */
function exitCostR(instrument: string, stopDistancePrice: number): number {
  const spreadPips = INSTRUMENT_SPREAD_PIPS[instrument] ?? 1.0;
  const pip = pipSize(instrument);
  const exitLegPrice = (spreadPips / 2 + EXIT_SLIPPAGE_PIPS) * pip;
  if (stopDistancePrice <= 0) return DECISION_COST_FALLBACK_R;
  return Math.max(0.03, exitLegPrice / stopDistancePrice + COMMISSION_R);
}

// ─── Policy outcome accounting ──────────────────────────────────────────────

interface PolicyState {
  exited: boolean;
  /** Minute the exit SIGNAL occurred (fill happens next bar). */
  signalMinute: number | null;
  exitR: number | null;
  reason: string;
}

interface Outcome {
  policy: string;
  exited: boolean;
  exitMinute: number | null;
  exitR: number | null;
  exitReason: string;
}

// ─── Model challenger wiring ────────────────────────────────────────────────

interface ChallengerModels {
  recovery: {
    version: string;
    kind: string;
    predictTarget: (target: string, features: ApgFeatureVector, distanceR: number) => Record<number, number>;
    uncertainty: number;
  } | null;
  taxonomy: {
    version: string;
    adverseEvidenceProbability: (features: ApgFeatureVector) => number;
  } | null;
  label: string;
}

function loadChallenger(modelsDir: string | null, label: string): ChallengerModels {
  const empty: ChallengerModels = { recovery: null, taxonomy: null, label: `${label}:E1_FALLBACK` };
  if (!modelsDir) return { ...empty, label: `${label}:DETERMINISTIC` };
  const dir = path.resolve(modelsDir);
  if (!fs.existsSync(dir)) return empty;
  let recovery: ChallengerModels['recovery'] = null;
  let taxonomy: ChallengerModels['taxonomy'] = null;
  const peakPath = path.join(dir, 'PEAK.json');
  if (fs.existsSync(peakPath)) {
    try {
      const artifact = loadRecoveryModelArtifact(peakPath);
      recovery = {
        version: artifact.version,
        kind: artifact.kind,
        predictTarget: artifact.predictTarget,
        uncertainty: artifact.uncertainty,
      };
    } catch {
      recovery = null;
    }
  }
  const taxonomyPath = path.join(dir, 'taxonomy.json');
  if (fs.existsSync(taxonomyPath)) {
    try {
      const t = loadTaxonomyModelArtifact(taxonomyPath);
      taxonomy = { version: t.version, adverseEvidenceProbability: t.adverseEvidenceProbability };
    } catch {
      taxonomy = null;
    }
  }
  const parts = [label];
  parts.push(recovery ? `MODEL_${recovery.kind}` : 'E1_FALLBACK');
  if (taxonomy) parts.push('TAXONOMY');
  return { recovery, taxonomy, label: parts.join(':') };
}

/** Recovery probabilities with the challenger model override (all targets). */
function challengerRecovery(
  base: ApgRecoveryProbabilities[],
  models: ChallengerModels,
  features: ApgFeatureVector,
  facts: ApgPositionFacts,
  peakR: number,
  currentR: number,
  stopR: number,
): ApgRecoveryProbabilities[] {
  const model = models.recovery;
  if (!model) return base;
  const riskDistance = Math.abs(facts.entryPrice - facts.originalStopLoss);
  if (riskDistance <= 0) return base;
  const tpR = Math.abs(facts.originalTakeProfit - facts.entryPrice) / riskDistance;
  const targets: Array<{ target: string; distanceR: number }> = [];
  if (peakR > currentR) targets.push({ target: 'PEAK', distanceR: peakR - currentR });
  if (currentR < 0) targets.push({ target: 'BREAKEVEN', distanceR: -currentR });
  if (tpR > currentR) targets.push({ target: 'TP', distanceR: tpR - currentR });
  if (currentR > stopR) targets.push({ target: 'STOP', distanceR: stopR - currentR });
  if (targets.length === 0) return base;
  return targets.map(({ target, distanceR }) => {
    const byHorizon = model.predictTarget(target, features, Math.abs(distanceR));
    return {
      target: target as ApgRecoveryProbabilities['target'],
      byHorizon,
      method: 'MODEL_OVERRIDE' as const,
      modelVersion: model.version,
      uncertainty: Object.fromEntries(
        Object.keys(byHorizon).map((h) => [h, model.uncertainty]),
      ),
    };
  });
}

// ─── Metrics ────────────────────────────────────────────────────────────────

interface PolicyMetrics {
  policy: string;
  label: string;
  lifecycles: number;
  meanExitR: number;
  medianExitR: number;
  winRate: number;
  profitFactor: number;
  netExpectancyR: number;
  maxDrawdownR: number;
  winnerToLoserRate: number;
  meanGivebackR: number;
  meanProfitCapture: number;
  grossWinR: number;
  grossLossR: number;
}

interface ComparisonMetrics {
  policy: string;
  vsBaseline: string;
  rescuedCount: number;
  sacrificedCount: number;
  preservedProfitR: number;
  sacrificedProfitR: number;
  netBenefitR: number;
  prematureTpClosures: number;
  winnerToLoserBaseline: number;
  winnerToLoserPolicy: number;
  bootstrapCi95: { netBenefitLowR: number; netBenefitHighR: number };
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function computeMetrics(
  policy: string,
  label: string,
  outcomes: Outcome[],
  peakByLifecycle: Map<string, number>,
): PolicyMetrics {
  const rs = outcomes.map((o) => o.exitR ?? 0);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  // Drawdown over the chronological lifecycle sequence.
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rs) {
    cum += r;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const winnerToLoser = outcomes.filter((o) => {
    const p = peakByLifecycle.get(idOf(o)) ?? 0;
    return p >= 0.15 && (o.exitR ?? 0) <= 0;
  }).length;
  const givebacks = outcomes.map((o) => {
    const p = peakByLifecycle.get(idOf(o)) ?? 0;
    return Math.max(0, p - (o.exitR ?? 0));
  });
  const captures = outcomes
    .filter((o) => (peakByLifecycle.get(idOf(o)) ?? 0) > 0.05)
    .map((o) => (o.exitR ?? 0) / (peakByLifecycle.get(idOf(o)) as number));
  const sorted = [...rs].sort((a, b) => a - b);
  const median = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)];
  return {
    policy,
    label,
    lifecycles: outcomes.length,
    meanExitR: Number(mean(rs).toFixed(4)),
    medianExitR: Number(median.toFixed(4)),
    winRate: Number((wins.length / Math.max(1, rs.length)).toFixed(4)),
    profitFactor: Number((grossLoss === 0 ? (grossWin > 0 ? 99 : 0) : grossWin / grossLoss).toFixed(4)),
    netExpectancyR: Number(mean(rs).toFixed(4)),
    maxDrawdownR: Number(dd.toFixed(4)),
    winnerToLoserRate: Number((winnerToLoser / Math.max(1, outcomes.length)).toFixed(4)),
    meanGivebackR: Number(mean(givebacks).toFixed(4)),
    meanProfitCapture: Number(mean(captures).toFixed(4)),
    grossWinR: Number(grossWin.toFixed(2)),
    grossLossR: Number(grossLoss.toFixed(2)),
  };
}

function idOf(outcome: Outcome): string {
  return (outcome as Outcome & { lifecycleId?: string }).lifecycleId ?? '';
}

function computeComparison(
  policy: string,
  policyOutcomes: Map<string, Outcome>,
  baselineOutcomes: Map<string, Outcome>,
  tpAtMinuteByLifecycle: Map<string, number | null>,
): ComparisonMetrics {
  const ids = [...policyOutcomes.keys()];
  let rescued = 0;
  let sacrificed = 0;
  let preserved = 0;
  let sacrificedProfit = 0;
  let prematureTp = 0;
  const benefits: Array<{ id: string; benefit: number }> = [];
  for (const id of ids) {
    const p = policyOutcomes.get(id);
    const a = baselineOutcomes.get(id);
    if (!p || !a) continue;
    const pr = p.exitR ?? 0;
    const ar = a.exitR ?? 0;
    const benefit = pr - ar;
    benefits.push({ id, benefit });
    if (benefit > 1e-9) {
      rescued += 1;
      preserved += benefit;
    } else if (benefit < -1e-9) {
      sacrificed += 1;
      sacrificedProfit += -benefit;
    }
    // Premature TP closure: this policy closed by its own signal BEFORE the
    // path later reached TP (a later TP barrier existed and was unfulfilled).
    const tpAt = tpAtMinuteByLifecycle.get(id) ?? null;
    if (
      p.exitReason !== 'TP' &&
      tpAt !== null &&
      p.exitMinute !== null &&
      p.exitMinute < tpAt
    ) {
      prematureTp += 1;
    }
  }
  // Position-level bootstrap over the per-lifecycle benefits.
  const rng = mulberry32(20261222);
  const boot: number[] = [];
  for (let i = 0; i < 1000; i++) {
    let sum = 0;
    for (let j = 0; j < benefits.length; j++) {
      sum += benefits[Math.floor(rng() * benefits.length)].benefit;
    }
    boot.push(sum / Math.max(1, benefits.length));
  }
  boot.sort((a, b) => a - b);
  const low = boot[Math.floor(0.025 * boot.length)] ?? 0;
  const high = boot[Math.floor(0.975 * boot.length)] ?? 0;
  return {
    policy,
    vsBaseline: 'A',
    rescuedCount: rescued,
    sacrificedCount: sacrificed,
    preservedProfitR: Number(preserved.toFixed(2)),
    sacrificedProfitR: Number(sacrificedProfit.toFixed(2)),
    netBenefitR: Number((preserved - sacrificedProfit).toFixed(2)),
    prematureTpClosures: prematureTp,
    winnerToLoserBaseline: 0,
    winnerToLoserPolicy: 0,
    bootstrapCi95: {
      netBenefitLowR: Number(low.toFixed(4)),
      netBenefitHighR: Number(high.toFixed(4)),
    },
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── IREX-APG-003: frozen C15R regime-adaptive trailing-stop map ───────────

interface C15rFrozenMap {
  stressedVolR: number;
  /** regime -> k multiplier (ATR multiples). DEFAULT/INCOMPLETE = 1.5. */
  k: Record<string, number>;
  kArgmax?: Record<string, number>;
  provenance?: string;
}

function loadC15rMap(p: string | null): C15rFrozenMap | null {
  if (!p) return null;
  const raw = JSON.parse(fs.readFileSync(p, 'utf-8')) as C15rFrozenMap;
  if (typeof raw.stressedVolR !== 'number' || !raw.k) {
    throw new Error(`invalid C15R map: ${p}`);
  }
  return raw;
}

// ─── Main ───────────────────────────────────────────────────────────────────

function main(): void {
  const args = process.argv.slice(2);
  const flag = (name: string): string | null => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const inputPath = flag('input');
  const outPath = flag('out');
  const summaryPath = flag('summary');
  const featuresPath = flag('dump-features');
  const outcomesPath = flag('dump-outcomes');
  const e2Dir = flag('e2-models');
  const e2rDir = flag('e2r-models');
  const e3Dir = flag('e3-models');
  const e4Dir = flag('e4-models');
  const e5Dir = flag('e5-models');
  const c15rMapPath = flag('c15r-map');
  if (!inputPath) {
    console.error('usage: apg-replay-v2.ts --input lifecycles.jsonl [--out d.jsonl] [--summary s.json] [--dump-features f.jsonl] [--e2-models DIR] [--e2r-models DIR] [--c15r-map MAP.json] ...');
    process.exit(2);
  }
  const c15rMap = loadC15rMap(c15rMapPath);

  const challengers: Array<{ key: string; models: ChallengerModels }> = [
    { key: 'E1', models: { recovery: null, taxonomy: null, label: 'E1:DETERMINISTIC_V2' } },
    { key: 'E2', models: loadChallenger(e2Dir, 'E2') },
    { key: 'E2R', models: loadChallenger(e2rDir, 'E2R') },
    { key: 'E3', models: loadChallenger(e3Dir, 'E3') },
    { key: 'E4', models: loadChallenger(e4Dir, 'E4') },
    { key: 'E5', models: loadChallenger(e5Dir, 'E5') },
  ];
  // Canonical policy key list (IREX-APG-003: + C15R when its frozen map is
  // provided; + E2R challenger). Used for outcome maps, policy states,
  // finalization and metrics so no list can drift from another.
  const policyKeys: string[] = [
    'A', 'B', 'C15', 'C20', 'C25', 'D',
    ...(c15rMap ? ['C15R'] : []),
    ...challengers.map((c) => c.key),
  ];

  const lines = fs.readFileSync(inputPath, 'utf-8').split('\n').filter((l) => l.trim());
  const decisionRows: unknown[] = [];
  const featureRows: unknown[] = [];
  const featuresOut = featuresPath ? fs.openSync(featuresPath, 'w') : null;

  // outcome[policy][lifecycleId]
  const outcomes = new Map<string, Map<string, Outcome>>();
  for (const p of policyKeys) {
    outcomes.set(p, new Map());
  }
  const peakByLifecycle = new Map<string, number>();
  const tpAtMinuteByLifecycle = new Map<string, number | null>();
  let lifecycles = 0;

  for (const line of lines) {
    const life = JSON.parse(line) as ReplayLifecycle;
    lifecycles += 1;
    const lifecycleId = life.lifecycleId ?? `${life.instrument}-${life.openedAtISO}`;
    const openedAt = new Date(life.openedAtISO);
    const risk = life.initialRiskPnl && life.initialRiskPnl > 0 ? life.initialRiskPnl : null;
    const distance = Math.abs(life.entryPrice - life.stopLoss);
    const pip = pipSize(life.instrument);
    const exitCost = exitCostR(life.instrument, distance);
    const facts: ApgPositionFacts = {
      positionId: lifecycleId,
      tradeId: lifecycleId,
      userId: 'replay',
      brokerConnectionId: 'replay',
      accountKey: 'replay',
      accountType: 'DEMO',
      accountCurrency: 'USD',
      brokerId: 'pepperstone-ctrader',
      instrument: life.instrument,
      direction: life.direction,
      lotSize: 0.05,
      entryPrice: life.entryPrice,
      originalStopLoss: life.stopLoss,
      originalTakeProfit: life.takeProfit,
      openedAt,
      initialRiskPnl: risk,
      strategyRoute: life.strategyRoute ?? null,
      isM1Strategy: true,
    };
    const candles = life.candles.map(toM1);
    const n = life.candles.length;

    // ── Path references (for outcomes; NOT visible to decisions) ──────────
    const pathPeakR = (() => {
      let peak = -Infinity;
      for (const c of life.candles) {
        const favorable = life.direction === 'BUY' ? c.h : -c.l;
        peak = Math.max(peak, (favorable - (life.direction === 'BUY' ? life.entryPrice : -life.entryPrice)) / distance);
      }
      return Number.isFinite(peak) ? peak : 0;
    })();
    peakByLifecycle.set(lifecycleId, pathPeakR);

    // Lifecycle state (shared, decision-time only).
    const lifecycle = new ApgPositionLifecycle(facts);
    let telemetry: ApgPathTelemetry = {
      maxFavorablePnl: 0, maxAdversePnl: 0, profitGiveback: 0,
      observationCount: 0, peakObservedAt: null, lastObservedAt: null,
    };

    // ── Policy states ──────────────────────────────────────────────────────
    const st: Record<string, PolicyState> = {};
    for (const p of policyKeys) {
      st[p] = { exited: false, signalMinute: null, exitR: null, reason: 'RUN_TO_END' };
    }
    const cfA = { peak: 0 };
    const cfB = { peak: 0 };
    const trail: Record<string, { peakPrice: number; atr: number; k: number }> = {
      C15: { peakPrice: life.direction === 'BUY' ? -Infinity : Infinity, atr: 0, k: 1.5 },
      C20: { peakPrice: life.direction === 'BUY' ? -Infinity : Infinity, atr: 0, k: 2.0 },
      C25: { peakPrice: life.direction === 'BUY' ? -Infinity : Infinity, atr: 0, k: 2.5 },
    };
    if (c15rMap) {
      // C15R: k is per-regime from the frozen map; the regime is latched
      // every 2 minutes from decision-time features (exact offline-walker
      // semantics: the regime at even minute m applies to minutes m and m+1).
      trail.C15R = { peakPrice: life.direction === 'BUY' ? -Infinity : Infinity, atr: 0, k: 0 };
    }
    let c15rRegime = 'INCOMPLETE';
    const cfD = { moved: false, stop: life.stopLoss };
    const eStates = new Map<string, { previousDecision: ApgDecision | null; stopPrice: number; tightened: boolean }>();
    for (const c of challengers) {
      eStates.set(c.key, { previousDecision: null, stopPrice: life.stopLoss, tightened: false });
    }
    const pendingFills = new Map<string, { minute: number; action: string; reason: string }>();

    /** Tightened-stop touch check for a challenger at bar m (fill at the stop). */
    const tightenedStopHit = (key: string, m: number): boolean => {
      const eState = eStates.get(key)!;
      if (!eState.tightened) return false;
      const raw = life.candles[m];
      const hit = life.direction === 'BUY' ? raw.l <= eState.stopPrice : raw.h >= eState.stopPrice;
      if (!hit) return false;
      const r = ((eState.stopPrice - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) / Math.max(1e-9, distance);
      st[key].exited = true;
      st[key].signalMinute = m;
      st[key].exitR = Number((r - exitCost).toFixed(4));
      st[key].reason = 'TIGHTENED_STOP';
      return true;
    };

    const markFor = (raw: ReplayCandle): ApgBrokerMark => {
      const at = new Date(new Date(raw.t).getTime() + 60_000);
      const move = life.direction === 'BUY' ? raw.c - life.entryPrice : life.entryPrice - raw.c;
      const netPnl = risk !== null && distance > 0 ? (move / distance) * risk : 0;
      return {
        observedAt: at, netPnl, currentPrice: raw.c,
        stopLoss: life.stopLoss, takeProfit: life.takeProfit,
        markIsStale: false, markObservedAt: at, commission: 0.03, swap: 0,
      };
    };
    const markR = (raw: ReplayCandle): number => {
      const move = life.direction === 'BUY' ? raw.c - life.entryPrice : life.entryPrice - raw.c;
      return distance > 0 ? move / distance : 0;
    };
    /** Fill an exit signalled at minute m at bar m+1's open, with exit-leg cost. */
    const fillExit = (policy: string, m: number, reason: string, barrierR: number | null): boolean => {
      const next = life.candles[m + 1];
      let r: number;
      if (barrierR !== null) {
        r = barrierR; // TP/SL fills at the barrier
      } else if (next) {
        const move = life.direction === 'BUY' ? next.o - life.entryPrice : life.entryPrice - next.o;
        r = distance > 0 ? move / distance : 0;
      } else {
        const last = life.candles[n - 1];
        const move = life.direction === 'BUY' ? last.c - life.entryPrice : life.entryPrice - last.c;
        r = distance > 0 ? move / distance : 0;
      }
      st[policy].exited = true;
      st[policy].signalMinute = m;
      st[policy].exitR = Number((r - exitCost).toFixed(4));
      st[policy].reason = reason;
      return true;
    };
    const barrierOutcome = (raw: ReplayCandle): 'TP' | 'SL' | null => {
      const hitTp = life.direction === 'BUY' ? raw.h >= life.takeProfit : raw.l <= life.takeProfit;
      const hitSl = life.direction === 'BUY' ? raw.l <= life.stopLoss : raw.h >= life.stopLoss;
      if (hitTp && hitSl) return 'SL';
      if (hitSl) return 'SL';
      if (hitTp) return 'TP';
      return null;
    };
    const tpR = Math.abs(life.takeProfit - life.entryPrice) / Math.max(1e-9, distance);

    for (let m = 0; m < n; m++) {
      const raw = life.candles[m];
      const at = new Date(new Date(raw.t).getTime() + 60_000);
      const mark = markFor(raw);

      // Lifecycle + features (decision-time; uses data <= m).
      const snapshot = lifecycle.tick(mark, risk, at);
      telemetry = {
        maxFavorablePnl: snapshot.peakPnl,
        maxAdversePnl: Math.min(telemetry.maxAdversePnl, mark.netPnl),
        profitGiveback: Math.max(0, snapshot.peakPnl - mark.netPnl),
        observationCount: telemetry.observationCount + 1,
        peakObservedAt: snapshot.peakObservedAt,
        lastObservedAt: at,
      };
      const features = buildApgFeatureVector({
        facts, mark, lifecycle: snapshot, telemetry,
        m1Candles: candles.slice(0, m + 1).reverse(), observedAt: at,
      });
      const currentR = markR(raw);
      const peakR = risk !== null ? snapshot.peakPnl / risk : 0;

      // IREX-APG-003: latch the C15R regime on even minutes (decision-time
      // features only — identical inputs to the Python regime dump).
      if (c15rMap && m % 2 === 0) {
        c15rRegime = apgMarketRegime(features, { stressedVolR: c15rMap.stressedVolR });
      }

      // ── Feature dump (every 2 minutes + every exit minute) ──────────────
      if (featuresOut && (m % 2 === 0)) {
        featureRows.push({
          lifecycleId,
          instrument: life.instrument,
          direction: life.direction,
          minute: m,
          openedAtISO: life.openedAtISO,
          peakR: Number(peakR.toFixed(4)),
          currentR: Number(currentR.toFixed(4)),
          distanceToPeakR: Number(Math.max(0, peakR - currentR).toFixed(4)),
          features,
          flat: apgModelFeatureRow(features, Math.max(0.01, peakR - currentR), 30),
        });
      }

      // ── Baseline policies (data <= m; fills next bar) ────────────────────
      if (!st.A.exited) {
        cfA.peak = Math.max(cfA.peak, mark.netPnl);
        if (risk && evaluatePaperProfitLock({
          maxFavorablePnl: cfA.peak.toFixed(8), currentPnl: mark.netPnl.toFixed(8),
          initialRiskPnl: risk.toFixed(8), isM1Strategy: true,
          strategyRoute: life.strategyRoute ?? null,
        }).shouldClose) {
          fillExit('A', m, 'PROFIT_PROTECTION', null);
        } else if (currentR <= -1 || barrierOutcome(raw) === 'SL') fillExit('A', m, 'STOP', -1);
        else if (barrierOutcome(raw) === 'TP') fillExit('A', m, 'TP', tpR);
      }
      if (!st.B.exited) {
        cfB.peak = Math.max(cfB.peak, mark.netPnl);
        if (risk && cfB.peak > 0 && mark.netPnl <= cfB.peak * 0.5) fillExit('B', m, 'FIXED_50', null);
        else if (currentR <= -1 || barrierOutcome(raw) === 'SL') fillExit('B', m, 'STOP', -1);
        else if (barrierOutcome(raw) === 'TP') fillExit('B', m, 'TP', tpR);
      }
      for (const [key, t] of Object.entries(trail)) {
        const s = st[key];
        if (s.exited) continue;
        const window = life.candles.slice(Math.max(0, m - 14), m + 1);
        t.atr = window.reduce((a, c) => a + (c.h - c.l), 0) / Math.max(1, window.length);
        t.peakPrice = life.direction === 'BUY' ? Math.max(t.peakPrice, raw.h) : Math.min(t.peakPrice, raw.l);
        // C15R uses the frozen per-regime k (DEFAULT fallback = 1.5).
        const k = key === 'C15R'
          ? (c15rMap!.k[c15rRegime] ?? c15rMap!.k.DEFAULT ?? 1.5)
          : t.k;
        t.k = k;
        const stopPrice = life.direction === 'BUY' ? t.peakPrice - k * t.atr : t.peakPrice + k * t.atr;
        if (m >= 14 && (life.direction === 'BUY' ? raw.c <= stopPrice : raw.c >= stopPrice)) {
          const r = ((stopPrice - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) / Math.max(1e-9, distance);
          fillExit(key, m, key === 'C15R' ? `ATR_TRAIL_REGIME_${k}` : `ATR_TRAIL_${k}`, r);
        } else if (currentR <= -1 || barrierOutcome(raw) === 'SL') fillExit(key, m, 'STOP', -1);
        else if (barrierOutcome(raw) === 'TP') fillExit(key, m, 'TP', tpR);
      }
      if (!st.D.exited) {
        if (!cfD.moved && currentR >= 1) { cfD.moved = true; cfD.stop = life.entryPrice; }
        const hitStop = life.direction === 'BUY' ? raw.l <= cfD.stop : raw.h >= cfD.stop;
        if (cfD.moved && hitStop) {
          const r = ((cfD.stop - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) / Math.max(1e-9, distance);
          fillExit('D', m, 'BREAKEVEN', r);
        } else if (currentR <= -1 || barrierOutcome(raw) === 'SL') fillExit('D', m, 'STOP', -1);
        else if (barrierOutcome(raw) === 'TP') fillExit('D', m, 'TP', tpR);
      }

      // ── Challenger policies (the full v2 pipeline per challenger) ───────
      for (const challenger of challengers) {
        const key = challenger.key;
        const s = st[key];
        if (s.exited) continue;
        const eState = eStates.get(key)!;

        // Broker barriers are ALWAYS active for live positions: a TP touch
        // ends the trade at the barrier regardless of the guardian's opinion.
        // (The ORIGINAL stop only — a tightened stop is checked below.)
        const barrier = barrierOutcome(raw);
        if (barrier === 'SL' && !eState.tightened) {
          fillExit(key, m, 'STOP', -1);
          continue;
        }
        if (barrier === 'TP') {
          fillExit(key, m, 'TP', tpR);
          continue;
        }
        // A TIGHTENED stop hit ends the trade at the tightened level (the
        // guardian's profit protection acting).
        if (tightenedStopHit(key, m)) continue;

        const detector = runDeterministicDetectors({
          features, peakR, currentR: features.pnlR, givebackR: features.givebackR,
        });
        const thesis = evaluateThesisInvalidation({
          facts, features, currentR: features.pnlR, maeR: features.maeR,
        });
        // Effective stop in R (tightened stops move the adverse boundary up).
        const effectiveStopR = ((eState.stopPrice - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) /
          Math.max(1e-9, distance);
        let recovery = predictRecoveryProbabilities({
          facts, features, peakR, currentR: features.pnlR ?? 0,
          m1Candles: candles.slice(0, m + 1).reverse(), stopR: effectiveStopR,
        });
        if (challenger.models.recovery) {
          recovery = challengerRecovery(
            recovery, challenger.models, features, facts, peakR, features.pnlR ?? 0, effectiveStopR,
          );
        }
        const closeCostR = estimateCloseCostR({
          spreadPrice: raw.spread ?? null,
          entryPrice: life.entryPrice,
          stopDistancePrice: distance,
          commissionR: COMMISSION_R,
        });
        const adverseProb = challenger.models.taxonomy
          ? challenger.models.taxonomy.adverseEvidenceProbability(features)
          : adverseEvidenceProbability(detector);
        const floor = computeDynamicGivebackFloor({
          features, peakR, currentR: features.pnlR,
          estimatedCloseCostR: closeCostR,
          reversalProbability: adverseProb,
          recoveryProbability15m: recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null,
        });
        const ev = evaluateExpectedExitValue({
          facts, features, currentR: features.pnlR ?? 0, peakR,
          floorR: floor.floorR, recovery, estimatedCloseCostR: closeCostR, stopR: effectiveStopR,
          adverseEvidenceProbability: adverseProb,
          maeBreachUnconfirmed: !thesis.invalid && thesis.reason === 'MAE_BREACH_UNCONFIRMED',
          classificationUncertainty: detector.uncertainty ?? null,
        });
        const decision = decideExit({
          facts, features, detector, thesis, givebackFloor: floor, recovery,
          expectedExitValue: ev, mode: 'DEMO_ACTIVE', observedAt: at, tickIndex: m,
          previousDecision: eState.previousDecision,
          decisionId: `replay-${lifecycleId}-${key}-${m}`,
        });
        eState.previousDecision = decision;

        if (decision.selectedAction === 'CLOSE_FULL') {
          pendingFills.set(key, { minute: m, action: 'CLOSE_FULL', reason: decision.reasonCodes.join('|') });
        } else if (decision.selectedAction === 'CLOSE_HALF') {
          // Model the half-close as an exit at half size and continued half:
          // approximate the full-policy outcome by closing half at the next
          // open and continuing the remainder (tracked as a blended exit).
          pendingFills.set(key, { minute: m, action: 'CLOSE_HALF', reason: decision.reasonCodes.join('|') });
        } else if (
          decision.selectedAction === 'TIGHTEN_STOP' &&
          floor.floorR !== null &&
          features.pnlR !== null
        ) {
          // Move the challenger's stop up to the floor level — NEVER wider
          // than the current stop nor the original stop (the never-widen
          // invariant, mirrored from the execution safety adapter).
          const sign = life.direction === 'BUY' ? 1 : -1;
          const proposed = life.entryPrice + sign * floor.floorR * distance;
          const candidate = eState.tightened
            ? (life.direction === 'BUY'
                ? Math.max(eState.stopPrice, proposed)
                : Math.min(eState.stopPrice, proposed))
            : proposed;
          const neverWider = life.direction === 'BUY'
            ? candidate >= life.stopLoss && candidate > eState.stopPrice
            : candidate <= life.stopLoss && candidate < eState.stopPrice;
          const belowMark = life.direction === 'BUY'
            ? candidate <= raw.c
            : candidate >= raw.c;
          if (neverWider && belowMark && Number.isFinite(candidate)) {
            eState.stopPrice = candidate;
            eState.tightened = true;
          }
        }

        if (key === 'E1' && (m % 5 === 0 || decision.selectedAction !== 'HOLD')) {
          decisionRows.push({
            lifecycleId, instrument: life.instrument, minute: m,
            policy: key, decision, markR: Number(currentR.toFixed(4)), peakR: Number(peakR.toFixed(4)),
          });
        }
      }

      // ── Execute pending challenger fills at this bar's open ─────────────
      for (const [key, fill] of [...pendingFills.entries()]) {
        if (fill.minute === m - 1) {
          const next = life.candles[m];
          const move = life.direction === 'BUY' ? next.o - life.entryPrice : life.entryPrice - next.o;
          const openR = distance > 0 ? move / distance : 0;
          if (fill.action === 'CLOSE_FULL') {
            st[key].exited = true;
            st[key].signalMinute = fill.minute;
            st[key].exitR = Number((openR - exitCost).toFixed(4));
            st[key].reason = fill.reason;
          } else {
            // CLOSE_HALF: half realized now; the remainder runs until the
            // pipeline closes it or a barrier ends it (blended outcome).
            st[key].reason = `HALF@${fill.minute}|${fill.reason}`;
            (st[key] as PolicyState & { halfRealizedR?: number }).halfRealizedR = openR - exitCost;
            // continue with the remaining half; subsequent CLOSE_FULL fills
            // the remainder and blends.
          }
          pendingFills.delete(key);
        }
      }
    }

    // ── Finalize outcomes ──────────────────────────────────────────────────
    const finalMarkR = markR(life.candles[n - 1]);
    for (const p of policyKeys) {
      const s = st[p];
      const halfRealized = (s as PolicyState & { halfRealizedR?: number }).halfRealizedR;
      let exitR: number;
      let reason: string;
      if (s.exited) {
        exitR = s.exitR ?? finalMarkR;
        reason = s.reason;
      } else {
        const barrier = barrierOutcome(life.candles[n - 1]);
        exitR = barrier === 'TP' ? tpR - exitCost : barrier === 'SL' ? -1 : finalMarkR - exitCost;
        reason = barrier === 'TP' ? 'TP' : barrier === 'SL' ? 'STOP' : 'RUN_TO_END';
      }
      if (halfRealized !== undefined && !s.exited) {
        // half realized earlier + remainder outcome at end.
        const remainderR = exitR;
        exitR = 0.5 * halfRealized + 0.5 * remainderR;
        reason = `${reason}|BLENDED_HALF`;
      } else if (halfRealized !== undefined && s.exited) {
        exitR = 0.5 * halfRealized + 0.5 * (s.exitR ?? finalMarkR);
      }
      outcomes.get(p)!.set(lifecycleId, {
        policy: p, exited: s.exited, exitMinute: s.signalMinute,
        exitR: Number(exitR.toFixed(4)), exitReason: reason, lifecycleId,
      } as Outcome & { lifecycleId: string });
    }

    // Would the path hit TP after each minute? (for premature-TP accounting;
    // computed from full-path knowledge — used ONLY in metrics, never in
    // decisions.)
    let tpAt: number | null = null;
    for (let m = 0; m < n; m++) {
      if (barrierOutcome(life.candles[m]) === 'TP') { tpAt = m; break; }
    }
    tpAtMinuteByLifecycle.set(lifecycleId, tpAt);
  }

  if (featuresOut) {
    const fd = featuresOut as number;
    for (const row of featureRows) fs.writeSync(fd, JSON.stringify(row) + '\n');
    fs.closeSync(fd);
    console.log(`feature rows: ${featureRows.length}`);
  }
  if (outPath) {
    fs.writeFileSync(outPath, decisionRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  // IREX-APG-003: per-lifecycle outcome rows for every policy (the offline
  // walker validation input + qualification evidence).
  if (outcomesPath) {
    const rows: string[] = [];
    for (const p of policyKeys) {
      for (const o of outcomes.get(p)!.values()) {
        rows.push(JSON.stringify(o));
      }
    }
    fs.writeFileSync(outcomesPath, rows.join('\n') + '\n');
    console.log(`outcome rows: ${rows.length} (${policyKeys.length} policies x ${lifecycles} lifecycles)`);
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  const policyLabels: Record<string, string> = {
    A: 'A:DEPLOYED_LADDER', B: 'B:FIXED_50', C15: 'C15:ATR_TRAIL_1.5',
    C15R: 'C15R:ATR_TRAIL_REGIME_ADAPTIVE',
    C20: 'C20:ATR_TRAIL_2.0', C25: 'C25:ATR_TRAIL_2.5', D: 'D:BREAKEVEN',
  };
  const metrics: PolicyMetrics[] = [];
  const comparisons: ComparisonMetrics[] = [];
  const baselineOutcomes = outcomes.get('A')!;
  for (const p of policyKeys) {
    const outsById = outcomes.get(p)!;
    const label = p.startsWith('E')
      ? (challengers.find((c) => c.key === p)?.models.label ?? p)
      : policyLabels[p];
    const metricsForPolicy = computeMetrics(p, label, [...outsById.values()].map((o) => o as Outcome & { lifecycleId: string }), peakByLifecycle);
    metrics.push(metricsForPolicy);
    if (p !== 'A') {
      const comp = computeComparison(p, outsById, baselineOutcomes, tpAtMinuteByLifecycle);
      comp.winnerToLoserBaseline = metrics.find((m) => m.policy === 'A')?.winnerToLoserRate ?? 0;
      comp.winnerToLoserPolicy = metricsForPolicy.winnerToLoserRate;
      comparisons.push(comp);
    }
  }

  const summary = {
    engine: 'apg-replay-v2',
    engineVersion: '2.1.0',
    lifecycles,
    challengers: Object.fromEntries(challengers.map((c) => [c.key, c.models.label])),
    c15rMap: c15rMap
      ? { stressedVolR: c15rMap.stressedVolR, k: c15rMap.k, provenance: (c15rMap as { provenance?: string }).provenance ?? null }
      : null,
    metrics,
    comparisons,
    costModel: {
      instrumentSpreadPips: INSTRUMENT_SPREAD_PIPS,
      exitSlippagePips: EXIT_SLIPPAGE_PIPS,
      commissionR: COMMISSION_R,
      decisionFallbackR: DECISION_COST_FALLBACK_R,
      note: 'all policy exits fill at next-bar open (or barrier) minus exit-leg cost',
    },
  };
  if (summaryPath) {
    fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  }
  console.log(`replayed ${lifecycles} lifecycles`);
  for (const m of metrics) {
    console.log(
      `${m.policy.padEnd(4)} meanR=${m.meanExitR.toFixed(3).padStart(7)} win=${(100 * m.winRate).toFixed(1).padStart(5)}% ` +
      `PF=${m.profitFactor.toFixed(2).padStart(5)} w2l=${(100 * m.winnerToLoserRate).toFixed(1).padStart(5)}% ` +
      `gb=${m.meanGivebackR.toFixed(3).padStart(6)} dd=${m.maxDrawdownR.toFixed(2).padStart(6)} ${m.label}`,
    );
  }
  for (const c of comparisons) {
    console.log(
      `${c.policy} vs A: rescued=${c.rescuedCount} sacrificed=${c.sacrificedCount} ` +
      `netBenefit=${c.netBenefitR.toFixed(2)}R CI=[${c.bootstrapCi95.netBenefitLowR.toFixed(3)}, ${c.bootstrapCi95.netBenefitHighR.toFixed(3)}] ` +
      `prematureTP=${c.prematureTpClosures}`,
    );
  }
}

function toM1(candle: ReplayCandle): ApgM1Candle {
  return {
    bucketTime: new Date(candle.t),
    open: candle.o, high: candle.h, low: candle.l, close: candle.c,
    spreadClose: candle.spread ?? null,
    sampleCount: 10, positiveQuoteSampleCount: 10,
    lastQuoteSampleAt: new Date(new Date(candle.t).getTime() + 30_000),
    source: 'ctrader-broker-native',
  };
}

void path;
main();
