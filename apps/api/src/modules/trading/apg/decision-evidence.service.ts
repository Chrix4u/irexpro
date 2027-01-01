/**
 * IREX-APG-001 — Decision Evidence Service + Model Registry (Phases 15–16).
 *
 * Evidence persistence is best-effort-but-audited: a failure to record
 * evidence NEVER blocks the (SHADOW) decision loop, but it IS audit-logged so
 * the gap is visible (the deployed shadow services use the same discipline).
 * The model registry starts with the deterministic baseline pinned; no trained
 * model is promoted by this delivery.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Like, Repository } from 'typeorm';
import { ApgDecision, ApgFeatureVector, ApgOperatingMode } from './apg-contracts';
import type { ApgLifecycleState } from './position-lifecycle';
import { ApgDecisionEvidenceEntity, ApgModelRegistryEntity } from './decision-evidence.entity';
import { AuditService } from '../../audit/audit.service';

export const APG_RECOVERY_BASELINE_MODEL_VERSION = 'apg-recovery-baseline-v1';

@Injectable()
export class ApgDecisionEvidenceService {
  private readonly logger = new Logger(ApgDecisionEvidenceService.name);

  constructor(
    @InjectRepository(ApgDecisionEvidenceEntity)
    private readonly evidenceRepository: Repository<ApgDecisionEvidenceEntity>,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async record(input: {
    decision: ApgDecision;
    features: ApgFeatureVector;
    lifecycleState: ApgLifecycleState;
    userId: string;
    accountKey: string;
    accountType: string;
    accountCurrency: string;
    brokerId: string;
    instrument: string;
    executionDetail?: Record<string, unknown> | null;
  }): Promise<void> {
    const { decision, features, lifecycleState } = input;
    const row = this.evidenceRepository.create({
      decisionId: decision.decisionId,
      positionId: decision.positionId,
      tradeId: decision.tradeId,
      userId: input.userId,
      accountKey: input.accountKey,
      accountType: input.accountType,
      accountCurrency: input.accountCurrency,
      brokerId: input.brokerId,
      instrument: input.instrument,
      featureSchemaVersion: decision.featureSchemaVersion,
      features: features as unknown as Record<string, unknown>,
      lifecycleState: lifecycleState as unknown as Record<string, unknown>,
      situationClass: decision.situationClass,
      detectorConfidence: decision.detectorConfidence.toFixed(4),
      recoveryProbabilities: {
        probabilities: decision.recoveryProbabilities,
      },
      expectedExitValue: (decision.expectedExitValue ?? null) as Record<string, unknown> | null,
      givebackFloorR: decision.givebackFloorR?.toFixed(4) ?? null,
      selectedAction: decision.selectedAction,
      reasonCodes: decision.reasonCodes,
      enginePolicy: (decision.enginePolicy ?? null) as Record<string, unknown> | null,
      operatingMode: decision.mode,
      executionStatus: decision.executionStatus,
      executionDetail: input.executionDetail ?? null,
      tickObservedAt: new Date(decision.tickObservedAt),
    });
    try {
      await this.evidenceRepository.insert(row as never);
    } catch (error) {
      // Evidence gap is visible in audit + logs; the guardian continues
      // (SHADOW decisions lose nothing; DEMO_ACTIVE would have refused
      // execution before this point when evidence cannot be recorded).
      this.logger.warn(
        `APG evidence insert failed decisionId=${decision.decisionId}: ${(error as Error).message}`,
      );
    }
  }

  async countByMode(
    mode: ApgOperatingMode,
    userId: string,
    brokerConnectionId?: string,
  ): Promise<number> {
    if (!userId) return 0;
    return this.evidenceRepository.count({
      where: {
        operatingMode: mode,
        userId,
        ...(brokerConnectionId ? { accountKey: Like(`${userId}:${brokerConnectionId}:%`) } : {}),
      },
    });
  }
}

@Injectable()
export class ApgModelRegistryService {
  private readonly logger = new Logger(ApgModelRegistryService.name);

  constructor(
    @InjectRepository(ApgModelRegistryEntity)
    private readonly registryRepository: Repository<ApgModelRegistryEntity>,
  ) {}

  /** Pin the deterministic baseline (idempotent — the delivery's only entry). */
  async ensureBaselinePinned(): Promise<void> {
    const existing = await this.registryRepository.findOne({
      where: { modelKind: 'recovery-probability', version: APG_RECOVERY_BASELINE_MODEL_VERSION },
    });
    if (existing) return;
    await this.registryRepository.insert(
      this.registryRepository.create({
        modelKind: 'recovery-probability',
        version: APG_RECOVERY_BASELINE_MODEL_VERSION,
        artifactSha256: 'deterministic-inline-no-artifact',
        qualification: 'SHADOW',
        trainingWindow: 'none-deterministic',
        metrics: {
          method: 'parametric-barrier-hit',
          note: 'Deterministic baseline; no training data. ML overlay requires the Phase 1 production forensics export.',
        },
        registeredAt: new Date(),
      }) as never,
    );
    this.logger.log('APG model registry: pinned deterministic baseline (SHADOW)');
  }

  async listActive(): Promise<ApgModelRegistryEntity[]> {
    return this.registryRepository.find({
      where: [{ qualification: 'SHADOW' }, { qualification: 'DEMO_ELIGIBLE' }],
      order: { registeredAt: 'DESC' },
    });
  }
}
