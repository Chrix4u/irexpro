/**
 * IREX-APG-001 — APG module wiring (Phases 14–16).
 *
 * Registered by TradingModule (one-line addition). Provides:
 *  - ApgDecisionEvidenceService (append-only evidence persistence),
 *  - ApgModelRegistryService (versioned models, SHADOW-first),
 *  - ApgGuardianService (the decision engine; execution delegate is OPTIONAL —
 *    absent ⇒ every execution attempt fails closed; DEMO_ACTIVE activation
 *    supplies it via the activation runbook, never by default),
 *  - ApgIntegrationService (the single hook the deployed 5s loop calls),
 *  - ApgStatusController (read-only dashboard projection).
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApgDecisionEvidenceEntity, ApgModelRegistryEntity } from './decision-evidence.entity';
import { ApgDecisionEvidenceService, ApgModelRegistryService } from './decision-evidence.service';
import { ApgGuardianService } from './apg-guardian.service';
import { ApgIntegrationService } from './apg-integration.service';
import { ApgStatusController } from './apg-status.controller';

@Module({
  imports: [TypeOrmModule.forFeature([ApgDecisionEvidenceEntity, ApgModelRegistryEntity])],
  providers: [
    ApgDecisionEvidenceService,
    ApgModelRegistryService,
    {
      // No execution delegate by default: SHADOW cannot execute anything even
      // if the env flag were flipped (fail-closed construction).
      provide: ApgGuardianService,
      useFactory: (evidence: ApgDecisionEvidenceService) => new ApgGuardianService(null, evidence, null),
      inject: [ApgDecisionEvidenceService],
    },
    ApgIntegrationService,
  ],
  controllers: [ApgStatusController],
  exports: [ApgDecisionEvidenceService, ApgModelRegistryService, ApgIntegrationService],
})
export class ApgModule {}
