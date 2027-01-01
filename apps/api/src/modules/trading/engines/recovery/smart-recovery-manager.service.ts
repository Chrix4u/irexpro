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
import { ExecutionService } from '../../../execution/execution.service';
import { TradeCloseReason } from '../../../execution/entities/trade.entity';
import { EngineRegistryService } from '../engine-registry.service';
import { ExitArbitrationService } from '../exit-arbitration.service';
import { arbitrationDecisionId } from '../exit-arbitration-core';
import { EngineOwnershipGuard } from '../engine-ownership.guard';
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
   *
   * Terminal recovery states are applied ONLY after a broker-confirmed
   * close (P0-5): the exit-arbitration coordinator owns the closeTrade
   * dispatch and reports CONFIRMED; until then the state stays
   * RECOVERY_MONITORING and the next pass safely retries.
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

    // P0-3 DEMO/LIVE isolation: the engines have no LIVE authority (I5) —
    // recovery never acts on a LIVE account's position.
    if (position.accountType !== 'DEMO') {
      this.stats.containedErrors += 1;
      this.logger.warn(
        `recovery refused LIVE position ${position.tradeId} (I5: no LIVE authority)`,
      );
      return 'NOOP';
    }

    // Ownership: recovery acts only for the OWNING engine's positions —
    // including a strict refusal of legacy NULL-ownership rows (the
    // coordinator would reject the dispatch anyway; refuse early).
    const openTrade = await this.execution.findTradeById(position.tradeId);
    if (!openTrade || openTrade.engineCode !== position.engine) {
      this.logger.warn(
        `recovery refused trade ${position.tradeId} (missing or not owned by ${position.engine})`,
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
      const arbitration = await this.arbitration.arbitrateAndClose(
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
        {
          dispatchEnabled: engineMode === 'DEMO_ACTIVE',
          closeReason: TradeCloseReason.AI_CLOSE_SIGNAL,
          trigger: {
            source: 'AI_EXIT_ORCHESTRATOR' as const,
            reasonCode: 'RECOVERY_HARVEST_NET_TARGET',
            decisionSignalId: arbitrationDecisionId(position.tradeId, nowMs),
            decisionAt: new Date(nowMs).toISOString(),
          },
          nowMs,
        },
      );
      // P0-5: HARVESTED only after a broker-confirmed close; otherwise keep
      // monitoring — the coordinator safely retries (idempotent attempts).
      if (arbitration.closeIntent.state === 'CONFIRMED') {
        state.state = 'HARVESTED';
        await this.states.save(state);
        return 'HARVEST_RECOVERED';
      }
      await this.states.save(state);
      return 'CONTINUE_MONITORING';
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

    const arbitration = await this.arbitration.arbitrateAndClose(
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
      {
        dispatchEnabled: engineMode === 'DEMO_ACTIVE',
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
        trigger: {
          source: 'BROKER_THESIS_PROTECTION' as const,
          reasonCode: decision.action,
          decisionSignalId: arbitrationDecisionId(position.tradeId, nowMs),
          decisionAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      },
    );
    // P0-5: the terminal recovery state is applied ONLY after a
    // broker-confirmed close — never on aspiration. Until CONFIRMED the
    // state stays RECOVERY_MONITORING and the next pass retries safely.
    if (arbitration.closeIntent.state !== 'CONFIRMED') {
      await this.states.save(state);
      return 'CONTINUE_MONITORING';
    }
    state.state = terminalState;
    await this.states.save(state);
    return 'CLOSED';
  }

  status() {
    return { engine: 'SMART_RECOVERY_MANAGER', stats: { ...this.stats } };
  }
}
