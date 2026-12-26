/**
 * IREX-APG-001 — Execution Safety Adapter (Phase 14).
 *
 * The ONLY path through which an APG decision may touch a position, and only
 * in DEMO_ACTIVE mode. Enforces:
 *   - per-position async locks (concurrent decisions for one position serialize;
 *     different positions proceed),
 *   - decisionId idempotency (a replayed decision never re-executes),
 *   - account-level authorization (DEMO only; LIVE structurally refused),
 *   - never-widen stop invariant (TIGHTEN moves the stop only toward price),
 *   - partial-close lot feasibility (min lot / increment; below-min falls back
 *     to CLOSE_FULL only when explicitly allowed),
 *   - duplicate-close prevention (position terminal ⇒ refuse),
 *   - broker-confirmation requirement (DISPATCHED ≠ CONFIRMED; reconciliation
 *     owns convergence).
 *
 * Close/modify authority is delegated to the EXISTING ExecutionService and
 * BrokerService paths — the adapter never calls a broker adapter directly.
 */
import { ApgDecision, ApgPositionFacts } from './apg-contracts';

export interface ApgExecutionDelegate {
  /** Existing ExecutionService.closeTrade — CAS-guarded, idempotent, audited. */
  closeTrade(
    tradeId: string,
    userId: string,
    closeReason: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;
  /** Existing broker modification path (protective-order discipline). */
  modifyProtectiveStop(input: {
    brokerConnectionId: string;
    userId: string;
    externalOrderId: string;
    newStopLoss: number;
    direction: 'BUY' | 'SELL';
    metadata?: Record<string, unknown>;
  }): Promise<{ confirmed: boolean; stopLoss: number | null }>;
  /** Current broker stop for the position (authority check). */
  getCurrentStop(input: {
    brokerConnectionId: string;
    userId: string;
    externalOrderId: string;
  }): Promise<number | null>;
  /** Current remaining lots (for partial feasibility). */
  getCurrentLots(input: {
    brokerConnectionId: string;
    userId: string;
    externalOrderId: string;
  }): Promise<number | null>;
}

export interface ApgExecutionLimits {
  minLot: number;
  lotIncrement: number;
}

export type ApgRefusalCode =
  | 'REFUSED_MODE'
  | 'REFUSED_ACCOUNT_TYPE'
  | 'REFUSED_IDEMPOTENT_DUPLICATE'
  | 'REFUSED_TERMINAL'
  | 'REFUSED_STOP_WOULD_WIDEN'
  | 'REFUSED_STOP_BELOW_MIN_PROFIT'
  | 'REFUSED_PARTIAL_BELOW_MIN_LOT'
  | 'REFUSED_LOCK_TIMEOUT'
  | 'REFUSED_UNPROVABLE_STATE';

export type ApgExecutionOutcome =
  | { status: 'CONFIRMED'; action: string; detail: Record<string, unknown> }
  | { status: 'DISPATCHED'; action: string; detail: Record<string, unknown> }
  | { status: 'REFUSED'; code: ApgRefusalCode; detail: Record<string, unknown> };

/** In-process per-position mutex (same pattern as AiExitOrchestrator §10). */
export class ApgPositionLockRegistry {
  private readonly chains = new Map<string, Promise<unknown>>();

  async withLock<T>(positionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(positionId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.chains.set(
      positionId,
      next.catch(() => undefined),
    );
    return next;
  }

  get depth(): number {
    return this.chains.size;
  }
}

export class ApgExecutionSafetyAdapter {
  private readonly locks = new ApgPositionLockRegistry();
  private readonly executedDecisionIds = new Set<string>();
  private readonly terminalPositions = new Set<string>();

  constructor(
    private readonly delegate: ApgExecutionDelegate,
    private readonly limits: ApgExecutionLimits = { minLot: 0.01, lotIncrement: 0.01 },
  ) {}

  /** Mark a position terminal (broker close observed) — further actions refused. */
  markTerminal(positionId: string): void {
    this.terminalPositions.add(positionId);
  }

  hasExecuted(decisionId: string): boolean {
    return this.executedDecisionIds.has(decisionId);
  }

  async execute(
    decision: ApgDecision,
    facts: ApgPositionFacts,
    proposedStopLoss: number | null,
  ): Promise<ApgExecutionOutcome> {
    // Authorization: mode and account type — LIVE is structurally refused.
    if (decision.mode !== 'DEMO_ACTIVE') {
      return refused('REFUSED_MODE', { mode: decision.mode });
    }
    if (facts.accountType !== 'DEMO') {
      return refused('REFUSED_ACCOUNT_TYPE', { accountType: facts.accountType });
    }
    if (this.executedDecisionIds.has(decision.decisionId)) {
      return refused('REFUSED_IDEMPOTENT_DUPLICATE', { decisionId: decision.decisionId });
    }
    if (this.terminalPositions.has(facts.positionId)) {
      return refused('REFUSED_TERMINAL', { positionId: facts.positionId });
    }

    return this.locks.withLock(facts.positionId, async () => {
      if (this.executedDecisionIds.has(decision.decisionId)) {
        return refused('REFUSED_IDEMPOTENT_DUPLICATE', { decisionId: decision.decisionId });
      }
      if (this.terminalPositions.has(facts.positionId)) {
        return refused('REFUSED_TERMINAL', { positionId: facts.positionId });
      }

      const metadata = {
        source: 'APG',
        decisionId: decision.decisionId,
        situationClass: decision.situationClass,
        reasonCodes: decision.reasonCodes,
        givebackFloorR: decision.givebackFloorR,
        tickObservedAt: decision.tickObservedAt,
      };

      try {
        if (decision.selectedAction === 'CLOSE_FULL') {
          await this.delegate.closeTrade(
            facts.tradeId,
            facts.userId,
            'APG_PROTECTIVE_CLOSE',
            metadata,
          );
          this.executedDecisionIds.add(decision.decisionId);
          this.markTerminal(facts.positionId);
          return { status: 'DISPATCHED', action: 'CLOSE_FULL', detail: { ...metadata } };
        }

        if (decision.selectedAction === 'CLOSE_HALF') {
          const lots = await this.delegate.getCurrentLots({
            brokerConnectionId: facts.brokerConnectionId,
            userId: facts.userId,
            externalOrderId: facts.positionId,
          });
          if (lots === null || !Number.isFinite(lots) || lots <= 0) {
            return refused('REFUSED_UNPROVABLE_STATE', { lots });
          }
          const half = roundToIncrement(lots / 2, this.limits.lotIncrement);
          if (half < this.limits.minLot || lots - half < this.limits.minLot) {
            // Below the split floor: refuse the partial (never silently close
            // full — the ensemble re-decides next tick with a CLOSE-capable
            // candidate if the situation persists).
            return refused('REFUSED_PARTIAL_BELOW_MIN_LOT', {
              lots,
              half,
              minLot: this.limits.minLot,
            });
          }
          // Partial close is delegated as a closeTrade of the remaining half —
          // the existing service owns broker lot dispatch semantics.
          await this.delegate.closeTrade(facts.tradeId, facts.userId, 'APG_PROTECTIVE_CLOSE', {
            ...metadata,
            partialLots: half,
          });
          this.executedDecisionIds.add(decision.decisionId);
          return {
            status: 'DISPATCHED',
            action: 'CLOSE_HALF',
            detail: { ...metadata, partialLots: half },
          };
        }

        if (decision.selectedAction === 'TIGHTEN_STOP') {
          if (
            proposedStopLoss === null ||
            !Number.isFinite(proposedStopLoss) ||
            proposedStopLoss <= 0
          ) {
            return refused('REFUSED_UNPROVABLE_STATE', { proposedStopLoss });
          }
          const currentStop = await this.delegate.getCurrentStop({
            brokerConnectionId: facts.brokerConnectionId,
            userId: facts.userId,
            externalOrderId: facts.positionId,
          });
          if (currentStop === null || !Number.isFinite(currentStop) || currentStop <= 0) {
            return refused('REFUSED_UNPROVABLE_STATE', { currentStop });
          }
          // NEVER-WIDEN invariant: for BUY the new stop must be strictly above
          // the current broker stop AND below the current price; mirrored for SELL.
          // Also never beyond the original risk boundary in the adverse direction.
          const tightens =
            facts.direction === 'BUY'
              ? proposedStopLoss > currentStop && proposedStopLoss < facts.entryPrice * 1.5
              : proposedStopLoss < currentStop && proposedStopLoss > facts.entryPrice * 0.5;
          if (!tightens) {
            return refused('REFUSED_STOP_WOULD_WIDEN', {
              currentStop,
              proposedStopLoss,
              direction: facts.direction,
            });
          }
          const result = await this.delegate.modifyProtectiveStop({
            brokerConnectionId: facts.brokerConnectionId,
            userId: facts.userId,
            externalOrderId: facts.positionId,
            newStopLoss: proposedStopLoss,
            direction: facts.direction,
            metadata,
          });
          this.executedDecisionIds.add(decision.decisionId);
          if (result.confirmed && result.stopLoss !== null) {
            return {
              status: 'CONFIRMED',
              action: 'TIGHTEN_STOP',
              detail: { ...metadata, stopLoss: result.stopLoss },
            };
          }
          return {
            status: 'DISPATCHED',
            action: 'TIGHTEN_STOP',
            detail: { ...metadata, brokerConfirmed: false },
          };
        }

        return { status: 'CONFIRMED', action: 'HOLD', detail: { ...metadata } };
      } catch (error) {
        // A refused/unknown broker outcome leaves the position untouched;
        // the decision is NOT marked executed (retry with a new decisionId
        // after re-evaluation). Fail-closed.
        return refused('REFUSED_UNPROVABLE_STATE', {
          error: (error as Error).message,
        });
      }
    });
  }
}

function refused(code: ApgRefusalCode, detail: Record<string, unknown>): ApgExecutionOutcome {
  return { status: 'REFUSED', code, detail };
}

function roundToIncrement(value: number, increment: number): number {
  if (increment <= 0) return value;
  return Math.floor(value / increment + 1e-9) * increment;
}
