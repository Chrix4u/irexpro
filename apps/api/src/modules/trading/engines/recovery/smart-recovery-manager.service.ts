/**
 * Smart Recovery Manager service — applies the pure recovery core to open
 * engine positions that missed their harvest window (§5).
 *
 * Restart-safe: recovery states live in trading.smart_recovery_states; the
 * scan rebuilds in-memory truth from DB every pass. Every close flows
 * through ExitArbitration (RECOVERY_MANAGER_PROTECTIVE) and the standard
 * risk-reducing closeTrade path. No averaging down, no martingale — the
 * manager has NO entry surface at all.
 */
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { ExecutionService } from '../../../execution/execution.service';
import { TradeCloseReason } from '../../../execution/entities/trade.entity';
import type { EngineRegistryService } from '../engine-registry.service';
import type { ExitArbitrationService } from '../exit-arbitration.service';
import type { EngineOwnershipGuard } from '../engine-ownership.guard';
import {
  assessRecovery,
  type RecoveryLimits,
  type RecoveryPositionFacts,
} from './smart-recovery-core';
import { SmartRecoveryStateEntity, type RecoveryState } from './smart-recovery-state.entity';

export interface RecoveryManagedPosition extends RecoveryPositionFacts {
  userId: string;
  accountType: 'DEMO' | 'LIVE';
}

@Injectable()
export class SmartRecoveryManagerService {
  private readonly logger = new Logger(SmartRecoveryManagerService.name);
  private readonly stats = {
    managed: 0,
    harvested: 0,
    closedThesisInvalid: 0,
    closedProtective: 0,
    closedTimeout: 0,
    closedCapacity: 0,
    continued: 0,
    containedErrors: 0,
  };

  constructor(
    private readonly execution: ExecutionService,
    private readonly registry: EngineRegistryService,
    private readonly arbitration: ExitArbitrationService,
    private readonly ownership: EngineOwnershipGuard,
    @InjectRepository(SmartRecoveryStateEntity)
    private readonly states: Repository<SmartRecoveryStateEntity>,
  ) {}

  /** Register a fresh window-elapsed handoff (idempotent per trade). */
  async registerHandoff(
    position: RecoveryManagedPosition,
    windowElapsedAt: Date,
  ): Promise<SmartRecoveryStateEntity> {
    const existing = await this.states.findOne({ where: { tradeId: position.tradeId } });
    if (existing) return existing;
    const now = new Date();
    return this.states.save(
      this.states.create({
        tradeId: position.tradeId,
        userId: position.userId,
        engine: position.engine,
        instrument: position.instrument,
        state: 'RECOVERY_MONITORING' as RecoveryState,
        windowElapsedAt,
        decisions: 0,
        lastRationale: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  /**
   * One management pass over a registered position. `limits` come from the
   * owning engine's recovery config; the engine's fresh entry-policy
   * verdict supplies the thesis assessment (§5 continuous reassessment).
   */
  async manage(
    position: RecoveryManagedPosition,
    limits: RecoveryLimits,
    nowMs: number,
  ): Promise<'HARVEST_RECOVERED' | 'CLOSED' | 'CONTINUE_MONITORING' | 'NOOP'> {
    const engineMode =
      position.engine === 'RAPID_SCALPING'
        ? this.registry.operatingMode('RAPID_SCALPING')
        : this.registry.operatingMode('EXTENDED_SCALPING');
    if (engineMode === 'DISABLED') return 'NOOP';

    // Ownership: recovery acts only for the OWNING engine's positions.
    const openTrade = await this.execution.findTradeById(position.tradeId);
    if (openTrade && openTrade.engineCode && openTrade.engineCode !== position.engine) {
      this.logger.warn(
        `recovery refused cross-engine trade ${position.tradeId} (${openTrade.engineCode} != ${position.engine})`,
      );
      return 'NOOP';
    }

    const state = await this.registerHandoff(position, new Date(position.windowElapsedAtMs));
    if (!state.state.startsWith('RECOVERY_MONITORING')) {
      return 'NOOP'; // terminal state already applied
    }
    this.stats.managed += 1;

    const decision = assessRecovery(position, limits, nowMs);
    state.decisions += 1;
    state.lastRationale = decision.rationale;
    state.updatedAt = new Date();

    if (decision.action === 'CONTINUE_MONITORING') {
      this.stats.continued += 1;
      await this.states.save(state);
      return 'CONTINUE_MONITORING';
    }

    if (decision.action === 'HARVEST_RECOVERED') {
      this.stats.harvested += 1;
      const arbitration = await this.arbitration.arbitrateAndRecord(
        {
          tradeId: position.tradeId,
          userId: position.userId,
          accountType: position.accountType,
          engineCode: position.engine,
        },
        [
          {
            source: 'ENGINE_HARVEST',
            raisedAtMs: nowMs,
            rationale: `recovery harvest: ${decision.rationale}`,
          },
        ],
      );
      if (arbitration.newlyRecorded && engineMode === 'DEMO_ACTIVE') {
        await this.execution.closeTrade(
          position.tradeId,
          position.userId,
          TradeCloseReason.AI_CLOSE_SIGNAL,
          {
            source: 'AI_EXIT_ORCHESTRATOR' as const,
            reasonCode: 'RECOVERY_HARVEST_NET_TARGET',
            decisionSignalId: arbitration.decisionId,
            decisionAt: new Date(nowMs).toISOString(),
          },
        );
      }
      state.state = 'HARVESTED';
      await this.states.save(state);
      return 'HARVEST_RECOVERED';
    }

    // Protective closes (thesis invalid / protective limit / timeout / capacity).
    const terminalState: RecoveryState =
      decision.action === 'CLOSE_THESIS_INVALID'
        ? 'CLOSED_THESIS_INVALID'
        : decision.action === 'CLOSE_PROTECTIVE_LIMIT'
          ? 'CLOSED_PROTECTIVE_LIMIT'
          : decision.action === 'CLOSE_RECOVERY_TIMEOUT'
            ? 'CLOSED_RECOVERY_TIMEOUT'
            : 'CLOSED_RECOVERY_CAPACITY';
    if (decision.action === 'CLOSE_THESIS_INVALID') this.stats.closedThesisInvalid += 1;
    else if (decision.action === 'CLOSE_PROTECTIVE_LIMIT') this.stats.closedProtective += 1;
    else if (decision.action === 'CLOSE_RECOVERY_TIMEOUT') this.stats.closedTimeout += 1;
    else this.stats.closedCapacity += 1;

    const arbitration = await this.arbitration.arbitrateAndRecord(
      {
        tradeId: position.tradeId,
        userId: position.userId,
        accountType: position.accountType,
        engineCode: position.engine,
      },
      [
        {
          source: 'RECOVERY_MANAGER_PROTECTIVE',
          raisedAtMs: nowMs,
          rationale: decision.rationale,
        },
      ],
    );
    if (arbitration.newlyRecorded && engineMode === 'DEMO_ACTIVE') {
      try {
        await this.execution.closeTrade(
          position.tradeId,
          position.userId,
          TradeCloseReason.PROFIT_PROTECTION,
          {
            source: 'BROKER_THESIS_PROTECTION' as const,
            reasonCode: decision.action,
            decisionSignalId: arbitration.decisionId,
            decisionAt: new Date(nowMs).toISOString(),
          },
        );
      } catch (error) {
        this.stats.containedErrors += 1;
        this.logger.warn(`recovery close contained: ${String(error)}`);
      }
    }
    state.state = terminalState;
    await this.states.save(state);
    return 'CLOSED';
  }

  status() {
    return { engine: 'SMART_RECOVERY_MANAGER', stats: { ...this.stats } };
  }
}
