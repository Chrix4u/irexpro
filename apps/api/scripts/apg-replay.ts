/**
 * IREX-APG-001 Phase 19 — Deterministic lifecycle replay engine (TypeScript).
 *
 * Replays the EXACT production decision pipeline (the same modules the 5s
 * guardian uses — zero reimplementation drift) over historical M1 candles for
 * synthetic trade lifecycles, and compares counterfactual exit policies:
 *
 *   Baseline A — deployed paper profit-lock ladder (0.395R arm, 0.40–0.90)
 *   Baseline B — fixed 50% peak capture from first profit
 *   Baseline C — volatility-adjusted trailing stop (1.5×ATR from peak)
 *   Baseline D — breakeven move at +1R (stop to entry after 1R)
 *   Candidate E — APG deterministic ensemble (this delivery)
 *   Candidate F — APG + parametric recovery override (model slot; same as E
 *                 until a trained model is registered)
 *
 * Causality: decisions at minute t use ONLY candles with bucket+60s <= t
 * (the feature engine enforces this) and the synthetic mark at t. No future
 * data. Observation ends at the last candle — outcomes are recorded at that
 * point (no fabricated continuation).
 *
 * INPUT format (JSONL, one per line): {instrument, direction, entryPrice,
 * stopLoss, takeProfit, openedAtISO, initialRiskPnl, strategyRoute,
 * candles: [{t, o, h, l, c, spread?}...]} (candles oldest-first).
 *
 * Run: npx ts-node scripts/apg-replay.ts --input lifecycles.jsonl \
 *        --out decisions.jsonl --summary summary.json [--mode SHADOW]
 */
import * as fs from 'fs';
import * as path from 'path';
import { ApgPositionLifecycle } from '../src/modules/trading/apg/position-lifecycle';
import { buildApgFeatureVector } from '../src/modules/trading/apg/feature-engine';
import { runDeterministicDetectors } from '../src/modules/trading/apg/detectors';
import { evaluateThesisInvalidation } from '../src/modules/trading/apg/thesis-invalidation';
import { predictRecoveryProbabilities } from '../src/modules/trading/apg/recovery-predictor';
import { computeDynamicGivebackFloor } from '../src/modules/trading/apg/giveback-controller';
import { evaluateExpectedExitValue } from '../src/modules/trading/apg/expected-exit-value';
import { decideExit } from '../src/modules/trading/apg/decision-ensemble';
import { estimateCloseCostR } from '../src/modules/trading/apg/apg-guardian.service';
import { evaluatePaperProfitLock } from '../src/modules/broker/adapters/paper-broker.adapter';
import {
  ApgBrokerMark,
  ApgDecision,
  ApgM1Candle,
  ApgPathTelemetry,
  ApgPositionFacts,
} from '../src/modules/trading/apg/apg-contracts';

interface ReplayCandle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  spread?: number;
}

interface ReplayLifecycle {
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

interface PolicyOutcome {
  policy: string;
  exited: boolean;
  exitMinute: number | null;
  exitR: number | null;
  exitReason: string;
}

interface ReplayRow {
  lifecycleId: string;
  instrument: string;
  minute: number;
  decision: ApgDecision;
  markR: number;
  peakR: number;
  policies: Record<string, PolicyOutcome | null>;
}

function toM1(candle: ReplayCandle): ApgM1Candle {
  return {
    bucketTime: new Date(candle.t),
    open: candle.o,
    high: candle.h,
    low: candle.l,
    close: candle.c,
    spreadClose: candle.spread ?? null,
    sampleCount: 10,
    positiveQuoteSampleCount: 10,
    lastQuoteSampleAt: new Date(new Date(candle.t).getTime() + 30_000),
    source: 'ctrader-broker-native',
  };
}

/** Synthetic mark from the candle close (BUY at bid approximation mid). */
function markFor(
  candle: ReplayCandle,
  facts: ApgPositionFacts,
  risk: number | null,
): ApgBrokerMark {
  const at = new Date(new Date(candle.t).getTime() + 60_000);
  const distance = Math.abs(facts.entryPrice - facts.originalStopLoss);
  const move =
    facts.direction === 'BUY' ? candle.c - facts.entryPrice : facts.entryPrice - candle.c;
  const netPnl = risk !== null && distance > 0 ? (move / distance) * risk : 0;
  return {
    observedAt: at,
    netPnl,
    currentPrice: candle.c,
    stopLoss: facts.originalStopLoss,
    takeProfit: facts.originalTakeProfit,
    markIsStale: false,
    markObservedAt: at,
    commission: 0.03,
    swap: 0,
  };
}

/** Baseline A: the deployed fixed ladder (evaluated per tick, closes at floor). */
function baselineA(
  state: { peak: number; current: number; risk: number },
  route: string,
  isM1: boolean,
): boolean {
  const verdict = evaluatePaperProfitLock({
    maxFavorablePnl: state.peak.toFixed(8),
    currentPnl: state.current.toFixed(8),
    initialRiskPnl: state.risk.toFixed(8),
    isM1Strategy: isM1,
    strategyRoute: route as 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null,
  });
  return verdict.shouldClose;
}

function main(): void {
  const args = process.argv.slice(2);
  const flag = (name: string): string | null => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const inputPath = flag('input');
  const outPath = flag('out');
  const summaryPath = flag('summary');
  if (!inputPath) {
    console.error(
      'usage: ts-node scripts/apg-replay.ts --input lifecycles.jsonl --out decisions.jsonl --summary summary.json',
    );
    process.exit(2);
  }

  const lines = fs
    .readFileSync(inputPath, 'utf-8')
    .split('\n')
    .filter((l) => l.trim());
  const rows: ReplayRow[] = [];
  const finalOutcomes: Record<string, Record<string, PolicyOutcome>> = {};
  let lifecycles = 0;

  for (const line of lines) {
    const life = JSON.parse(line) as ReplayLifecycle & { lifecycleId?: string };
    lifecycles += 1;
    const lifecycleId = life.lifecycleId ?? `${life.instrument}-${life.openedAtISO}`;
    const openedAt = new Date(life.openedAtISO);
    const risk = life.initialRiskPnl && life.initialRiskPnl > 0 ? life.initialRiskPnl : null;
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
    const lifecycle = new ApgPositionLifecycle(facts);
    let previousDecision: ApgDecision | null = null;
    let telemetry: ApgPathTelemetry = {
      maxFavorablePnl: 0,
      maxAdversePnl: 0,
      profitGiveback: 0,
      observationCount: 0,
      peakObservedAt: null,
      lastObservedAt: null,
    };

    // Counterfactual states.
    const cfA = {
      peak: 0,
      current: 0,
      exited: false,
      minute: null as number | null,
      r: null as number | null,
      reason: 'RUN_TO_END',
    };
    const cfB = { peak: 0, exited: false, minute: null as number | null, r: null as number | null };
    const cfC = {
      peakPrice: life.entryPrice,
      atr: 0,
      exited: false,
      minute: null as number | null,
      r: null as number | null,
    };
    const cfD = {
      moved: false,
      exited: false,
      minute: null as number | null,
      r: null as number | null,
      stop: life.stopLoss,
    };
    const cfE = {
      exited: false,
      minute: null as number | null,
      r: null as number | null,
      reason: '',
    };

    const distance = Math.abs(life.entryPrice - life.stopLoss);
    const candles = life.candles.map(toM1);

    for (let m = 0; m < life.candles.length; m++) {
      const raw = life.candles[m];
      const at = new Date(new Date(raw.t).getTime() + 60_000);
      const mark = markFor(raw, facts, risk);
      const snapshot = lifecycle.tick(mark, risk, at);
      telemetry = {
        maxFavorablePnl: snapshot.peakPnl,
        maxAdversePnl: Math.min(telemetry.maxAdversePnl, mark.netPnl),
        profitGiveback: Math.max(0, snapshot.peakPnl - mark.netPnl),
        observationCount: telemetry.observationCount + 1,
        peakObservedAt: snapshot.peakObservedAt,
        lastObservedAt: at,
      };

      const markR = risk ? mark.netPnl / risk : 0;
      const peakR = risk ? snapshot.peakPnl / risk : 0;

      // ── Counterfactuals (use only data up to m) ──────────────────────────
      // A: deployed ladder.
      if (!cfA.exited && risk) {
        cfA.peak = Math.max(cfA.peak, mark.netPnl);
        cfA.current = mark.netPnl;
        if (
          baselineA({ peak: cfA.peak, current: cfA.current, risk }, life.strategyRoute ?? '', true)
        ) {
          cfA.exited = true;
          cfA.minute = m;
          cfA.r = markR;
          cfA.reason = 'PROFIT_PROTECTION';
        } else if (markR <= -1) {
          cfA.exited = true;
          cfA.minute = m;
          cfA.r = -1;
          cfA.reason = 'STOP';
        } else if (
          risk &&
          Math.abs(life.takeProfit - life.entryPrice) / distance > 0 &&
          barrierOutcome(raw, life) === 'TP'
        ) {
          cfA.exited = true;
          cfA.minute = m;
          cfA.r = Math.abs(life.takeProfit - life.entryPrice) / distance;
          cfA.reason = 'TP';
        }
      }
      // B: fixed 50% capture from first profit.
      if (!cfB.exited && risk) {
        cfB.peak = Math.max(cfB.peak, mark.netPnl);
        if (cfB.peak > 0 && mark.netPnl <= cfB.peak * 0.5) {
          cfB.exited = true;
          cfB.minute = m;
          cfB.r = markR;
        } else if (markR <= -1 || barrierOutcome(raw, life) === 'SL') {
          cfB.exited = true;
          cfB.minute = m;
          cfB.r = -1;
        } else if (barrierOutcome(raw, life) === 'TP') {
          cfB.exited = true;
          cfB.minute = m;
          cfB.r = Math.abs(life.takeProfit - life.entryPrice) / distance;
        }
      }
      // C: 1.5×ATR trailing stop from the peak price.
      if (!cfC.exited) {
        const window = life.candles.slice(Math.max(0, m - 14), m + 1);
        cfC.atr = window.reduce((a, c) => a + (c.h - c.l), 0) / Math.max(1, window.length);
        cfC.peakPrice =
          life.direction === 'BUY'
            ? Math.max(cfC.peakPrice, raw.h)
            : Math.min(cfC.peakPrice, raw.l);
        const stopPrice =
          life.direction === 'BUY' ? cfC.peakPrice - 1.5 * cfC.atr : cfC.peakPrice + 1.5 * cfC.atr;
        if (m >= 14 && (life.direction === 'BUY' ? raw.c <= stopPrice : raw.c >= stopPrice)) {
          cfC.exited = true;
          cfC.minute = m;
          cfC.r = risk
            ? ((stopPrice - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) / distance
            : null;
        } else if (markR <= -1 || barrierOutcome(raw, life) === 'SL') {
          cfC.exited = true;
          cfC.minute = m;
          cfC.r = -1;
        } else if (barrierOutcome(raw, life) === 'TP') {
          cfC.exited = true;
          cfC.minute = m;
          cfC.r = Math.abs(life.takeProfit - life.entryPrice) / distance;
        }
      }
      // D: breakeven stop after +1R.
      if (!cfD.exited) {
        if (!cfD.moved && risk && markR >= 1) {
          cfD.moved = true;
          cfD.stop = life.entryPrice;
        }
        const hitStop = life.direction === 'BUY' ? raw.l <= cfD.stop : raw.h >= cfD.stop;
        if (cfD.moved && hitStop) {
          cfD.exited = true;
          cfD.minute = m;
          cfD.r = risk
            ? ((cfD.stop - life.entryPrice) * (life.direction === 'BUY' ? 1 : -1)) / distance
            : null;
        } else if (markR <= -1 || barrierOutcome(raw, life) === 'SL') {
          cfD.exited = true;
          cfD.minute = m;
          cfD.r = -1;
        } else if (barrierOutcome(raw, life) === 'TP') {
          cfD.exited = true;
          cfD.minute = m;
          cfD.r = Math.abs(life.takeProfit - life.entryPrice) / distance;
        }
      }

      // ── Candidate E: the full production pipeline ────────────────────────
      let decision: ApgDecision | null = null;
      if (!cfE.exited) {
        const features = buildApgFeatureVector({
          facts,
          mark,
          lifecycle: snapshot,
          telemetry,
          m1Candles: candles.slice(0, m + 1).reverse(),
          observedAt: at,
        });
        const detector = runDeterministicDetectors({
          features,
          peakR: snapshot.peakR,
          currentR: features.pnlR,
          givebackR: features.givebackR,
        });
        const thesis = evaluateThesisInvalidation({
          facts,
          features,
          currentR: features.pnlR,
          maeR: features.maeR,
        });
        const recovery = predictRecoveryProbabilities({
          facts,
          features,
          peakR: snapshot.peakR,
          currentR: features.pnlR ?? 0,
          m1Candles: candles.slice(0, m + 1).reverse(),
        });
        const closeCostR = estimateCloseCostR({
          spreadPrice: raw.spread ?? null,
          entryPrice: life.entryPrice,
          stopDistancePrice: distance,
          commissionR: 0.02,
        });
        const floor = computeDynamicGivebackFloor({
          features,
          peakR: snapshot.peakR,
          currentR: features.pnlR,
          estimatedCloseCostR: closeCostR,
          reversalProbability:
            detector.situationClass === 'GENUINE_REVERSAL' ? detector.confidence : null,
          recoveryProbability15m: recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null,
        });
        const ev = evaluateExpectedExitValue({
          facts,
          features,
          currentR: features.pnlR ?? 0,
          peakR: snapshot.peakR,
          floorR: floor.floorR,
          recovery,
          estimatedCloseCostR: closeCostR,
          stopR: -1,
        });
        decision = decideExit({
          facts,
          features,
          detector,
          thesis,
          givebackFloor: floor,
          recovery,
          expectedExitValue: ev,
          mode: 'DEMO_ACTIVE',
          observedAt: at,
          tickIndex: m,
          previousDecision,
          decisionId: `replay-${lifecycleId}-${m}`,
        });
        previousDecision = decision;
        if (decision.selectedAction === 'CLOSE_FULL' || decision.selectedAction === 'CLOSE_HALF') {
          cfE.exited = true;
          cfE.minute = m;
          cfE.r = markR - 0.05;
          cfE.reason = decision.reasonCodes.join('|');
        }
      }

      if (m % 5 === 0 || decision) {
        rows.push({
          lifecycleId,
          instrument: life.instrument,
          minute: m,
          decision,
          markR: Number(markR.toFixed(4)),
          peakR: Number(peakR.toFixed(4)),
          policies: {
            A: cfA.exited
              ? {
                  policy: 'A',
                  exited: true,
                  exitMinute: cfA.minute,
                  exitR: round(cfA.r),
                  exitReason: cfA.reason,
                }
              : null,
            B: cfB.exited
              ? {
                  policy: 'A_FIXED',
                  exited: true,
                  exitMinute: cfB.minute,
                  exitR: round(cfB.r),
                  exitReason: 'FIXED_50',
                }
              : null,
            C: cfC.exited
              ? {
                  policy: 'C_ATR_TRAIL',
                  exited: true,
                  exitMinute: cfC.minute,
                  exitR: round(cfC.r),
                  exitReason: 'ATR_TRAIL',
                }
              : null,
            D: cfD.exited
              ? {
                  policy: 'D_BREAKEVEN',
                  exited: true,
                  exitMinute: cfD.minute,
                  exitR: round(cfD.r),
                  exitReason: 'BREAKEVEN',
                }
              : null,
            E: cfE.exited
              ? {
                  policy: 'E_APG',
                  exited: true,
                  exitMinute: cfE.minute,
                  exitR: round(cfE.r),
                  exitReason: cfE.reason,
                }
              : null,
          },
        });
      }

      if (cfA.exited && cfB.exited && cfC.exited && cfD.exited && cfE.exited) break;
    }

    const finalMarkR = risk
      ? markFor(life.candles[life.candles.length - 1], facts, risk).netPnl / risk
      : 0;
    finalOutcomes[lifecycleId] = {
      A: outcome('A', cfA.exited, cfA.minute, cfA.r ?? finalMarkR, cfA.reason),
      B: outcome(
        'B_FIXED_50',
        cfB.exited,
        cfB.minute,
        cfB.r ?? finalMarkR,
        cfB.exited ? 'FIXED_50' : 'RUN_TO_END',
      ),
      C: outcome(
        'C_ATR_TRAIL',
        cfC.exited,
        cfC.minute,
        cfC.r ?? finalMarkR,
        cfC.exited ? 'ATR_TRAIL' : 'RUN_TO_END',
      ),
      D: outcome(
        'D_BREAKEVEN',
        cfD.exited,
        cfD.minute,
        cfD.r ?? finalMarkR,
        cfD.exited ? 'BREAKEVEN' : 'RUN_TO_END',
      ),
      E: outcome(
        'E_APG',
        cfE.exited,
        cfE.minute,
        cfE.r ?? finalMarkR,
        cfE.exited ? cfE.reason : 'RUN_TO_END',
      ),
    };
  }

  if (outPath) {
    fs.writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  if (summaryPath) {
    fs.writeFileSync(summaryPath, JSON.stringify({ lifecycles, outcomes: finalOutcomes }, null, 2));
  }
  console.log(`replayed ${lifecycles} lifecycles -> ${rows.length} decision rows`);
}

function outcome(
  policy: string,
  exited: boolean,
  minute: number | null,
  r: number | null,
  reason: string,
): PolicyOutcome {
  return {
    policy,
    exited,
    exitMinute: minute,
    exitR: r === null ? null : round(r),
    exitReason: reason,
  };
}

function round(x: number | null): number | null {
  return x === null ? null : Number(x.toFixed(4));
}

/** Barrier touch classification. When one candle spans BOTH barriers the
 * outcome is unknowable from OHLC — conservative SL_FIRST is assumed (never
 * an optimistic TP credit). */
function barrierOutcome(raw: ReplayCandle, life: ReplayLifecycle): 'TP' | 'SL' | null {
  const hitTp = life.direction === 'BUY' ? raw.h >= life.takeProfit : raw.l <= life.takeProfit;
  const hitSl = life.direction === 'BUY' ? raw.l <= life.stopLoss : raw.h >= life.stopLoss;
  if (hitTp && hitSl) return 'SL'; // conservative: same-bar ambiguity -> SL
  if (hitSl) return 'SL';
  if (hitTp) return 'TP';
  return null;
}

void path;
main();
