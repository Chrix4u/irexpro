/**
 * EnginesModule — the multi-engine runtime (RSE, ESE, Smart Recovery
 * Manager) on top of the engine foundation services.
 *
 * Depends on AiModule (signal intake — entries ALWAYS go through the
 * mandatory AI Signal → Strategy Orchestrator → Risk Engine → Execution
 * pipeline, Rule 1/2) and ExecutionModule (risk-reducing closes + trade
 * reads). Fail-closed by construction: both new engines default DISABLED.
 */
import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '../../ai/ai.module';
import { ExecutionModule } from '../../execution/execution.module';
import { BrokerModule } from '../../broker/broker.module';
import { MarketDataModule } from '../../market-data/market-data.module';
import { ApgModule } from '../apg/apg.module';
import { RseDecisionEvidenceEntity } from './rse/rse-evidence.entity';
import { RseEngineService } from './rse/rse-engine.service';
import { EseDecisionEvidenceEntity } from './ese/ese-evidence.entity';
import { EseEngineService } from './ese/ese-engine.service';
import { SmartRecoveryStateEntity } from './recovery/smart-recovery-state.entity';
import { SmartRecoveryManagerService } from './recovery/smart-recovery-manager.service';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import { EngineCloseIntentEntity } from './entities/engine-close-intent.entity';
import { EngineSlotReservationEntity } from './entities/engine-slot-reservation.entity';
import { EngineRuntimeController } from './engine-runtime.controller';
import { EngineRuntimeDriverService, ENGINE_RECEIPT_CLOCK } from './engine-runtime-driver.service';
import { EngineRegistryService } from './engine-registry.service';
import { EngineConcurrencyService } from './engine-concurrency.service';
import { ExitArbitrationService } from './exit-arbitration.service';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import { EnginePerformanceReportService } from './engine-performance-report.service';
import { EngineValuationService } from './engine-valuation.service';
import { EngineShadowCounterfactualEntity } from './shadow/engine-shadow-counterfactual.entity';
import { EngineShadowCounterfactualService } from './shadow/engine-shadow-counterfactual.service';

@Module({
  imports: [
    AiModule,
    forwardRef(() => ExecutionModule),
    BrokerModule,
    MarketDataModule,
    ApgModule,
    TypeOrmModule.forFeature([
      RseDecisionEvidenceEntity,
      EseDecisionEvidenceEntity,
      SmartRecoveryStateEntity,
      EngineRuntimeConfigEntity,
      ExitArbitrationDecisionEntity,
      EngineCloseIntentEntity,
      EngineSlotReservationEntity,
      EngineShadowCounterfactualEntity,
    ]),
  ],
  controllers: [EngineRuntimeController],
  providers: [
    EngineRegistryService,
    EngineConcurrencyService,
    ExitArbitrationService,
    EngineOwnershipGuard,
    EngineValuationService,
    EngineShadowCounterfactualService,
    RseEngineService,
    EseEngineService,
    SmartRecoveryManagerService,
    EnginePerformanceReportService,
    EngineRuntimeDriverService,
    // Real receipt clock for quote freshness (Date.now()); injectable so tests
    // can advance time while I/O is pending (final-review regression 1).
    { provide: ENGINE_RECEIPT_CLOCK, useValue: () => Date.now() },
  ],
  exports: [
    EngineRegistryService,
    EngineConcurrencyService,
    ExitArbitrationService,
    EngineOwnershipGuard,
    RseEngineService,
    EseEngineService,
    SmartRecoveryManagerService,
    EngineRuntimeDriverService,
    EngineValuationService,
    EngineShadowCounterfactualService,
  ],
})
export class EnginesModule {}
