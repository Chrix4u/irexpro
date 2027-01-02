/**
 * Extended AI Scalping Engine (ESE) — orchestration service.
 *
 * Candle-anchored (finalized M1 bars only), 1–5 minute harvest windows.
 * Same authority model as RSE: IREXPRO_ESE_MODE fail-closed DISABLED,
 * SHADOW evidence-only, DEMO_ACTIVE entries through the standard pipeline.
 * Dynamic protective exits are engine-managed VIRTUAL stops (no broker-side
 * amend): the engine evaluates the tightened stop every pass and closes
 * through ExitArbitration + closeTrade on breach.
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
import { evaluateEseEntry, type EseCandle } from './ese-entry-policy';
import { evaluateEseExit } from './ese-exit-policy';
import { EseDecisionEvidenceEntity, type EseEvidenceKind } from './ese-evidence.entity';

export const ESE_ENGINE_CODE: EngineCode = 'EXTENDED_SCALPING';
export const ESE_STRATEGY_CODE = 'external-irexpro-ese-v1';

export interface EseOpenPosition {
  tradeId: string;
  userId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  entryPrice: string;
  units: string;
  stopLoss: string;
  currentPrice: number;
  atr: number;
  openedAt: Date;
  engineCode: string | null;
  accountType: 'DEMO' | 'LIVE';
  windowSeconds: number;
  /**
   * Final-review regression 2: verified cost-aware net criterion (net ≥ the
   * configured net target). Undefined = no verified valuation → the profit
   * harvest is fail-closed OFF; protective exits still apply.
   */
  costAwareTargetReached?: boolean;
  /** Verified valuation facts recorded with the harvest evidence. */
  netProfitBasis?: { netPnl: string; targetNet: string; totalCosts: string; grossPnl: string };
}

function decisionIdLiveRefusal(
  context: { userId: string; instrument: string },
  _mode: string,
): string {
  return createHash('sha256')
    .update(
      `ese-live-refused:${context.userId}:${context.instrument}:${Math.floor(Date.now() / 1000)}`,
    )
    .digest('hex');
}

@Injectable()
export class EseEngineService {
  private readonly logger = new Logger(EseEngineService.name);
  private readonly stats = {
    entryEvaluations: 0,
    entriesQualified: 0,
    entriesDispatched: 0,
    harvests: 0,
    tightenStops: 0,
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
    @InjectRepository(EseDecisionEvidenceEntity)
    private readonly evidence: Repository<EseDecisionEvidenceEntity>,
  ) {}

  instruments(): string[] {
    const raw = process.env.IREXPRO_ESE_INSTRUMENTS ?? 'EURUSD,USDJPY,AUDUSD';
    return raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^[A-Z]{6}$/.test(s))
      .slice(0, 8);
  }

  status() {
    return {
      engine: 'EXTENDED_SCALPING',
      operatingMode: this.registry.operatingMode('EXTENDED_SCALPING'),
      instruments: this.instruments(),
      stats: { ...this.stats },
    };
  }

  /** Evaluate one finalized-candle history for entry (candle-close driven). */
  async evaluateOnCandle(
    history: EseCandle[],
    context: {
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      instrument: string;
      userEnabled: boolean;
      hasActiveFullAutoSession: boolean;
      logicalAccountKey: string;
      accountConcurrentCeiling: number | null;
      positionAccountingMode: 'NETTING' | 'HEDGING' | 'UNKNOWN';
      hasOpenEsePositionOnInstrument: boolean;
      session?: { tradingSessionId: string; brokerConnectionId: string } | null;
      /** The user's engine configuration (lot sizing, recovery, window) — consumed, never bypassed. */
      config?: EngineRuntimeConfigPayload;
      /** Account currency of the session's connection (SHADOW counterfactual valuation). */
      accountCurrency?: string | null;
    },
  ): Promise<void> {
    const mode = this.registry.operatingMode('EXTENDED_SCALPING');
    if (mode === 'DISABLED') return;
    // The user's preference is honored in EVERY mode (P0-2): a disabled
    // engine observes nothing — not even SHADOW evidence.
    if (!context.userEnabled) return;
    this.stats.entryEvaluations += 1;
    if (context.hasOpenEsePositionOnInstrument) return;

    // P0-3 DEMO/LIVE isolation: ESE's authority type space has no LIVE
    // value (I5). A LIVE account context is structurally refused — evidence
    // only, never a dispatch — regardless of operating mode.
    if (context.accountType !== 'DEMO') {
      await this.record(context, decisionIdLiveRefusal(context, mode), 'ENTRY_REJECTED', {
        failureCode: 'LIVE_ACCOUNT_STRUCTURALLY_REFUSED',
        reason: 'ESE has no LIVE operating mode (I5): LIVE accounts never receive engine entries',
      });
      return;
    }

    const decision = evaluateEseEntry(history);
    if (decision.outcome === 'NO_TRADE') return;
    this.stats.entriesQualified += 1;

    const last = history[history.length - 1];
    const decisionId = createHash('sha256')
      .update(
        `ese-entry:${context.userId}:${context.instrument}:${decision.direction}:${last.openTimeMs}`,
      )
      .digest('hex');
    const config = context.config ?? parseEngineConfig('EXTENDED_SCALPING', {});

    // Entry geometry (shared by the SHADOW counterfactual and the DEMO dispatch).
    const stopDistance = Math.max(decision.evidence.atr * 1.2, last.close * 0.0002);
    const sign = decision.direction === 'BUY' ? 1 : -1;
    const stopLoss = last.close - sign * stopDistance;
    const takeProfit = last.close + sign * stopDistance * 2;

    if (mode === 'SHADOW') {
      await this.record(context, decisionId, 'ENTRY_QUALIFIED', {
        direction: decision.direction,
        confidence: decision.confidence,
        action: 'RECORDED_ONLY_NO_ORDER',
      });
      // Durable order-free counterfactual (research cohort for SHADOW-only
      // deployments): the SAME close-anchored entry / stop / target the DEMO
      // path would request — no broker order exists.
      if (context.session) {
        await this.shadowCounterfactual
          .recordEntry({
            decisionId,
            userId: context.userId,
            brokerConnectionId: context.session.brokerConnectionId,
            engineCode: 'EXTENDED_SCALPING',
            instrument: context.instrument,
            direction: decision.direction,
            // Research assumption: the user's configured fixed lots (the risk
            // engine's RISK_BASED size is unknowable without an order).
            lots: config.lotSizing.fixedLots,
            bid: String(last.close),
            ask: String(last.close),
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
            nowMs: last.openTimeMs + 60_000,
          })
          .catch(() => false);
      }
      return;
    }

    const reservation = await this.concurrency.reserveSlot({
      userId: context.userId,
      logicalAccountKey: context.logicalAccountKey,
      accountType: context.accountType,
      engine: 'EXTENDED_SCALPING',
      instrument: context.instrument,
      operatingMode: mode,
      hasActiveFullAutoSession: context.hasActiveFullAutoSession,
      accountConcurrentCeiling: context.accountConcurrentCeiling,
      positionAccountingMode: context.positionAccountingMode,
      reservationKey: createHash('sha256').update(decisionId).digest('hex'),
    });
    if (!reservation.decision.allowed) {
      await this.record(context, decisionId, 'ENTRY_REJECTED', {
        direction: decision.direction,
        failureCode: reservation.decision.failureCode,
        reason: reservation.decision.reason,
      });
      return;
    }
    if (!context.session) {
      await this.concurrency.releaseSlot(reservation.reservationKey);
      return;
    }

    // Lot-sizing preference propagated THROUGH the standard risk sizer.
    const requested = await this.valuation.requestedLotUpperBound(
      context.userId,
      context.session.brokerConnectionId,
      context.instrument,
      config.lotSizing,
    );
    const candidate: AiSignalCandidate = {
      signalId: randomUUID(),
      userId: context.userId,
      tradingSessionId: context.session.tradingSessionId,
      brokerConnectionId: context.session.brokerConnectionId,
      instrument: context.instrument,
      direction: decision.direction,
      confidenceScore: decision.confidence,
      suggestedEntryPrice: last.close,
      suggestedStopLoss: Number(stopLoss.toFixed(5)),
      suggestedTakeProfit: Number(takeProfit.toFixed(5)),
      suggestedVolume: requested.lots,
      timeframe: 'M1',
      strategyCode: ESE_STRATEGY_CODE,
      generatedAt: new Date(last.openTimeMs + 60_000),
      modelVersion: ENGINE_VERSIONS.EXTENDED_SCALPING,
      metadata: {
        engineCode: 'EXTENDED_SCALPING',
        engineVersion: ENGINE_VERSIONS.EXTENDED_SCALPING,
        strategyVersion: ESE_STRATEGY_CODE,
        entryDecisionId: decisionId,
        signal_source: 'ESE_M1_ENGINE',
        trendStrength: decision.evidence.trendStrength,
        confirmed: decision.evidence.confirmed,
        lotSizingPreference: config.lotSizing.preference,
        requestedLotUpperBoundBasis: requested.basis,
      },
    };
    try {
      const result: StrategyResult = await this.signals.receiveSignal(candidate);
      this.stats.entriesDispatched += 1;
      await this.record(context, decisionId, 'ENTRY_DISPATCHED', {
        direction: decision.direction,
        signalId: candidate.signalId,
        outcome: result.outcome,
      });
      // P0-4 reservation conversion/release semantics: released only on
      // definitive pre-dispatch rejection; converted against the
      // census-visible stamped trade when opened; RETAINED (TTL-bounded) on
      // uncertain execution — the same-instrument admission-race check
      // prevents double admission in the meantime.
      const opened =
        result.outcome === 'EXECUTION_SUCCEEDED' ||
        result.outcome === 'EXECUTION_PENDING_CONFIRMATION';
      if (opened) {
        await this.concurrency
          .convertReservationToTrade(reservation.reservationKey, context.userId, decisionId)
          .catch(() => undefined);
      } else {
        await this.concurrency.releaseSlot(reservation.reservationKey).catch(() => undefined);
      }
    } catch (error) {
      // Uncertain execution: RETAIN the reservation (fail-closed; TTL bound).
      this.stats.containedErrors += 1;
      this.logger.warn(`ESE entry dispatch contained: ${String(error)}`);
      await this.record(context, decisionId, 'CONTAINED_ERROR', {
        stage: 'DISPATCH',
        error: String(error),
        reservationRetained: true,
      });
    }
  }

  /** Monitor one open ESE position; virtual-stop + harvest + handoff. */
  async monitorPosition(
    position: EseOpenPosition,
    nowMs: number,
  ): Promise<'HOLD' | 'TIGHTEN_STOP' | 'HARVEST' | 'HANDOFF_RECOVERY'> {
    const mode = this.registry.operatingMode('EXTENDED_SCALPING');
    if (mode === 'DISABLED') return 'HOLD';
    this.ownership.assertEngineOwnsTrade('EXTENDED_SCALPING', {
      id: position.tradeId,
      engineCode: position.engineCode,
    });
    // P0-3 DEMO/LIVE isolation: the engine never acts on a LIVE account's
    // position (I5 — no LIVE authority; defence in depth).
    if (position.accountType !== 'DEMO') {
      this.stats.containedErrors += 1;
      this.logger.warn(
        `ESE monitor refused LIVE position ${position.tradeId} (I5: no LIVE authority)`,
      );
      return 'HOLD';
    }

    const evaluation = evaluateEseExit({
      direction: position.direction,
      entryPrice: Number(position.entryPrice),
      currentPrice: position.currentPrice,
      atr: position.atr,
      currentStop: Number(position.stopLoss),
      windowSeconds: position.windowSeconds,
      openedAtMs: position.openedAt.getTime(),
      nowMs,
      costAwareTargetReached: position.costAwareTargetReached,
    });
    const ctx = {
      userId: position.userId,
      accountType: position.accountType,
      instrument: position.instrument,
    };
    const decisionId = createHash('sha256')
      .update(`ese-exit:${position.tradeId}:${evaluation.action}:${Math.floor(nowMs / 1000)}`)
      .digest('hex');

    if (evaluation.action === 'HOLD') return 'HOLD';
    if (evaluation.action === 'TIGHTEN_STOP') {
      this.stats.tightenStops += 1;
      await this.record(ctx, decisionId, 'TIGHTEN_STOP', {
        tradeId: position.tradeId,
        newStop: evaluation.newStop,
        rationale: evaluation.rationale,
        application: 'VIRTUAL_STOP_ENGINE_MANAGED',
      });
      // Virtual stop: if price has ALREADY breached the tightened level,
      // close protectively now (the tighten is not aspirational).
      const sign = position.direction === 'BUY' ? 1 : -1;
      const breached =
        sign === 1
          ? position.currentPrice <= evaluation.newStop
          : position.currentPrice >= evaluation.newStop;
      if (breached) {
        return this.closeProtective(position, nowMs, `virtual stop ${evaluation.newStop} breached`);
      }
      return 'TIGHTEN_STOP';
    }
    if (evaluation.action === 'HANDOFF_RECOVERY') {
      this.stats.handoffs += 1;
      await this.record(ctx, decisionId, 'HANDOFF_RECOVERY', {
        tradeId: position.tradeId,
        rationale: evaluation.rationale,
      });
      return 'HANDOFF_RECOVERY';
    }
    // HARVEST — the SINGLE durable close coordinator owns the dispatch (P0-5).
    this.stats.harvests += 1;
    const harvestDecisionId = arbitrationDecisionId(position.tradeId, nowMs);
    const arbitration = await this.arbitration.arbitrateAndClose(
      {
        tradeId: position.tradeId,
        userId: position.userId,
        accountType: position.accountType,
        engineCode: 'EXTENDED_SCALPING',
      },
      [
        {
          source: 'ENGINE_HARVEST',
          raisedAtMs: nowMs,
          rationale: evaluation.rationale,
        },
      ],
      {
        dispatchEnabled: mode === 'DEMO_ACTIVE',
        closeReason: TradeCloseReason.AI_CLOSE_SIGNAL,
        trigger: {
          source: 'AI_EXIT_ORCHESTRATOR' as const,
          reasonCode: 'ESE_HARVEST_ADAPTIVE_TARGET',
          decisionSignalId: harvestDecisionId,
          strategyCode: ESE_STRATEGY_CODE,
          modelVersion: ENGINE_VERSIONS.EXTENDED_SCALPING,
          decisionAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      },
    );
    await this.record(ctx, arbitration.decisionId, 'HARVEST', {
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
      netProfitBasis: position.netProfitBasis ?? null,
      costAwareTargetReached: position.costAwareTargetReached === true,
      closeIntent: arbitration.closeIntent,
    });
    return 'HARVEST';
  }

  private async closeProtective(
    position: EseOpenPosition,
    nowMs: number,
    rationale: string,
  ): Promise<'HARVEST'> {
    const mode = this.registry.operatingMode('EXTENDED_SCALPING');
    const protectiveDecisionId = arbitrationDecisionId(position.tradeId, nowMs);
    const arbitration = await this.arbitration.arbitrateAndClose(
      {
        tradeId: position.tradeId,
        userId: position.userId,
        accountType: position.accountType,
        engineCode: 'EXTENDED_SCALPING',
      },
      [{ source: 'RECOVERY_MANAGER_PROTECTIVE', raisedAtMs: nowMs, rationale }],
      {
        dispatchEnabled: mode === 'DEMO_ACTIVE',
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
        trigger: {
          source: 'BROKER_ADVERSE_PROTECTION' as const,
          reasonCode: 'ESE_VIRTUAL_STOP_BREACH',
          decisionSignalId: protectiveDecisionId,
          strategyCode: ESE_STRATEGY_CODE,
          decisionAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      },
    );
    await this.record(
      {
        userId: position.userId,
        accountType: position.accountType,
        instrument: position.instrument,
      },
      arbitration.decisionId,
      'HARVEST',
      {
        tradeId: position.tradeId,
        action:
          arbitration.closeIntent.state === 'CONFIRMED'
            ? 'PROTECTIVE_CLOSE_CONFIRMED'
            : arbitration.closeIntent.dispatched
              ? 'PROTECTIVE_CLOSE_DISPATCHED'
              : arbitration.closeIntent.suppressedByPriority
                ? 'SUPPRESSED_BY_PRIORITY'
                : 'PROTECTIVE_CLOSE_RECORDED_ONLY',
        rationale,
      },
    );
    return 'HARVEST';
  }

  private async record(
    ctx: { userId: string; accountType: 'DEMO' | 'LIVE'; instrument: string },
    decisionId: string,
    kind: EseEvidenceKind,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.evidence.save(
        this.evidence.create({
          decisionId,
          userId: ctx.userId,
          accountType: ctx.accountType,
          operatingMode: this.registry.operatingMode('EXTENDED_SCALPING'),
          instrument: ctx.instrument,
          kind,
          payload,
          createdAt: new Date(),
        }),
      );
    } catch (error) {
      this.stats.containedErrors += 1;
      this.logger.debug(`ESE evidence insert contained: ${String(error)}`);
    }
  }
}
