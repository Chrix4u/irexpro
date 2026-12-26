/**
 * IREX-ATI-001 — ATI decision evidence persistence.
 *
 * Best-effort-but-audited (the APG discipline): a failure to record never
 * blocks decisions, but it IS logged. The table is append-only (PG trigger,
 * see the migration).
 */
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AtiDecisionEvidenceEntity } from './ati-decision-evidence.entity';

@Injectable()
export class AtiDecisionEvidenceService {
  private readonly logger = new Logger(AtiDecisionEvidenceService.name);

  constructor(
    @InjectRepository(AtiDecisionEvidenceEntity)
    private readonly repository: Repository<AtiDecisionEvidenceEntity>,
  ) {}

  async record(row: Partial<AtiDecisionEvidenceEntity>): Promise<void> {
    try {
      await this.repository.insert(row as never);
    } catch (error) {
      this.logger.warn(
        `ATI evidence insert failed decisionId=${row.decisionId}: ${(error as Error).message}`,
      );
    }
  }

  async countByMode(mode: string): Promise<number> {
    try {
      return await this.repository.count({ where: { operatingMode: mode } });
    } catch {
      return 0;
    }
  }

  async recent(limit = 20): Promise<AtiDecisionEvidenceEntity[]> {
    try {
      return await this.repository.find({
        order: { tickObservedAt: 'DESC' as const },
        take: Math.min(limit, 100),
      });
    } catch {
      return [];
    }
  }
}
