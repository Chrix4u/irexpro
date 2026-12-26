/**
 * IREX-ATI-001 — Adaptive Trading Intelligence module wiring.
 *
 * FAIL-CLOSED CONSTRUCTION (the APG-004 apg.module.ts discipline): the
 * orchestrator is constructed WITHOUT an execution delegate — flipping
 * environment variables alone can therefore never dispatch anything. Every
 * DEMO_ACTIVE tick without the reviewed wiring records the refusal reason
 * NO_EXECUTION_DELEGATE_WIRED instead of dispatching. LIVE execution is
 * structurally unreachable (no executing LIVE mode value exists anywhere in
 * this subsystem).
 *
 * The module is imported additively by TradingModule; APG is untouched.
 * Activation/rollback: docs/research/apg/15 (deployment & rollback runbook).
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AtiDecisionEvidenceEntity } from './ati-decision-evidence.entity';
import { AtiRuntimePreferencesEntity } from './ati-runtime-preferences.entity';
import { AtiDecisionEvidenceService } from './ati-decision-evidence.service';
import { AtiOrchestratorService } from './ati-orchestrator.service';
import { AtiStatusController } from './ati-status.controller';

@Module({
  imports: [TypeOrmModule.forFeature([AtiDecisionEvidenceEntity, AtiRuntimePreferencesEntity])],
  providers: [
    AtiDecisionEvidenceService,
    {
      // No execution delegate by default: SHADOW cannot execute anything even
      // if the env flag were flipped (fail-closed construction).
      provide: AtiOrchestratorService,
      useFactory: (evidence: AtiDecisionEvidenceService, dataSource: DataSource) =>
        new AtiOrchestratorService(dataSource, null, evidence),
      inject: [AtiDecisionEvidenceService, DataSource],
    },
  ],
  controllers: [AtiStatusController],
  exports: [AtiDecisionEvidenceService, AtiOrchestratorService],
})
export class AtiModule {}
