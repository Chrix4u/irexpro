import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiService } from './ai.service';
import { AiSignalService } from './ai-signal.service';
import { AiDecisionExplorerService } from './ai-decision-explorer.service';
import { AiBidirectionalDecisionService } from './ai-bidirectional-decision.service';
import { AiCopilotService } from './ai-copilot.service';
import { AiController } from './ai.controller';
import { AiDecisionExplorerController } from './ai-decision-explorer.controller';
import { AiBidirectionalDecisionController } from './ai-bidirectional-decision.controller';
import { AiCounterMirrorReportController } from './ai-counter-mirror-report.controller';
import { AiCounterMirrorReportService } from './ai-counter-mirror-report.service';
import { AiCopilotController } from './ai-copilot.controller';
import { ExternalSignalPerformanceController } from './external-signal-performance.controller';
import { ExternalSignalPerformanceService } from './external-signal-performance.service';
import { AdaptiveEdgeMatrixService } from './adaptive-edge-matrix.service';
import { AdaptivePredictionCalibrationService } from './adaptive-prediction-calibration.service';
import { TradingViewWebhookController } from './tradingview-webhook.controller';
import { TradingViewWebhookService } from './tradingview-webhook.service';
import { TradingViewWebhookGuard } from '../../common/guards/tradingview-webhook.guard';
import { StrategyModule } from '../strategy/strategy.module';
import { AuditModule } from '../audit/audit.module';
import { ExecutionModule } from '../execution/execution.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { RiskModule } from '../risk/risk.module';
import { BrokerModule } from '../broker/broker.module';
import { VpsForexSignalCollectorService } from './vps-forex-signal-collector.service';
import { VpsForexSignalCollectorController } from './vps-forex-signal-collector.controller';
import { BrokerParityV7Service } from './broker-parity-v7.service';
import { V8DedicatedPaperReadinessService } from './v8-dedicated-paper-readiness.service';
import { MacroEventRiskService } from './macro-event-risk.service';
import { PostEntryProtectionShadowService } from './post-entry-protection-shadow.service';
import { PostEntryMinute1TelemetryService } from './post-entry-minute1-telemetry.service';
import { PostEntryDemoDrawdownGuardService } from './post-entry-demo-drawdown-guard.service';
import { ProfitProtectionCounterfactualService } from './profit-protection-counterfactual.service';
import { ProfitExitAlternativesService } from './profit-exit-alternatives.service';
import { PostClosePathForensicsService } from './post-close-path-forensics.service';
import { TradeEntryPathForensicsService } from './trade-entry-path-forensics.service';
import { M1DelayedEntryParityService } from './m1-delayed-entry-parity.service';
import { M1ProbationMissedOpportunityShadowService } from './m1-probation-missed-opportunity-shadow.service';
import { M1ProbationCausalCostStressService } from './m1-probation-causal-cost-stress.service';
import { M1ReversalTimingFusionShadowService } from './m1-reversal-timing-fusion-shadow.service';
import { EnsemblePostEntryProtectionShadowService } from './ensemble-post-entry-protection-shadow.service';
import { M1TacticalMarketDataService } from './m1-tactical-market-data.service';
import { M1TacticalEvidenceService } from './m1-tactical-evidence.service';
import { DemoPortfolioBrakeConsentService } from './demo-portfolio-brake-consent.service';
import { DemoPortfolioBrakeConsentController } from './demo-portfolio-brake-consent.controller';
import { DemoStrategyBrakeOwnerController } from './demo-strategy-brake-owner.controller';
import { DemoStrategyBrakeOwnerService } from './demo-strategy-brake-owner.service';
import { HighConvictionBrokerExpertService } from './high-conviction-broker-expert.service';
import {
  M1TacticalSchedulerService,
  M1_TACTICAL_ROLLOUT_POLICY_TOKEN,
  M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW,
} from './m1-tactical-scheduler.service';
import { InternalApiKeyGuard } from '../../common/guards/internal-api-key.guard';
import { ExternalSignalApiKeyGuard } from '../../common/guards/external-signal-api-key.guard';

/**
 * AiModule — AI Signal Engine intake, routing, and browser-safe intelligence.
 *
 * Mutation pipeline:
 *   AiSignalService → StrategyOrchestratorService → RiskService → ExecutionService
 *   (never: AiSignalService or Copilot → ExecutionService/Broker directly)
 *
 * Decision Explorer, bidirectional comparison, and Contextual Copilot are read-only. The Copilot
 * composes exported Market Intelligence, Risk Intelligence, persisted decision evidence,
 * and deterministic Strategy Lab research without exposing hidden model reasoning
 * or creating a second execution/risk authority.
 */
@Module({
  imports: [
    ConfigModule,
    StrategyModule,
    AuditModule,
    ExecutionModule,
    MarketDataModule,
    RiskModule,
    BrokerModule,
  ],
  controllers: [
    AiController,
    AiDecisionExplorerController,
    AiBidirectionalDecisionController,
    AiCounterMirrorReportController,
    AiCopilotController,
    ExternalSignalPerformanceController,
    TradingViewWebhookController,
    VpsForexSignalCollectorController,
    DemoPortfolioBrakeConsentController,
    DemoStrategyBrakeOwnerController,
  ],
  providers: [
    AiService,
    AiSignalService,
    AiDecisionExplorerService,
    AiBidirectionalDecisionService,
    AiCounterMirrorReportService,
    AiCopilotService,
    InternalApiKeyGuard,
    ExternalSignalApiKeyGuard,
    ExternalSignalPerformanceService,
    AdaptiveEdgeMatrixService,
    AdaptivePredictionCalibrationService,
    TradingViewWebhookService,
    TradingViewWebhookGuard,
    VpsForexSignalCollectorService,
    BrokerParityV7Service,
    V8DedicatedPaperReadinessService,
    MacroEventRiskService,
    PostEntryProtectionShadowService,
    PostEntryMinute1TelemetryService,
    PostEntryDemoDrawdownGuardService,
    ProfitProtectionCounterfactualService,
    ProfitExitAlternativesService,
    PostClosePathForensicsService,
    TradeEntryPathForensicsService,
    M1DelayedEntryParityService,
    M1ProbationMissedOpportunityShadowService,
    M1ProbationCausalCostStressService,
    M1ReversalTimingFusionShadowService,
    EnsemblePostEntryProtectionShadowService,
    M1TacticalMarketDataService,
    M1TacticalEvidenceService,
    DemoPortfolioBrakeConsentService,
    DemoStrategyBrakeOwnerService,
    HighConvictionBrokerExpertService,
    {
      provide: M1_TACTICAL_ROLLOUT_POLICY_TOKEN,
      useValue: M1_TACTICAL_ROLLOUT_POLICY_V8_FOCUSED_FOUR_FEE_SHADOW,
    },
    M1TacticalSchedulerService,
  ],
  exports: [
    EnsemblePostEntryProtectionShadowService,
    M1DelayedEntryParityService,
    M1ProbationCausalCostStressService,
    M1ProbationMissedOpportunityShadowService,
    M1ReversalTimingFusionShadowService,
    PostClosePathForensicsService,
    PostEntryMinute1TelemetryService,
    PostEntryProtectionShadowService,
    ProfitExitAlternativesService,
    ProfitProtectionCounterfactualService,
    TradeEntryPathForensicsService,

    AiService,
    AiSignalService,
    M1TacticalSchedulerService,
    VpsForexSignalCollectorService,
    BrokerParityV7Service,
    PostEntryDemoDrawdownGuardService,
  ],
})
export class AiModule {}
