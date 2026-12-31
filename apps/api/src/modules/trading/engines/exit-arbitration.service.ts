/**
 * Exit-arbitration service — DB wrapper around the pure arbitration core.
 *
 * Guarantees:
 *   - exactly ONE winning exit action per (trade, source, second): the
 *     decision is persisted with a UNIQUE decision_id; a repeat insert is
 *     an idempotent no-op returning the original decision
 *   - competing candidates are recorded as suppressed, never dispatched
 *   - the winner's dispatch is left to the owning engine (which MUST go
 *     through its normal close pipeline — order.service idempotency still
 *     applies); arbitration only PREVENTS duplicate/conflicting exits.
 */
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import {
  arbitrateExits,
  type ExitArbitrationResult,
  type ExitCandidate,
} from './exit-arbitration-core';

export interface PersistedArbitration extends ExitArbitrationResult {
  /** true when this call created the decision row; false when it already existed (idempotent re-raise). */
  newlyRecorded: boolean;
}

@Injectable()
export class ExitArbitrationService {
  private readonly logger = new Logger(ExitArbitrationService.name);

  constructor(
    @InjectRepository(ExitArbitrationDecisionEntity)
    private readonly decisions: Repository<ExitArbitrationDecisionEntity>,
  ) {}

  /**
   * Arbitrate + durably record. Safe to call repeatedly (tick loops,
   * restarts): same-second re-raises return the existing decision.
   */
  async arbitrateAndRecord(
    context: {
      tradeId: string;
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      engineCode: string;
    },
    candidates: ExitCandidate[],
  ): Promise<PersistedArbitration> {
    const result = arbitrateExits(context.tradeId, candidates);
    const basis = result.winner.netProfitBasis ?? result.suppressed[0]?.netProfitBasis ?? {};
    try {
      const saved = await this.decisions.save(
        this.decisions.create({
          decisionId: result.decisionId,
          tradeId: context.tradeId,
          userId: context.userId,
          accountType: context.accountType,
          engineCode: context.engineCode,
          winnerSource: result.winner.source,
          suppressedSources: result.suppressed.map((c) => c.source),
          netProfitBasis: {
            winnerRationale: result.winner.rationale,
            ...basis,
          },
          decidedAt: new Date(result.winner.raisedAtMs),
        }),
      );
      return { ...result, newlyRecorded: true, decisionId: saved.decisionId };
    } catch (error) {
      // Unique violation (same-second re-raise) → idempotent no-op.
      if (this.isUniqueViolation(error)) {
        return { ...result, newlyRecorded: false };
      }
      // Unknown persistence failure must NOT silently swallow arbitration:
      // re-raise so the caller fails closed instead of double-dispatching.
      throw new ConflictException(
        `exit arbitration for trade ${context.tradeId} could not be recorded: ${String(error)}`,
      );
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string; detail?: string };
    return e?.code === '23505' || e?.code === '23P01' || String(error).includes('duplicate key');
  }

  /** Diagnostic: count of decisions per engine for an owner scope (status endpoint). */
  async decisionCounts(
    userId: string,
    accountType: 'DEMO' | 'LIVE',
  ): Promise<Record<string, number>> {
    const rows = await this.decisions
      .createQueryBuilder('d')
      .select('d.engineCode', 'engineCode')
      .addSelect('COUNT(*)', 'count')
      .where('d.userId = :userId AND d.accountType = :accountType', { userId, accountType })
      .groupBy('d.engineCode')
      .getRawMany();
    const out: Record<string, number> = {};
    for (const row of rows) out[row.engineCode] = Number(row.count);
    return out;
  }
}
