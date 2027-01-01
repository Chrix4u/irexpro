import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TradingService } from './trading.service';
import { TradingController } from './trading.controller';
import { TradingReportsController } from './trading-reports.controller';
import { AccountPerformanceReportingPeriodController } from './account-performance-reporting-period.controller';
import { AccountPerformanceReportingPeriodService } from './account-performance-reporting-period.service';
import { ProfitProtectionExitQualityService } from './profit-protection-exit-quality.service';
import { BrokerModule } from '../broker/broker.module';
import { RiskModule } from '../risk/risk.module';
import { ExecutionModule } from '../execution/execution.module';
import { DailyRiskPeriodModule } from '../execution/daily-risk-period.module';
import { AuditModule } from '../audit/audit.module';
import { UsersModule } from '../users/users.module';
import { AuthModule } from '../auth/auth.module';
import { AiRuntimePreference } from './entities/ai-runtime-preference.entity';
import { RiskProfile } from '../risk/entities/risk-profile.entity';
import { DailyRiskPeriod } from '../execution/entities/daily-risk-period.entity';
import { DailyLossProtectionController } from './daily-loss-protection.controller';
import { DailyLossProtectionService } from './daily-loss-protection.service';

import { AiEngineClientModule } from '../ai-engine-client/ai-engine-client.module';
import { ApgModule } from './apg/apg.module';
import { EngineRuntimeConfigEntity } from './engines/entities/engine-runtime-config.entity';
import { ExitArbitrationDecisionEntity } from './engines/entities/exit-arbitration-decision.entity';
import { EngineCloseIntentEntity } from './engines/entities/engine-close-intent.entity';
import { EngineSlotReservationEntity } from './engines/entities/engine-slot-reservation.entity';
import { EngineRuntimeController } from './engines/engine-runtime.controller';
import { EngineRegistryService } from './engines/engine-registry.service';
import { EngineConcurrencyService } from './engines/engine-concurrency.service';
import { ExitArbitrationService } from './engines/exit-arbitration.service';
import { EngineOwnershipGuard } from './engines/engine-ownership.guard';

/**
 * TradingModule — Trading session lifecycle management.
 *
 * Uses forwardRef on ExecutionModule to prevent a possible cycle:
 *   TradingModule → ExecutionModule → RiskModule (which is also imported here)
 *
 * Sprint 29 amendment: imports UsersModule to access OnboardingService for
 * the centralized canStartTrading gate (profile + risk acknowledgement +
 * broker + kill switch + active-user status). This gate is enforced INSIDE
 * TradingService so it cannot be bypassed by any caller.
 *
 * Access to trading is free. Subscription state is not an application-access
 * or trading-session prerequisite; monetization is handled separately from
 * realised performance rather than by this module.
 *
 * EventsModule is global and does not need to be imported here.
 *
 * See: docs/architecture/04-system-architecture.md §6
 */
@Module({
  imports: [
    ApgModule,
    TypeOrmModule.forFeature([
      AiRuntimePreference,
      RiskProfile,
      DailyRiskPeriod,
      EngineRuntimeConfigEntity,
      ExitArbitrationDecisionEntity,
      EngineCloseIntentEntity,
      EngineSlotReservationEntity,
    ]),
    AuthModule,
    BrokerModule,
    RiskModule,
    UsersModule,
    forwardRef(() => ExecutionModule),
    DailyRiskPeriodModule,
    AuditModule,
    AiEngineClientModule,
  ],
  controllers: [
    TradingController,
    TradingReportsController,
    AccountPerformanceReportingPeriodController,
    DailyLossProtectionController,
    EngineRuntimeController,
  ],
  providers: [
    TradingService,
    ProfitProtectionExitQualityService,
    AccountPerformanceReportingPeriodService,
    DailyLossProtectionService,
    EngineRegistryService,
    EngineConcurrencyService,
    ExitArbitrationService,
    EngineOwnershipGuard,
  ],
  exports: [
    TradingService,
    EngineRegistryService,
    EngineConcurrencyService,
    ExitArbitrationService,
    EngineOwnershipGuard,
  ],
})
export class TradingModule {}
