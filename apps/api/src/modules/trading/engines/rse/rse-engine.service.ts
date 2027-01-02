/**
 * Rapid AI Scalping Engine (RSE) — orchestration service.
 *
 * Genuinely tick-aware and event-driven: entries and harvest decisions are
 * computed from the live tick window (sub-minute); M1/M5 finalized-candle
 * context is only an optional VETO gate. All money math is ExactDecimal via
 * the shared net-profit cost model.
 *
 * Authority (fail-closed):
 *   - IREXPRO_RSE_MODE unset/garbage → DISABLED (nothing runs)
 *   - SHADOW  → full decision evidence, ZERO orders
 *   - DEMO_ACTIVE → DEMO entries only, through the standard pipeline
 *     (AiSignalService → Strategy Orchestrator → Risk Engine → Execution),
 *     so every existing protection still applies; harvest closes go
 *     through ExitArbitrationService + ExecutionService.closeTrade.
 *
 * §3 discipline: entries are never blind slot-filling. Every entry needs a
 * freshly qualified signal, a reserved concurrency slot, per-instrument
 * cooldown and single-position-per-instrument focus.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  AiSignalCandidate,
  StrategyResult,
} from '../../../strategy/interfaces/strategy.interface';
import { AiSignalService } from '../../../ai/ai-signal.service';
import { ExecutionService } from '../../../execution/execution.service';
import { TradeCloseReason } from '../../../execution/entities/trade.entity';
import {
  ENGINE_VERSIONS,
  type EngineCode,
  type EngineRuntimeConfigPayload,
} from '../engine-contracts';
import { parseEngineConfig } from '../engine-config-parser';
import { EngineRegistryService } from '../engine-registry.service';
import { EngineConcurrencyService } from '../engine-concurrency.service';
import { ExitArbitrationService } from '../exit-arbitration.service';
import { arbitrationDecisionId } from '../exit-arbitration-core';
import { EngineOwnershipGuard } from '../engine-ownership.guard';
import { EngineValuationService } from '../engine-valuation.service';
import { EngineShadowCounterfactualService } from '../shadow/engine-shadow-counterfactual.service';
import { RseTickWindow, type Tick } from './rse-tick-window';
import { computeRseFeatures } from './rse-features';
import {
  evaluateRseEntry,
  RSE_ENTRY_POLICY_DEFAULTS,
  RSE_NEUTRAL_HTF,
  type RseHtfContext,
} from './rse-entry-policy';
import { evaluateRseHarvest, type RseHarvestCostEstimate } from './rse-harvest-policy';
import { RseDecisionEvidenceEntity, type RseEvidenceKind } from './rse-evidence.entity';

export const RSE_ENGINE_CODE: EngineCode = 'RAPID_SCALPING';
export const RSE_STRATEGY_CODE = 'external-irexpro-rse-v1';
export const RSE_TICK_CAPACITY = 240;
export const RSE_STALE_FEED_MS = 5_000;
export const RSE_FEATURE_WINDOW_MS = 20_000;
/** Min seconds between entry evaluations on one instrument (budget + noise). */
export const RSE_ENTRY_EVAL_COOLDOWN_SEC = 2;
/** Cooldown after an entry or exit on an instrument before a new entry. */
export const RSE_INSTRUMENT_COOLDOWN_SEC = 8;

export interface RseQuote {
  bid: string;
  ask: string;
}

/** Pluggable quote source (polling today; streaming upgrade is additive). */
export interface RseQuoteProvider {
  getQuote(instrument: string): Promise<RseQuote | null>;
}

export interface RseOpenPosition {
  tradeId: string;
  userId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: string;
  units: string;
  stopLoss: string;
  takeProfit: string;
  openedAt: Date;
  engineCode: string | null;
  brokerConnectionId: string;
}

interface InstrumentRuntime {
  window: RseTickWindow;
  lastEvalMs: number;
  cooldownUntilMs: number;
  lastDecisionId: string | null;
}

/**
 * Owner-scoped runtime key (P0-4): tick windows, evaluation cadence and
 * cooldowns are per (user, account type, instrument) — never shared across
 * accounts. The previous instrument-only keying let two accounts' ticks
 * contaminate each other's windows and cooldowns.
 */
function runtimeKey(userId: string, accountType: string, instrument: string): string {
  return `${userId}:${accountType}:${instrument}`;
}

export interface RseRuntimeStatus {
  engine: 'RAPID_SCALPING';
  operatingMode: string;
  instruments: Array<{
    instrument: string;
    ticks: number;
    stale: boolean;
    cooldownUntilMs: number;
  }>;
  stats: {
    entryEvaluations: number;
    entriesQualified: number;
    entriesDispatched: number;
    harvestDecisions: number;
    handoffs: number;
    containedErrors: number;
  };
}

@Injectable()
export class RseEngineService {
  private readonly logger = new Logger(RseEngineService.name);
  private readonly runtimes = new Map<string, InstrumentRuntime>();
  private readonly stats = {
    entryEvaluations: 0,
    entriesQualified: 0,
    entriesDispatched: 0,
    harvestDecisions: 0,
    handoffs: 0,
    containedErrors: 0,
  };

  constructor(
    private readonly signals: AiSignalService,
    private readonly execution: ExecutionService,
    private readonly registry: EngineRegistryService,
    private readonly concurrency: EngineConcurrencyService,
    private readonly arbitration: ExitArbitrationService,
    private readonly ownership: EngineOwnershipGuard,
    private readonly valuation: EngineValuationService,
    private readonly shadowCounterfactual: EngineShadowCounterfactualService,
    @InjectRepository(RseDecisionEvidenceEntity)
    private readonly evidence: Repository<RseDecisionEvidenceEntity>,
  ) {}

  instruments(): string[] {
    const raw = process.env.IREXPRO_RSE_INSTRUMENTS ?? 'EURUSD,USDJPY';
    return raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^[A-Z]{6}$/.test(s))
      .slice(0, 8);
  }

  private runtime(key: string): InstrumentRuntime {
    let rt = this.runtimes.get(key);
    if (!rt) {
      rt = {
        window: new RseTickWindow(RSE_TICK_CAPACITY, RSE_STALE_FEED_MS),
        lastEvalMs: 0,
        cooldownUntilMs: 0,
        lastDecisionId: null,
      };
      this.runtimes.set(key, rt);
    }
    return rt;
  }

  /**
   * Recent live ticks for an owner-scoped runtime (APG micro-horizon study,
   * §6.2 — read-only access to the window the engine actually trades on).
   */
  recentTicks(userId: string, accountType: 'DEMO' | 'LIVE', instrument: string): Tick[] {
    const rt = this.runtimes.get(runtimeKey(userId, accountType, instrument));
    return rt ? rt.window.recent(Date.now(), RSE_FEATURE_WINDOW_MS) : [];
  }

  status(): RseRuntimeStatus {
    return {
      engine: 'RAPID_SCALPING',
      operatingMode: this.registry.operatingMode('RAPID_SCALPING'),
      instruments: this.instruments().map((instrument) => {
        // Aggregate across every owner-scoped runtime for the instrument.
        const rts = [...this.runtimes.entries()]
          .filter(([key]) => key.endsWith(`:${instrument}`))
          .map(([, rt]) => rt);
        const ticks = rts.reduce((n, rt) => n + rt.window.size, 0);
        const stale = rts.length > 0 && rts.every((rt) => rt.window.isStale(Date.now()));
        const cooldownUntilMs = rts.reduce((n, rt) => Math.max(n, rt.cooldownUntilMs), 0);
        return { instrument, ticks, stale, cooldownUntilMs };
      }),
      stats: { ...this.stats },
    };
  }

  /** Event hook — one live tick (from the tick source). */
  async onTick(
    instrument: string,
    bid: number,
    ask: number,
    tsMs: number,
    context: {
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      userEnabled: boolean;
      hasActiveFullAutoSession: boolean;
      logicalAccountKey: string;
      accountConcurrentCeiling: number | null;
      positionAccountingMode: 'NETTING' | 'HEDGING' | 'UNKNOWN';
      openPositions: RseOpenPosition[];
      session?: { tradingSessionId: string; brokerConnectionId: string } | null;
      htfContext?: RseHtfContext;
      /** The user's engine configuration (lot sizing, recovery, window) — consumed, never bypassed. */
      config?: EngineRuntimeConfigPayload;
      /** Account currency of the session's connection (SHADOW counterfactual valuation). */
      accountCurrency?: string | null;
      /**
       * Final pre-dispatch quote freshness predicate (final-review regression
       * 1): consulted immediately before the entry signal is dispatched, after
       * the reservation and any other awaits. False → the dispatch is
       * abandoned (reservation released, evidence recorded).
       */
      dispatchFreshnessCheck?: () => boolean;
    },
  ): Promise<void> {
    const mode = this.registry.operatingMode('RAPID_SCALPING');
    if (mode === 'DISABLED') return;
    // Owner-scoped runtime (P0-4): windows/cooldowns never cross accounts.
    const rt = this.runtime(runtimeKey(context.userId, context.accountType, instrument));
    rt.window.push(bid, ask, tsMs);

    // The user's preference is honored in EVERY mode (P0-2): a disabled
    // engine observes nothing — not even SHADOW evidence.
    if (!context.userEnabled) return;

    // One evaluation per cooldown per instrument (bounded CPU + broker budget).
    if (tsMs - rt.lastEvalMs < RSE_ENTRY_EVAL_COOLDOWN_SEC * 1000) return;
    rt.lastEvalMs = tsMs;
    this.stats.entryEvaluations += 1;

    if (rt.window.isStale(tsMs)) return; // stale feed never trades
    if (tsMs < rt.cooldownUntilMs) return;

    // P0-3 DEMO/LIVE isolation: RSE's authority type space has no LIVE
    // value (I5). A LIVE account context is structurally refused — evidence
    // only, never a dispatch — regardless of operating mode.
    if (context.accountType !== 'DEMO') {
      await this.recordEvidence({
        decisionId: createHash('sha256')
          .update(`rse-live-refused:${context.userId}:${instrument}:${Math.floor(tsMs / 1000)}`)
          .digest('hex'),
        userId: context.userId,
        accountType: context.accountType,
        operatingMode: mode,
        instrument,
        kind: 'ENTRY_REJECTED',
        payload: {
          failureCode: 'LIVE_ACCOUNT_STRUCTURALLY_REFUSED',
          reason: 'RSE has no LIVE operating mode (I5): LIVE accounts never receive engine entries',
        },
        createdAt: new Date(tsMs),
      });
      return;
    }

    const features = computeRseFeatures(
      rt.window.recent(tsMs, RSE_FEATURE_WINDOW_MS),
      RSE_FEATURE_WINDOW_MS,
    );
    if (!features) return;
    const decision = evaluateRseEntry(
      features,
      RSE_ENTRY_POLICY_DEFAULTS,
      context.htfContext ?? RSE_NEUTRAL_HTF,
    );
    if (decision.outcome === 'NO_TRADE') return;

    this.stats.entriesQualified += 1;
    const decisionId = createHash('sha256')
      .update(
        `rse-entry:${context.userId}:${instrument}:${decision.direction}:${Math.floor(tsMs / 1000)}`,
      )
      .digest('hex');

    // Scalping discipline: one open position per instrument for this engine.
    if (
      context.openPositions.some(
        (p) => p.instrument === instrument && p.engineCode === 'RAPID_SCALPING',
      )
    ) {
      return;
    }

    // Entry geometry (shared by the SHADOW counterfactual and the DEMO dispatch).
    const tick = rt.window.latest();
    const mid = tick ? (tick.bid + tick.ask) / 2 : features.mid;
    // Protective stop: 3 × micro-volatility × sqrt(samples) — the same
    // micro-volatility unit the momentum is normalized by (bounded, causal).
    const stopDistance = Math.max(
      features.microVolatility * 3 * Math.sqrt(features.sampleCount),
      (tick ? tick.ask - tick.bid : 0) * 3,
    );
    const directionSign = decision.direction === 'BUY' ? 1 : -1;
    const stopLoss = mid - directionSign * stopDistance;
    const takeProfit = mid + directionSign * stopDistance * 1.5;

    if (mode === 'SHADOW') {
      await this.recordEvidence({
        decisionId,
        userId: context.userId,
        accountType: context.accountType,
        operatingMode: 'SHADOW',
        instrument,
        kind: 'ENTRY_QUALIFIED',
        payload: {
          direction: decision.direction,
          confidence: decision.confidence,
          evidence: decision.evidence,
          action: 'RECORDED_ONLY_NO_ORDER',
        },
        createdAt: new Date(tsMs),
      });
      // Durable order-free counterfactual (research cohort for SHADOW-only
      // deployments): the SAME executable entry / stop / target / lot-sizing
      // preference the DEMO path would request — no broker order exists.
      if (tick && context.session) {
        const config = context.config ?? parseEngineConfig('RAPID_SCALPING', {});
        await this.shadowCounterfactual
          .recordEntry({
            decisionId,
            userId: context.userId,
            brokerConnectionId: context.session.brokerConnectionId,
            engineCode: 'RAPID_SCALPING',
            instrument,
            direction: decision.direction,
            // Research assumption: the user's configured fixed lots (the risk
            // engine's RISK_BASED size is unknowable without an order).
            lots: config.lotSizing.fixedLots,
            bid: String(tick.bid),
            ask: String(tick.ask),
            stopLoss: String(stopLoss),
            takeProfit: String(takeProfit),
            targetNet: null,
            profitTarget: config.profitTarget,
            harvestWindowSeconds: config.window.harvestWindowSeconds,
            maxRecoverySeconds: config.recovery.maxRecoverySeconds,
            accountCurrency: context.accountCurrency ?? null,
            sizingBasis:
              config.lotSizing.preference === 'FIXED_LOTS'
                ? 'USER_FIXED_LOTS'
                : 'RISK_BASED_RESEARCH_ASSUMED_FIXED_LOTS',
            nowMs: tsMs,
          })
          .catch(() => false);
      }
      return;
    }

    // DEMO_ACTIVE — reserve a slot, then dispatch through the standard pipeline.
    const reservation = await this.concurrency.reserveSlot({
      userId: context.userId,
      logicalAccountKey: context.logicalAccountKey,
      accountType: context.accountType,
      engine: 'RAPID_SCALPING',
      instrument,
      operatingMode: mode,
      hasActiveFullAutoSession: context.hasActiveFullAutoSession,
      accountConcurrentCeiling: context.accountConcurrentCeiling,
      positionAccountingMode: context.positionAccountingMode,
      reservationKey: createHash('sha256').update(decisionId).digest('hex'),
    });
    if (!reservation.decision.allowed) {
      await this.recordEvidence({
        decisionId,
        userId: context.userId,
        accountType: context.accountType,
        operatingMode: mode,
        instrument,
        kind: 'ENTRY_REJECTED',
        payload: {
          direction: decision.direction,
          confidence: decision.confidence,
          failureCode: reservation.decision.failureCode,
          reason: reservation.decision.reason,
        },
        createdAt: new Date(tsMs),
      });
      return;
    }

    if (!context.session) {
      await this.concurrency.releaseSlot(reservation.reservationKey);
      return; // no active session: preference is never authority
    }

    // Lot-sizing preference propagated THROUGH the standard risk sizer:
    // the requested upper bound is the user's fixed lots (FIXED_LOTS) or the
    // broker's proven max lot (RISK_BASED — the Risk Engine's own risk budget
    // decides the actual size). Never a hardcoded 0.01 around the sizer.
    const config = context.config ?? parseEngineConfig('RAPID_SCALPING', {});
    const requested = await this.valuation.requestedLotUpperBound(
      context.userId,
      context.session.brokerConnectionId,
      instrument,
      config.lotSizing,
    );
    const candidate: AiSignalCandidate = {
      signalId: randomUUID(),
      userId: context.userId,
      tradingSessionId: context.session.tradingSessionId,
      brokerConnectionId: context.session.brokerConnectionId,
      instrument,
      direction: decision.direction,
      confidenceScore: decision.confidence,
      suggestedEntryPrice: mid,
      suggestedStopLoss: Number(stopLoss.toFixed(5)),
      suggestedTakeProfit: Number(takeProfit.toFixed(5)),
      suggestedVolume: requested.lots,
      timeframe: 'TICK',
      strategyCode: RSE_STRATEGY_CODE,
      marketRegime: features.trendAlignment === 0 ? 'ranging' : 'trending',
      volatilityScore: Math.min(1, features.microVolatility * 1000),
      generatedAt: new Date(tsMs),
      modelVersion: ENGINE_VERSIONS.RAPID_SCALPING,
      metadata: {
        engineCode: 'RAPID_SCALPING',
        engineVersion: ENGINE_VERSIONS.RAPID_SCALPING,
        strategyVersion: RSE_STRATEGY_CODE,
        entryDecisionId: decisionId,
        signal_source: 'RSE_TICK_ENGINE',
        momentum: decision.evidence.momentum,
        acceleration: decision.evidence.acceleration,
        spreadRatio: decision.evidence.spreadRatio,
        tickRate: decision.evidence.tickRate,
        reservationKey: reservation.reservationKey,
        lotSizingPreference: config.lotSizing.preference,
        requestedLotUpperBoundBasis: requested.basis,
      },
    };

    try {
      // Decision/dispatch boundary (final-review regression 1): the quote
      // that qualified this entry may have aged while the reservation and
      // other awaits ran. A stale quote never dispatches.
      if (context.dispatchFreshnessCheck && !context.dispatchFreshnessCheck()) {
        await this.concurrency.releaseSlot(reservation.reservationKey).catch(() => undefined);
        await this.recordEvidence({
          decisionId,
          userId: context.userId,
          accountType: context.accountType,
          operatingMode: mode,
          instrument,
          kind: 'ENTRY_REJECTED',
          payload: {
            direction: decision.direction,
            failureCode: 'QUOTE_STALE_AT_DISPATCH',
            reason:
              'qualifying quote aged past the freshness bound before dispatch — abandoned (fail-closed)',
          },
          createdAt: new Date(tsMs),
        });
        return;
      }
      const result: StrategyResult = await this.signals.receiveSignal(candidate);
      this.stats.entriesDispatched += 1;
      rt.cooldownUntilMs = tsMs + RSE_INSTRUMENT_COOLDOWN_SEC * 1000;
      rt.lastDecisionId = decisionId;
      await this.recordEvidence({
        decisionId,
        userId: context.userId,
        accountType: context.accountType,
        operatingMode: mode,
        instrument,
        kind: 'ENTRY_DISPATCHED',
        payload: {
          direction: decision.direction,
          confidence: decision.confidence,
          signalId: candidate.signalId,
          outcome: result.outcome,
          evidence: decision.evidence,
        },
        createdAt: new Date(tsMs),
      });
      // P0-4 reservation conversion/release semantics: the reservation is
      // released ONLY on definitive pre-dispatch rejection, and converted
      // (released against the census-visible stamped trade) when the
      // pipeline opened the position. Uncertain outcomes RETAIN the
      // reservation — the 60s TTL bounds it, and the same-instrument
      // admission-race check prevents double admission in the meantime.
      const opened =
        result.outcome === 'EXECUTION_SUCCEEDED' ||
        result.outcome === 'EXECUTION_PENDING_CONFIRMATION';
      if (opened) {
        await this.concurrency
          .convertReservationToTrade(reservation.reservationKey, context.userId, decisionId)
          .catch(() => undefined); // retained on failure: TTL backstop
      } else {
        await this.concurrency.releaseSlot(reservation.reservationKey).catch(() => undefined);
      }
    } catch (error) {
      // Uncertain execution (the pipeline may have dispatched): RETAIN the
      // reservation (fail-closed; TTL sweep owns the bound).
      this.stats.containedErrors += 1;
      this.logger.warn(`RSE entry dispatch contained: ${String(error)}`);
      await this.recordEvidence({
        decisionId,
        userId: context.userId,
        accountType: context.accountType,
        operatingMode: mode,
        instrument,
        kind: 'CONTAINED_ERROR',
        payload: {
          stage: 'DISPATCH',
          error: String(error),
          reservationRetained: true,
        },
        createdAt: new Date(tsMs),
      });
    }
  }

  /**
   * Monitoring pass — evaluate harvest for one open RSE position.
   * Returns the decided action (the recovery manager scans handoffs itself).
   */
  async monitorPosition(
    position: RseOpenPosition,
    quote: RseQuote | null,
    costs: RseHarvestCostEstimate,
    config: {
      profitTarget: {
        mode: 'FIXED_MONETARY' | 'RISK_ADJUSTED' | 'ADAPTIVE';
        fixedNetTarget: string;
        riskFraction: number;
        adaptiveGivebackMultiple: number;
      };
      harvestWindowSeconds: number;
      accountType: 'DEMO' | 'LIVE';
    },
    nowMs: number,
  ): Promise<'HOLD' | 'HARVEST' | 'HANDOFF_RECOVERY'> {
    const mode = this.registry.operatingMode('RAPID_SCALPING');
    if (mode === 'DISABLED') return 'HOLD';
    // Ownership: this engine only manages ITS positions (I4).
    this.ownership.assertEngineOwnsTrade('RAPID_SCALPING', {
      id: position.tradeId,
      engineCode: position.engineCode,
    });
    // P0-3 DEMO/LIVE isolation: the engine never closes a LIVE account's
    // position (defence in depth — the entry path already refuses LIVE, and
    // the exit arbitration coordinator enforces ownership at dispatch).
    if (config.accountType !== 'DEMO') {
      this.stats.containedErrors += 1;
      this.logger.warn(
        `RSE monitor refused LIVE position ${position.tradeId} (I5: no LIVE authority)`,
      );
      return 'HOLD';
    }
    if (!quote) return 'HOLD';

    const evaluation = evaluateRseHarvest(
      {
        tradeId: position.tradeId,
        direction: position.direction,
        entryPrice: position.entryPrice,
        units: position.units,
        stopLoss: position.stopLoss,
        openedAtMs: position.openedAt.getTime(),
      },
      quote,
      costs,
      config.profitTarget,
      config.harvestWindowSeconds,
      nowMs,
    );

    if (evaluation.action === 'HOLD') return 'HOLD';

    if (evaluation.action === 'HANDOFF_RECOVERY') {
      this.stats.handoffs += 1;
      await this.recordEvidence({
        decisionId: createHash('sha256')
          .update(`rse-handoff:${position.tradeId}:${Math.floor(nowMs / 1000)}`)
          .digest('hex'),
        userId: position.userId,
        accountType: config.accountType,
        operatingMode: mode,
        instrument: position.instrument,
        kind: 'HANDOFF_RECOVERY',
        payload: {
          tradeId: position.tradeId,
          rationale: evaluation.rationale,
          netPnl: evaluation.netBasis.netPnl,
          targetNet: evaluation.targetNet,
        },
        createdAt: new Date(nowMs),
      });
      return 'HANDOFF_RECOVERY';
    }

    // HARVEST — arbitrate + coordinate the close through the SINGLE durable
    // close coordinator (P0-5): the coordinator owns the closeTrade dispatch
    // (idempotent, priority-arbitrated, broker-confirmed terminal state).
    this.stats.harvestDecisions += 1;
    const harvestDecisionId = arbitrationDecisionId(position.tradeId, nowMs);
    const arbitration = await this.arbitration.arbitrateAndClose(
      {
        tradeId: position.tradeId,
        userId: position.userId,
        accountType: config.accountType,
        engineCode: 'RAPID_SCALPING',
      },
      [
        {
          source: 'ENGINE_HARVEST',
          raisedAtMs: nowMs,
          rationale: evaluation.rationale,
          netProfitBasis: evaluation.netBasis as unknown as Record<string, unknown>,
        },
      ],
      {
        dispatchEnabled: mode === 'DEMO_ACTIVE',
        closeReason: TradeCloseReason.AI_CLOSE_SIGNAL,
        trigger: {
          source: 'AI_EXIT_ORCHESTRATOR' as const,
          reasonCode: 'RSE_HARVEST_NET_TARGET',
          decisionSignalId: harvestDecisionId,
          strategyCode: RSE_STRATEGY_CODE,
          modelVersion: ENGINE_VERSIONS.RAPID_SCALPING,
          confidenceScore: 1,
          decisionAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      },
    );
    const rt = this.runtime(runtimeKey(position.userId, config.accountType, position.instrument));
    if (arbitration.closeIntent.dispatched || arbitration.closeIntent.state === 'CONFIRMED') {
      rt.cooldownUntilMs = nowMs + RSE_INSTRUMENT_COOLDOWN_SEC * 1000;
    }
    await this.recordEvidence({
      decisionId: arbitration.decisionId,
      userId: position.userId,
      accountType: config.accountType,
      operatingMode: mode,
      instrument: position.instrument,
      kind: 'HARVEST',
      payload: {
        tradeId: position.tradeId,
        action:
          arbitration.closeIntent.state === 'CONFIRMED'
            ? 'CLOSE_CONFIRMED'
            : arbitration.closeIntent.dispatched
              ? 'CLOSE_DISPATCHED'
              : arbitration.closeIntent.suppressedByPriority
                ? 'SUPPRESSED_BY_PRIORITY'
                : 'RECORDED_ONLY_NO_ORDER',
        rationale: evaluation.rationale,
        closeIntent: arbitration.closeIntent,
      },
      createdAt: new Date(nowMs),
    });
    return 'HARVEST';
  }

  private async recordEvidence(input: {
    decisionId: string;
    userId: string;
    accountType: 'DEMO' | 'LIVE';
    operatingMode: string;
    instrument: string;
    kind: RseEvidenceKind;
    payload: Record<string, unknown>;
    createdAt: Date;
  }): Promise<void> {
    try {
      await this.evidence.save(
        this.evidence.create({
          decisionId: input.decisionId,
          userId: input.userId,
          accountType: input.accountType,
          operatingMode: input.operatingMode,
          instrument: input.instrument,
          kind: input.kind,
          payload: input.payload,
          createdAt: input.createdAt,
        }),
      );
    } catch (error) {
      // Unique violation on decisionId = idempotent re-record: fine.
      this.stats.containedErrors += 1;
      this.logger.debug(`RSE evidence insert contained: ${String(error)}`);
    }
  }
}
