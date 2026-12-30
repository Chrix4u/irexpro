/**
 * IREX-ATI-001 — Orchestrator: the runtime decision pipeline.
 *
 * Called by the deployed 5s protection loop ONCE per verified open position,
 * immediately AFTER the APG observation (purely additive, APG unchanged).
 * Everything ATI does is contained here; a failure can NEVER break, delay or
 * alter the deployed loop (catch-all + no rethrow). DISABLED ⇒ O(1), zero I/O.
 *
 * Pipeline per tick (§7-§8):
 *   1. mode resolution (DEMO/LIVE independent, fail-closed)
 *   2. M1 load + fact assembly (decision-time closed buckets only)
 *   3. shared MHPE forecast (one per instrument-minute, cached)
 *   4. lifecycle get-or-seed (restart recovery from broker truth)
 *   5. ISS selection / transition re-evaluation
 *   6. family management policy (MPH / ATH / PST)
 *   7. ICPE counter evaluation on close/harvest recommendations
 *   8. execution (SHADOW = evidence only; DEMO_ACTIVE may dispatch protective
 *      stops/closes through the delegate; counter candidates are ALWAYS
 *      signal-candidate records for the standard entry pipeline — ATI never
 *      places orders itself, Development Rules 1 & 2)
 *   9. lifecycle transition + append-only evidence row
 *
 * IDEMPOTENCY: one decisionId per (position, closed M1 bucket) — the 5s loop
 * re-evaluates the same bucket idempotently. CONCURRENCY: per-position
 * promise-chain locks (the APG execution-safety pattern).
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { ApgObserveInput } from '../apg/apg-integration.service';
import {
  ApgBrokerMark,
  ApgFeatureVector,
  ApgM1Candle,
  ApgPositionFacts,
} from '../apg/apg-contracts';
import { apgMarketRegime } from '../apg/model-adapters';

import {
  ATI_HORIZONS,
  ATI_REASON_CODES,
  AtiCounterEvaluation,
  AtiDecisionRecord,
  AtiHorizonForecast,
  AtiLifecycleSnapshot,
  AtiLifecycleState,
  AtiManagementAction,
  AtiManagementInput,
  AtiMultiHorizonForecast,
  AtiRuntimeSettings,
  AtiStrategyFamily,
  AtiStrategySelection,
  AtiUserStrategyMode,
} from './ati-contracts';
import {
  atiSettingsFromEnv,
  atiEffectiveModeReportFromSettings,
  effectiveMode,
} from './ati-settings';
import { AtiMhpeEngine } from './mhpe/mhpe-engine';
import { loadAtiMhpeModels } from './mhpe/mhpe-models';
import { atiExitCostR } from './mhpe/market-features';
import { ATI_FAMILY_MANAGERS } from './ati-strategies';
import { selectStrategy } from './ati-strategy-selector';
import { evaluateCounterPosition } from './ati-counter-engine';
import { seedFromBroker, withTransition } from './ati-lifecycle';
import { AtiDecisionEvidenceService } from './ati-decision-evidence.service';

const M1_LOAD_LIMIT = 300;
const emptyStats = () => ({ decisions: 0, idempotentSkips: 0, containedErrors: 0 });
type AtiStats = ReturnType<typeof emptyStats>;
type OwnerScope = Pick<ApgObserveInput, 'userId' | 'brokerConnectionId' | 'accountType'>;
const scopeKey = (scope: OwnerScope) =>
  JSON.stringify([scope.userId, scope.brokerConnectionId, scope.accountType]);
const positionKey = (input: ApgObserveInput) =>
  JSON.stringify([scopeKey(input), input.tradeId, input.positionId]);

/** The ONLY execution path (fail-closed: supplied as null by default). */
export interface AtiExecutionDelegate {
  closeTrade(tradeId: string, userId: string, reason: string): Promise<unknown>;
  modifyProtectiveStop(positionId: string, stopPrice: number, reason: string): Promise<unknown>;
  getCurrentStop(positionId: string): Promise<number | null>;
}

export type AtiCounterSignalCandidate = {
  positionId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  kind: 'CONFIRMED_REVERSAL' | 'SAME_DIRECTION_REENTRY';
  sequenceEvR: number | null;
  evidence: AtiCounterEvaluation;
  decisionId: string;
};

@Injectable()
export class AtiOrchestratorService {
  private readonly logger = new Logger(AtiOrchestratorService.name);
  private readonly settings: AtiRuntimeSettings;
  private readonly engine: AtiMhpeEngine;
  private readonly delegate: AtiExecutionDelegate | null;
  private readonly evidenceService: AtiDecisionEvidenceService | null;
  private readonly lifecycles = new Map<string, AtiLifecycleSnapshot>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Operational counters (status projection; never an authority). */
  readonly stats = emptyStats();
  private readonly statsByScope = new Map<string, { scope: OwnerScope; counts: AtiStats }>();
  /** Bounded owner-scoped projection, never used as execution authority. */
  private readonly lastRecordByPosition = new Map<
    string,
    {
      scope: OwnerScope;
      record: AtiDecisionRecord;
      peakR: number;
      currentR: number;
      forecast: AtiMultiHorizonForecast | null;
    }
  >();
  private readonly userStrategyModes = new Map<string, AtiUserStrategyMode>();
  private readonly counterState = new Map<
    string,
    {
      lastReversalMinuteISO: string | null;
      reversalsToday: number;
      reentriesToday: number;
      consecutiveFlips: number;
      lastDirection: 'BUY' | 'SELL' | null;
    }
  >();

  constructor(
    private readonly dataSource: DataSource,
    @Optional() delegate?: AtiExecutionDelegate | null,
    @Optional() evidenceService?: AtiDecisionEvidenceService | null,
    @Optional() settings?: AtiRuntimeSettings,
  ) {
    this.settings = settings ?? atiSettingsFromEnv();
    this.delegate = delegate ?? null;
    this.evidenceService = evidenceService ?? null;
    // Post-cutover startup verification (architect review of PR #1105, P0
    // finding 1): the effective ATI/ATI-counter modes are logged once at
    // construction so the SHADOW-only configuration transition is verifiable
    // from the deployment log. Pure projection — no authority is conferred.
    const modeReport = atiEffectiveModeReportFromSettings(this.settings);
    this.logger.log(
      `ATI effective modes: orchestrator(demo=${modeReport.orchestrator.demo},` +
        `live=${modeReport.orchestrator.live}) counter(demo=${modeReport.counterEngine.demo},` +
        `live=${modeReport.counterEngine.live}) mhpe=${modeReport.mhpe}` +
        ` liveExecutionPossible=${modeReport.liveExecutionPossible}` +
        ` liveTelemetryRecovered=${modeReport.liveTelemetryRecovered}` +
        (modeReport.explicitDisabled.length > 0
          ? ` explicitDisabled=${modeReport.explicitDisabled.join(',')}`
          : ''),
    );
    let engine: AtiMhpeEngine | null = null;
    if (this.settings.mhpeArtifactDir) {
      try {
        engine = new AtiMhpeEngine(loadAtiMhpeModels(this.settings.mhpeArtifactDir));
        this.logger.log(`MHPE artifacts loaded: ${engine.registryVersion}`);
      } catch (error) {
        this.logger.warn(
          `MHPE artifact load failed (degrading to PARAMETRIC baseline): ${(error as Error).message}`,
        );
        engine = new AtiMhpeEngine(null);
      }
    } else {
      engine = new AtiMhpeEngine(null);
    }
    this.engine = engine;
  }

  get mhpeTier(): 'PARAMETRIC' | 'EMPIRICAL_GBT' {
    return this.engine.tier;
  }

  get configuration(): AtiRuntimeSettings {
    return this.settings;
  }

  /** §9: user strategy mode override per user+account type (DB-loaded by the
   *  status controller; registered here for the decision pipeline). */
  registerUserStrategyMode(
    userId: string,
    accountType: 'DEMO' | 'LIVE',
    mode: AtiUserStrategyMode,
  ): void {
    this.userStrategyModes.set(`${userId}|${accountType}`, mode);
  }

  private incrementStat(input: ApgObserveInput, key: keyof AtiStats): void {
    this.stats[key] += 1;
    const scope = {
      userId: input.userId,
      brokerConnectionId: input.brokerConnectionId,
      accountType: input.accountType,
    };
    const id = scopeKey(scope);
    const entry = this.statsByScope.get(id) ?? { scope, counts: emptyStats() };
    entry.counts[key] += 1;
    this.statsByScope.delete(id);
    this.statsByScope.set(id, entry);
    if (this.statsByScope.size > 4096) {
      const oldest = this.statsByScope.keys().next().value;
      if (oldest !== undefined) this.statsByScope.delete(oldest);
    }
  }

  private matchesScope(scope: OwnerScope, userId: string, brokerConnectionId?: string): boolean {
    return (
      !!userId &&
      scope.userId === userId &&
      (brokerConnectionId === undefined || scope.brokerConnectionId === brokerConnectionId)
    );
  }

  ownerStats(userId: string, brokerConnectionId?: string): AtiStats {
    const counts = emptyStats();
    for (const entry of this.statsByScope.values()) {
      if (!this.matchesScope(entry.scope, userId, brokerConnectionId)) continue;
      counts.decisions += entry.counts.decisions;
      counts.idempotentSkips += entry.counts.idempotentSkips;
      counts.containedErrors += entry.counts.containedErrors;
    }
    return counts;
  }

  /** Called by the deployed loop; never throws, never delays materially. */
  observePosition(input: ApgObserveInput): Promise<void> {
    if (
      this.settings.orchestrator === 'DISABLED' &&
      this.settings.orchestratorLive === 'DISABLED'
    ) {
      return Promise.resolve();
    }
    const previous = this.locks.get(positionKey(input)) ?? Promise.resolve();
    const task = previous
      .then(() => this.observePositionLocked(input))
      .catch(() => {
        this.incrementStat(input, 'containedErrors'); // containment: never propagate to the deployed loop
      })
      .finally(() => {
        if (this.locks.get(positionKey(input)) === task) this.locks.delete(positionKey(input));
      });
    this.locks.set(positionKey(input), task as Promise<unknown>);
    return task as Promise<void>;
  }

  private async observePositionLocked(input: ApgObserveInput): Promise<void> {
    const mode = effectiveMode(this.settings, input.accountType, 'orchestrator');
    if (mode === 'DISABLED') return;

    const facts = this.buildFacts(input);
    // ONE query: the instrument's last 300 closed buckets (shared market
    // view for MHPE; position-relative slice derived below — §11).
    const instrumentStream = await this.loadM1Candles(input);
    if (instrumentStream.length < 2) return; // fail-closed: nothing to decide on
    // Post-entry view for the position-relative family policies.
    const candles = instrumentStream.filter((c) => c.bucketTime > input.openedAt);
    if (candles.length < 2) return;

    // Decision minute = the last CLOSED bucket (bucket+60s <= observedAt).
    const lastBucket = instrumentStream[instrumentStream.length - 1];
    const decisionMinuteISO = new Date(lastBucket.bucketTime.getTime() + 60_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const decisionId = `ati1-${input.tradeId}-${decisionMinuteISO}`;
    // IDEMPOTENCY: one decision per (position, closed M1 bucket) — the 5s
    // loop re-evaluates the same bucket as a no-op.
    if (this.lastDecisionMinute.get(positionKey(input)) === decisionMinuteISO) {
      this.incrementStat(input, 'idempotentSkips');
      return;
    }
    this.incrementStat(input, 'decisions');
    this.lastDecisionMinute.set(positionKey(input), decisionMinuteISO);
    if (this.lastDecisionMinute.size > 4096) {
      // Bounded memory: keep the most recent half (captured before clearing).
      const entries = Array.from(this.lastDecisionMinute.entries()).slice(-2048);
      this.lastDecisionMinute.clear();
      for (const [k, v] of entries) this.lastDecisionMinute.set(k, v);
    }

    // ── Shared forecast (one per instrument-minute across all positions). ──
    const forecast: AtiMultiHorizonForecast | null =
      this.settings.mhpe === 'DISABLED'
        ? null
        : this.engine.forecast(
            input.instrument,
            instrumentStream,
            decisionMinuteISO,
            scopeKey(input),
          );

    // ── Market regime (frozen APG semantics). ──────────────────────────────
    // ATI-001-RC-002 fix (root-cause report: docs/research/apg/16 §9):
    // apgMarketRegime reads an ApgFeatureVector (volatility.realizedVolR,
    // availability.momentumWindowComplete, m15.emaSlope). The original
    // inline `{ realizedVolR, htfAlignment } as never` cast was structurally
    // wrong — the call threw on every tick and the per-position containment
    // silently swallowed it, so the runtime pipeline never reached a
    // decision. (The replay harness was unaffected: it drives the family
    // managers and the selector directly with regime RANGE.) The corrected
    // minimal view keeps the original intent — vol-based STRESSED
    // classification at the frozen APG-003 threshold, RANGE otherwise
    // (emaSlope 0: the M15 slope is not loaded on this path), INCOMPLETE
    // until a 30-bar momentum window exists.
    const atr15 = (() => {
      const win = candles.slice(-15);
      return win.reduce((a, c) => a + (c.high - c.low), 0) / Math.max(1, win.length);
    })();
    const realizedVolR =
      atr15 > 0
        ? Math.abs(
            candles[candles.length - 1].close - candles[Math.max(0, candles.length - 30)].close,
          ) /
          atr15 /
          Math.sqrt(30)
        : 0;
    const regime = apgMarketRegime(
      {
        volatility: { realizedVolR },
        availability: { momentumWindowComplete: candles.length >= 30 },
        m15: { emaSlope: 0 },
      } as unknown as ApgFeatureVector,
      { stressedVolR: 0.2111 },
    );

    // ── Position R references (engine conventions, gross R). ───────────────
    const stopDistance = Math.abs(input.entryPrice - (input.originalStopLoss || input.entryPrice));
    const exitCostR = atiExitCostR(
      input.instrument,
      stopDistance || forecast?.referenceStopDistance || 1,
    );
    const sign = input.direction === 'BUY' ? 1 : -1;
    const currentR =
      stopDistance > 0 ? (sign * (input.mark.currentPrice - input.entryPrice)) / stopDistance : 0;
    let peakR = currentR;
    for (const c of candles) {
      const r =
        stopDistance > 0
          ? (sign * ((sign === 1 ? c.high : c.low) - input.entryPrice)) / stopDistance
          : 0;
      if (r > peakR) peakR = r;
    }

    // ── Lifecycle (get-or-seed with restart recovery). ─────────────────────
    let lifecycle = this.lifecycles.get(positionKey(input));
    if (!lifecycle || lifecycle.state === 'POSITION_CLOSED') {
      lifecycle = seedFromBroker(input.positionId, decisionMinuteISO, decisionId, null);
      this.lifecycles.set(positionKey(input), lifecycle);
    }
    const lifecycleBefore: AtiLifecycleState = lifecycle.state;

    // ── ISS selection (first tick after open; re-evaluated on transitions).──
    const userMode =
      this.userStrategyModes.get(`${input.userId}|${input.accountType}`) ?? 'INTELLIGENT_AUTOMATIC';
    let selection: AtiStrategySelection | null = null;
    if (lifecycle.state === 'POSITION_OPEN' || lifecycle.activeFamily === null) {
      selection = selectStrategy({
        facts,
        forecast,
        regime,
        exitCostR,
        slippageMultiplier: 1,
        familyPerformance: {},
        availableMarginUsable: true,
        currentExposureWithinLimits: true,
        userStrategyMode: userMode,
      });
      lifecycle = { ...lifecycle, activeFamily: selection.family };
      this.lifecycles.set(positionKey(input), lifecycle);
    }
    const family: AtiStrategyFamily = lifecycle.activeFamily ?? 'ATH';

    // ── Family management policy. ─────────────────────────────────────────
    // ApgObserveInput['mark'] is structurally ApgBrokerMark (verified
    // against apg-contracts.ts — same ten fields, same optionality).
    const mark: ApgBrokerMark = input.mark as ApgBrokerMark;
    const manageInput: AtiManagementInput = {
      facts,
      candles,
      mark,
      forecast,
      config: this.settings.families,
      currentR,
      peakR,
      exitCostR,
      stopDistance,
    };
    let action: AtiManagementAction;
    try {
      action = ATI_FAMILY_MANAGERS[family](manageInput);
    } catch (error) {
      this.logger.warn(
        `ATI family policy error position=${input.positionId}: ${(error as Error).message}`,
      );
      action = {
        kind: 'HOLD',
        reason: ATI_REASON_CODES.HOLD_NO_ACTION,
        explanation: 'Family policy error — contained, holding.',
      };
    }

    // ── Lifecycle state mapping (deterministic, from action + forecast). ───
    const targetState = this.mapState(lifecycle.state, action, forecast, currentR, peakR);
    let transitionApplied = false;
    if (targetState !== lifecycle.state) {
      const result = withTransition(
        lifecycle,
        targetState,
        decisionMinuteISO,
        decisionId,
        action.reason,
      );
      lifecycle = result.snapshot;
      transitionApplied = result.applied;
      this.lifecycles.set(positionKey(input), lifecycle);
    }

    // ── ICPE counter evaluation (close/harvest recommendations only). ──────
    let counter: AtiCounterEvaluation | null = null;
    const counterMode = effectiveMode(this.settings, input.accountType, 'counterEngine');
    if (
      counterMode !== 'DISABLED' &&
      (action.kind === 'CLOSE_FULL' ||
        action.kind === 'HARVEST_FULL' ||
        lifecycle.state === 'CLOSE_RECOMMENDED')
    ) {
      const cs = this.counterState.get(JSON.stringify([scopeKey(input), input.instrument])) ?? {
        lastReversalMinuteISO: null,
        reversalsToday: 0,
        reentriesToday: 0,
        consecutiveFlips: 0,
        lastDirection: null,
      };
      const minutesAgo = cs.lastReversalMinuteISO
        ? Math.max(
            0,
            Math.round(
              (new Date(decisionMinuteISO).getTime() -
                new Date(cs.lastReversalMinuteISO).getTime()) /
                60000,
            ),
          )
        : null;
      counter = evaluateCounterPosition({
        facts,
        forecast,
        primaryRealizedNetR: currentR - exitCostR,
        guards: this.settings.counterGuards,
        exitCostR,
        lastReversalMinuteAgo: minutesAgo,
        reversalsToday: cs.reversalsToday,
        reentriesToday: cs.reentriesToday,
        consecutiveFlips: cs.consecutiveFlips,
      });
      if (counter.kind === 'CONFIRMED_REVERSAL') {
        cs.lastReversalMinuteISO = decisionMinuteISO;
        cs.reversalsToday += 1;
        cs.consecutiveFlips =
          cs.lastDirection && cs.lastDirection !== counter.counterDirection
            ? cs.consecutiveFlips + 1
            : 0;
        cs.lastDirection = counter.counterDirection;
      } else if (counter.kind === 'SAME_DIRECTION_REENTRY') {
        cs.reentriesToday += 1;
        cs.consecutiveFlips = 0;
      }
      this.counterState.set(JSON.stringify([scopeKey(input), input.instrument]), cs);
      const closeState = withTransition(
        lifecycle,
        'COUNTER_ENTRY_EVALUATION',
        decisionMinuteISO,
        decisionId,
        counter.kind,
      );
      if (closeState.applied) lifecycle = closeState.snapshot;
    }

    // ── Execution (SHADOW = evidence only; DEMO_ACTIVE = delegate dispatch;
    //    LIVE = structurally refused — no executing mode value exists). ─────
    let executed = false;
    let executionRefusalReason: string | undefined;
    if (mode === 'SHADOW') {
      executionRefusalReason = ATI_REASON_CODES.MODE_SHADOW_EVIDENCE_ONLY;
    } else if (input.accountType !== 'DEMO') {
      executionRefusalReason = ATI_REASON_CODES.LIVE_STRUCTURAL_REFUSAL;
    } else if (!this.delegate) {
      executionRefusalReason = 'NO_EXECUTION_DELEGATE_WIRED';
    } else if (action.kind === 'TIGHTEN_STOP' && action.proposedStopPrice !== undefined) {
      try {
        const brokerStop = await this.delegate.getCurrentStop(input.positionId);
        const price = input.mark.currentPrice;
        const tighter =
          input.direction === 'BUY'
            ? action.proposedStopPrice > (brokerStop ?? -Infinity) &&
              action.proposedStopPrice < price
            : action.proposedStopPrice < (brokerStop ?? Infinity) &&
              action.proposedStopPrice > price;
        if (tighter) {
          await this.delegate.modifyProtectiveStop(
            input.positionId,
            action.proposedStopPrice,
            action.reason,
          );
          executed = true;
        } else {
          executionRefusalReason = ATI_REASON_CODES.NEVER_WIDEN_HELD;
        }
      } catch (error) {
        executionRefusalReason = `DISPATCH_ERROR:${(error as Error).message}`;
      }
    } else if (action.kind === 'CLOSE_FULL' || action.kind === 'HARVEST_FULL') {
      try {
        await this.delegate.closeTrade(input.tradeId, input.userId, `ATI_${action.reason}`);
        executed = true;
        const executing = withTransition(
          lifecycle,
          'CLOSE_EXECUTING',
          decisionMinuteISO,
          decisionId,
          action.reason,
        );
        if (executing.applied) lifecycle = executing.snapshot;
      } catch (error) {
        executionRefusalReason = `DISPATCH_ERROR:${(error as Error).message}`;
      }
    }
    // HARVEST_HALF and counter candidates: DEMO_ACTIVE only records the
    // recommendation + signal candidate (partial closes and entries need the
    // reviewed release path — conservative by design).

    const record: AtiDecisionRecord = {
      positionId: input.positionId,
      decisionId,
      observedAtISO: decisionMinuteISO,
      accountType: input.accountType,
      family,
      lifecycleBefore,
      lifecycleAfter: lifecycle.state,
      action,
      selection,
      counter,
      forecastSummary: forecast
        ? {
            dominantDirection: forecast.dominantDirection,
            dominantConfidence: forecast.dominantConfidence,
            h5NetR: forecast.horizons[5]?.expectedNetReturnR ?? null,
            h15NetR: forecast.horizons[15]?.expectedNetReturnR ?? null,
            h30NetR: forecast.horizons[30]?.expectedNetReturnR ?? null,
            reversal30: forecast.horizons[30]?.reversalProbability ?? null,
            continuation30: forecast.horizons[30]?.continuationProbability ?? null,
          }
        : null,
      mode,
      executed,
      executionRefusalReason,
    };
    const key = positionKey(input);
    this.lastRecordByPosition.delete(key);
    this.lastRecordByPosition.set(key, {
      scope: {
        userId: input.userId,
        brokerConnectionId: input.brokerConnectionId,
        accountType: input.accountType,
      },
      record,
      peakR,
      currentR,
      forecast,
    });
    if (this.lastRecordByPosition.size > 256) {
      const oldest = this.lastRecordByPosition.keys().next().value;
      if (oldest !== undefined) this.lastRecordByPosition.delete(oldest);
    }
    await this.recordEvidence(input, record, lifecycle, transitionApplied);
  }

  /** §9 dashboard projection: per-position ATI summaries (read-only). */
  positionSummaries(userId: string, brokerConnectionId?: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const { scope, record, peakR, currentR } of this.lastRecordByPosition.values()) {
      if (!this.matchesScope(scope, userId, brokerConnectionId)) continue;
      const positionId = record.positionId;
      const retention = peakR > 0 ? Math.max(0, Math.min(1, currentR / peakR)) : null;
      const fs = record.forecastSummary;
      out.push({
        positionId,
        accountType: record.accountType,
        family: record.family,
        lifecycleState: record.lifecycleAfter,
        currentNetR: Number(currentR.toFixed(3)),
        peakNetR: Number(peakR.toFixed(3)),
        profitRetention: retention === null ? null : Number(retention.toFixed(3)),
        recommendedAction: record.action.kind,
        decisionExplanation: record.action.explanation,
        reason: record.action.reason,
        executed: record.executed,
        mode: record.mode,
        dominantDirection: fs?.dominantDirection ?? null,
        dominantConfidence: fs?.dominantConfidence ?? null,
        expectedNetR: {
          h5: fs?.h5NetR ?? null,
          h15: fs?.h15NetR ?? null,
          h30: fs?.h30NetR ?? null,
        },
        continuationProbability30: fs?.continuation30 ?? null,
        reversalProbability30: fs?.reversal30 ?? null,
        counterEvaluation: record.counter
          ? { kind: record.counter.kind, qualified: record.counter.counterQualified }
          : null,
        observedAtISO: record.observedAtISO,
      });
    }
    return out;
  }

  /** §9 dashboard projection: latest multi-horizon forecast summaries. */
  forecastSummaries(userId: string, brokerConnectionId?: string): Array<Record<string, unknown>> {
    const latest = new Map<string, { scope: OwnerScope; forecast: AtiMultiHorizonForecast }>();
    for (const { scope, forecast } of this.lastRecordByPosition.values()) {
      if (!forecast || !this.matchesScope(scope, userId, brokerConnectionId)) continue;
      const key = JSON.stringify([scopeKey(scope), forecast.instrument]);
      const prior = latest.get(key)?.forecast;
      if (!prior || prior.observedAtISO <= forecast.observedAtISO)
        latest.set(key, { scope, forecast });
    }
    return Array.from(latest.values()).map(({ scope, forecast: f }) => {
      const instrument = f.instrument;
      const pick = (h: number) => {
        const fh = (f.horizons as Record<number, AtiHorizonForecast | undefined>)[h];
        return fh
          ? {
              horizonMinutes: h,
              bullishProbability: Number(fh.bullishProbability.toFixed(3)),
              bearishProbability: Number(fh.bearishProbability.toFixed(3)),
              neutralProbability: Number(fh.neutralProbability.toFixed(3)),
              expectedMovePips: Number(fh.expectedMovePips.toFixed(2)),
              expectedNetReturnR: Number(fh.expectedNetReturnR.toFixed(3)),
              moveSigmaPips: Number(fh.moveSigmaPips.toFixed(2)),
              reversalProbability: Number(fh.reversalProbability.toFixed(3)),
              continuationProbability: Number(fh.continuationProbability.toFixed(3)),
              expectedMfeAtr: Number(fh.expectedMfeAtr.toFixed(3)),
              expectedMaeAtr: Number(fh.expectedMaeAtr.toFixed(3)),
              source: fh.source,
            }
          : null;
      };
      return {
        instrument,
        accountType: scope.accountType,
        brokerConnectionId: scope.brokerConnectionId,
        observedAtISO: f.observedAtISO,
        dominantDirection: f.dominantDirection,
        dominantConfidence: f.dominantConfidence,
        atr15: Number(f.atr15.toPrecision(6)),
        horizons: ATI_HORIZONS.map((h) => pick(h)).filter(Boolean),
      };
    });
  }

  private readonly lastDecisionMinute = new Map<string, string>();

  /** Deterministic state mapping (§8): action + market view → lifecycle. */
  private mapState(
    current: AtiLifecycleState,
    action: AtiManagementAction,
    forecast: AtiMultiHorizonForecast | null,
    currentR: number,
    peakR: number,
  ): AtiLifecycleState {
    if (current === 'POSITION_OPEN') {
      return currentR > 0 ? 'PROFIT_ACCUMULATING' : current;
    }
    if (action.kind === 'CLOSE_FULL' || action.kind === 'HARVEST_FULL') return 'CLOSE_RECOMMENDED';
    if (action.kind === 'HARVEST_HALF') return 'PROFIT_HARVEST_RECOMMENDED';
    if (action.kind === 'EVALUATE_COUNTER') return 'REVERSAL_RISK';
    const rev30 = forecast?.horizons?.[30]?.reversalProbability ?? null;
    if (rev30 !== null && rev30 >= 0.6) return 'REVERSAL_RISK';
    const cont30 = forecast?.horizons?.[30]?.continuationProbability ?? null;
    if (action.reason === ATI_REASON_CODES.ATH_PULLBACK_HOLD) return 'NORMAL_PULLBACK';
    if (cont30 !== null && cont30 >= 0.6 && currentR > 0) return 'TREND_CONTINUATION';
    if (currentR > 0 && currentR < peakR * 0.5 && peakR > 0.25) return 'MOMENTUM_WEAKENING';
    if (currentR > 0) return 'PROFIT_ACCUMULATING';
    return current;
  }

  private buildFacts(input: ApgObserveInput): ApgPositionFacts {
    return {
      positionId: input.positionId,
      tradeId: input.tradeId,
      userId: input.userId,
      brokerConnectionId: input.brokerConnectionId,
      accountKey: `${input.brokerConnectionId}:${input.accountType}`,
      accountType: input.accountType,
      accountCurrency: input.accountCurrency,
      brokerId: input.brokerId,
      instrument: input.instrument,
      direction: input.direction,
      lotSize: input.lotSize,
      entryPrice: input.entryPrice,
      originalStopLoss: input.originalStopLoss,
      originalTakeProfit: input.originalTakeProfit,
      openedAt: input.openedAt,
      initialRiskPnl: input.initialRiskPnl,
      strategyRoute: input.strategyRoute,
      isM1Strategy: input.isM1Strategy,
    };
  }

  private async loadM1Candles(input: ApgObserveInput): Promise<ApgM1Candle[]> {
    // Broker-native FINALIZED bars only (historical_finalized_at IS NOT
    // NULL): provisional quote-sampled rows for a just-closed bucket share
    // the same source string but are midpoint-only evidence, not broker
    // trendbars, and must not feed MHPE forecasts or family policies
    // (architect review of PR #1105, P0 finding 2).
    const rows = (await this.dataSource.query(
      `SELECT bucket_time, open, high, low, close, spread_close, sample_count,
              positive_quote_sample_count, last_quote_sample_at, source
       FROM market_data.provider_quote_candles
       WHERE connection_id = $1
         AND instrument = $2
         AND timeframe = 'M1'
         AND source = 'ctrader-broker-native'
         AND historical_finalized_at IS NOT NULL
         AND bucket_time + interval '60 seconds' <= $3
       ORDER BY bucket_time DESC
       LIMIT $4`,
      [input.brokerConnectionId, input.instrument.toUpperCase(), input.observedAt, M1_LOAD_LIMIT],
    )) as Array<Record<string, unknown>>;
    // Newest-first LIMIT query → chronological order (candles[n-1] = latest).
    // Non-mutating (the driver owns the original array).
    const ordered = rows.slice().reverse();
    return ordered.map((r) => ({
      bucketTime: new Date(r.bucket_time as Date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      spreadClose:
        r.spread_close !== null && r.spread_close !== undefined ? Number(r.spread_close) : null,
      sampleCount: Number(r.sample_count ?? 0),
      positiveQuoteSampleCount: Number(r.positive_quote_sample_count ?? 0),
      lastQuoteSampleAt: r.last_quote_sample_at ? new Date(r.last_quote_sample_at as Date) : null,
      source: String(r.source ?? 'ctrader-broker-native'),
    }));
  }

  private async recordEvidence(
    input: ApgObserveInput,
    record: AtiDecisionRecord,
    lifecycle: AtiLifecycleSnapshot,
    _transitionApplied: boolean,
  ): Promise<void> {
    if (!this.evidenceService) return; // evidence-less operation (tests/replay)
    try {
      await this.evidenceService.record({
        decisionId: record.decisionId,
        positionId: record.positionId,
        tradeId: input.tradeId,
        instrument: input.instrument,
        accountType: input.accountType,
        lifecycleState: lifecycle as unknown as Record<string, unknown>,
        family: record.family ?? 'ATH',
        action: record.action.kind,
        reason: record.action.reason,
        explanation: record.action.explanation,
        selection: (record.selection as unknown as Record<string, unknown>) ?? null,
        counterEvaluation: (record.counter as unknown as Record<string, unknown>) ?? null,
        forecastSummary: (record.forecastSummary as unknown as Record<string, unknown>) ?? null,
        operatingMode: record.mode,
        executionStatus: record.executed
          ? 'DISPATCHED'
          : (record.executionRefusalReason ?? 'EVIDENCE_ONLY'),
        executionDetail: record.executionRefusalReason
          ? { refusal: record.executionRefusalReason }
          : null,
        tickObservedAt: new Date(record.observedAtISO),
      });
    } catch {
      // The evidence service already logs insert failures (best-effort-
      // but-audited discipline); nothing further to do here.
    }
  }
}
