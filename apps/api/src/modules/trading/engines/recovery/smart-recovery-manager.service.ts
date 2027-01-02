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
  /** Logical broker-account identity of the position (account-scoped capacity counting). */
  logicalAccountKey?: string | null;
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
        accountType: position.accountType,
        logicalAccountKey: position.logicalAccountKey ?? null,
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
   * B2 capacity bound, ACCOUNT-SCOPED (architect re-review P0 "recovery
   * facts"): positions of THIS user's account + engine currently in
   * RECOVERY_MONITORING. The previous implementation counted every user
   * and engine globally, so one account's recoveries could trip another
   * account's capacity bound.
   */
  async accountRecoveryCount(position: RecoveryManagedPosition): Promise<number> {
    // Query builder: an IS NOT DISTINCT FROM predicate scopes NULL logical
    // account keys (legacy rows) exactly like non-null ones.
    const rows: Array<{ n: string }> = await this.states
      .createQueryBuilder('s')
      .select('COUNT(*)', 'n')
      .where(
        `s.user_id = :userId AND s.account_type = :accountType AND s.engine = :engine
           AND s.logical_account_key IS NOT DISTINCT FROM :logicalAccountKey
           AND s.state = 'RECOVERY_MONITORING'`,
        {
          userId: position.userId,
          accountType: position.accountType,
          engine: position.engine,
          logicalAccountKey: position.logicalAccountKey ?? null,
        },
      )
      .getRawMany();
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Apply a PENDING terminal state once the trade is broker-confirmed CLOSED
   * (the close may have been confirmed by reconciliation / the trade.closed
   * event rather than by this manager's own dispatch). Returns true when the
   * terminal state was applied.
   */
  async applyPendingTerminalIfTradeClosed(state: SmartRecoveryStateEntity): Promise<boolean> {
    if (!state.pendingTerminalState || state.state !== 'RECOVERY_MONITORING') return false;
    const trade = await this.execution.findTradeById(state.tradeId);
    if (!trade || trade.status !== 'CLOSED') return false;
    // The manager-decided close was confirmed by the broker through another
    // path (reconciliation) — converge its intent too (restart safety).
    await this.arbitration.observeTerminalAndConverge(state.tradeId).catch(() => undefined);
    state.state = state.pendingTerminalState;
    state.pendingTerminalState = null;
    state.updatedAt = new Date();
    await this.states.save(state);
    return true;
  }

  /**
   * Reconcile states whose trade reached a terminal state through a path
   * OUTSIDE the recovery manager (broker stop, manual close, Standard
   * pipeline, rejected/cancelled). A pending manager-decided close that the
   * broker confirmed is applied as that decision instead (never mislabelled
   * as external). Previously such rows lingered in RECOVERY_MONITORING
   * forever and consumed recovery capacity.
   */
  async reconcileTerminalStates(): Promise<number> {
    const open = await this.states.find({
      where: { state: 'RECOVERY_MONITORING' as never },
      take: 500,
    });
    let reconciled = 0;
    for (const state of open) {
      if (await this.applyPendingTerminalIfTradeClosed(state)) {
        reconciled += 1;
        continue;
      }
      const trade = await this.execution.findTradeById(state.tradeId);
      const terminal =
        !trade || !['PENDING', 'OPEN', 'RECONCILIATION_PENDING'].includes(trade.status);
      if (!terminal) continue;
      state.state = 'CLOSED_EXTERNAL';
      state.pendingTerminalState = null;
      state.lastRationale = !trade
        ? 'trade row absent — recovery state reconciled'
        : `trade reached ${trade.status} outside the recovery manager`;
      state.updatedAt = new Date();
      await this.states.save(state);
      reconciled += 1;
    }
    return reconciled;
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
      // The decided terminal state is persisted BEFORE dispatch so a close
      // confirmed by reconciliation / trade.closed applies the right state.
      state.pendingTerminalState = 'HARVESTED';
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
        state.pendingTerminalState = null;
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

    // Decided terminal state persisted BEFORE dispatch (see above).
    state.pendingTerminalState = terminalState;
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
    state.pendingTerminalState = null;
    await this.states.save(state);
    return 'CLOSED';
  }

  status() {
    return { engine: 'SMART_RECOVERY_MANAGER', stats: { ...this.stats } };
  }
}
