/**
 * IREX-APG-001 — APG module wiring (Phases 14–16).
 *
 * Registered by TradingModule (one-line addition). Provides:
 *  - ApgDecisionEvidenceService (append-only evidence persistence),
 *  - ApgModelRegistryService (versioned models, SHADOW-first),
 *  - ApgGuardianService (the decision engine; execution delegate is OPTIONAL —
 *    absent ⇒ every execution attempt fails closed; DEMO_ACTIVE activation
 *    supplies it via the activation runbook, never by default),
 *  - ApgTrailProtectionService (IREX-APG-004 §5: the C15 exit-policy
 *    candidate as a protective-stop modifier; DEMO defaults to SHADOW,
 *    LIVE structurally observation-only, no delegate by default),
 *  - ApgIntegrationService (the single hook the deployed 5s loop calls),
 *  - ApgStatusController (read-only dashboard projection).
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApgDecisionEvidenceEntity, ApgModelRegistryEntity } from './decision-evidence.entity';
import { ApgDecisionEvidenceService, ApgModelRegistryService } from './decision-evidence.service';
import { ApgGuardianService } from './apg-guardian.service';
import { ApgTrailProtectionService } from './trail-protection';
import { ApgIntegrationService } from './apg-integration.service';
import { ApgStatusController } from './apg-status.controller';
import { ApgMicroShadowEvidenceEntity } from './micro/apg-micro-evidence.entity';
import { MicroApgShadowObserverService } from './micro/micro-apg-shadow-observer.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ApgDecisionEvidenceEntity,
      ApgModelRegistryEntity,
      ApgMicroShadowEvidenceEntity,
    ]),
  ],
  providers: [
    ApgDecisionEvidenceService,
    ApgModelRegistryService,
    {
      // No execution delegate by default: SHADOW cannot execute anything even
      // if the env flag were flipped (fail-closed construction).
      provide: ApgGuardianService,
      useFactory: (evidence: ApgDecisionEvidenceService) =>
        new ApgGuardianService(null, evidence, null),
      inject: [ApgDecisionEvidenceService],
    },
    {
      // IREX-APG-004: same fail-closed construction for the trail protection
      // (no broker delegate ⇒ proposals are evidence-only forever until the
      // activation runbook supplies one).
      provide: ApgTrailProtectionService,
      useFactory: (evidence: ApgDecisionEvidenceService) =>
        new ApgTrailProtectionService(evidence, null),
      inject: [ApgDecisionEvidenceService],
    },
    ApgIntegrationService,
    MicroApgShadowObserverService,
  ],
  controllers: [ApgStatusController],
  exports: [
    ApgDecisionEvidenceService,
    ApgModelRegistryService,
    ApgIntegrationService,
    ApgTrailProtectionService,
    MicroApgShadowObserverService,
  ],
})
export class ApgModule {}
