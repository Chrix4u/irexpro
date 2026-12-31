"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  startExecutionModeForBroker,
  type ClosedTradeReportSummaryView,
  type UserCapitalAllocationView,
  type TradeExecutionView,
} from "@irexpro/types/execution";
import type { LivePositionRowView } from "@irexpro/types/live-account";
import type {
  MarketCandleView,
  MarketIntelligenceView,
} from "@irexpro/types/market-intelligence";
import {
  Alert,
  Badge,
  Button,
  Card,
  DashboardShell,
  Input,
  LoadingSpinner,
} from "@/components/ui";
import { useAuth } from "@/context/auth-context";
import { useNotification } from "@/hooks/useNotification";
import { MotionStatusOrb } from "@/components/ui/motion-status-orb";
import { MarketClosedState } from "./MarketClosedState";
import type { PortfolioLossPauseStatus } from "@/components/trading/PortfolioLossPauseNotice";
import type { StrategyLossBrakeOwnerStatus } from "@/components/trading/StrategyLossBrakeNotice";
import { OwnerDemoLossClusterNotice } from "@/components/trading/OwnerDemoLossClusterNotice";
import { AiTraderLoading } from "./ai-trader-loading";
import { api } from "@/lib/api";
import { LotSizingEvidence, PositionLotSize } from "@/components/trading/LotSizingEvidence";
import { AccountLiveRiskPolicy } from "@/components/trading/AccountLiveRiskPolicy";
import { ApgStatusPanel } from "@/components/trading/ApgStatusPanel";
import { AdaptiveTradingIntelligencePanel } from "@/components/trading/AdaptiveTradingIntelligencePanel";
import { DailyLossProtectionNotice } from "@/components/trading/DailyLossProtectionNotice";
import { LiveSessionTelemetry } from "@/components/trading/LiveSessionTelemetry";
import { readBrokerPreference, rememberBrokerPreference, resolveWorkspaceBrokerId } from "@/lib/trader-broker-preference";
import { formatAgeSeconds } from "@/lib/duration";
import { mapApiError } from "@/lib/error-mapping";
import { loadLiveAccountPositions } from "@/lib/live-account";
import { resolveAiOpenPositionRows } from "@/lib/ai-open-positions";
import { describeOpenPositionFeed, positionSetIdentity, type PositionFeedStatus } from "@/lib/open-position-feed";
import { sumDecimalStrings } from "@/lib/exact-decimal-sum";
import { estimatePepperstoneDemoRoundTripCommission } from "@/lib/open-commission-presentation";
import { closedTradePathPresentation } from "@/lib/trade-path-diagnostics";
import { hasPendingClosedTradeSettlement, missingClosedTradeSettlementFields, isSettlementDecimal } from "@/lib/closed-trade-settlement";
import { detectOwnerDemoLossCluster } from "@/lib/owner-demo-loss-cluster";
import {
  loadLiveMarketQuote,
  loadMarketIntelligence,
} from "@/lib/market-intelligence";
import { describeMacroEventBlock } from "@/lib/paper-trade-blocker";
import { resolveDemoChartInstruments, nextAiFocusedChartInstrument, isResearchOnlyAiFocus } from "@/lib/trading-chart-focus";
import {
  LIVE_SCAN_STAGES,
  deriveLiveScanFrame,
  mergeLiveQuoteIntoCandles,
  reconcileLiveCandles,
  selectChartWindow,
  shiftChartWindow,
  zoomChartWindow,
  type LiveScanFrame,
} from "@/lib/ai-live-visuals";
import {
  deriveActiveModelUiState,
  deriveFastMarkFeedUiState,
  deriveTradeReadinessUiState,
  explainTradeReadinessScore,
  summarizeDemoEntryEvidence,
  hasExternalProviderPerformanceUiShape,
  hasM1TacticalStatusUiShape,
  hasDemoFocusedEntryDiagnosticUiShape,
  hasVpsScannerUiShape,
  type M1TacticalStatusView,
  type DemoFocusedEntryDiagnosticView,
} from "@/lib/vps-scanner-status";
import {
  loadClosedTradeReport,
  loadTraderExecutionSnapshot,
  summarizeRealisedExecutionWindow,
  summarizeRecentExecutionActivity,
  type TraderExecutionSnapshot,
} from "@/lib/trader-execution";
import {
  loadTraderTerminalStatus,
  describeProviderSessionModes,
  describeCurrentTradingSession,
  describeLiveModePermission,
  loadVerifiedTradingSession,
  loadLatestEndedTradingSession,
  type TraderTerminalStatus,
  type TerminalBrokerView,
} from "@/lib/trader-terminal-status";
import {
  dailyLossProtectionMessage,
  dailyRiskCooldownFromViolation,
  endedRiskViolationMatchesBroker,
  executionBlockedReasons,
  prepareBrokerForAutomationStart,
  resetDailyLossProtection,
  resetDailyLossProtectionForBroker,
  shouldOfferRiskResetAfterEndedSession,
} from "@/lib/trader-session";
import { SimpleTraderOverview } from "@/components/trading/SimpleTraderOverview";
import { TradingHelp, type TradingHelpTopic } from "@/components/trading/TradingHelp";
import { formatVerifiedZero, isExactZero, verifiedEmptyPnlCurrency } from "@/lib/verified-empty-pnl";
import "./ai-trader.css";
import "./simple-trader.css";

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "Not available";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not available";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatMarkFreshness(value: string | null | undefined): string {
  if (!value) return "mark time unavailable";
  const observedAt = new Date(value).getTime();
  if (!Number.isFinite(observedAt)) return "mark time unavailable";
  const ageSeconds = Math.max(0, Math.floor((Date.now() - observedAt) / 1000));
  if (ageSeconds < 60) return `${ageSeconds}s ago`;
  const ageMinutes = Math.floor(ageSeconds / 60);
  if (ageMinutes < 60) return `${ageMinutes}m ago`;
  return formatTimestamp(value);
}

function formatFixedDecimal(
  value: string | null | undefined,
  fractionDigits = 2,
): string {
  if (!value) return "—";

  const normalized = value.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return normalized;

  const negative = match[1] === "-";
  const integerPart = match[2];
  const fractionalPart = match[3] ?? "";
  const scale = 10n ** BigInt(fractionDigits);
  const paddedFraction = fractionalPart.padEnd(fractionDigits + 1, "0");
  const keptFraction = paddedFraction.slice(0, fractionDigits) || "0";

  let scaled =
    BigInt(integerPart) * scale +
    (fractionDigits > 0 ? BigInt(keptFraction) : 0n);

  const roundDigit = paddedFraction[fractionDigits] ?? "0";
  if (roundDigit >= "5") {
    scaled += 1n;
  }

  const whole = scaled / scale;
  const fraction =
    fractionDigits > 0
      ? (scaled % scale).toString().padStart(fractionDigits, "0")
      : "";
  const groupedWhole = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = negative && scaled !== 0n ? "-" : "";

  return fractionDigits > 0
    ? `${sign}${groupedWhole}.${fraction}`
    : `${sign}${groupedWhole}`;
}

function money(
  value: string | null | undefined,
  currency: string | null | undefined,
): string {
  const formatted = formatFixedDecimal(value, 2);
  if (formatted === "—") return formatted;
  return currency ? `${formatted} ${currency}` : formatted;
}

function pnlBadge(value: string | null): "success" | "error" | "info" {
  if (!value) return "info";
  if (value.startsWith("-")) return "error";
  if (value === "0" || /^0(?:\.0+)?$/.test(value)) return "info";
  return "success";
}

function connectionLabel(broker: TerminalBrokerView | null): string {
  if (!broker) return "No broker connected";
  return broker.displayName || broker.brokerName;
}

function compactBrokerLabel(value: string | null | undefined): string {
  if (!value) return "Broker";
  return value
    .replace(/\s*\(Simulated\s*[—-]\s*PAPER_ONLY\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type BrokerParityPresentation = {
  state: "READY" | "CONNECTING" | "BLOCKED" | "NOT_CONFIGURED";
  label: string;
  detail: string;
  badgeVariant: "success" | "warning" | "info";
};

function brokerParityPresentation(
  broker: TerminalBrokerView | null,
): BrokerParityPresentation {
  if (!broker) {
    return {
      state: "NOT_CONFIGURED",
      label: "NOT CONFIGURED",
      detail:
        "Connect an MT4/MT5 DEMO account through MetaApi to compare v7 against broker-native prices without sending broker orders.",
      badgeVariant: "info",
    };
  }

  const authorization = String(broker.authorizationStatus ?? "");
  if (
    broker.status === "CONNECTED" &&
    ["CONNECTED", "AUTHORIZED", "READY", "ACTIVE"].includes(authorization)
  ) {
    return {
      state: "READY",
      label: "BROKER FEED CONNECTED",
      detail:
        "Broker-native MetaTrader market data is available for read-only Broker-Parity PAPER. Order execution remains separately gated.",
      badgeVariant: "success",
    };
  }

  if (
    broker.status === "CONNECTING" ||
    ["CONNECTING", "VERIFYING"].includes(authorization)
  ) {
    return {
      state: "CONNECTING",
      label: "CONNECTING",
      detail:
        "MetaApi is establishing or verifying the broker connection. Parity comparison will remain read-only when available.",
      badgeVariant: "info",
    };
  }

  const providerError = String(broker.lastErrorMessage ?? "").toLowerCase();
  if (
    providerError.includes("top up") ||
    providerError.includes("topped up") ||
    providerError.includes("balance must be")
  ) {
    return {
      state: "BLOCKED",
      label: "METAAPI FUNDING REQUIRED",
      detail:
        "MetaApi cannot deploy the connected MetaTrader account until its MetaApi balance is topped up. The multi-model research engine remains independent; legacy v7 evidence stays preserved.",
      badgeVariant: "warning",
    };
  }

  return {
    state: "BLOCKED",
    label: "BROKER FEED BLOCKED",
    detail:
      "The MetaTrader connection is not currently healthy enough for broker-parity validation. This does not alter the multi-model shadow engine or the preserved legacy v7 evidence.",
    badgeVariant: "warning",
  };
}

interface VpsForexScannerStatusView {
  providerCode: string;
  activeEngineCode: string;
  activeEngineDisplayName: string;
  engineArchitecture: "MULTI_MODEL_ENSEMBLE";
  legacyBaselineProviderCode: string;
  legacyBaselineFrozen: boolean;
  multiModelPaperExecutionEnabled: boolean;
  executionAuthority: "SHADOW_ONLY" | "PAPER_ONLY";
  enabled: boolean;
  configured: boolean;
  activePaperSession: boolean;
  cadenceMinutes: number;
  timeframe: string;
  skippedUtcHours: number[];
  confidenceFloor: number;
  ensembleThresholds: {
    candidateConfidenceFloor: number;
    metaProbabilityFloor: number;
    grossExpectedRFloor: number;
    paperNetExpectedRFloor: number;
    promotionNetExpectedRFloor: number;
    sleeveCoreMinClosedTrades: number;
  };
  lastEvaluatedConfidence: number | null;
  lastEvaluatedInstrument: string | null;
  lastEvaluatedDirection: "BUY" | "SELL" | null;
  lastEvaluatedAt: string | null;
  lastEvaluationQualified: boolean;
  lastEvaluationReason: "QUALIFYING_SETUP" | "NO_QUALIFYING_SETUP";
  paperOnly: boolean;
  automaticDemoPromotion: boolean;
  automaticLivePromotion: boolean;
  marketSchedule: {
    paused: boolean;
    reason: "WEEKEND" | "ROLLOVER_LOW_LIQUIDITY" | null;
    nextEligibleScanAt: string;
  };
  highConvictionChallenger: {
    state:
      | "UNAVAILABLE"
      | "NOT_CONFIGURED"
      | "ERROR"
      | "ARTIFACT_READY_BROKER_MTF_REQUIRED"
      | "BROKER_MTF_OVERLAY_READY";
    artifact: string | null;
    loaded: boolean;
    featureCount: number | null;
    qualificationCutoff: string | null;
    sealedFutureHoldoutTouched: boolean | null;
    frozenConsensus: {
      opp_floor: number;
      margin_floor: number;
      votes_required: number;
    } | null;
    historicalValidation: {
      n: number | null;
      profit_factor: number | null;
      sharpe: number | null;
      balanced_accuracy: number | null;
      max_drawdown: number | null;
      positive_fold_fraction: number | null;
      positive_instrument_fraction: number | null;
      median_gap_minutes: number | null;
    } | null;
    executionAuthority: "NONE";
    paperPromotionEligible: boolean;
    brokerNativeRequired: boolean;
    brokerSourceConfigured: boolean;
    prospectiveScoringState:
      | "BROKER_SOURCE_NOT_CONFIGURED"
      | "READY_WAITING_FRESH_MARKET"
      | "READY_WAITING_FRESH_SCORE"
      | "READY"
      | "STALE";
    lastOverlay: {
      state: "CONFIRM" | "CONFLICT" | "ABSTAIN" | "STALE" | "UNAVAILABLE";
      reason: string | null;
      decisionTime: string | null;
      freshnessSeconds: number | null;
      allBrokerNative: boolean;
      direction: "BUY" | "SELL" | null;
      admitted: boolean | null;
      ensembleConfidence: number | null;
      meanOpportunityProbability: number | null;
      longVotes: number | null;
      shortVotes: number | null;
      regime: string | null;
      modifiesExecution: false;
    } | null;
    error: string | null;
  };
  ensembleCampaign: {
    decisions: number;
    admitted: number;
    rejected: number;
    resolved: number;
    evaluableResolved: number;
    wins: number;
    losses: number;
    expired: number;
    ambiguous: number;
    netR: number;
    profitFactor: number | null;
    sharpe: number | null;
    maxDrawdown: number | null;
    positiveWindowFraction: number | null;
    firstEvaluatedAt: string | null;
    lastEvaluatedAt: string | null;
    blockerCounts: Record<string, number>;
    highConvictionOverlayCounts: {
      CONFIRM: number;
      CONFLICT: number;
      ABSTAIN: number;
      STALE: number;
      UNAVAILABLE: number;
    };
    highConvictionOverlayPerformance: Record<
      "CONFIRM" | "CONFLICT" | "ABSTAIN" | "STALE" | "UNAVAILABLE",
      {
        state: "CONFIRM" | "CONFLICT" | "ABSTAIN" | "STALE" | "UNAVAILABLE";
        observations: number;
        resolved: number;
        evaluableResolved: number;
        wins: number;
        losses: number;
        expired: number;
        ambiguous: number;
        netR: number;
        profitFactor: number | null;
        sharpe: number | null;
        maxDrawdown: number | null;
        positiveWindowFraction: number | null;
      }
    >;
    profitProtection: {
      pathResolved: number;
      lossesWithPath: number;
      positiveMfeThenLosses: number;
      lossesAfterHalfR: number;
      lossesAfterOneR: number;
      averageMaxFavorableR: number | null;
      averageMaxCloseGivebackR: number | null;
      counterfactuals: Array<{
        code: string;
        observations: number;
        activated: number;
        exitedEarly: number;
        baselineNetR: number;
        policyNetR: number;
        deltaNetR: number;
        improved: number;
        worsened: number;
        unchanged: number;
      }>;
    };
    sleeves: Array<{
      instrument: string;
      direction: "BUY" | "SELL";
      decisions: number;
      admitted: number;
      resolved: number;
      state: "COLLECTING" | "CORE" | "PROBATION" | "BLOCKED";
      evidence: {
        closedTrades: number;
        profitFactor: number | null;
        sharpe: number | null;
        maxDrawdown: number | null;
        positiveWindowFraction: number | null;
      };
    }>;
  };
  pairSideReliability: Array<{
    instrument: string;
    direction: "BUY" | "SELL";
    state: "NOT_APPLICABLE" | "COLLECTING" | "HEALTHY" | "RESEARCH_ONLY";
    episodes: number;
    profitFactor: number | null;
    sharpe: number | null;
    maxDrawdown: number | null;
    positiveWindowFraction: number | null;
    fullSizeEligible: boolean;
    researchFallbackRequested: boolean;
    reason: string;
  }>;
  postEntryShadow: {
    artifact: string;
    enabled: boolean;
    cohort: "ENSEMBLE_SHADOW_DECISIONS";
    sourceArtifact: string;
    executionAuthority: "NONE";
    modifiesExecution: false;
    cadenceSeconds: number;
    checkpointsMinutes: number[];
    brokerSourceConfigured: boolean;
    lastRunAt: string | null;
    lastScored: number;
    lastCandidates: number;
    observedCheckpoints: number;
    distinctDecisionsObserved: number;
    eligibleProfitDecisions: number;
    protectRecommendations: number;
    observeRecommendations: number;
    evidenceMinimums: {
      distinctDecisions: number;
      eligibleProfitDecisions: number;
    };
    sampleMinimumSatisfied: boolean;
    evidenceState: "COLLECTING_PROSPECTIVE_EVIDENCE" | "SAMPLE_FLOOR_MET_REVIEW_REQUIRED";
    paperPromotionEligible: false;
    promotionBlocker: "MINIMUM_PROSPECTIVE_SAMPLE_NOT_MET" | "OUTCOME_QUALITY_REVIEW_REQUIRED";
    lastError: string | null;
  };
  expertRegistry: {
    policy: "EXPLICIT_PROVENANCE_V1";
    trainedModelCount: number;
    heuristicPolicyCount: number;
    riskGuardCount: number;
    frozenBaselineCount: number;
    entries: Array<{
      code: string;
      label: string;
      kind: "TRAINED_MODEL" | "HEURISTIC_POLICY" | "RISK_GUARD" | "FROZEN_BASELINE";
      lifecycle:
        | "SHADOW"
        | "READY_ARTIFACT"
        | "WAITING_FOR_DATA"
        | "COLLECTING"
        | "ACTIVE_GUARD"
        | "FROZEN"
        | "REJECTED";
      trained: boolean;
      artifact: string | null;
      dataAuthority: string;
      executionAuthority: "NONE";
      modifiesExecution: false;
      prospectiveEvidenceRequired: boolean;
      description: string;
    }>;
  };
  lastEnsembleDecision: {
    evaluatedAt: string | null;
    instrument: string | null;
    direction: "BUY" | "SELL" | null;
    paperAdmitted?: boolean;
    admitted: boolean;
    candidateConfidence: number | null;
    ensembleScore: number | null;
    metaProbability: number | null;
    expectedR: number | null;
    consensusPassed: number | null;
    consensusRequired: number | null;
    regime: string | null;
    reasons: string[];
    governance: {
      version: string;
      costModelVersion: string;
      driftModelVersion: string;
      grossExpectedR: number;
      estimatedExecutionCostR: number;
      netExpectedR: number;
      paperNetExpectedRPassed: boolean;
      netExpectedRPassed: boolean;
      driftState: "NORMAL" | "STRESSED" | "OUT_OF_DISTRIBUTION";
      driftQuality: number;
      paperDriftPassed?: boolean;
      driftPassed: boolean;
      sleeveState: "COLLECTING" | "CORE" | "PROBATION" | "BLOCKED";
      sleeveEvidence: {
        closedTrades: number;
        profitFactor: number | null;
        sharpe: number | null;
        maxDrawdown: number | null;
        positiveWindowFraction: number | null;
      } | null;
      eventRisk: "CLEAR" | "HIGH_IMPACT_BLOCK" | "UNVERIFIED";
      paperExecutionEligible: boolean;
      paperExecutionBlockers: string[];
      paperPromotionEligible: boolean;
      blockers: string[];
    } | null;
    macroEventAssessment: {
      state: "CLEAR" | "HIGH_IMPACT_BLOCK" | "UNVERIFIED";
      provider: "TRADING_ECONOMICS" | "FINANCE_CALENDAR" | "NONE";
      reason: string;
      blockWindowMinutesAfter: number;
      blockingEvents: Array<{
        date: string;
        event: string | null;
      }>;
      attribution: {
        label: string;
        url: string;
      } | null;
    } | null;
    highConvictionOverlay: {
      state: "CONFIRM" | "CONFLICT" | "ABSTAIN" | "STALE" | "UNAVAILABLE";
      reason: string | null;
      decisionTime: string | null;
      freshnessSeconds: number | null;
      allBrokerNative: boolean;
      direction: "BUY" | "SELL" | null;
      admitted: boolean | null;
      ensembleConfidence: number | null;
      meanOpportunityProbability: number | null;
      longVotes: number | null;
      shortVotes: number | null;
      regime: string | null;
      modifiesExecution: false;
    } | null;
  };
  components: Record<string, string>;
  marketCache: {
    cachedInstruments: string[];
    cachedInstrumentCount: number;
    streamingInstruments: string[];
    streamingInstrumentCount: number;
    latestObservedAt: string | null;
    latestQuoteObservedAt: string | null;
  };
  state:
    | "WAITING_FOR_CONFIGURATION"
    | "DISABLED"
    | "WAITING_FOR_PAPER_SESSION"
    | "WAITING_FOR_PROVIDER_QUOTA"
    | "WAITING_FOR_MARKET_DATA"
    | "MARKET_PAUSED"
    | "MULTI_MODEL_SHADOW"
    | "ACTIVE";
}

interface BrokerParityRuntimeStatusView {
  providerCode: string;
  modelVersion: string;
  enabled: boolean;
  configured: boolean;
  brokerNativeOnly: boolean;
  twelveDataFallback: false;
  frozenArtifactRequired: boolean;
  frozenArtifactConfigured: boolean;
  signalExecutionEnabled: boolean;
  activeTargetSession: boolean;
  state:
    | "DISABLED"
    | "WAITING_FOR_CONFIGURATION"
    | "WAITING_FOR_FROZEN_ARTIFACT"
    | "WAITING_FOR_BROKER_DATA"
    | "READ_ONLY_READY"
    | "WAITING_FOR_PAPER_SESSION"
    | "ACTIVE_PAPER";
  marketCache: VpsForexScannerStatusView["marketCache"];
  lastCollectedAt: string | null;
  lastError: string | null;
}

interface V8DedicatedPaperStatusView {
  providerCode: string;
  modelVersion: string;
  enabled: boolean;
  configured: boolean;
  isolatedTarget: boolean;
  targetPaperConnection: boolean;
  requiredFreshBaselineUsd: number;
  v7EvidencePreserved: boolean;
  shadowEvidencePreservedButNotQualification: boolean;
  formalQualificationStartsAtZero: boolean;
  frozenArtifactRequired: boolean;
  frozenArtifactConfigured: boolean;
  activeTargetSession: boolean;
  state:
    | "DISABLED"
    | "WAITING_FOR_CONFIGURATION"
    | "TARGET_NOT_ISOLATED"
    | "COLLECTING_PROSPECTIVE_SHADOW"
    | "WAITING_FOR_FROZEN_ARTIFACT"
    | "READY_FOR_FRESH_PAPER"
    | "ACTIVE_PAPER";
  prospectiveShadow: {
    artifact: string;
    taggedSignals: number;
    admittedSignals: number;
    closedTrades: number;
    screeningReadyForDedicatedPaper: boolean;
  } | null;
  activationPolicy: string;
}

interface ExternalProviderPerformanceView {
  providerCode: string;
  strategyIdentity: {
    displayName: string;
    modelVersion: string;
    marketDataAuthority: string;
    evidenceCohortKey: string;
    evidenceIsolationApplied: boolean;
    evidenceCohortIntegrity: boolean;
    authorityTaggedSignals: number;
    authorityTagCoverage: number;
    observedMarketDataAuthorities: string[];
    strategyFrozen: boolean;
    currentEnvironment: "PAPER";
    currentExecution: "SIMULATED_PAPER_BROKER";
    productionPromotionPolicy: string;
  };
  executionAuthority: "PAPER_ONLY";
  certificationStatus: "PAPER_EVIDENCE_ONLY" | "ELIGIBLE_FOR_DEMO_REVIEW";
  demoReviewEligible: boolean;
  automaticDemoPromotion: boolean;
  automaticLivePromotion: boolean;
  observed: {
    receivedSignals: number;
    buySignals: number;
    sellSignals: number;
    executedTrades: number;
    buyExecutedTrades: number;
    sellExecutedTrades: number;
    rejectedSignals: number;
    closedTrades: number;
    interruptedClosedTrades: number;
    ambiguousClosedTrades: number;
    sameBarProtectionAmbiguityCount: number;
    strategyRealisedPnl: number;
    balancedAccuracy: number | null;
    profitFactor: number | null;
    evidenceWindowSharpeRatio: number | null;
    maxDrawdown: number | null;
    positiveWeeklyWindowFraction: number;
    positiveInstrumentFraction: number;
    minSubmittedConfidence: number | null;
    latestSubmittedConfidence: number | null;
    latestSignalAt: string | null;
    latestSignalInstrument: string | null;
    latestSignalDirection: "BUY" | "SELL" | null;
    medianMinutesBetweenSignals: number | null;
    totalNormalizedReturn: number;
    evaluatedWeeklyWindows: number;
  };
  checks: {
    balancedAccuracy: boolean;
    sharpeRatio: boolean;
    profitFactor: boolean;
    maxDrawdown: boolean;
    positiveWindowFraction: boolean;
    positiveInstrumentFraction: boolean;
    confidence: boolean;
    evidence: boolean;
    frequency: boolean;
    evidenceCohortIntegrity: boolean;
  };
  shadowCalibration: {
    mode: "DIAGNOSTIC_ONLY";
    modifiesExecution: false;
    resetsProviderEvidence: false;
    closedTradesEvaluated: number;
    brierScore: number | null;
    expectedCalibrationError: number | null;
    confidencePnlCorrelation: number | null;
    minimumEvidenceBeforeAdaptiveUse: {
      globalClosedTrades: number;
      pairDirectionClosedTrades: number;
      minimumWins: number;
      minimumLosses: number;
    };
    confidenceBins: Array<{
      lower: number;
      upper: number;
      count: number;
      wins: number;
      losses: number;
      avgConfidence: number | null;
      observedWinRate: number | null;
      calibrationGap: number | null;
      averagePnl: number | null;
      profitFactor: number | null;
    }>;
    pairDirection: Array<{
      instrument: string;
      direction: "BUY" | "SELL";
      closedTrades: number;
      wins: number;
      losses: number;
      winRate: number | null;
      smoothedWinRate: number;
      realisedPnl: number;
      averagePnl: number | null;
      averageWin: number | null;
      averageLoss: number | null;
      profitFactor: number | null;
      averageConfidence: number | null;
      evidenceStatus: "OBSERVE" | "EARLY_ACTIONABLE";
    }>;
  };
  profitProtectionShadow: {
    mode: "DIAGNOSTIC_ONLY";
    modifiesExecution: false;
    observedClosedTrades: number;
    losingTradesObserved: number;
    losersWithPositiveMfe: number;
    loserPositiveMfeFraction: number | null;
    averageMaxFavorablePnl: number | null;
    averageMaxAdversePnl: number | null;
    averageProfitGiveback: number | null;
    losingTradesThatReached: {
      usd3: number;
      usd5: number;
      usd10: number;
    };
    methodology: string;
  };
  driftDiagnostics: {
    mode: "DIAGNOSTIC_ONLY";
    modifiesExecution: false;
    recentWindowSize: number;
    minimumClosedTrades: number;
    status: "INSUFFICIENT_EVIDENCE" | "STABLE" | "WATCH" | "DEGRADED";
    recent: {
      closedTrades: number;
      realisedPnl: number;
      averagePnl: number | null;
      winRate: number | null;
      profitFactor: number | null;
    };
    reference: {
      closedTrades: number;
      realisedPnl: number;
      averagePnl: number | null;
      winRate: number | null;
      profitFactor: number | null;
    };
    recentToReferenceProfitFactorRatio: number | null;
    methodology: string;
  };
  v8ProspectiveShadow: {
    artifact: string;
    mode: "PROSPECTIVE_SHADOW_ONLY";
    modifiesExecution: false;
    admissionThreshold: number;
    trainingEvidence: string;
    qualificationEvidence: false;
    maxDrawdownIsolated: false;
    taggedSignals: number;
    admittedSignals: number;
    rejectedSignals: number;
    admittedFraction: number;
    executedTrades: number;
    closedTrades: number;
    rejectedClosedTrades: number;
    rejectedWins: number;
    rejectedLosses: number;
    rejectedRealisedPnl: number;
    rejectedProfitFactor: number | null;
    wins: number;
    losses: number;
    realisedPnl: number;
    profitFactor: number | null;
    balancedAccuracy: number | null;
    evidenceWindowSharpeRatio: number | null;
    positiveWeeklyWindowFraction: number;
    positiveInstrumentFraction: number;
    medianMinutesBetweenSignals: number | null;
    minUnderlyingConfidence: number | null;
    latestProbability: number | null;
    minProbability: number | null;
    screeningChecks: {
      balancedAccuracy: boolean;
      sharpeRatio: boolean;
      profitFactor: boolean;
      positiveWindowFraction: boolean;
      positiveInstrumentFraction: boolean;
      confidence: boolean;
      evidence: boolean;
      frequency: boolean;
    };
    screeningReadyForDedicatedPaper: boolean;
    nextStage: "DEDICATED_V8_PAPER_REQUIRED" | "COLLECTING_PROSPECTIVE_SHADOW";
    methodology: string;
  };
  planBEnsembleShadow?: {
    artifact: string;
    mode: "PROSPECTIVE_SHADOW_ONLY";
    modifiesExecution: false;
    taggedSignals: number;
    admittedSignals: number;
    rejectedSignals: number;
    admittedFraction: number;
    closedTrades: number;
    wins: number;
    losses: number;
    realisedPnl: number;
    profitFactor: number | null;
    regimeCounts: Record<string, number>;
    pairSideRouteCounts: Record<string, number>;
    averageDirectionQuality: number | null;
    averageTradeQuality: number | null;
    averageExitQuality: number | null;
    averagePairSideQuality: number | null;
    averageSessionQuality: number | null;
    averageConsensusPassed: number | null;
    averageConsensusRequired: number | null;
    averagePortfolioQuality: number | null;
    averagePortfolioRiskScore: number | null;
    averageOpenPositionCount: number | null;
    averageSameInstrumentCount: number | null;
    averageMetaProbability: number | null;
    averageEnsembleScore: number | null;
    methodology: string;
  };
}

function providerMetric(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function providerPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

interface AiAutomationRuntimeStatus {
  enabled: boolean;
  registered: boolean;
  trading_session_id: string;
  active: boolean;
  instruments: string[];
  timeframe: string | null;
  interval_seconds: number | null;
  source: string | null;
  last_run_at: string | null;
  next_run_at: string | null;
  last_decision: string | null;
  last_reason: string | null;
  last_confidence_score: number | null;
  last_confidence_at: string | null;
  confidence_threshold: number | null;
  model_version: string | null;
  model_mode: string | null;
  model_loaded: boolean | null;
  last_market_data_at: string | null;
  last_market_data_close: string | null;
  market_data_age_seconds: number | null;
  market_data_cache_bypassed: boolean;
  last_publish_failed: boolean;
  research_uat?: boolean;
  replay_steps_per_cycle?: number;
  replay_steps_last_cycle?: number;
  replay_steps_total?: number;
  signals_published_total?: number;
  last_strategy_outcome?: string | null;
  last_strategy_reason?: string | null;
  last_trade_id?: string | null;
  executions_succeeded_total?: number;
  downstream_rejected_total?: number;
}

function runtimeReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "Scanning for the next opportunity";
  const labels: Record<string, string> = {
    confidence_below_threshold: "Waiting for a stronger market setup",
    confidence_threshold_passed: "Trade conditions qualified",
    market_data_unchanged: "Waiting for fresh market movement",
    scheduler_integration_disabled: "AI Trading is temporarily unavailable",
    model_not_approved_for_live: "Live trading is not enabled for this account",
    MarketDataError: "Market data is temporarily unavailable",
    research_uat_replay_budget_exhausted: "No qualified setup found in the latest scan",
    uat_workflow_probe_published: "No qualified setup found in the latest scan",
  };
  return labels[reason] ?? "Scanning for the next qualified opportunity";
}

function formatConfidence(value: number | null | undefined): string {
  if (value == null) return "—";
  return `${(value * 100).toFixed(2)}%`;
}

function modelModeLabel(mode: string | null | undefined): string {
  if (!mode) return "Unknown";
  if (mode === "heuristic_placeholder") return "Heuristic scaffold";
  if (mode === "trained_xgboost_mtf") return "Trained MTF XGBoost";
  if (mode === "trained_xgboost" || mode === "real") return "Trained XGBoost";
  return mode.replaceAll("_", " ");
}

function executionReasonLabel(code: string | null | undefined): string | null {
  if (!code) return null;
  const labels: Record<string, string> = {
    MARKET_SAFETY_MARKET_DATA_UNAVAILABLE:
      "Trade skipped because a current market price could not be confirmed.",
    MARKET_SAFETY_STALE_PRICE:
      "Trade skipped because the available market price was not fresh enough.",
    MARKET_SAFETY_ABNORMAL_SPREAD:
      "Trade skipped because transaction costs were temporarily too high.",
    MARKET_SAFETY_PRICE_DEVIATION_EXCESSIVE:
      "Trade skipped because the market moved too far before the order could open.",
    DISPATCH_BOUNDARY_BLOCKED:
      "Trade skipped because conditions changed before the order could be sent.",
    EXECUTION_NOT_SUBMITTED:
      "Order was not sent to the broker. No position was opened.",
    EXECUTION_UNRESOLVED:
      "Order confirmation is still pending.",
    EXECUTION_CANCELLED:
      "The order was cancelled before a position opened.",
    EXECUTION_REJECTED:
      "The order was not opened.",
  };
  return labels[code] ?? "The order did not establish an active position.";
}


function PositionCard({
  position,
  closing,
  onClose,
}: {
  position: LivePositionRowView;
  closing: boolean;
  onClose: (tradeId: string) => void;
}) {
  return (
    <article className="ai-position-card">
      <div className="ai-position-card__head">
        <div>
          <strong>{position.instrument}</strong>
          <span>
            {position.direction} · {position.lotSize} lot ·{" "}
            {position.status.replaceAll("_", " ")}
          </span>
        </div>
        <Badge variant={pnlBadge(position.unrealisedPnl)}>
          {position.unrealisedPnl === null
            ? "P&L awaiting broker"
            : `${position.markIsStale ? "Last known · " : ""}${position.unrealisedPnl.startsWith("-") ? "" : "+"}${money(position.unrealisedPnl, position.accountCurrency)}`}
        </Badge>
      </div>
      <dl className="ai-trade-metrics">
        <div>
          <dt>Entry</dt>
          <dd>{position.fillPrice ?? position.requestedEntryPrice}</dd>
        </div>
        <div>
          <dt>Current</dt>
          <dd>
            {position.currentPrice ?? "Awaiting broker mark"}
            {position.markSource ? (
              <small>
                {position.markSource === "STREAM"
                  ? "Live stream"
                  : position.markSource === "REST_M5"
                    ? "M5 fallback"
                    : "Broker mark"}
                {position.markIsStale ? " · STALE" : ""}
                {position.markObservedAt
                  ? ` · ${formatMarkFreshness(position.markObservedAt)}`
                  : ""}
              </small>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Peak P&amp;L</dt>
          <dd>
            {position.pathDiagnostics
              ? `${position.pathDiagnostics.maxFavorablePnl.startsWith("-") ? "" : "+"}${money(
                  position.pathDiagnostics.maxFavorablePnl,
                  position.accountCurrency,
                )}`
              : "—"}
            {position.pathDiagnostics?.peakObservedAt ? (
              <small>
                Peak · {formatTimestamp(position.pathDiagnostics.peakObservedAt)}
              </small>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Profit give-back</dt>
          <dd>
            {position.pathDiagnostics
              ? money(
                  position.pathDiagnostics.profitGiveback,
                  position.accountCurrency,
                )
              : "—"}
          </dd>
        </div>
        <div>
          <dt>Worst excursion</dt>
          <dd>
            {position.pathDiagnostics
              ? money(
                  position.pathDiagnostics.maxAdversePnl,
                  position.accountCurrency,
                )
              : "—"}
          </dd>
        </div>
        <div>
          <dt>Stop loss</dt>
          <dd>{position.stopLoss}</dd>
        </div>
        <div>
          <dt>Take profit</dt>
          <dd>{position.takeProfit}</dd>
        </div>
        <div>
          <dt>Commission charged so far</dt>
          <dd>
            {money(position.commission, position.accountCurrency)}
            {estimatePepperstoneDemoRoundTripCommission(position) ? (
              <small>
                Est. entry + exit total:{" "}
                {money(
                  estimatePepperstoneDemoRoundTripCommission(position)!.estimatedTotalCommission,
                  position.accountCurrency,
                )}. Closing fee is an estimate; broker settlement is final.
              </small>
            ) : (
              <small>Open-position charge only; the broker may add exit fees when the trade closes.</small>
            )}
          </dd>
        </div>
        <div>
          <dt>Swap</dt>
          <dd>{money(position.swap, position.accountCurrency)}</dd>
        </div>
      </dl>
      {position.brokerConnectionId && <LotSizingEvidence key={`${position.brokerConnectionId}:${position.id}`} tradeId={position.id} brokerConnectionId={position.brokerConnectionId} />}
      <div className="ai-position-card__foot">
        <span>
          {compactBrokerLabel(position.brokerName)} · {position.environment}
        </span>
        <span>{formatTimestamp(position.openedAt ?? position.createdAt)}</span>
      </div>
      <Button
        type="button"
        variant="danger"
        size="sm"
        loading={closing}
        disabled={closing}
        onClick={() => onClose(position.id)}
      >
        {closing ? "Closing…" : "Close position"}
      </Button>
    </article>
  );
}

function PositionTable({
  positions,
  closingTradeId,
  onClose,
}: {
  positions: LivePositionRowView[];
  closingTradeId: string | null;
  onClose: (tradeId: string) => void;
}) {
  return (
    <div className="ai-data-table-wrap">
      <table
        className="ai-data-table"
        aria-label="Open positions live performance"
      >
        <thead>
          <tr>
            <th>Instrument</th>
            <th>Side</th>
            <th>Lots</th>
            <th>Entry</th>
            <th>Current</th>
            <th>Unrealized P&amp;L</th>
            <th>Peak P&amp;L</th>
            <th>Give-back</th>
            <th>SL</th>
            <th>TP</th>
            <th>Commission charged so far</th>
            <th>Swap</th>
            <th>Status</th>
            <th>Opened</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {positions.map((position) => (
            <tr key={position.id}>
              <td>
                <strong>{position.instrument}</strong>
                <small>
                  {compactBrokerLabel(position.brokerName)} ·{" "}
                  {position.environment}
                </small>
              </td>
              <td>
                <Badge
                  variant={position.direction === "BUY" ? "success" : "warning"}
                >
                  {position.direction}
                </Badge>
              </td>
              <td>
                <PositionLotSize lotSize={position.lotSize} tradeId={position.id} brokerConnectionId={position.brokerConnectionId} />
              </td>
              <td>{position.fillPrice ?? position.requestedEntryPrice}</td>
              <td>
                <strong>{position.currentPrice ?? "—"}</strong>
                {position.markSource ? (
                  <small>
                    {position.markSource === "STREAM"
                      ? "Live stream"
                      : position.markSource === "REST_M5"
                        ? "M5 fallback"
                        : "Broker mark"}
                    {position.markIsStale ? " · STALE" : ""}
                    {position.markObservedAt
                      ? ` · ${formatMarkFreshness(position.markObservedAt)}`
                      : ""}
                  </small>
                ) : null}
              </td>
              <td>
                <Badge variant={pnlBadge(position.unrealisedPnl)}>
                  {position.unrealisedPnl === null
                    ? "Awaiting mark"
                    : `${position.markIsStale ? "Last known · " : ""}${position.unrealisedPnl.startsWith("-") ? "" : "+"}${money(position.unrealisedPnl, position.accountCurrency)}`}
                </Badge>
              </td>
              <td>
                {position.pathDiagnostics
                  ? `${position.pathDiagnostics.maxFavorablePnl.startsWith("-") ? "" : "+"}${money(
                      position.pathDiagnostics.maxFavorablePnl,
                      position.accountCurrency,
                    )}`
                  : "—"}
              </td>
              <td>
                {position.pathDiagnostics
                  ? money(
                      position.pathDiagnostics.profitGiveback,
                      position.accountCurrency,
                    )
                  : "—"}
              </td>
              <td>{position.stopLoss}</td>
              <td>{position.takeProfit}</td>
              <td>
                {money(position.commission, position.accountCurrency)}
                {estimatePepperstoneDemoRoundTripCommission(position) ? (
                  <small>
                    Est. final:{" "}
                    {money(
                      estimatePepperstoneDemoRoundTripCommission(position)!.estimatedTotalCommission,
                      position.accountCurrency,
                    )}{" "}
                    (includes estimated exit leg)
                  </small>
                ) : (
                  <small>Closing fee may be added</small>
                )}
              </td>
              <td>{money(position.swap, position.accountCurrency)}</td>
              <td>{position.status.replaceAll("_", " ")}</td>
              <td>
                {formatTimestamp(position.openedAt ?? position.createdAt)}
              </td>
              <td>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  loading={closingTradeId === position.id}
                  disabled={closingTradeId !== null}
                  onClick={() => onClose(position.id)}
                >
                  {closingTradeId === position.id ? "Closing…" : "Close"}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ExecutionRow({ trade }: { trade: TradeExecutionView }) {
  const notSubmitted = trade.executionReasonCode === "EXECUTION_NOT_SUBMITTED";
  const settlementPending = hasPendingClosedTradeSettlement(trade);
  const currencyMissing = typeof trade.accountCurrency !== "string" || !trade.accountCurrency.trim();
  const realized = trade.status === "CLOSED" && !currencyMissing && isSettlementDecimal(trade.realisedPnl) ? trade.realisedPnl : null;
  const executionReason = executionReasonLabel(trade.executionReasonCode);
  const { diagnostics: pathDiagnostics, unavailable: pathUnavailable } = closedTradePathPresentation(trade);
  return (
    <article className="ai-activity-row">
      <div className="ai-activity-row__symbol">
        <strong>{trade.instrument}</strong>
        <span>
          {trade.direction} · {trade.lotSize} lot
        </span>
      </div>
      <div className="ai-activity-row__state">
        <Badge
          variant={
            trade.status === "CLOSED" || trade.status === "OPEN"
              ? "success"
              : notSubmitted || trade.status === "REJECTED" || trade.status === "CANCELLED"
                ? "error"
                : "warning"
          }
        >
          {notSubmitted ? "NOT SUBMITTED" : trade.status.replaceAll("_", " ")}
        </Badge>
        {settlementPending && (
          <Badge variant="warning">Broker settlement pending</Badge>
        )}
        {realized !== null && (
          <Badge variant={pnlBadge(realized)}>
            {realized.startsWith("-") ? "" : "+"}
            {money(realized, trade.accountCurrency)}
          </Badge>
        )}
      </div>
      <div className="ai-order-detail-grid">
        <div>
          <span>Entry</span>
          <strong>{trade.fillPrice ?? trade.requestedEntryPrice}</strong>
        </div>
        <div>
          <span>Exit</span>
          <strong>{isSettlementDecimal(trade.exitPrice) ? trade.exitPrice : "—"}</strong>
        </div>
        <div>
          <span>Gross realized P&amp;L</span>
          <strong>
            {currencyMissing
              ? "Currency unavailable"
              : !isSettlementDecimal(trade.realisedPnl)
                ? settlementPending ? "Awaiting broker" : "—"
                : money(trade.realisedPnl, trade.accountCurrency)}
          </strong>
        </div>
        {pathDiagnostics || pathUnavailable ? (
          <>
            <div>
              <span>Peak P&amp;L</span>
              <strong>{signedMoney(pathDiagnostics?.maxFavorablePnl, trade.accountCurrency)}</strong>
            </div>
            <div>
              <span>Profit give-back</span>
              <strong>{money(pathDiagnostics?.profitGiveback, trade.accountCurrency)}</strong>
            </div>
            <div>
              <span>Worst excursion</span>
              <strong>{signedMoney(pathDiagnostics?.maxAdversePnl, trade.accountCurrency)}</strong>
            </div>
            <div>
              <span>Path observations</span>
              <strong>{pathDiagnostics?.observationCount?.toLocaleString() ?? "—"}</strong>
            </div>
            <div>
              <span>Peak observed</span>
              <strong>
                {pathDiagnostics?.peakObservedAt
                  ? formatTimestamp(pathDiagnostics?.peakObservedAt)
                  : "—"}
              </strong>
            </div>
          </>
        ) : null}
        <div>
          <span>Total commission (entry + exit)</span>
          <strong>{currencyMissing || !isSettlementDecimal(trade.commission) ? "—" : money(trade.commission, trade.accountCurrency)}</strong>
        </div>
        <div>
          <span>Swap</span>
          <strong>{currencyMissing || !isSettlementDecimal(trade.swap) ? "—" : money(trade.swap, trade.accountCurrency)}</strong>
        </div>
        <div>
          <span>Stop loss</span>
          <strong>{trade.stopLoss}</strong>
        </div>
        <div>
          <span>Take profit</span>
          <strong>{trade.takeProfit}</strong>
        </div>
        <div>
          <span>Recorded close reason</span>
          <strong>
            {trade.closeReason ? trade.closeReason.replaceAll("_", " ") : "—"}
          </strong>
        </div>
      </div>
      {pathUnavailable && (
        <p className="ai-activity-row__settlement-note">
          No measured execution path is available for this closed trade. Peak P&amp;L,
          worst excursion and give-back cannot be inferred from the closing result.
        </p>
      )}
      {settlementPending && (
        <p className="ai-activity-row__settlement-note" role="status">
          Broker settlement incomplete. Missing: {missingClosedTradeSettlementFields(trade).join(", ")}.
          {" "}Closing record: {formatTimestamp(trade.closedAt)}. Its peak floating
          P&amp;L is not realized profit; missing amounts are not zero.
        </p>
      )}
      {executionReason && (
        <div className="ai-activity-row__reason">{executionReason}</div>
      )}
      <div className="ai-activity-row__time">
        Opened {formatTimestamp(trade.openedAt ?? trade.createdAt)}
        {trade.closedAt ? ` · Closed ${formatTimestamp(trade.closedAt)}` : ""}
      </div>
    </article>
  );
}


function signedMoney(
  value: string | null | undefined,
  currency: string | null | undefined,
): string {
  if (value == null) return "—";
  const formatted = money(value, currency);
  if (formatted === "—") return formatted;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return formatted;
  return `+${formatted}`;
}

function FinancialKpi({
  label,
  value,
  hint,
  tone = "neutral",
  loading = false,
  helpTopic,
}: {
  label: string;
  value: string;
  hint: string;
  tone?: "positive" | "negative" | "neutral";
  loading?: boolean;
  helpTopic: TradingHelpTopic;
}) {
  return (
    <article className={`ai-kpi-card ai-kpi-card--${tone}`} aria-busy={loading}>
      <div className="trade-help-line"><span className="ai-kpi-card__label">{label}</span><TradingHelp topic={helpTopic} /></div>
      {loading ? (
        <>
          <span className="ai-loading-shimmer ai-kpi-card__value--loading" aria-hidden="true" />
          <span className="ai-loading-shimmer ai-loading-shimmer--hint" aria-hidden="true" />
          <span className="sr-only">Loading {label.toLowerCase()} from the broker</span>
        </>
      ) : (
        <>
          <strong className="ai-kpi-card__value">{value}</strong>
          <span className="ai-kpi-card__hint">{hint}</span>
        </>
      )}
    </article>
  );
}

function TradeReadinessGauge({
  score,
  scoreUnavailable = false,
  band,
  headline,
  detail,
  tradeExpected,
  instrument,
  direction,
  scanFrame,
  lastRunAt,
  entryDiagnostic,
}: {
  score: number;
  scoreUnavailable?: boolean;
  band: "WAITING" | "FORMING" | "READY";
  headline: string;
  detail: string;
  tradeExpected: boolean;
  instrument: string | null;
  direction: "BUY" | "SELL" | null;
  scanFrame: LiveScanFrame;
  lastRunAt: string | null;
  entryDiagnostic: DemoFocusedEntryDiagnosticView | null;
}) {
  const angle = -180 + Math.max(0, Math.min(100, score)) * 1.8;
  const tone = band === "READY" ? "ready" : band === "FORMING" ? "forming" : "waiting";
  const entryEvidence = summarizeDemoEntryEvidence(entryDiagnostic);
  const evidenceDelayed = entryEvidence?.delayed === true;
  const scanActive = !scoreUnavailable && scanFrame.stageIndex >= 0 && !evidenceDelayed;
  const scanAngle = -180 + Math.max(0, Math.min(100, scanFrame.sweepPercent)) * 1.8;
  const lastRunAge = lastRunAt
    ? Math.max(0, Math.floor((Date.now() - new Date(lastRunAt).getTime()) / 1000))
    : null;

  return (
    <section className={`ai-readiness ai-readiness--${tone}`} aria-labelledby="trade-readiness-title">
      <div className="ai-readiness__head">
        <div>
          <p className="workspace-hero__eyebrow">Live decision state</p>
          <div className="trade-help-line"><h2 id="trade-readiness-title">Trade Readiness</h2><TradingHelp topic="readiness" /></div>
        </div>
        <Badge variant={band === "READY" ? "success" : band === "FORMING" ? "warning" : "info"}>
          {scoreUnavailable ? "VERIFYING" : band === "READY" ? "TRADE READY" : band === "FORMING" ? "ENTRY NOT QUALIFIED" : "WAITING"}
        </Badge>
      </div>
      <div
        className="ai-readiness__meter"
        role={scoreUnavailable ? "status" : "meter"}
        aria-label={scoreUnavailable ? "Current readiness unavailable" : "Current model entry score, not trade formation progress"}
        aria-valuemin={scoreUnavailable ? undefined : 0}
        aria-valuemax={scoreUnavailable ? undefined : 100}
        aria-valuenow={scoreUnavailable ? undefined : score}
        aria-valuetext={scoreUnavailable ? undefined : `${headline}. ${explainTradeReadinessScore(score, tradeExpected)}`}
      >
        <svg className="ai-readiness__dial" viewBox="0 0 320 174" aria-hidden="true">
          {[
            { start: 0, end: 25, color: "#ef4444" },
            { start: 25, end: 50, color: "#f97316" },
            { start: 50, end: 75, color: "#eab308" },
            { start: 75, end: 100, color: "#22c55e" },
          ].map(({ start, end, color }) => {
            const point = (value: number) => {
              const radians = Math.PI + value * Math.PI / 100;
              return `${160 + 140 * Math.cos(radians)} ${154 + 140 * Math.sin(radians)}`;
            };
            return <path key={start} d={`M ${point(start)} A 140 140 0 0 1 ${point(end)}`} stroke={color} strokeWidth="14" fill="none" />;
          })}
          {[0, 20, 40, 60, 80, 100].map((value) => {
            const radians = Math.PI + value * Math.PI / 100;
            const x = Math.cos(radians);
            const y = Math.sin(radians);
            return (
              <g key={value} data-gauge-tick={value}>
                <line x1={160 + 128 * x} y1={154 + 128 * y} x2={160 + 119 * x} y2={154 + 119 * y} stroke="currentColor" strokeWidth="1.5" />
                <text x={160 + 103 * x} y={154 + 103 * y} textAnchor="middle" dominantBaseline="middle" fill="currentColor" fontSize="12" fontWeight="600">{value}</text>
              </g>
            );
          })}
          {scanActive && (
            <g className="ai-readiness__dial-scan" data-testid="readiness-scan-sweep" style={{ transform: `rotate(${scanAngle}deg)` }}>
              <path d="M 226 150 L 251 154 L 226 158 Z" fill="#34d399" stroke="#059669" strokeWidth="1" />
            </g>
          )}
          {!scoreUnavailable && (
            <g className="ai-readiness__dial-pointer" style={{ transform: `rotate(${angle}deg)` }}>
              <path d="M 160 151 L 268 154 L 160 157 Z" fill="currentColor" />
            </g>
          )}
          <circle cx="160" cy="154" r="6" fill="var(--bg-card)" stroke="currentColor" strokeWidth="2" />
        </svg>
        <strong className="ai-readiness__score">{scoreUnavailable ? "—" : score}</strong>
        <span className="ai-readiness__score-label">/ 100</span>
      </div>
      <div className="ai-readiness__simple-status"><strong>{headline}</strong><span>{instrument ? `${instrument}${direction ? ` · ${direction}` : ""}` : scoreUnavailable ? "Verifying session" : scanFrame.stageIndex < 0 ? "AI stopped" : evidenceDelayed ? "Data delayed" : "Scanning markets"}</span></div>
      <details className="ai-dashboard-details ai-readiness__advanced">
        <summary>Readiness details</summary>
      <p className="ai-readiness__score-caption" tabIndex={0}>
        {scoreUnavailable ? "Current model score unavailable while session status is verified." : explainTradeReadinessScore(score, tradeExpected)}
      </p>
      <div className={`ai-readiness__scan-live${evidenceDelayed ? " ai-readiness__scan-live--delayed" : ""}`}>
        <span className="ai-readiness__scan-pulse" aria-hidden="true" />
        <div className="ai-readiness__scan-copy" tabIndex={0}>
          <span>{scoreUnavailable ? "Session verification" : evidenceDelayed ? "Scan evidence delayed" : "Scanner activity"}</span>
          <strong>{scoreUnavailable ? "Awaiting verified session status" : evidenceDelayed ? "Awaiting fresh model decisions" : scanFrame.stage.label}</strong>
          <small>
            {scoreUnavailable ? "Current scanner activity cannot be verified." : scanFrame.stage.detail}
            {!scoreUnavailable && lastRunAge != null && Number.isFinite(lastRunAge)
              ? ` · Last model decision ${lastRunAge}s ago`
              : ""}
          </small>
        </div>
      </div>
      <div className="ai-readiness__pipeline" aria-label="Live AI scanning pipeline">
        {LIVE_SCAN_STAGES.map((stage, index) => (
          <div
            key={stage.id}
            className={scanActive && index === scanFrame.stageIndex ? "is-active" : ""}
            title={stage.detail}
          >
            <i aria-hidden="true" />
            <span>{stage.label}</span>
          </div>
        ))}
      </div>
      <div className="ai-readiness__copy" role="region" aria-label="Current trade readiness explanation" tabIndex={0}>
        <strong>{headline}</strong>
        <p>{detail}</p>
        {instrument ? (
          <span className="ai-readiness__focus">
            Current focus: <b>{instrument}</b>{direction ? ` · ${direction}` : ""}
          </span>
        ) : null}
      </div>
      <div className="ai-readiness__entry-evidence" role="status" tabIndex={0}>
        {entryEvidence ? (
          <>
            <strong>{entryEvidence.headline}</strong>
            <small>{entryEvidence.detail}</small>
            <small>Counts are repeated model checks, not independent opportunities.</small>
          </>
        ) : (
          <small>No active DEMO entry evidence to display.</small>
        )}
      </div>
      </details>
      <div className="ai-readiness__legend" aria-hidden="true">
        <span><i style={{ background: "#ef4444" }} />0–25</span>
        <span><i style={{ background: "#f97316" }} />25–50</span>
        <span><i style={{ background: "#eab308" }} />50–75</span>
        <span><i style={{ background: "#22c55e" }} />75–100</span>
      </div>
      <p className="ai-readiness__disclaimer">
        {tradeExpected
          ? "Setup eligible; final checks still apply. The green sweep indicates interface activity."
          : "Readiness is a score, not permission to trade. The green sweep indicates interface activity."}
      </p>
    </section>
  );
}

function RealisedPnlMiniChart({
  trades,
  currency,
}: {
  trades: TradeExecutionView[];
  currency: string | null | undefined;
}) {
  const points = [...trades]
    .filter((trade) => trade.status === "CLOSED" && trade.realisedPnl != null)
    .sort((a, b) => Date.parse(a.closedAt ?? a.updatedAt) - Date.parse(b.closedAt ?? b.updatedAt))
    .slice(-20)
    .reduce<Array<{ x: number; value: number }>>((rows, trade, index) => {
      const pnl = Number(trade.realisedPnl);
      if (!Number.isFinite(pnl)) return rows;
      const previous = rows.at(-1)?.value ?? 0;
      rows.push({ x: index, value: previous + pnl });
      return rows;
    }, []);

  if (!points.length) {
    return <div className="ai-performance-chart__empty">Performance appears here after completed trades.</div>;
  }

  const width = 520;
  const height = 150;
  const pad = 12;
  const values = [0, ...points.map((point) => point.value)];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(max - min, 1);
  const x = (index: number) =>
    points.length === 1 ? width / 2 : pad + (index / (points.length - 1)) * (width - pad * 2);
  const y = (value: number) => pad + ((max - value) / range) * (height - pad * 2);
  const path = points.map((point, index) => `${index === 0 ? "M" : "L"} ${x(index)} ${y(point.value)}`).join(" ");
  const latest = points.at(-1)?.value ?? 0;

  return (
    <div className="ai-performance-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Recent cumulative realized profit and loss">
        <line className="ai-performance-chart__zero" x1={pad} x2={width - pad} y1={y(0)} y2={y(0)} />
        <path className="ai-performance-chart__line" d={path} />
      </svg>
      <div className="ai-performance-chart__foot">
        <span>Last {points.length} completed trade{points.length === 1 ? "" : "s"}</span>
        <strong className={latest < 0 ? "is-negative" : "is-positive"}>
          {signedMoney(String(latest), currency)}
        </strong>
      </div>
    </div>
  );
}

function MarketPriceChart({ candles, seriesKey, transitioning }: { candles: MarketCandleView[]; seriesKey: string; transitioning: boolean }) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [chartType, setChartType] = useState<"CANDLES" | "LINE" | "AREA">("CANDLES");
  const [visibleCount, setVisibleCount] = useState(50);
  const [windowOffset, setWindowOffset] = useState(0);

  useEffect(() => {
    setHoveredIndex(null);
    setWindowOffset(0);
  }, [seriesKey]);

  if (!candles.length) {
    return <div className="ai-market-chart__empty">Waiting for market candles…</div>;
  }

  const parsed = candles
    .map((candle) => ({
      ...candle,
      openN: Number(candle.open),
      highN: Number(candle.high),
      lowN: Number(candle.low),
      closeN: Number(candle.close),
      volumeN: Number(candle.volume),
    }))
    .filter((candle) =>
      [candle.openN, candle.highN, candle.lowN, candle.closeN].every(Number.isFinite),
    );
  if (!parsed.length) return <div className="ai-market-chart__empty">Chart unavailable</div>;

  const visible = selectChartWindow(parsed, visibleCount, windowOffset);
  const width = 820;
  const height = 320;
  const priceBottom = 245;
  const volumeTop = 262;
  const padX = 26;
  const min = Math.min(...visible.map((candle) => candle.lowN));
  const max = Math.max(...visible.map((candle) => candle.highN));
  const range = Math.max(max - min, Math.abs(max) * 0.0001, 0.00001);
  const maxVolume = Math.max(...visible.map((candle) => candle.volumeN), 1);
  const slot = (width - padX * 2) / Math.max(visible.length, 1);
  const bodyWidth = Math.max(2.2, Math.min(10, slot * 0.58));
  const y = (value: number) => 14 + ((max - value) / range) * (priceBottom - 28);
  const xAt = (index: number) => padX + slot * index + slot / 2;
  const activeIndex = hoveredIndex == null ? visible.length - 1 : hoveredIndex;
  const active = visible[Math.max(0, Math.min(activeIndex, visible.length - 1))]!;
  const linePath = visible
    .map((candle, index) => `${index === 0 ? "M" : "L"} ${xAt(index)} ${y(candle.closeN)}`)
    .join(" ");
  const areaPath = visible.length
    ? `${linePath} L ${xAt(visible.length - 1)} ${priceBottom} L ${xAt(0)} ${priceBottom} Z`
    : "";
  const maxOffset = Math.max(0, parsed.length - Math.min(parsed.length, visibleCount));
  const atLatest = windowOffset === 0;

  const onMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const index = Math.round((x - padX - slot / 2) / slot);
    setHoveredIndex(Math.max(0, Math.min(visible.length - 1, index)));
  };

  const resetView = () => {
    setVisibleCount(Math.min(50, Math.max(20, parsed.length)));
    setWindowOffset(0);
    setHoveredIndex(null);
  };

  return (
    <div className="ai-market-chart" data-series-key={seriesKey} aria-busy={transitioning}>
      <div className="ai-market-chart__toolbar">
        <div className="ai-market-chart__type" aria-label="Chart type">
          {(["CANDLES", "LINE", "AREA"] as const).map((type) => (
            <button
              key={type}
              type="button"
              className={chartType === type ? "is-active" : ""}
              onClick={() => setChartType(type)}
              aria-pressed={chartType === type}
            >
              {type === "CANDLES" ? "Candles" : type === "LINE" ? "Line" : "Area"}
            </button>
          ))}
        </div>
        <div className="ai-market-chart__nav" aria-label="Chart navigation">
          <button
            type="button"
            onClick={() => setWindowOffset((value) => shiftChartWindow(value, "BACK", visibleCount, parsed.length))}
            disabled={windowOffset >= maxOffset}
            aria-label="Pan chart backward"
          >
            ←
          </button>
          <button
            type="button"
            onClick={() => setWindowOffset((value) => shiftChartWindow(value, "FORWARD", visibleCount, parsed.length))}
            disabled={windowOffset <= 0}
            aria-label="Pan chart forward"
          >
            →
          </button>
          <button
            type="button"
            onClick={() => {
              setVisibleCount((value) => zoomChartWindow(value, "OUT", parsed.length));
              setWindowOffset(0);
            }}
            disabled={visibleCount >= parsed.length}
            aria-label="Zoom chart out"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => {
              setVisibleCount((value) => zoomChartWindow(value, "IN", parsed.length));
              setWindowOffset(0);
            }}
            disabled={visibleCount <= 20}
            aria-label="Zoom chart in"
          >
            +
          </button>
          <button type="button" onClick={resetView} aria-label="Reset chart view">
            Reset
          </button>
        </div>
      </div>
      <div className="ai-market-chart__status">
        <span className={atLatest && !transitioning ? "is-live" : ""}>{transitioning ? "PREVIOUS VIEW" : atLatest ? "LIVE" : "HISTORY"}</span>
        <span>{visible.length} of {parsed.length} bars</span>
        <span>{chartType === "CANDLES" ? "OHLC + volume" : `${chartType.toLowerCase()} close-price view`}</span>
      </div>
      <div className="ai-market-chart__ohlc">
        <span>{new Date(active.timestamp).toLocaleString()}</span>
        <span>O <strong>{active.open}</strong></span>
        <span>H <strong>{active.high}</strong></span>
        <span>L <strong>{active.low}</strong></span>
        <span>C <strong>{active.close}</strong></span>
        <span>Vol <strong>{active.volume}</strong></span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Interactive ${chartType.toLowerCase()} market chart`}
        onPointerMove={onMove}
        onPointerLeave={() => setHoveredIndex(null)}
        onDoubleClick={resetView}
      >
        <defs>
          <linearGradient id="irex-market-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.24" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0.2, 0.4, 0.6, 0.8].map((fraction) => (
          <line
            key={fraction}
            className="ai-market-chart__gridline"
            x1={padX}
            x2={width - padX}
            y1={14 + (priceBottom - 28) * fraction}
            y2={14 + (priceBottom - 28) * fraction}
          />
        ))}
        {visible.map((candle, index) => {
          const x = xAt(index);
          const isUp = candle.closeN >= candle.openN;
          const volumeHeight = Math.max(2, (candle.volumeN / maxVolume) * 42);
          return (
            <rect
              key={`vol-${candle.timestamp}-${index}`}
              className={`ai-market-chart__volume ${isUp ? "is-up" : "is-down"}`}
              x={x - Math.max(1.5, bodyWidth / 2)}
              y={volumeTop + 42 - volumeHeight}
              width={Math.max(3, bodyWidth)}
              height={volumeHeight}
              rx="1"
            />
          );
        })}
        {chartType === "CANDLES" ? (
          visible.map((candle, index) => {
            const x = xAt(index);
            const isUp = candle.closeN >= candle.openN;
            const top = y(Math.max(candle.openN, candle.closeN));
            const bottom = y(Math.min(candle.openN, candle.closeN));
            return (
              <g key={`${candle.timestamp}-${index}`} className={isUp ? "is-up" : "is-down"}>
                <line className="ai-market-chart__wick" x1={x} x2={x} y1={y(candle.highN)} y2={y(candle.lowN)} />
                <rect
                  className="ai-market-chart__candle"
                  x={x - bodyWidth / 2}
                  y={Math.min(top, bottom)}
                  width={bodyWidth}
                  height={Math.max(1.8, Math.abs(bottom - top))}
                  rx="1.2"
                />
              </g>
            );
          })
        ) : (
          <>
            {chartType === "AREA" ? <path className="ai-market-chart__area-price" d={areaPath} /> : null}
            <path className="ai-market-chart__price-line" d={linePath} />
          </>
        )}
        {hoveredIndex != null ? (
          <line
            className="ai-market-chart__crosshair"
            x1={xAt(activeIndex)}
            x2={xAt(activeIndex)}
            y1="8"
            y2={height - 10}
          />
        ) : null}
      </svg>
      <div className="ai-market-chart__range">
        <span>{min.toFixed(5)}</span>
        <span>Double-tap/click chart to reset</span>
        <span>{max.toFixed(5)}</span>
      </div>
    </div>
  );
}

export default function AiTradingPage() {
  const { user, logout, restoring } = useAuth();
  const notify = useNotification();
  // Presentation preference only; never changes trading authority.
  const [traderView, setTraderView] = useState<"simple" | "professional">("professional");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("irexpro.trader-view.v1");
      if (saved === "simple" || saved === "professional") setTraderView(saved);
    } catch {
      // The workspace must remain usable without browser storage.
    }
  }, []);
  function chooseTraderView(view: "simple" | "professional") {
    setTraderView(view);
    try {
      window.localStorage.setItem("irexpro.trader-view.v1", view);
    } catch {
      // This is a local display preference only.
    }
  }

  const [terminal, setTerminal] = useState<TraderTerminalStatus | null>(null);
  const [execution, setExecution] = useState<TraderExecutionSnapshot | null>(
    null,
  );
  const [executionScopedBrokerId, setExecutionScopedBrokerId] =
    useState<string | null>(null);
  const [realised24hReport, setRealised24hReport] = useState<{
    brokerConnectionId: string;
    summary: ClosedTradeReportSummaryView;
    windowEnd: string;
    refreshFailed: boolean;
    positionSetAtWindowEnd: string | null;
  } | null>(null);
  const [livePositions, setLivePositions] = useState<LivePositionRowView[]>([]);
  const [positionFeedStatus, setPositionFeedStatus] = useState<PositionFeedStatus>("PENDING");
  const [positionReadAt, setPositionReadAt] = useState<string | null>(null);
  const positionSnapshotRef = useRef<{ rows: LivePositionRowView[]; startedAt: number } | null>(null);
  const [market, setMarket] = useState<(MarketIntelligenceView & { chartBrokerConnectionId: string }) | null>(null);
  const [chartInstrument, setChartInstrument] = useState("EURUSD");
  const previousAiFocusRef = useRef<string | null>(null);
  const [chartTimeframe, setChartTimeframe] = useState<
    "M1" | "M5" | "M15" | "H1" | "H4"
  >("M1");
  const [chartLoading, setChartLoading] = useState(false);
  const [liveScanTick, setLiveScanTick] = useState(0);
  const [allocation, setAllocation] =
    useState<UserCapitalAllocationView | null>(null);
  const [selectedBrokerId, setSelectedBrokerId] = useState<string>("");
  // Ensure older in-flight polling cannot overwrite the current broker.
  const selectedBrokerIdRef = useRef<string>("");
  const brokerPreferenceRef = useRef<{ userId: string; brokerId: string | null } | null>(null);
  const [allocationAmount, setAllocationAmount] = useState("");
  const [loading, setLoading] = useState(true);
  const [savingAllocation, setSavingAllocation] = useState(false);
  const [togglingAutomation, setTogglingAutomation] = useState(false);
  const [pendingAutomationAction, setPendingAutomationAction] = useState<
    | "START"
    | "STOP"
    | "RESET_RISK_PROTECTION"
    | "RESET_RISK_PROTECTION_AND_START"
    | "ENABLE_DEMO_AUTHORIZATION"
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [allocationWarning, setAllocationWarning] = useState<string | null>(
    null,
  );
  const [activityWarning, setActivityWarning] = useState<string | null>(null);
  const [automationRuntime, setAutomationRuntime] =
    useState<AiAutomationRuntimeStatus | null>(null);
  const [providerEvidence, setProviderEvidence] =
    useState<ExternalProviderPerformanceView | null>(null);
  const [vpsScannerStatus, setVpsScannerStatus] =
    useState<VpsForexScannerStatusView | null>(null);
  const [m1TacticalStatus, setM1TacticalStatus] =
    useState<M1TacticalStatusView | null>(null);
  const [demoEntryDiagnostic, setDemoEntryDiagnostic] =
    useState<DemoFocusedEntryDiagnosticView | null>(null);
  const [portfolioLossPause, setPortfolioLossPause] =
    useState<PortfolioLossPauseStatus | null>(null);
  const [, setPortfolioLossPauseError] =
    useState<string | null>(null);
  const [strategyLossAlerts, setStrategyLossAlerts] =
    useState<StrategyLossBrakeOwnerStatus | null>(null);
  const [, setStrategyLossAlertsError] =
    useState<string | null>(null);

  const [brokerParityRuntime, setBrokerParityRuntime] =
    useState<BrokerParityRuntimeStatusView | null>(null);
  const [v8DedicatedPaperStatus, setV8DedicatedPaperStatus] =
    useState<V8DedicatedPaperStatusView | null>(null);
  const [automationRuntimeWarning, setAutomationRuntimeWarning] = useState<
    string | null
  >(null);
  const [positionView, setPositionView] = useState<"table" | "grid">("table");
  const [closingTradeId, setClosingTradeId] = useState<string | null>(null);
  const [closingAllPositions, setClosingAllPositions] = useState(false);

  const initializedActivity = useRef(false);
  const seenPositionIds = useRef<Set<string>>(new Set());
  const seenExecutionStates = useRef<Map<string, string>>(new Map());
  const tradingRefreshInFlight = useRef(false);
  const stopTargetRef = useRef<string | null>(null);
  const sessionReadStartedAt = useRef(0);
  // Slow research/cockpit telemetry cannot delay broker balances, closed
  // trades or Start/Stop controls. Prevent overlapping 4s HTTP batches.
  const researchTelemetryInFlight = useRef(false);
  const latestEndedInFlight = useRef(false);
  const latestEndedFetchedAt = useRef(0);
  const runtimeStatusInFlight = useRef(false);
  const positionsRefreshInFlight = useRef(false);
  const positionRequestSequence = useRef(0);
  const positionAppliedSequence = useRef(0);
  const applyPositionRead = useCallback(
    (sequence: number, rows: LivePositionRowView[] | null, startedAt: number = Date.now()) => {
      if (sequence < positionAppliedSequence.current) return;
      positionAppliedSequence.current = sequence;
      if (rows === null || Date.now() - startedAt > 10_000) {
        positionSnapshotRef.current = null;
        setPositionFeedStatus("STALE");
        return;
      }
      positionSnapshotRef.current = { rows, startedAt };
      setLivePositions(rows);
      setPositionReadAt(new Date().toISOString());
      setPositionFeedStatus("CURRENT");
    },
    [],
  );
  const tacticalRefreshInFlight = useRef(false);

  const controlStateReady = Boolean(
    terminal?.risk && terminal?.sessionStateKnown,
  );
  const sessionStatusUnverified = terminal?.sessionStateKnown !== true;
  const verifiedSessionExists = terminal?.sessionStateKnown === true && Boolean(terminal.session);
  const automationOn =
    terminal?.sessionStateKnown === true &&
    (terminal.session?.status === "ACTIVE" ||
      terminal.session?.status === "PAUSED");
  const automationRiskSuspended =
    terminal?.sessionStateKnown === true &&
    terminal.session?.status === "SUSPENDED_RISK_LIMIT";
  const automationBrokerSuspended =
    terminal?.sessionStateKnown === true &&
    terminal.session?.status === "SUSPENDED_BROKER";
  const automationSuspended = automationRiskSuspended || automationBrokerSuspended;
  const latestRiskSuspensionCode =
    terminal?.risk?.latestRiskSuspensionViolation?.rejectionCode ?? null;
  const dailyLossSuspension =
    automationRiskSuspended &&
    latestRiskSuspensionCode === "DAILY_LOSS_LIMIT_REACHED";
  const drawdownSuspension =
    automationRiskSuspended &&
    latestRiskSuspensionCode === "MAX_DRAWDOWN_REACHED";
  // The ACTIVE session is the execution authority. While it exists, the
  // workspace must stay visibly pinned to that exact broker account instead
  // of letting another selection inherit the global "AI ON" state.
  const selectedBroker = useMemo(
    () =>
      terminal?.sessionBroker ??
      terminal?.brokers.find((broker) => broker.id === selectedBrokerId) ??
      null,
    [terminal, selectedBrokerId],
  );
  const hasAccountDailyLossControls = selectedBroker !== null && (
    selectedBroker.brokerId === "pepperstone-ctrader" ||
    (selectedBroker.accountType === "DEMO" && selectedBroker.brokerId !== "paper-broker")
  );
  const riskProtectionResettable = drawdownSuspension || (dailyLossSuspension && !hasAccountDailyLossControls);
  const dailyRiskCooldown = dailyRiskCooldownFromViolation(
    terminal?.risk?.latestDailyLossViolation ?? null,
  );
  const endedRiskResetAvailable =
    (!hasAccountDailyLossControls || latestRiskSuspensionCode === "MAX_DRAWDOWN_REACHED") &&
    shouldOfferRiskResetAfterEndedSession({
      dailyRiskCooldownActive: dailyRiskCooldown.active,
      latestRiskSuspensionCode,
    }) &&
    // Old session risk must never be attributed to another selected account.
    endedRiskViolationMatchesBroker({
      selectedBrokerConnectionId: selectedBrokerId || null,
      endedSession: terminal?.lastEndedSession ?? null,
      violation:
        terminal?.risk?.latestRiskSuspensionViolation ??
        terminal?.risk?.latestDailyLossViolation ??
        null,
    }) &&
    !automationOn &&
    !automationSuspended;
  const aiVisualState = automationSuspended || endedRiskResetAvailable
    ? "blocked"
    : !automationOn
      ? "stopped"
    : automationRuntime?.last_decision === "ERROR"
      ? "error"
      : automationRuntime?.last_decision === "BLOCKED"
        ? "blocked"
        : automationRuntime?.last_decision === "SIGNAL_PUBLISHED" ||
            automationRuntime?.last_strategy_outcome === "EXECUTION_SUCCEEDED"
          ? "signal"
          : automationRuntime?.last_decision === "NO_TRADE" ||
              automationRuntime?.last_decision === "NO_NEW_MARKET_DATA"
            ? "scanning"
            : "running";
  const liveScanFrame = deriveLiveScanFrame({
    tick: liveScanTick,
    automationOn,
  });


  const vpsConfidenceActive = vpsScannerStatus?.enabled === true;
  const fastMarkFeed = deriveFastMarkFeedUiState(
    vpsScannerStatus?.marketCache,
    chartInstrument,
  );
  const submittedVpsConfidence =
    providerEvidence?.observed.latestSubmittedConfidence ?? null;
  const displayedConfidence = vpsConfidenceActive
    ? (vpsScannerStatus?.lastEnsembleDecision.ensembleScore ??
      vpsScannerStatus?.lastEvaluatedConfidence ??
      null)
    : (automationRuntime?.last_confidence_score ?? null);
  const displayedConfidenceThreshold = vpsConfidenceActive
    ? null
    : (automationRuntime?.confidence_threshold ?? null);
  const confidencePercent = Math.max(
    0,
    Math.min(100, (displayedConfidence ?? 0) * 100),
  );
  const confidenceTone = vpsConfidenceActive
    ? vpsScannerStatus?.lastEnsembleDecision.governance?.paperExecutionEligible
      ? "strong"
      : vpsScannerStatus?.lastEnsembleDecision.admitted
        ? "ready"
        : "building"
    : confidencePercent >= 70
      ? "strong"
      : confidencePercent >= 60
        ? "ready"
        : confidencePercent >= 45
          ? "building"
          : "weak";
  // The legacy automation runtime still reports a broad six-pair universe.
  // The authenticated DEMO M1 policy is authoritative for chart tabs;
  // before it arrives the fallback is the approved four-pair DEMO focus.
  const watchedInstruments = useMemo(
    () => resolveDemoChartInstruments(m1TacticalStatus),
    [m1TacticalStatus],
  );
  const macroEventBlockDescription = describeMacroEventBlock(
    vpsScannerStatus?.lastEnsembleDecision.macroEventAssessment,
  );

  const marketBrokerConnectionId = selectedBroker?.id ?? "";
  // Keep the last successful series visible until a matching replacement arrives.
  // Never display data from a different broker connection as the current chart.
  const visibleChartMarket = market?.chartBrokerConnectionId === marketBrokerConnectionId ? market : null;
  const chartTransitioning = visibleChartMarket?.instrument !== chartInstrument || visibleChartMarket?.timeframe !== chartTimeframe;
  const paperChartPaused = selectedBroker?.brokerId === "paper-broker" && (!vpsScannerStatus || vpsScannerStatus.marketSchedule.paused);
  const latestChartCandle = visibleChartMarket?.candles?.at(-1) ?? null;
  const previousChartCandle =
    visibleChartMarket?.candles && visibleChartMarket.candles.length > 1
      ? (visibleChartMarket.candles.at(-2) ?? null)
      : null;
  const chartMove =
    latestChartCandle && previousChartCandle
      ? Number(latestChartCandle.close) - Number(previousChartCandle.close)
      : null;
  const chartMovePercent =
    chartMove != null &&
    previousChartCandle &&
    Number(previousChartCandle.close) !== 0
      ? (chartMove / Number(previousChartCandle.close)) * 100
      : null;

  const demoAutomationNeedsActivation =
    automationOn &&
    terminal?.session?.executionMode === "FULL_AUTO" &&
    selectedBroker?.accountType === "DEMO" &&
    selectedBroker?.brokerId !== "paper-broker" &&
    selectedBroker?.status === "CONNECTED" &&
    selectedBroker?.authorizationStatus !== "ACTIVE";
  // Revoked and suspended authorizations cannot be reopened by this recovery
  // UI; they require their separate server-controlled remediation paths.
  const demoAutomationCanActivate =
    demoAutomationNeedsActivation &&
    selectedBroker?.demoValidated === true &&
    ["CONNECTED", "AUTHORIZED", "READY"].includes(
      selectedBroker?.authorizationStatus ?? "",
    );
  const automationBlockedReasons = executionBlockedReasons({
    session: terminal?.session ?? null,
    killSwitchActive: terminal?.risk?.killSwitchActive ?? false,
    canTrade: terminal?.risk?.canTrade ?? false,
    brokerConnected: terminal?.risk?.brokerConnected ?? false,
    sessionAuthorizationStatus: selectedBroker?.authorizationStatus ?? null,
    sessionConnectionExecutable: null,
    latestRiskViolationReason:
      terminal?.risk?.latestRiskSuspensionViolation?.rejectionReason ?? null,
  });
  const dailyLossProtectionDetail = dailyLossSuspension
    ? dailyLossProtectionMessage({
        maxDailyLossPercent: terminal?.risk?.limits.maxDailyLossPercent,
        rejectionReason: terminal?.risk?.latestRiskSuspensionViolation?.rejectionReason,
      })
    : null;
  const automationSuspensionMessage = automationRiskSuspended
    ? dailyLossSuspension
      ? `${dailyLossProtectionDetail ?? "All new AI entries are blocked by daily-loss protection."} Review the selected account’s daily-loss protection notice for available actions.`
      : drawdownSuspension
        ? `${automationBlockedReasons.find((reason) =>
            reason.startsWith("Risk protection paused AI Trading:"),
          ) ?? "Risk protection paused AI Trading because the maximum drawdown limit was reached."} You can explicitly reset risk protection and continue from current broker equity.`
        : (automationBlockedReasons.find((reason) =>
            reason.startsWith("Risk protection paused AI Trading:"),
          ) ?? "Risk protection paused AI Trading. This suspension is not eligible for a user reset.")
    : automationBrokerSuspended
      ? "AI Trading is paused because the broker connection is suspended. New trades remain blocked until the connection recovers and the existing session is resumed safely."
      : null;
  const endedRiskResetMessage = endedRiskResetAvailable
    ? latestRiskSuspensionCode === "MAX_DRAWDOWN_REACHED"
      ? `Maximum-drawdown protection was triggered on the previous AI session${terminal?.risk?.latestRiskSuspensionViolation?.rejectionReason ? `: ${terminal.risk.latestRiskSuspensionViolation.rejectionReason}` : "."} The session is no longer active. You can explicitly reset risk protection and start a new AI session from current broker equity.`
      : `Daily-loss protection was triggered today${dailyRiskCooldown.reason ? `: ${dailyRiskCooldown.reason}` : "."} The previous AI session is no longer active. You can keep protection active until ${formatTimestamp(dailyRiskCooldown.resumeAt)}, or explicitly reset risk protection and start a new AI session.`
    : null;
  const automationProtectionMessage = automationSuspensionMessage ?? endedRiskResetMessage;

  const metaTraderBroker = useMemo(
    () => terminal?.brokers.find((broker) => broker.brokerId === "metatrader5") ?? null,
    [terminal],
  );
  const brokerParity = useMemo(
    () => brokerParityPresentation(metaTraderBroker),
    [metaTraderBroker],
  );

  const emitActivityToasts = useCallback(
    (positions: LivePositionRowView[], snapshot: TraderExecutionSnapshot) => {
      if (!initializedActivity.current) {
        seenPositionIds.current = new Set(
          positions.map((position) => position.id),
        );
        seenExecutionStates.current = new Map(
          snapshot.recentExecutions.map((trade) => [trade.id, trade.status]),
        );
        initializedActivity.current = true;
        return;
      }

      for (const position of positions) {
        if (!seenPositionIds.current.has(position.id)) {
          notify.success(
            `AI opened ${position.direction} ${position.instrument} · ${position.lotSize} lot`,
          );
        }
      }

      for (const trade of snapshot.recentExecutions) {
        const previous = seenExecutionStates.current.get(trade.id);
        if (previous && previous !== trade.status) {
          if (trade.status === "CLOSED") {
            const pnl = trade.realisedPnl
              ? ` · ${trade.realisedPnl.startsWith("-") ? "" : "+"}${money(trade.realisedPnl, trade.accountCurrency)}`
              : "";
            notify.success(`${trade.instrument} position closed${pnl}`);
          } else if (trade.status === "OPEN") {
            notify.info(
              `${trade.instrument} order filled — position is now open`,
            );
          } else if (
            trade.status === "REJECTED" ||
            trade.status === "CANCELLED"
          ) {
            notify.warning(
              `${trade.instrument} order ${trade.status.toLowerCase()}`,
            );
          }
        }
      }

      seenPositionIds.current = new Set(
        positions.map((position) => position.id),
      );
      seenExecutionStates.current = new Map(
        snapshot.recentExecutions.map((trade) => [trade.id, trade.status]),
      );
    },
    [notify],
  );

  const refreshTradingData = useCallback(
    async (showSpinner = false) => {
      if (!user || tradingRefreshInFlight.current) return;
      tradingRefreshInFlight.current = true;
      if (showSpinner) setLoading(true);
      setError(null);
      try {
        // Core trading controls depend only on the authoritative terminal state.
        // Activity/position read models are useful context but must never make
        // the Start/Stop workspace unavailable when one of those secondary
        // endpoints has a transient server-side failure.
        const readStartedAt = Date.now();
        const status = await loadTraderTerminalStatus();
        sessionReadStartedAt.current = readStartedAt;
        if (Date.now() - readStartedAt > 15_000) status.sessionStateKnown = false;
        // Preserve already-verified ended-session details while the fast
        // control poll refreshes; never carry them across broker accounts.
        setTerminal((previous) => ({
          ...status,
          lastEndedSession:
            previous?.primaryBroker?.id === status.primaryBroker?.id
              ? previous?.lastEndedSession ?? null
              : null,
        }));

        // Optional ended-session history is intentionally decoupled from
        // verified broker equity and Start/Stop. Throttle to avoid hammering
        // the database on the four-second poll.
        if (!latestEndedInFlight.current &&
            (Date.now() - latestEndedFetchedAt.current > 60_000)) {
          latestEndedInFlight.current = true;
          latestEndedFetchedAt.current = Date.now();
          void loadLatestEndedTradingSession().then((endedSession) => {
            setTerminal((current) =>
              current !== null &&
              current.primaryBroker?.id === status.primaryBroker?.id &&
              current.session?.id === status.session?.id
                ? { ...current, lastEndedSession: endedSession }
                : current,
            );
          }).catch(() => {
            // Optional risk history never overrides verified active-session
            // risk gates. A later poll can retry without dropping controls.
          }).finally(() => {
            latestEndedInFlight.current = false;
          });
        }

        // The capital card is a CORE read, not a dependency of research
        // telemetry, model status, historical reports, or live charts.
        // Start it immediately after the broker is known and independently
        // release the skeleton when that verified response settles.
        if (brokerPreferenceRef.current?.userId !== user.id) {
          brokerPreferenceRef.current = {
            userId: user.id,
            brokerId: readBrokerPreference(user.id),
          };
        }
        const brokerId = resolveWorkspaceBrokerId(status, brokerPreferenceRef.current.brokerId);
        if (selectedBrokerIdRef.current !== brokerId) {
          setAllocation(null);
          setAllocationAmount("");
          setExecution(null);
          setExecutionScopedBrokerId(null);
          setRealised24hReport(null);
          setPendingAutomationAction(null);
        }
        selectedBrokerIdRef.current = brokerId;
        setSelectedBrokerId(brokerId);
        if (brokerId) {
          void api.getCapitalAllocation(brokerId)
            .then((nextAllocation) => {
              if (selectedBrokerIdRef.current === brokerId) {
                setAllocation(nextAllocation);
                setAllocationWarning(null);
                setAllocationAmount(nextAllocation.allocatedCapital ?? "");
              }
            })
            .catch(() => {
              if (selectedBrokerIdRef.current === brokerId) {
                setAllocation(null);
                setAllocationWarning(
                  "Your broker account is connected, but its AI capital allocation could not be loaded. Trading controls remain disabled until this data is available.",
                );
              }
            })
            .finally(() => {
              if (showSpinner) setLoading(false);
            });
        } else {
          setAllocation(null);
          setAllocationAmount("");
          if (showSpinner) setLoading(false);
        }

        // Broker financials and executions must NOT wait for M1 status,
        // parity or archived provider performance, any of which can stall.
        // Keep observational status asynchronous and rate-limit its own
        // polling; it has no authority to enable Start/Stop.
        if (!researchTelemetryInFlight.current) {
          researchTelemetryInFlight.current = true;
          void Promise.allSettled([
            (async () => {
              const evidence = await api.request<unknown>(
                "/ai/external/providers/performance?providerCode=vps-twelvedata-six-pair-v7",
              );
              if (!hasExternalProviderPerformanceUiShape(evidence)) {
                throw new Error("Provider performance contract mismatch");
              }
              return evidence as ExternalProviderPerformanceView;
            })(),
            (async () => {
              const scannerStatus = await api.request<unknown>(
                "/ai/external/vps-forex/status",
              );
              if (!hasVpsScannerUiShape(scannerStatus)) {
                throw new Error("VPS scanner status contract mismatch");
              }
              return scannerStatus as VpsForexScannerStatusView;
            })(),
            (async () => {
              const tacticalStatus = await api.request<unknown>(
                "/ai/external/vps-forex/m1-tactical/status",
              );
              if (!hasM1TacticalStatusUiShape(tacticalStatus)) {
                throw new Error("M1 tactical status contract mismatch");
              }
              return tacticalStatus;
            })(),
            Promise.all([
              api.request<BrokerParityRuntimeStatusView>(
                "/ai/external/vps-forex/broker-parity/status",
              ),
              api.request<V8DedicatedPaperStatusView>(
                "/ai/external/vps-forex/v8-dedicated-paper/status",
              ),
            ]),
          ]).then(([
            providerResult, scannerResult, tacticalResult, brokerParityResult,
          ]) => {
            // On a transient polling error retain last valid evidence instead
            // of replacing it with null/dashes.
            if (providerResult.status === "fulfilled") setProviderEvidence(providerResult.value);
            if (scannerResult.status === "fulfilled") setVpsScannerStatus(scannerResult.value);
            if (tacticalResult.status === "fulfilled") setM1TacticalStatus(tacticalResult.value);
            if (brokerParityResult.status === "fulfilled") {
              const [parityStatus, v8Status] = brokerParityResult.value;
              setBrokerParityRuntime(parityStatus);
              setV8DedicatedPaperStatus(v8Status);
            }
          }).finally(() => {
            researchTelemetryInFlight.current = false;
          });
        }

        // Engine status is independent of account financials and may be
        // delayed or unavailable when the broker session is healthy.
        if (status.session) {
          if (!runtimeStatusInFlight.current) {
            runtimeStatusInFlight.current = true;
            void api.request<AiAutomationRuntimeStatus>(
              `/trading/sessions/${encodeURIComponent(status.session.id)}/automation-status`,
            ).then((runtime) => {
              setAutomationRuntime(runtime);
              setAutomationRuntimeWarning(null);
            }).catch(() => {
              setAutomationRuntimeWarning(
                "AI Trading is running, but the AI engine runtime status could not be verified yet.",
              );
            }).finally(() => {
              runtimeStatusInFlight.current = false;
            });
          }
        } else {
          setAutomationRuntime(null);
          setAutomationRuntimeWarning(null);
        }

        const realisedWindowEnd = new Date();
        const beforeReport = positionSnapshotRef.current;
        const positionSetAtWindowEnd = brokerId && beforeReport && realisedWindowEnd.getTime() - beforeReport.startedAt <= 10_000
          ? positionSetIdentity(beforeReport.rows, brokerId) : null;
        const realisedWindowStart = new Date(
          realisedWindowEnd.getTime() - 24 * 60 * 60_000,
        );
        const realisedReportPromise = brokerId
          ? loadClosedTradeReport({
              page: 1,
              pageSize: 1,
              brokerConnectionId: brokerId,
              from: realisedWindowStart.toISOString(),
              to: realisedWindowEnd.toISOString(),
            })
          : Promise.resolve(null);
        const positionReadSequence = ++positionRequestSequence.current;
        const positionReadStartedAt = Date.now();
        const [executionResult, positionsResult, realisedReportResult] =
          await Promise.allSettled([
            brokerId ? loadTraderExecutionSnapshot(brokerId) : Promise.resolve(null),
            loadLiveAccountPositions(),
            realisedReportPromise,
          ]);

        const snapshot =
          executionResult.status === "fulfilled" ? executionResult.value : null;
        const positions =
          positionsResult.status === "fulfilled"
            ? positionsResult.value.positions
            : null;
        const realisedReport =
          realisedReportResult.status === "fulfilled"
            ? realisedReportResult.value
            : null;

        // Secondary read failures must never erase the last authoritative UI
        // snapshot. Keep the previous data on screen and let the existing
        // polling loops retry automatically.
        if (snapshot && selectedBrokerIdRef.current === brokerId) {
          setExecution(snapshot);
          setExecutionScopedBrokerId(brokerId || null);
        }
        applyPositionRead(positionReadSequence, positions, positionReadStartedAt);
        if (brokerId && realisedReport && selectedBrokerIdRef.current === brokerId) {
          setRealised24hReport({
            brokerConnectionId: brokerId,
            summary: realisedReport.summary,
            windowEnd: realisedWindowEnd.toISOString(),
            refreshFailed: false,
            positionSetAtWindowEnd,
          });
        } else if (brokerId && selectedBrokerIdRef.current === brokerId) {
          setRealised24hReport(previous => previous?.brokerConnectionId === brokerId
            ? { ...previous, refreshFailed: true }
            : previous);
        } else if (!brokerId) {
          setRealised24hReport(null);
        }

        if (snapshot && positions && selectedBrokerIdRef.current === brokerId) {
          emitActivityToasts(positions, snapshot);
        }

        const executionReadFailed = executionResult.status === "rejected";
        const positionsReadFailed = positionsResult.status === "rejected";
        const executionReadDegraded = Boolean(snapshot?.degradedFeeds.length);
        if (executionReadFailed || positionsReadFailed) {
          const failedFeed =
            executionReadFailed && positionsReadFailed
              ? "Recent activity and open position details"
              : executionReadFailed
                ? "Recent activity"
                : "Open position details";
          setActivityWarning(
            `${failedFeed} could not be refreshed. Existing data remains on screen when available. Start/Stop remains available, and the page will retry automatically.`,
          );
        } else if (executionReadDegraded) {
          setActivityWarning(
            `One execution feed is temporarily degraded (${snapshot!.degradedFeeds.join(", ").replaceAll("_", " ").toLowerCase()}). Available trade history remains visible and the page will retry automatically.`,
          );
        } else {
          setActivityWarning(null);
        }

      } catch (requestError) {
        // A failed authoritative refresh cannot preserve a prior STOPPED claim.
        setTerminal((previous) => previous ? { ...previous, sessionStateKnown: false } : previous);
        setError(mapApiError(requestError).message);
      } finally {
        tradingRefreshInFlight.current = false;
        if (showSpinner) setLoading(false);
      }
    },
    [user, emitActivityToasts, applyPositionRead],
  );

  // A refreshed auth profile object for the same user must not remount the
  // trading workspace skeleton. Identity changes still trigger initial loading.
  useEffect(() => {
    if (!user) return;
    void refreshTradingData(true);
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!user) return;
    const refresh = () => void refreshTradingData(false);
    const timer = window.setInterval(refresh, 4000);
    // A slow activity feed must not leave a previously verified state displayed
    // as current indefinitely. Unknown is neither RUNNING nor STOPPED.
    const freshnessTimer = window.setInterval(() => {
      if (positionSnapshotRef.current && Date.now() - positionSnapshotRef.current.startedAt > 10_000) {
        positionSnapshotRef.current = null;
        setPositionFeedStatus("STALE");
      }
      setRealised24hReport(previous => previous && !previous.refreshFailed && Date.now() - Date.parse(previous.windowEnd) > 15_000
        ? { ...previous, refreshFailed: true } : previous);
      if (Date.now() - sessionReadStartedAt.current > 15_000) {
        setTerminal((previous) => previous?.sessionStateKnown
          ? { ...previous, sessionStateKnown: false }
          : previous);
      }
    }, 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(freshnessTimer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user, refreshTradingData]);

  useEffect(() => {
    if (!automationOn) {
      setLiveScanTick(0);
      return;
    }
    const timer = window.setInterval(() => {
      setLiveScanTick((value) => value + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [automationOn]);

  useEffect(() => {
    if (!user || !automationOn) return;
    let disposed = false;

    const refreshTacticalStatus = async () => {
      if (tacticalRefreshInFlight.current) return;
      tacticalRefreshInFlight.current = true;
      try {
        const tacticalStatus = await api.request<unknown>(
          "/ai/external/vps-forex/m1-tactical/status",
        );
        if (!disposed && hasM1TacticalStatusUiShape(tacticalStatus)) {
          setM1TacticalStatus(tacticalStatus);
        }
      } catch {
        // Keep the latest valid tactical snapshot; the broader 4s refresh owns warnings.
      } finally {
        tacticalRefreshInFlight.current = false;
      }
    };

    void refreshTacticalStatus();
    const timer = window.setInterval(() => void refreshTacticalStatus(), 1000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [user, automationOn]);

  // Informational DEMO loss-pattern warnings. The owner uses Start/Stop to
  // control the AI session; this polling path never grants trading authority.
  useEffect(() => {
    if (!user || !automationOn || terminal?.session?.executionMode !== "FULL_AUTO" ||
        selectedBroker?.accountType !== "DEMO" ||
        selectedBroker?.brokerId !== "pepperstone-ctrader") {
      setPortfolioLossPause(null);
      setPortfolioLossPauseError(null);
      return;
    }
    let disposed = false;
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const current = await api.request<PortfolioLossPauseStatus>(
          "/ai/external/vps-forex/m1-tactical/portfolio-loss-pause",
        );
        if (!disposed) {
          setPortfolioLossPause(current);
          setPortfolioLossPauseError(null);
        }
      } catch {
        if (!disposed) setPortfolioLossPauseError(
          "The risk alert could not be refreshed. Server-side entry protections remain active.",
        );
      } finally {
        busy = false;
      }
    };
    void check();
    // Near-real-time account risk notification without changing the trading engine.
    const timer = window.setInterval(() => void check(), 4000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [user, automationOn, terminal?.session?.id,
      terminal?.session?.executionMode, selectedBroker?.id,
      selectedBroker?.accountType, selectedBroker?.brokerId]);

  // Strategy-specific after-fee loss diagnostics are read only and do not
  // interrupt trading or ask the owner for permission.
  useEffect(() => {
    if (!user || !automationOn || terminal?.session?.executionMode !== "FULL_AUTO" ||
        selectedBroker?.accountType !== "DEMO" ||
        selectedBroker?.brokerId !== "pepperstone-ctrader") {
      setStrategyLossAlerts(null);
      setStrategyLossAlertsError(null);
      return;
    }
    let disposed = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.request<StrategyLossBrakeOwnerStatus>(
          "/ai/external/vps-forex/m1-tactical/strategy-loss-alerts",
        );
        if (!disposed) {
          setStrategyLossAlerts(result);
          setStrategyLossAlertsError(null);
        }
      } catch {
        if (!disposed) setStrategyLossAlertsError(
          "Strategy restriction alerts could not be refreshed. Trading safety controls remain active.",
        );
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [user, automationOn, terminal?.session?.id, terminal?.session?.executionMode,
      selectedBroker?.id, selectedBroker?.accountType, selectedBroker?.brokerId]);


  // This user/account-scoped investigation is separate from core Start/Stop
  // and the fast 4-second status feed. Refresh every 30s; its failure must
  // neither disable trading controls nor retain stale "last hour" evidence.
  useEffect(() => {
    if (!user || !automationOn || m1TacticalStatus?.authorityMode !== "DEMO_FULL_AUTO") {
      setDemoEntryDiagnostic(null);
      return;
    }
    let disposed = false;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const evidence = await api.request<unknown>(
          "/ai/external/vps-forex/m1-tactical/entry-diagnostics",
        );
        if (!disposed) {
          setDemoEntryDiagnostic(
            hasDemoFocusedEntryDiagnosticUiShape(evidence) ? evidence : null,
          );
        }
      } catch {
        if (!disposed) setDemoEntryDiagnostic(null);
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [user, automationOn, m1TacticalStatus?.authorityMode, terminal?.session?.id]);

  useEffect(() => {
    if (!user) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") {
        void refreshTradingData(false);
      }
    };
    const refreshOnFocus = () => void refreshTradingData(false);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [user, refreshTradingData]);

  useEffect(() => {
    // A stale automation poll must not switch the chart back to a paused pair.
    if (!watchedInstruments.includes(chartInstrument)) {
      setChartInstrument(watchedInstruments[0]);
    }
  }, [watchedInstruments, chartInstrument]);

  useEffect(() => {
    if (!user || !marketBrokerConnectionId) return;

    // History is comparatively expensive and changes only when candles close.
    // Keep it authoritative but refresh it separately from the forming candle,
    // which is updated by the fast quote path below.
    if (paperChartPaused) {
      setChartLoading(false);
      return;
    }

    let cancelled = false;
    let firstLoad = true;
    let inFlight = false;
    const refreshChartHistory = async () => {
      if (inFlight) return;
      inFlight = true;
      if (firstLoad) setChartLoading(true);
      try {
        const snapshot = await loadMarketIntelligence({
          instrument: chartInstrument,
          timeframe: chartTimeframe,
          limit: 90,
          brokerConnectionId: marketBrokerConnectionId,
        });
        if (!cancelled && snapshot.instrument === chartInstrument && snapshot.timeframe === chartTimeframe && snapshot.candles.length) {
          setMarket((previous) => ({
            ...snapshot,
            chartBrokerConnectionId: marketBrokerConnectionId,
            candles: reconcileLiveCandles(
              previous?.chartBrokerConnectionId === marketBrokerConnectionId &&
                previous.instrument === snapshot.instrument &&
                previous?.timeframe === snapshot.timeframe
                ? previous.candles
                : [],
              snapshot.candles,
              snapshot.quote,
              chartTimeframe,
            ) as MarketCandleView[],
          }));
        }
      } catch {
        // Keep the previous explicitly labelled series until a valid replacement arrives.
      } finally {
        inFlight = false;
        if (!cancelled && firstLoad) {
          setChartLoading(false);
          firstLoad = false;
        }
      }
    };
    void refreshChartHistory();
    const timer = window.setInterval(() => void refreshChartHistory(), 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    user,
    marketBrokerConnectionId,
    selectedBroker?.brokerId,
    chartInstrument,
    chartTimeframe,
    paperChartPaused,
  ]);

  useEffect(() => {
    if (!user || !marketBrokerConnectionId) return;
    if (paperChartPaused) {
      return;
    }

    let cancelled = false;
    let inFlight = false;
    const refreshLiveQuote = async () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const quote = await loadLiveMarketQuote({
          instrument: chartInstrument,
          timeframe: chartTimeframe,
          brokerConnectionId: marketBrokerConnectionId,
        });
        if (cancelled) return;
        setMarket((previous) => {
          if (
            !previous ||
            previous.chartBrokerConnectionId !== marketBrokerConnectionId ||
            previous.instrument !== chartInstrument ||
            previous.timeframe !== chartTimeframe
          ) {
            return previous;
          }
          return {
            ...previous,
            status: quote.freshness,
            retrievedAt: new Date().toISOString(),
            quote,
            candles: mergeLiveQuoteIntoCandles(
              previous.candles,
              quote,
              chartTimeframe,
            ) as MarketCandleView[],
          };
        });
      } catch {
        // A missed quote must not erase valid history. The next 500 ms cycle
        // retries while the slower authoritative history refresh remains alive.
      } finally {
        inFlight = false;
      }
    };

    void refreshLiveQuote();
    const timer = window.setInterval(() => void refreshLiveQuote(), 500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    user,
    marketBrokerConnectionId,
    selectedBroker?.brokerId,
    chartInstrument,
    chartTimeframe,
    paperChartPaused,
  ]);

  useEffect(() => {
    if (!user) return;
    let disposed = false;
    const refreshPositions = async () => {
      if (positionsRefreshInFlight.current) return;
      positionsRefreshInFlight.current = true;
      const sequence = ++positionRequestSequence.current;
      const startedAt = Date.now();
      try {
        const next = await loadLiveAccountPositions();
        if (!disposed) applyPositionRead(sequence, next.positions, startedAt);
      } catch {
        if (!disposed) applyPositionRead(sequence, null);
        // Retain last-known positions and label them as stale.
      } finally {
        positionsRefreshInFlight.current = false;
      }
    };
    void refreshPositions();
    const timer = window.setInterval(() => {
      void refreshPositions();
    }, 2000);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refreshPositions();
    };
    const refreshOnFocus = () => void refreshPositions();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [user, applyPositionRead]);

  useEffect(() => {
    if (!pendingAutomationAction) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !togglingAutomation) {
        setPendingAutomationAction(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [pendingAutomationAction, togglingAutomation]);

  async function handleBrokerChange(nextId: string) {
    if (!user || !terminal?.sessionStateKnown || terminal.session ||
        !terminal.brokers.some((broker) => broker.id === nextId)) return;
    brokerPreferenceRef.current = { userId: user.id, brokerId: nextId };
    rememberBrokerPreference(user.id, nextId);
    setPendingAutomationAction(null);
    setExecution(null);
    setExecutionScopedBrokerId(null);
    setRealised24hReport(null);
    selectedBrokerIdRef.current = nextId;
    setSelectedBrokerId(nextId);
    setAllocation(null);
    setAllocationAmount("");
    try {
      const nextAllocation = await api.getCapitalAllocation(nextId);
      if (selectedBrokerIdRef.current !== nextId) return;
      setAllocation(nextAllocation);
      setAllocationWarning(null);
      setAllocationAmount(nextAllocation.allocatedCapital ?? "");
    } catch {
      if (selectedBrokerIdRef.current !== nextId) return;
      setAllocation(null);
      setAllocationWarning(
        "This broker is connected, but its AI capital allocation could not be loaded yet.",
      );
    }
  }

  async function saveAllocation() {
    if (!selectedBroker) {
      notify.warning("Connect a broker account first.");
      return;
    }
    if (!allocationAmount.trim()) {
      notify.warning("Enter the capital amount the AI may use.");
      return;
    }
    setSavingAllocation(true);
    setError(null);
    try {
      const next = await api.setCapitalAllocation({
        brokerConnectionId: selectedBroker.id,
        amount: allocationAmount.trim(),
      });
      setAllocation(next);
      setAllocationAmount(next.allocatedCapital ?? allocationAmount.trim());
      notify.success(
        `AI capital allocated: ${money(next.allocatedCapital, next.accountCurrency)}`,
      );
    } catch (requestError) {
      const message = mapApiError(requestError).message;
      setError(message);
      notify.error(message);
    } finally {
      setSavingAllocation(false);
    }
  }

  function requestAutomationAction() {
    if (!selectedBroker) {
      notify.warning("Connect a broker account first.");
      return;
    }
    if (!controlStateReady && !verifiedSessionExists) {
      notify.warning(
        "AI Trading controls are temporarily unavailable while risk protection and session status are being verified.",
      );
      return;
    }
    if (!controlStateReady && verifiedSessionExists) {
      stopTargetRef.current = terminal?.session?.id ?? null;
      setPendingAutomationAction("STOP");
      return;
    }
    if (riskProtectionResettable) {
      setPendingAutomationAction("RESET_RISK_PROTECTION");
      return;
    }
    if (automationSuspended) {
      stopTargetRef.current = terminal?.session?.id ?? null;
      setPendingAutomationAction("STOP");
      return;
    }
    if (endedRiskResetAvailable) {
      setPendingAutomationAction("RESET_RISK_PROTECTION_AND_START");
      return;
    }
    if (
      !automationOn &&
      (!allocation?.hasAllocation || !allocation.allocatedCapital)
    ) {
      notify.warning("Allocate capital before starting AI Trading.");
      return;
    }
    stopTargetRef.current = automationOn ? terminal?.session?.id ?? null : null;
    setPendingAutomationAction(automationOn ? "STOP" : "START");
  }

  async function confirmAutomationAction() {
    if (!pendingAutomationAction || !selectedBroker) return;
    const action = pendingAutomationAction;

    setTogglingAutomation(true);
    setError(null);
    try {
      if (action === "ENABLE_DEMO_AUTHORIZATION") {
        if (!demoAutomationCanActivate) {
          notify.warning(
            "DEMO broker automation can only be activated after the broker is connected and validated.",
          );
          setPendingAutomationAction(null);
          return;
        }
        const preparation = await prepareBrokerForAutomationStart(selectedBroker);
        if (!preparation.ready) {
          throw new Error(preparation.message);
        }
        notify.success(
          "Validated DEMO broker automation is ACTIVE. The existing AI session remains bound to this account; all model, economic and risk gates still apply.",
        );
      } else if (action === "RESET_RISK_PROTECTION") {
        if (!terminal?.session) {
          notify.warning("The paused AI session is no longer available.");
          setPendingAutomationAction(null);
          return;
        }

        const result = await resetDailyLossProtection(terminal.session.id);
        notify.success(
          `Risk protection reset from ${formatTimestamp(result.resetAt)}. AI Trading resumed with a fresh drawdown baseline. Historical P&L remains unchanged.`,
        );
      } else if (action === "RESET_RISK_PROTECTION_AND_START") {
        if (!allocation?.hasAllocation || !allocation.allocatedCapital) {
          notify.warning("Allocate capital before resetting protection and starting AI Trading.");
          setPendingAutomationAction(null);
          return;
        }

        const executionMode = startExecutionModeForBroker(selectedBroker);
        const preparation = await prepareBrokerForAutomationStart(selectedBroker);
        if (!preparation.ready) {
          setError(preparation.message);
          notify.error(preparation.message);
          setPendingAutomationAction(null);
          return;
        }

        const reset = await resetDailyLossProtectionForBroker(selectedBroker.id);
        await api.startTradingSession({
          brokerConnectionId: selectedBroker.id,
          executionMode,
        });
        notify.success(
          `Risk protection reset from ${formatTimestamp(reset.resetAt)} and AI Trading started with a fresh drawdown baseline. Historical P&L remains unchanged.`,
        );
      } else if (action === "STOP") {
        if (!terminal?.session) {
          notify.warning("No verified session is available. Refresh session status before stopping.");
          setPendingAutomationAction(null);
          return;
        }

        const confirmedSessionId = stopTargetRef.current;
        const fresh = await loadVerifiedTradingSession();
        if (!confirmedSessionId || !fresh.known || fresh.session?.id !== confirmedSessionId || terminal.session.id !== confirmedSessionId) {
          setTerminal((previous) => previous ? { ...previous, sessionStateKnown: false } : previous);
          throw new Error("Session state changed or could not be verified. Review the current session before trying Stop again.");
        }
        const result = await api.stopTradingSession(confirmedSessionId);
        // Do not claim a new session state until an authoritative post-stop read.
        setTerminal((previous) => previous ? { ...previous, sessionStateKnown: false } : previous);
        const summary = result.positionCloseSummary;

        // Keep the Stop UX in sync with the server-confirmed flatten immediately.
        // Only remove rows optimistically when the COMPLETE response proves that
        // every displayed position for this broker was part of the confirmed close.
        // Otherwise unresolved/manual-looking rows stay visible until the
        // authoritative positions endpoint says they are gone.
        if (summary.state === "COMPLETE" && summary.targetCount !== null) {
          positionAppliedSequence.current = ++positionRequestSequence.current;
          positionSnapshotRef.current = null;
          setPositionFeedStatus("STALE");
          setLivePositions((current) => {
            const brokerPositions = current.filter(
              (position) => position.brokerConnectionId === selectedBroker.id,
            );
            if (brokerPositions.length !== summary.targetCount) return current;
            return current.filter(
              (position) => position.brokerConnectionId !== selectedBroker.id,
            );
          });
        }

        // Refresh the positions resource directly after Stop instead of relying
        // solely on the broader workspace refresh, which can briefly retain its
        // pre-stop snapshot. A short second read absorbs provider persistence lag.
        const immediateSequence = ++positionRequestSequence.current;
        const immediateStartedAt = Date.now();
        try {
          const immediate = await loadLiveAccountPositions();
          const remainingForBroker = immediate.positions.filter(
            (position) => position.brokerConnectionId === selectedBroker.id,
          );
          const closureShouldBeComplete =
            summary.state === "COMPLETE" && summary.unresolvedCount === 0;

          if (!closureShouldBeComplete || remainingForBroker.length === 0) {
            applyPositionRead(immediateSequence, immediate.positions, immediateStartedAt);
          } else {
            applyPositionRead(immediateSequence, null);
            window.setTimeout(() => {
              const sequence = ++positionRequestSequence.current;
              const startedAt = Date.now();
              void loadLiveAccountPositions()
                .then((latest) => applyPositionRead(sequence, latest.positions, startedAt))
                .catch(() => applyPositionRead(sequence, null));
            }, 500);
          }
        } catch {
          applyPositionRead(immediateSequence, null);
          // The optimistic COMPLETE update above remains visible. The normal
          // polling loop will reconcile against the server on its next pass.
        }

        if (summary.state === "COMPLETE") {
          if (summary.closedCount > 0) {
            notify.success(
              "AI Trading stopped. " +
                summary.closedCount +
                " AI position" +
                (summary.closedCount === 1 ? "" : "s") +
                " confirmed closed.",
            );
          } else {
            notify.info(
              "AI Trading stopped. No AI-opened positions were open.",
            );
          }
        } else if (summary.state === "PARTIAL") {
          notify.warning(
            "AI Trading stopped. " +
              summary.closedCount +
              " of " +
              (summary.targetCount ?? "the") +
              " AI positions were confirmed closed; " +
              (summary.unresolvedCount ?? "some") +
              " require follow-up.",
          );
        } else {
          notify.warning(
            "AI Trading stopped, but position closure could not be verified. Check Positions & Activity now.",
          );
        }
      } else {
        if (!allocation?.hasAllocation || !allocation.allocatedCapital) {
          notify.warning("Allocate capital before starting AI Trading.");
          setPendingAutomationAction(null);
          return;
        }
        const executionMode = startExecutionModeForBroker(selectedBroker);
        const preparation = await prepareBrokerForAutomationStart(selectedBroker);
        if (!preparation.ready) {
          setError(preparation.message);
          notify.error(preparation.message);
          setPendingAutomationAction(null);
          return;
        }

        await api.startTradingSession({
          brokerConnectionId: selectedBroker.id,
          executionMode,
        });
        notify.success(
          selectedBroker.brokerId === "paper-broker"
            ? "Paper Trading started. Simulated funds only; no live broker funds are used."
            : selectedBroker.accountType === "DEMO"
              ? "AI Trading started against this broker's DEMO environment. No live funds are used."
              : "AI Trading started for the verified live account.",
        );
      }

      await refreshTradingData(false);
      setPendingAutomationAction(null);
    } catch (requestError) {
      const message = mapApiError(requestError).message;
      setError(message);
      notify.error(message);
    } finally {
      setTogglingAutomation(false);
    }
  }

  const aiOpenPositions = useMemo(() => {
    const rows = resolveAiOpenPositionRows({
        executionMode: terminal?.session?.executionMode ?? null,
        executionOpenPositions: execution?.openPositions ?? null,
        livePositions,
        paperBrokerConnectionId:
          terminal?.sessionBroker?.id ?? terminal?.primaryBroker?.id ?? null,
        paperBrokerName:
          terminal?.sessionBroker?.displayName ??
          terminal?.sessionBroker?.brokerName ??
          terminal?.primaryBroker?.displayName ??
          terminal?.primaryBroker?.brokerName ??
          null,
      });
    return positionFeedStatus === "CURRENT"
      ? rows
      : rows.map((row) => ({ ...row, markIsStale: true }));
  }, [execution?.openPositions, livePositions, terminal, positionFeedStatus]);

  async function closePositionNow(tradeId: string) {
    if (closingTradeId || closingAllPositions) return;
    setClosingTradeId(tradeId);
    setError(null);
    try {
      await api.request(
        `/execution/positions/${encodeURIComponent(tradeId)}/close`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
      notify.success(
        "Position close submitted and confirmed by the execution service.",
      );
      await refreshTradingData(false);
    } catch (requestError) {
      const message = mapApiError(requestError).message;
      setError(message);
      notify.error(message);
    } finally {
      setClosingTradeId(null);
    }
  }

  async function closeAllPositionsNow() {
    if (aiOpenPositions.length === 0 || closingTradeId || closingAllPositions)
      return;
    setClosingAllPositions(true);
    setError(null);
    try {
      const results = await api.request<
        Array<{ tradeId: string; closed: boolean; status: string }>
      >("/execution/positions/close-all", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const closedCount = results.filter((result) => result.closed).length;
      const unresolvedCount = results.length - closedCount;
      if (unresolvedCount === 0) {
        notify.success(
          `Closed ${closedCount} AI position${closedCount === 1 ? "" : "s"} successfully.`,
        );
      } else {
        notify.warning(
          `${closedCount} position${closedCount === 1 ? "" : "s"} closed; ${unresolvedCount} require reconciliation.`,
        );
      }
      await refreshTradingData(false);
    } catch (requestError) {
      const message = mapApiError(requestError).message;
      setError(message);
      notify.error(message);
    } finally {
      setClosingAllPositions(false);
    }
  }

  const recentClosedTrades = execution?.closedExecutions.slice(0, 10) ?? [];
  const latestClosedTrade = recentClosedTrades[0] ?? null;
  // Broker-scoped, broker-settled loss cluster advisory only. No model or
  // risk gate reads this result. Stop still requires the existing confirmation.
  const ownerDemoLossCluster =
    automationOn && terminal?.session?.executionMode === "FULL_AUTO" &&
    selectedBroker?.accountType === "DEMO" &&
    selectedBroker?.brokerId === "pepperstone-ctrader" &&
    selectedBroker?.id === executionScopedBrokerId &&
    execution?.degradedFeeds.includes("CLOSED_EXECUTIONS") !== true
      ? detectOwnerDemoLossCluster(execution?.closedExecutions ?? [])
      : null;
  const recentExecutionActivity = summarizeRecentExecutionActivity(
    execution?.recentExecutions ?? [],
  );
  const realisedExecutionWindow = summarizeRealisedExecutionWindow(
    execution?.closedExecutions ?? [],
    20,
  );
  const authoritative24hSummary =
    realised24hReport && realised24hReport.brokerConnectionId === selectedBroker?.id
      ? realised24hReport.summary
      : null;
  const verifiedEmptyCurrency = verifiedEmptyPnlCurrency(
    authoritative24hSummary, selectedBroker?.accountCurrency,
    allocation?.brokerConnectionId === selectedBroker?.id && !allocationWarning ? allocation?.accountCurrency : null,
  );
  const realisedCurrency =
    verifiedEmptyCurrency ?? authoritative24hSummary?.accountCurrency ??
    recentExecutionActivity.accountCurrency ??
    allocation?.accountCurrency;
  const realised24hNetPnl =
    verifiedEmptyCurrency ? "0" : authoritative24hSummary
      ? authoritative24hSummary.totalTrades > 0 && authoritative24hSummary.unresolvedPnlCount === 0 && authoritative24hSummary.accountCurrency
        ? authoritative24hSummary.netRealisedPnl : null
      : recentExecutionActivity.netRealisedPnl;
  const realised24hGrossProfit =
    authoritative24hSummary?.grossProfit ?? recentExecutionActivity.grossProfit;
  const realised24hGrossLoss =
    authoritative24hSummary?.grossLoss ?? recentExecutionActivity.grossLoss;
  // Explicit costs are authoritative only when the account-scoped 24h report
  // is available; execution rows cannot reliably reconstruct all broker fees.
  const realised24hExplicitCosts = authoritative24hSummary?.totalExplicitCosts ?? null;
  // All-in loss is the gross losing-trade P&L plus the explicit broker costs
  // across ALL closed trades. Compute with exact decimal strings, using only
  // the same authoritative 24h report to avoid mixing inconsistent windows.
  const realised24hAllInLoss = authoritative24hSummary
    ? sumDecimalStrings([
        authoritative24hSummary.grossLoss,
        authoritative24hSummary.totalExplicitCosts,
      ])
    : null;
  const realised24hAverageWin =
    authoritative24hSummary?.averageWin ?? recentExecutionActivity.averageWin;
  const realised24hAverageLoss =
    authoritative24hSummary?.averageLoss ?? recentExecutionActivity.averageLoss;
  const realised24hExpectancy =
    authoritative24hSummary?.expectancyPerTrade ?? recentExecutionActivity.expectancyPerTrade;
  const realised24hWins = authoritative24hSummary?.wins ?? recentExecutionActivity.wins;
  const realised24hLosses = authoritative24hSummary?.losses ?? recentExecutionActivity.losses;
  const realised24hClosedCount =
    authoritative24hSummary?.totalTrades ?? recentExecutionActivity.realisedTradeCount;
  const closedTradeHistoryHref = selectedBroker?.id
    ? `/trade/history?brokerConnectionId=${encodeURIComponent(selectedBroker.id)}`
    : "/trade/history";
  const recentWinRate =
    authoritative24hSummary?.winRate ??
    (recentExecutionActivity.realisedTradeCount > 0
      ? recentExecutionActivity.wins / recentExecutionActivity.realisedTradeCount
      : null);
  const realised24hProfitFactor = authoritative24hSummary
    ? Number(authoritative24hSummary.grossLoss) === 0 &&
      Number(authoritative24hSummary.grossProfit) > 0
      ? Number.POSITIVE_INFINITY
      : authoritative24hSummary.profitFactor
    : recentExecutionActivity.profitFactor;
  const profitFactorLabel =
    realised24hProfitFactor == null
      ? "—"
      : Number.isFinite(realised24hProfitFactor)
        ? realised24hProfitFactor.toFixed(2)
        : "∞";
  const averageLossDisplay = realised24hAverageLoss
    ? signedMoney(`-${realised24hAverageLoss}`, realisedCurrency)
    : "—";
  const positionDisplay = describeOpenPositionFeed(aiOpenPositions, positionFeedStatus);
  const positionCurrency = positionDisplay.currency;
  const totalUnrealisedPnl = positionDisplay.emptyConfirmed
    ? "0"
    : positionCurrency !== null
      ? sumDecimalStrings(aiOpenPositions.map((position) => position.unrealisedPnl))
      : null;
  const totalUnrealisedPnlUnavailable = totalUnrealisedPnl === null;
  const openPositionPnlLabel = positionDisplay.emptyConfirmed
    ? money("0", allocation?.accountCurrency)
    : aiOpenPositions.length === 0
      ? positionFeedStatus === "PENDING" ? "Checking positions" : "Positions unavailable"
      : positionCurrency === null
        ? "Mixed or unknown currencies"
        : totalUnrealisedPnlUnavailable
          ? "Awaiting complete broker marks"
          : `${positionDisplay.lastKnown ? "Last known · " : ""}${signedMoney(totalUnrealisedPnl, positionCurrency)}`;
  const tradeReadiness = deriveTradeReadinessUiState({
    automationOn,
    sessionStatusKnown: !sessionStatusUnverified,
    brokerAccountType: selectedBroker?.accountType ?? null,
    brokerId: selectedBroker?.brokerId ?? null,
    brokerAuthorizationStatus: selectedBroker?.authorizationStatus ?? null,
    scannerStatus: vpsScannerStatus,
    m1TacticalStatus,
    fastMarkState: fastMarkFeed.state,
    fallbackConfidence: displayedConfidence,
    fallbackThreshold: displayedConfidenceThreshold,
  });
  // Follow the AI focus when it changes, without flickering on every
  // one-second status refresh or hijacking manual inspection of another chart.
  // This is an UI-only change; focus cannot grant broker execution authority.
  useEffect(() => {
    if (!automationOn) {
      previousAiFocusRef.current = null;
      return;
    }
    const next = nextAiFocusedChartInstrument({
      aiFocus: tradeReadiness.instrument,
      previousAiFocus: previousAiFocusRef.current,
      watchedInstruments,
    });
    if (next) {
      previousAiFocusRef.current = next;
      setChartInstrument(next);
    }
  }, [automationOn, tradeReadiness.instrument, watchedInstruments]);

  const researchOnlyAiFocus = isResearchOnlyAiFocus({
    aiFocus: tradeReadiness.instrument,
    watchedInstruments,
  });
  const activeModelUi = deriveActiveModelUiState(m1TacticalStatus);
  const openPnlTone = positionDisplay.lastKnown || totalUnrealisedPnlUnavailable || totalUnrealisedPnl == null
    ? "neutral"
    : Number(totalUnrealisedPnl) < 0
      ? "negative"
      : Number(totalUnrealisedPnl) > 0
        ? "positive"
        : "neutral";
  const netPnlTone = realised24hNetPnl == null
    ? "neutral"
    : Number(realised24hNetPnl) < 0
      ? "negative"
      : Number(realised24hNetPnl) > 0
        ? "positive"
        : "neutral";
  const showDeveloperDiagnostics = false;

  if (restoring) {
    return <AiTraderLoading />;
  }

  if (!user) {
    return (
      <div style={{ padding: "3rem", maxWidth: "680px", margin: "0 auto" }}>
        <Card title="Not signed in">
          <p className="muted">Sign in to access AI Trading.</p>
          <Link href="/login" className="btn btn--primary mt-4">
            Go to login
          </Link>
        </Card>
      </div>
    );
  }

  if (loading) {
    return (
      <DashboardShell
        user={user}
        onLogout={logout}
        activeRoute="/trade"
        title="AI Trading"
      >
        <AiTraderLoading />
      </DashboardShell>
    );
  }

  const weekendMarketClosed =
    vpsScannerStatus?.marketSchedule.paused === true &&
    vpsScannerStatus.marketSchedule.reason === "WEEKEND";

  if (weekendMarketClosed) {
    return (
      <DashboardShell
        user={user}
        onLogout={logout}
        activeRoute="/trade"
        title="AI Trading"
      >
        <main className="ai-trader" data-testid="ai-trader-workspace">
          {automationOn && (portfolioLossPause?.active || strategyLossAlerts?.active) && (
            <div role="status" className="portfolio-brake-alert">
              <strong>Loss-pattern warning</strong>
              <p>Recent trading losses were detected. AI Trader remains under your Start/Stop control; no extra loss-streak approval is required.</p>
            </div>
          )}
          <MarketClosedState
            nextEligibleScanAt={vpsScannerStatus.marketSchedule.nextEligibleScanAt}
          />
        </main>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell
      user={user}
      onLogout={logout}
      activeRoute="/trade"
      title="AI Trading"
    >
      <main className={`ai-trader ai-trader--${traderView}`} data-testid="ai-trader-workspace">
        <OwnerDemoLossClusterNotice
          incident={ownerDemoLossCluster}
          brokerConnectionId={selectedBroker?.id ?? null}
          active={automationOn}
          deferAutoOpen={pendingAutomationAction !== null}
          onReviewStop={() => {
            stopTargetRef.current = terminal?.session?.id ?? null;
            setPendingAutomationAction("STOP");
          }}
        />
        <section className="ai-trader__hero">
          <div>
            <h1>AI Trader</h1>
            <p>Manage your trading account and track your results.</p>
          </div>
          <div className="ai-trader__hero-state" data-ai-state={aiVisualState}>
            <span>AI Trading</span>
            <MotionStatusOrb
              tone={
                aiVisualState === "error"
                  ? "error"
                  : aiVisualState === "blocked"
                    ? "warning"
                    : aiVisualState === "signal"
                      ? "info"
                      : automationSuspended
                        ? "warning"
                        : automationOn
                          ? "success"
                          : "neutral"
              }
              active={automationOn}
              label={`AI Trading ${sessionStatusUnverified ? "status unverified" : automationSuspended ? "paused" : endedRiskResetAvailable ? "protected by risk limit" : automationOn ? "running" : "stopped"}`}
            />
            <Badge
              variant={
                automationOn
                  ? "success"
                  : automationSuspended || endedRiskResetAvailable
                    ? "warning"
                    : "info"
              }
            >
              {sessionStatusUnverified
                ? "STATUS UNVERIFIED"
                : automationRiskSuspended
                ? "PAUSED · RISK LIMIT"
                : automationBrokerSuspended
                  ? "PAUSED · BROKER"
                  : endedRiskResetAvailable
                    ? "PROTECTED · RISK LIMIT"
                    : automationOn
                      ? "RUNNING"
                      : "STOPPED"}
            </Badge>
            {/* CONCURRENT ACCOUNT AUTHORITY: every open session is shown per
                account. DEMO and LIVE never share a status, a control or a
                position set; stopping one account never touches the other. */}
            {(terminal?.sessions ?? []).length > 0 && (
              <div className="flex flex-wrap items-center gap-2" data-testid="account-sessions">
                {(terminal?.sessions ?? []).map((accountSession) => {
                  const accountBroker = (terminal?.brokers ?? []).find(
                    (broker) => broker.id === accountSession.brokerConnectionId,
                  );
                  return (
                    <span
                      key={accountSession.id}
                      className="flex items-center gap-2 rounded-md border border-[var(--border)] px-2 py-1 text-xs"
                      data-testid={`account-session-${accountSession.id}`}
                    >
                      <Badge variant={accountSession.status === "ACTIVE" ? "success" : "warning"}>
                        {accountBroker?.accountType === "LIVE" ? "LIVE" : "DEMO"} ·{" "}
                        {accountSession.status}
                      </Badge>
                      <span className="text-[var(--muted-foreground)]">
                        {accountBroker?.brokerName ?? accountSession.brokerConnectionId}
                      </span>
                    </span>
                  );
                })}
              </div>
            )}
            {selectedBroker?.brokerId === "paper-broker" && (
              <Badge variant="warning">PAPER</Badge>
            )}
          </div>
        </section>

        <section className="ai-getting-started" aria-label="Getting started with AI Trading">
          <div>
            <strong>New to AI Trading?</strong>
            <p>Choose Simple Mode for the essentials. Connect or select your account, review capital and risk settings, then learn how the AI session works. Practice with a simulated account before considering real-money trading.</p>
          </div>
          <Link href="/help" prefetch={false} className="btn btn--secondary btn--sm">Open user guide</Link>
        </section>
        <div className="trade-help-line">
          <div className="simple-trader-mode" role="group" aria-label="Trader view">
            <button type="button" aria-pressed={traderView === "simple"} onClick={() => chooseTraderView("simple")}><span aria-hidden="true">✧</span> Simple Mode</button>
            <button type="button" aria-pressed={traderView === "professional"} onClick={() => chooseTraderView("professional")}><span aria-hidden="true">▥</span> Professional Mode</button>
          </div>
          <TradingHelp topic="view" />
        </div>
        <section className="ai-live-notices" aria-label="Trading notices" tabIndex={0}>
        {automationOn && (portfolioLossPause?.active || strategyLossAlerts?.active) && (
          <div role="status" className="portfolio-brake-alert">
            <strong>Loss-pattern warning</strong>
            <p>Recent losses were detected. Trading continues when a valid opportunity qualifies. Use Stop Trading if you want the AI to stop.</p>
          </div>
        )}

        {hasAccountDailyLossControls && selectedBroker && (
          <DailyLossProtectionNotice
            brokerConnectionId={selectedBroker.id}
            accountType={selectedBroker.accountType === "LIVE" ? "LIVE" : "DEMO"}
            livePolicySettings={selectedBroker.brokerId === "pepperstone-ctrader" && selectedBroker.accountType === "LIVE"
              ? <AccountLiveRiskPolicy brokerConnectionId={selectedBroker.id} />
              : null}
          />
        )}
        {selectedBroker?.brokerId === "pepperstone-ctrader" &&
          selectedBroker.accountType === "LIVE" && user && <ApgStatusPanel key={`apg:${user.id}:${selectedBroker.id}`} brokerConnectionId={selectedBroker.id} />}
        {selectedBroker?.brokerId === "pepperstone-ctrader" && user && (
          <AdaptiveTradingIntelligencePanel
            key={`ati:${user.id}:${selectedBroker.id}`}
            brokerConnectionId={selectedBroker.id}
            accountType={
              selectedBroker.accountType === "LIVE" ? "LIVE" : "DEMO"
            }
          />
        )}
        {!(automationOn && (portfolioLossPause?.active || strategyLossAlerts?.active)) && !error && !terminal?.controlWarnings.length && !automationProtectionMessage && !allocationWarning && !activityWarning && !automationRuntimeWarning && selectedBroker?.brokerId !== "paper-broker" && !hasAccountDailyLossControls && (
          <p className="ai-live-notices__empty">No current trading notices.</p>
        )}
        {error && <Alert variant="error">{error}</Alert>}
        {terminal?.controlWarnings.map((warning) => (
          <Alert key={warning} variant="warning">
            {warning}
          </Alert>
        ))}
        {automationProtectionMessage && (
          <Alert variant="warning">
            {automationProtectionMessage}{" "}
            {dailyLossSuspension && hasAccountDailyLossControls
              ? "Use the account’s daily-loss notice to see actions the server allows."
              : riskProtectionResettable
              ? "New AI entries are blocked. Use Review Risk Protection to choose Reset & Continue or Keep Session Paused."
              : automationSuspended
                ? "New AI entries are blocked. This suspension is not eligible for a risk reset; you may explicitly end the paused session and request closure of its AI-opened positions."
                : endedRiskResetAvailable
                  ? "Use Review Risk Protection to choose Reset & Start AI Trading or Keep Protection Active."
                  : "AI Trading remains protected unless the server confirms a valid reset."}
          </Alert>
        )}
        {allocationWarning && (
          <Alert variant="warning">{allocationWarning}</Alert>
        )}
        {activityWarning && <Alert variant="warning">{activityWarning}</Alert>}
        {automationRuntimeWarning && (
          <Alert variant="warning">{automationRuntimeWarning}</Alert>
        )}
        {selectedBroker?.brokerId === "paper-broker" && (
          <Alert variant="info">
            <div className="ai-paper-mode-copy">
              <strong>Paper Trading · simulated funds.</strong>
              <span>
                AI decisions, position management and performance are being exercised
                without placing orders against live broker funds.
              </span>
            </div>
          </Alert>
        )}

        </section>

        {loading && !terminal ? (
          <Card title="Loading AI Trader">
            <LoadingSpinner text="Loading broker, allocation and trading activity…" />
          </Card>
        ) : (
          <>
            {traderView === "simple" && (
              <SimpleTraderOverview
                broker={selectedBroker}
                sessionKnown={terminal?.sessionStateKnown === true}
                session={terminal?.session ?? null}
                controlsVerified={controlStateReady}
                protectionMessage={automationProtectionMessage}
                runtimeWarning={automationRuntimeWarning}
                brokerAuthorizationRequired={demoAutomationNeedsActivation}
                allocation={allocationWarning ? null : allocation}
                report={realised24hReport}
                lastEngineEvaluationAt={vpsScannerStatus?.lastEvaluatedAt ?? null}
                sessionRuntime={automationRuntime}
                positions={aiOpenPositions}
                positionFeedStatus={positionFeedStatus}
                positionReadAt={positionReadAt}
                paperExecutionScope={executionScopedBrokerId}
                formatMoney={money}
                formatSignedMoney={signedMoney}
                formatTimestamp={formatTimestamp}
                sumDecimalStrings={sumDecimalStrings}
                historyHref={closedTradeHistoryHref}
              />
            )}
            <section
              className="ai-kpi-grid"
              data-testid="ai-financial-overview"
              aria-label="AI trading financial overview"
            >
              <FinancialKpi
                label="Equity"
                helpTopic="equity"
                loading={!allocation && !allocationWarning}
                value={money(allocation?.brokerEquity, allocation?.accountCurrency)}
                hint="Current broker account equity"
              />
              <FinancialKpi
                label="AI Allocation"
                helpTopic="allocationMetric"
                loading={!allocation && !allocationWarning}
                value={money(allocation?.allocatedCapital, allocation?.accountCurrency)}
                hint={`${money(allocation?.availableCapital, allocation?.accountCurrency)} available · ${money(allocation?.committedCapital, allocation?.accountCurrency)} in use`}
              />
              <FinancialKpi
                label="24h Net P&L"
                helpTopic="realised"
                loading={!realised24hReport && !execution && !activityWarning}
                value={authoritative24hSummary && isExactZero(realised24hNetPnl) && realisedCurrency && /^[A-Z]{3}$/.test(realisedCurrency) ? formatVerifiedZero(realisedCurrency) : signedMoney(realised24hNetPnl, realisedCurrency)}
                hint={`${realised24hWins} wins · ${realised24hLosses} losses`}
                tone={netPnlTone}
              />
              <FinancialKpi
                label="Open P&L"
                helpTopic="openPnl"
                loading={positionFeedStatus === "PENDING"}
                value={openPositionPnlLabel}
                hint={positionDisplay.countLabel}
                tone={openPnlTone}
              />
            </section>

            <section
              id="simple-account-controls"
              className="ai-control-deck"
              aria-label="AI trading controls"
            >
              <Card className="ai-control-card ai-control-card--broker">
                <div className="trade-help-line"><span className="ai-control-card__label">Broker account</span><TradingHelp topic="account" /></div>
                {terminal?.brokers.length ? (
                  <>
                    <select
                      className="input"
                      value={selectedBroker?.id ?? ""}
                      onChange={(event) =>
                        void handleBrokerChange(event.target.value)
                      }
                      aria-label="Broker account"
                      disabled={automationOn || automationSuspended || !terminal.sessionStateKnown || Boolean(terminal.session)}
                    >
                      <option value="" disabled>Select a broker account</option>
                      {terminal.brokers.map((broker) => (
                        <option key={broker.id} value={broker.id}>
                          {broker.displayName || broker.brokerName} ·{" "}
                          {broker.accountType}
                        </option>
                      ))}
                    </select>
                    <div className="ai-control-card__meta">
                      <Badge
                        variant={
                          selectedBroker?.status === "CONNECTED"
                            ? "success"
                            : "warning"
                        }
                      >
                        {selectedBroker?.status ?? "Not connected"}
                      </Badge>
                      <span>{selectedBroker?.accountType ?? "—"}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <strong>No broker connected</strong>
                    <Link
                      href="/onboarding/broker"
                      className="btn btn--primary btn--sm mt-4"
                    >
                      Connect broker
                    </Link>
                  </>
                )}
                <div className="ai-control-card__allocation-section" role="group" aria-label="Capital allocation for selected broker">
                <div className="trade-help-line"><span className="ai-control-card__label">
                  AI capital allocation
                </span><TradingHelp topic="allocation" /></div>
                <div className="ai-allocation-row">
                  <Input
                    aria-label="AI capital allocation amount"
                    inputMode="decimal"
                    value={allocationAmount}
                    onChange={(event) =>
                      setAllocationAmount(event.target.value)
                    }
                    placeholder={formatFixedDecimal(
                      allocation?.brokerEquity,
                      2,
                    )}
                    disabled={
                      !selectedBroker ||
                      savingAllocation ||
                      automationOn ||
                      automationSuspended
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    loading={savingAllocation}
                    disabled={
                      !selectedBroker ||
                      automationOn ||
                      automationSuspended
                    }
                    onClick={() => void saveAllocation()}
                  >
                    Allocate
                  </Button>
                </div>
                <span className="ai-control-card__hint">
                  Shared across multiple AI trades. Available now:{" "}
                  {money(
                    allocation?.availableCapital,
                    allocation?.accountCurrency,
                  )}
                  {automationSuspended
                    ? " · Allocation is locked while this AI session is suspended."
                    : endedRiskResetAvailable
                      ? " · You may adjust this allocation while stopped; restarting still requires an explicit risk reset."
                      : ""}
                </span>
                </div>
              </Card>

              <Card className="ai-control-card ai-control-card--automation">
                <div className="ai-overview-card ai-session-inline" aria-label="Trading session">
                  <span className="ai-control-card__label">AI session</span>
                  <strong>{!terminal?.sessionStateKnown ? "Checking" : (terminal.session?.status ?? "STOPPED")}</strong>
                </div>
                <div className="ai-control-card__status-row">
                  <div className="trade-help-line"><span className="ai-control-card__label">AI Trading</span><TradingHelp topic="session" /></div>
                  <Badge
                    variant={
                      demoAutomationNeedsActivation
                        ? "warning"
                        : automationOn
                          ? "success"
                          : automationSuspended || endedRiskResetAvailable
                            ? "warning"
                            : "info"
                    }
                  >
                    {sessionStatusUnverified
                      ? "Session status unverified"
                      : demoAutomationNeedsActivation
                      ? "Broker authorization required"
                      : automationRiskSuspended
                      ? "Paused by risk protection"
                      : automationBrokerSuspended
                        ? "Paused by broker"
                        : endedRiskResetAvailable
                          ? "Risk protection active"
                          : automationOn
                            ? "Running"
                            : "Stopped"}
                  </Badge>
                </div>
                {demoAutomationNeedsActivation ? (
                  <Alert variant="warning">
                    <strong>AI session running, but DEMO broker authorization is inactive.</strong>{" "}
                    The broker is connected but has not granted ACTIVE automation
                    authority. New positions cannot open until you explicitly
                    authorize this validated DEMO connection.
                    {demoAutomationCanActivate ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={togglingAutomation || !controlStateReady}
                        onClick={() => setPendingAutomationAction("ENABLE_DEMO_AUTHORIZATION")}
                      >
                        Enable DEMO automation
                      </Button>
                    ) : (
                      <span>
                        The broker&apos;s current authorization requires separate
                        validation or reconnection before a new DEMO activation
                        request can be made.
                      </span>
                    )}
                  </Alert>
                ) : null}
                <Button
                  type="button"
                  variant={
                    riskProtectionResettable || endedRiskResetAvailable
                      ? "primary"
                      : automationSuspended || automationOn
                        ? "danger"
                        : "primary"
                  }
                  size="lg"
                  block
                  className="ai-automation-action"
                  aria-label={
                    sessionStatusUnverified
                      ? "Verifying AI session"
                      : !controlStateReady && verifiedSessionExists
                        ? "Stop AI Trading"
                    : riskProtectionResettable
                      ? "Review risk protection and choose whether to reset and continue"
                      : endedRiskResetAvailable
                        ? "Review risk protection and choose whether to reset and start AI Trading"
                        : automationSuspended
                          ? "End paused AI session and close AI positions"
                          : automationOn
                            ? "Stop AI Trading"
                            : "Start AI Trading"
                  }
                  disabled={
                    !selectedBroker ||
                    (!controlStateReady && !verifiedSessionExists) ||
                    togglingAutomation
                  }
                  onClick={requestAutomationAction}
                >
                  {sessionStatusUnverified
                    ? "Verifying AI session…"
                    : !controlStateReady && verifiedSessionExists
                      ? "Stop AI Trading"
                    : riskProtectionResettable
                    ? "Reset Risk Protection & Resume AI"
                    : endedRiskResetAvailable
                      ? "Reset Risk Protection & Start AI"
                      : automationSuspended
                        ? "End AI Session & Close Positions"
                        : togglingAutomation
                          ? automationOn
                            ? "Stopping…"
                            : "Starting…"
                          : automationOn
                            ? "Stop AI Trading"
                            : "Start AI Trading"}
                </Button>
                {selectedBroker?.accountType === "LIVE" ? (
                  <LiveSessionTelemetry
                    brokerConnectionId={selectedBroker.id}
                    sessionKnown={terminal?.sessionStateKnown === true}
                    session={terminal?.session ?? null}
                    runtime={automationRuntime}
                    refreshFailed={Boolean(automationRuntimeWarning)}
                  />
                ) : null}
                <details className="ai-dashboard-details ai-control-advanced">
                  <summary>Trading diagnostics</summary>
                  <div className="ai-dashboard-details__body">
                {m1TacticalStatus?.demoEntryInstruments?.length ? (
                  <div className="ai-control-card__focus" role="status">
                    <strong>Focused DEMO trading:</strong>{" "}
                    {m1TacticalStatus.demoEntryInstruments.join(" · ")}
                    {m1TacticalStatus.researchOnlyInstruments?.length ? (
                      <small>
                        Research only:{" "}
                        {m1TacticalStatus.researchOnlyInstruments.join(" · ")}.
                        No new DEMO entries on these pairs.
                      </small>
                    ) : null}
                  </div>
                ) : null}
                {m1TacticalStatus?.advisoryAlternatePilot?.enabled && (
                  <div className="ai-control-card__focus" aria-label="Reversal and early-transition DEMO trading trial" role="status">
                    <strong>
                      Reversal + early-transition DEMO trial ·{" "}
                      {m1TacticalStatus.advisoryAlternatePilot.activeNow
                        ? "ENTRY WINDOW OPEN"
                        : "OUTSIDE ENTRY WINDOW"}
                    </strong>
                    <small>
                      {m1TacticalStatus.advisoryAlternatePilot.exactBroker} ·{" "}
                      Routes: {m1TacticalStatus.advisoryAlternatePilot.allowedRoutes
                        .map((route) => route.replaceAll("_", " ").toLowerCase())
                        .join(" · ")}.
                    </small>
                    <small>
                      Trial begins{" "}
                      {new Date(m1TacticalStatus.advisoryAlternatePilot.startsAt).toLocaleString(
                        "en-GH", {
                          timeZone: "Africa/Accra", weekday: "short", day: "numeric",
                          month: "short", hour: "numeric", minute: "2-digit",
                        },
                      )}{" "}
                      {m1TacticalStatus.advisoryAlternatePilot.endsAt === null
                        ? "Ghana time. Continuous trial — no scheduled expiry."
                        : "Ghana time; closes " + new Date(
                            m1TacticalStatus.advisoryAlternatePilot.endsAt,
                          ).toLocaleString("en-GH", {
                            timeZone: "Africa/Accra", weekday: "short", day: "numeric",
                            month: "short", hour: "numeric", minute: "2-digit",
                          }) + " Ghana time."}
                    </small>
                    <small>
                      {m1TacticalStatus.advisoryAlternatePilot.maxEntries === null
                        ? "No cumulative trade-count limit for this DEMO evidence trial;"
                        : "At most " + m1TacticalStatus.advisoryAlternatePilot.maxEntries +
                          " new trial entries across the window;"}{" "}
                      up to{" "}
                      {m1TacticalStatus.advisoryAlternatePilot.maxLot.toFixed(2)} lots
                      per qualified entry, not a guaranteed or minimum size.
                      Normal account margin, stop-loss risk and broker admission still apply.
                    </small>
                    <small>
                      An open entry window does not mean a trade has qualified or been placed.
                      Check “Why no new trades?” for recent scanner and broker decisions.
                    </small>
                  </div>
                )}
                {automationOn && m1TacticalStatus?.counterDemoPilot?.enabled && (
                  <div className="ai-control-card__focus" aria-label="Independent COUNTER DEMO pilot status">
                    <strong>
                      COUNTER demo pilot ·{" "}
                      {m1TacticalStatus.counterDemoPilot.activeNow ? "ACTIVE" : "OUTSIDE ENTRY WINDOW"}
                    </strong>
                    <small>
                      {m1TacticalStatus.counterDemoPilot.exactBroker} · Up to{" "}
                      {m1TacticalStatus.counterDemoPilot.maxLot.toFixed(2)} lots
                      per qualifying entry, never a forced minimum ·{" "}
                      {m1TacticalStatus.counterDemoPilot.maxEntries} entry limit ·
                      New entries stop at{" "}
                      {new Date(m1TacticalStatus.counterDemoPilot.endsAt).toLocaleTimeString(
                        "en-GH", { timeZone: "Africa/Accra", hour: "numeric", minute: "2-digit" },
                      )}{" "}
                      Ghana time.
                    </small>
                    <small>
                      Actual lot size remains limited by the demo allocation,
                      stop-loss risk, spread, available margin and broker execution checks.
                    </small>
                    {m1TacticalStatus.counterDemoPilot.activeNow &&
                      m1TacticalStatus.latestDecision?.planBRegime === "ROLLOVER_RISK" && (
                        <small>
                          Latest model decision: rollover risk. Trading may be held
                          while spreads and after-cost expectancy are unfavorable.
                        </small>
                      )}
                  </div>
                )}
                {automationOn && demoEntryDiagnostic?.scope === "ACTIVE_CTRADER_DEMO" && (
                  <div className="ai-control-card__diagnosis" role="region" aria-label="Why no new DEMO trades" tabIndex={0}>
                    <strong>Why no new trades? · Last 60 minutes</strong>
                    <small>
                      {demoEntryDiagnostic.evaluatedDecisions} M1 checks ·{" "}
                      {demoEntryDiagnostic.candidateDecisions} directional checks ·{" "}
                      {demoEntryDiagnostic.brokerAuthorizedDecisions} broker-authorized ·{" "}
                      {demoEntryDiagnostic.executionSucceeded} executed
                    </small>
                    {demoEntryDiagnostic.operatingState === "SCANNING_NO_APPROVED_ENTRY" && (
                      <small className="ai-control-card__diagnosis-alert" role="status">
                        Scanning is active, but no proposed entry earned broker permission in
                        the last 60 minutes. Session active{" "}
                        {Math.floor(demoEntryDiagnostic.sessionAgeMinutes / 60)}h{" "}
                        {demoEntryDiagnostic.sessionAgeMinutes % 60}m.
                      </small>
                    )}
                    {demoEntryDiagnostic.operatingState === "STALE_SCAN_EVIDENCE" && (
                      <small className="ai-control-card__diagnosis-alert" role="status">
                        No fresh M1 trading decisions for{" "}
                        {Math.floor((demoEntryDiagnostic.lastDecisionAgeSeconds ?? 0) / 60)} minutes.
                        cTrader quotes or the scanner may be delayed. The setup counts above are
                        from earlier in the hour, not proof of a live signal. New entries require
                        fresh broker prices and normal model and risk approval.
                      </small>
                    )}
                    {demoEntryDiagnostic.operatingState === "NO_RECENT_SCANS" && (
                      <small className="ai-control-card__diagnosis-alert" role="status">
                        The session is active, but no recent market decisions were recorded.
                        Check the scanner and market-feed diagnostics.
                      </small>
                    )}
                    {demoEntryDiagnostic.operatingState === "NO_RECENT_CANDIDATES" && (
                      <small>
                        Markets are being scanned, but no trade-shaped setups formed in this
                        period.
                      </small>
                    )}
                    {demoEntryDiagnostic.candidateDecisions > 0 && (
                      <small>
                        Entry qualification: {demoEntryDiagnostic.planBAdmittedDecisions}{" "}
                        passed Plan B admission · {demoEntryDiagnostic.primaryPathDecisions}{" "}
                        reached the primary path ·{" "}
                        {demoEntryDiagnostic.primaryReliabilityVetoDecisions} primary
                        checks held by weak recent performance ·{" "}
                        {demoEntryDiagnostic.eligibleFallbackProbationVetoDecisions}{" "}
                        fallback checks held in probation.
                      </small>
                    )}
                    {demoEntryDiagnostic.planBReversalTimingHeldDecisions > 0 && (
                      <small className="ai-control-card__diagnosis-alert" role="status">
                        Plan B admitted reversals that M1 did not independently confirm in{" "}
                        {demoEntryDiagnostic.planBReversalTimingHeldDecisions} model checks.
                        M1 abstained in{" "}
                        {demoEntryDiagnostic.planBReversalM1AbstainedDecisions} of those checks.
                        These are repeated evaluations, not missed broker orders.
                      </small>
                    )}
                    {demoEntryDiagnostic.planBAdmittedM1ContinuationRouteMismatchDecisions >
                      0 && (
                      <small className="ai-control-card__diagnosis-alert" role="status">
                        Plan B admitted a reversal or early transition while M1 saw a
                        same-direction trend continuation in{" "}
                        {demoEntryDiagnostic.planBAdmittedM1ContinuationRouteMismatchDecisions}{" "}
                        checks. Their entry timing labels disagreed, so the execution
                        gate held the setups. Repeated model checks, not missed broker orders.
                      </small>
                    )}
                    {demoEntryDiagnostic.rolloverRegimeDecisions > 0 && (
                      <small>
                        Rollover-risk conditions were detected in{" "}
                        {demoEntryDiagnostic.rolloverRegimeDecisions} model checks.
                        New orders still require normal market conditions, broker spreads,
                        model agreement and risk approval.
                      </small>
                    )}
                    {demoEntryDiagnostic.leadingBlockers.length ? (
                      <small>
                        Frequent reasons among proposed entries:{" "}
                        {demoEntryDiagnostic.leadingBlockers
                          .map((reason) => `${reason.label} (${reason.count})`)
                          .join(" · ")}
                      </small>
                    ) : (
                      <small>
                        {demoEntryDiagnostic.evaluatedDecisions === 0
                          ? "No M1 decisions have been recorded for this account in the current period."
                          : "No leading model admission blocker is available for this period."}
                      </small>
                    )}
                    {demoEntryDiagnostic.leadingPlanBReasons.length > 0 && (
                      <small>
                        Plan B admission checks missed:{" "}
                        {demoEntryDiagnostic.leadingPlanBReasons
                          .map((reason) => `${reason.label} (${reason.count})`)
                          .join(" · ")}
                      </small>
                    )}
                    <small>
                      Counts reflect repeated minute-by-minute checks, not independently qualified
                      trade opportunities. Only DEMO entry-enabled pairs are counted
                      {m1TacticalStatus?.demoEntryInstruments?.length
                        ? ` (${m1TacticalStatus.demoEntryInstruments.length} currently enabled)`
                        : ""}.
                      Reasons may overlap. No risk or commission check is bypassed.
                    </small>
                  </div>
                )}
                  </div>
                </details>
                <span className="ai-control-card__hint">
                  {riskProtectionResettable
                    ? `${automationSuspensionMessage ?? "Risk protection paused AI Trading."} No new positions will open until you choose to reset and continue or leave the session paused.`
                    : automationSuspended
                      ? `${automationSuspensionMessage ?? "AI Trading is paused."} No new positions will open. Existing positions remain under their configured broker protections.`
                      : endedRiskResetAvailable
                        ? `${endedRiskResetMessage ?? "Risk protection is active."} No new session will start unless you choose Reset & Start AI Trading.`
                        : automationOn
                          ? "AI Trading may open and manage positions within your allocation. Stop requires confirmation and closes AI-opened positions."
                          : "AI Trading cannot create new positions while stopped."}
                </span>
              </Card>
            </section>

            <section className="ai-production-overview" aria-label="AI trading at a glance">
              <TradeReadinessGauge
                {...tradeReadiness}
                scanFrame={liveScanFrame}
                lastRunAt={m1TacticalStatus?.lastRunAt ?? null}
                entryDiagnostic={automationOn ? demoEntryDiagnostic : null}
              />
              <section className="ai-performance-panel" aria-labelledby="recent-performance-title">
                <div className="ai-performance-panel__head">
                  <div>
                    <p className="workspace-hero__eyebrow">Realized results</p>
                    <div className="trade-help-line"><h2 id="recent-performance-title">Recent Performance</h2><TradingHelp topic="performance" /></div>
                  </div>
                  <div className="ai-performance-panel__head-actions">
                    <Badge variant={netPnlTone === "negative" ? "error" : netPnlTone === "positive" ? "success" : "info"}>
                      {realised24hClosedCount} closed · 24h
                    </Badge>
                    <Link href={closedTradeHistoryHref} prefetch={false} className="ai-performance-panel__header-link">
                      View all
                    </Link>
                  </div>
                </div>
                <div className="ai-performance-panel__stats">
                  <div className="ai-performance-panel__money-stat">
                    <span>Total loss · 24h</span>
                    <strong className={Number(realised24hGrossLoss ?? 0) > 0 ? "is-negative" : ""}>
                      {realised24hGrossLoss == null
                        ? "—"
                        : money(
                            Number(realised24hGrossLoss) > 0
                              ? `-${realised24hGrossLoss}`
                              : realised24hGrossLoss,
                            realisedCurrency,
                          )}
                    </strong>
                    <small>{realised24hLosses} losing trade{realised24hLosses === 1 ? "" : "s"}</small>
                    <div className="ai-performance-panel__stat-divider" aria-hidden="true" />
                    <div className="ai-performance-panel__secondary-stat">
                      <span>Total costs · 24h</span>
                      <strong className={Number(realised24hExplicitCosts ?? 0) > 0 ? "is-negative" : ""}>
                        {realised24hExplicitCosts == null
                          ? "—"
                          : money(
                              Number(realised24hExplicitCosts) > 0
                                ? `-${realised24hExplicitCosts}`
                                : realised24hExplicitCosts,
                              realisedCurrency,
                            )}
                      </strong>
                      <small>
                        {authoritative24hSummary
                          ? "Commission and financing; spread is already included in trade P&L"
                          : "Cost detail awaits the authoritative 24h trade report"}
                      </small>
                    </div>
                  </div>
                  <div className="ai-performance-panel__win-rate">
                    <span>24h win rate</span>
                    <strong>
                      {recentWinRate == null ? "—" : `${(recentWinRate * 100).toFixed(0)}%`}
                    </strong>
                    <small>
                      Net {signedMoney(realised24hNetPnl, realisedCurrency)} · trade-count rate
                    </small>
                    <div className="ai-performance-panel__stat-divider" aria-hidden="true" />
                    <div className="ai-performance-panel__secondary-stat">
                      <span>Total loss including costs · 24h</span>
                      <strong className={`ai-performance-panel__all-in-loss ${Number(realised24hAllInLoss ?? 0) > 0 ? "is-negative" : Number(realised24hAllInLoss ?? 0) < 0 ? "is-positive" : ""}`}>
                        {realised24hAllInLoss == null
                          ? "—"
                          : money(
                              Number(realised24hAllInLoss) > 0
                                ? `-${realised24hAllInLoss}`
                                : Number(realised24hAllInLoss) < 0
                                  ? realised24hAllInLoss.replace(/^-/, "")
                                  : realised24hAllInLoss,
                              realisedCurrency,
                            )}
                      </strong>
                      <small>Gross trading losses plus commission and financing; no double-counting</small>
                    </div>
                  </div>
                  <div className="ai-performance-panel__money-stat">
                    <span>Total profit · 24h</span>
                    <strong className={Number(realised24hGrossProfit ?? 0) > 0 ? "is-positive" : ""}>
                      {signedMoney(realised24hGrossProfit, realisedCurrency)}
                    </strong>
                    <small>{realised24hWins} profitable trade{realised24hWins === 1 ? "" : "s"}</small>
                    <div className="ai-performance-panel__stat-divider" aria-hidden="true" />
                    <div className="ai-performance-panel__secondary-stat">
                      <span>Actual net P&L · 24h</span>
                      <strong className={netPnlTone === "negative" ? "is-negative" : netPnlTone === "positive" ? "is-positive" : ""}>
                        {signedMoney(realised24hNetPnl, realisedCurrency)}
                      </strong>
                      <small>Gross profit less losses and recorded broker costs</small>
                    </div>
                  </div>
                </div>
                <RealisedPnlMiniChart
                  trades={execution?.closedExecutions ?? []}
                  currency={realisedCurrency}
                />
                <section className="ai-performance-quality" aria-label="Realized profit quality">
                  <div className="ai-performance-quality__head">
                    <div>
                      <div className="trade-help-line"><span>Profit quality</span><TradingHelp topic="profitQuality" /></div>
                      <small>Trailing 24-hour realized trades</small>
                    </div>
                    <b>{realised24hClosedCount} closed</b>
                  </div>
                  <div className="ai-performance-quality__grid">
                    <div>
                      <span>Profit factor</span>
                      <strong>{profitFactorLabel}</strong>
                    </div>
                    <div>
                      <span>Avg win</span>
                      <strong className="is-positive">
                        {signedMoney(realised24hAverageWin, realisedCurrency)}
                      </strong>
                    </div>
                    <div>
                      <span>Avg loss</span>
                      <strong className="is-negative">{averageLossDisplay}</strong>
                    </div>
                    <div>
                      <span>Expectancy / trade</span>
                      <strong
                        className={
                          realised24hExpectancy == null
                            ? ""
                            : Number(realised24hExpectancy) < 0
                              ? "is-negative"
                              : Number(realised24hExpectancy) > 0
                                ? "is-positive"
                                : ""
                        }
                      >
                        {signedMoney(realised24hExpectancy, realisedCurrency)}
                      </strong>
                    </div>
                  </div>
                </section>
              </section>
            </section>

            <details className="ai-dashboard-details ai-account-advanced">
              <summary>Capital breakdown</summary>
            <section className="ai-overview-grid">
              <Card className="ai-overview-card ai-overview-card--allocation-pool">
                <div className="trade-help-line"><span className="ai-control-card__label">AI capital pool</span><TradingHelp topic="capital" /></div>
                <strong className="ai-overview-card__value">
                  {money(
                    allocation?.allocatedCapital,
                    allocation?.accountCurrency,
                  )}
                </strong>
                <span className="muted text-sm">
                  Shared across multiple trades — each trade commits only its
                  broker-required margin.
                </span>
                <dl
                  className="ai-allocation-breakdown"
                  aria-label="AI capital pool breakdown"
                >
                  <div>
                    <dt>Available</dt>
                    <dd>
                      {money(
                        allocation?.availableCapital,
                        allocation?.accountCurrency,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Capital in use</dt>
                    <dd>
                      {money(
                        allocation?.committedCapital,
                        allocation?.accountCurrency,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Pending orders</dt>
                    <dd>
                      {money(
                        allocation?.pendingOrderCommitments,
                        allocation?.accountCurrency,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Broker equity</dt>
                    <dd>
                      {money(
                        allocation?.brokerEquity,
                        allocation?.accountCurrency,
                      )}
                    </dd>
                  </div>
                </dl>
              </Card>

            </section>
            </details>

            {showDeveloperDiagnostics && selectedBroker?.brokerId === "paper-broker" && (
              <section
                className="ai-strategy-path"
                aria-labelledby="strategy-promotion-title"
              >
                <Card className="ai-strategy-path__card">
                  <div className="ai-provider-evidence__head">
                    <div>
                      <p className="workspace-hero__eyebrow">
                        Strategy identity &amp; promotion path
                      </p>
                      <h2 id="strategy-promotion-title">
                        {vpsScannerStatus?.activeEngineDisplayName ?? "iRexPro Multi-Model Ensemble"}
                      </h2>
                      <p>
                        The multi-model engine is now the active strategy architecture. Legacy v7 is frozen as a
                        benchmark only. The ensemble continues prospective evidence collection while admitted, governed
                        opportunities may execute only through the internal PAPER session. Specialist challengers remain
                        shadow-only until separately qualified. DEMO and LIVE remain blocked until promotion gates pass.
                      </p>
                    </div>
                    <div className="ai-provider-evidence__badges">
                      <Badge
                        variant={vpsScannerStatus?.executionAuthority === "PAPER_ONLY" ? "success" : "info"}
                      >
                        {vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                          ? "MULTI-MODEL · PAPER"
                          : "MULTI-MODEL · SHADOW"}
                      </Badge>
                      <Badge variant="warning">V7 · FROZEN BASELINE</Badge>
                      <Badge
                        variant={
                          providerEvidence?.strategyIdentity
                            .evidenceCohortIntegrity === false
                            ? "warning"
                            : "success"
                        }
                      >
                        {providerEvidence?.strategyIdentity
                          .evidenceCohortIntegrity === false
                          ? "EVIDENCE COHORT BLOCKED"
                          : "EVIDENCE ISOLATED"}
                      </Badge>
                    </div>
                  </div>

                  <div className="ai-strategy-details">
                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail ai-strategy-detail--artifact">
                        <span>Strategy artifact</span>
                        <strong>
                          {`${vpsScannerStatus?.activeEngineCode ?? "irexpro-multimodel-ensemble-v1"}/${
                            vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                              ? "paper-governed-v1"
                              : "research-shadow-v1"
                          }`}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Current market authority</span>
                        <strong>
                          {vpsScannerStatus?.highConvictionChallenger.brokerSourceConfigured
                            ? "Twelve Data M5 base · MetaApi broker M1/M5/M15/H1/H4 overlay"
                            : "Twelve Data M5 base · broker-MTF challenger source not configured"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Current execution</span>
                        <strong>
                          {vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                            ? vpsScannerStatus.activePaperSession
                              ? "Internal PAPER · governed ensemble orders"
                              : "PAPER authority · waiting for PAPER session"
                            : "Shadow only · no new ensemble orders"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Strategy lifecycle</span>
                        <strong>Ensemble challengers evolving · v7 frozen</strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>High-conviction expert</span>
                        <strong>
                          {vpsScannerStatus?.highConvictionChallenger.state === "BROKER_MTF_OVERLAY_READY"
                            ? `BROKER MTF OVERLAY READY · ${vpsScannerStatus.highConvictionChallenger.prospectiveScoringState.replaceAll("_", " ")}`
                            : vpsScannerStatus?.highConvictionChallenger.state === "ARTIFACT_READY_BROKER_MTF_REQUIRED"
                              ? "ARTIFACT READY · BROKER MTF REQUIRED"
                              : vpsScannerStatus?.highConvictionChallenger.state ?? "UNAVAILABLE"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Frozen challenger rule</span>
                        <strong>
                          {vpsScannerStatus?.highConvictionChallenger.frozenConsensus
                            ? `${vpsScannerStatus.highConvictionChallenger.frozenConsensus.votes_required}/3 votes · opp ≥ ${(vpsScannerStatus.highConvictionChallenger.frozenConsensus.opp_floor * 100).toFixed(0)}%`
                            : "Awaiting artifact status"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Challenger historical validation</span>
                        <strong>
                          {vpsScannerStatus?.highConvictionChallenger.historicalValidation
                            ? `n ${vpsScannerStatus.highConvictionChallenger.historicalValidation.n ?? 0} · PF ${providerMetric(vpsScannerStatus.highConvictionChallenger.historicalValidation.profit_factor, 2)} · Sharpe ${providerMetric(vpsScannerStatus.highConvictionChallenger.historicalValidation.sharpe, 2)}`
                            : "Research evidence unavailable"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Challenger cadence</span>
                        <strong>
                          {vpsScannerStatus?.highConvictionChallenger.historicalValidation?.median_gap_minutes != null
                            ? `Median ${providerMetric(vpsScannerStatus.highConvictionChallenger.historicalValidation.median_gap_minutes, 0)} min · sparse specialist only`
                            : "Prospective broker-MTF evidence pending"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Latest trained-model overlay</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.highConvictionOverlay
                            ? `${vpsScannerStatus.lastEnsembleDecision.highConvictionOverlay.state} · ${vpsScannerStatus.lastEnsembleDecision.highConvictionOverlay.direction ?? "no direction"} · shadow only`
                            : vpsScannerStatus?.marketSchedule.paused
                              ? "Waiting for fresh market reopen"
                              : "Waiting for first fresh broker-MTF score"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Overlay cohort</span>
                        <strong>
                          {vpsScannerStatus
                            ? `${vpsScannerStatus.ensembleCampaign.highConvictionOverlayCounts.CONFIRM} confirm · ${vpsScannerStatus.ensembleCampaign.highConvictionOverlayCounts.CONFLICT} conflict · ${vpsScannerStatus.ensembleCampaign.highConvictionOverlayCounts.ABSTAIN} abstain`
                            : "0 confirm · 0 conflict · 0 abstain"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>CONFIRM cohort PF / net R</span>
                        <strong>
                          {vpsScannerStatus
                            ? `${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFIRM.profitFactor, 2)} / ${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFIRM.netR, 2)} R · n ${vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFIRM.evaluableResolved}`
                            : "— / 0.00 R · n 0"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>CONFLICT cohort PF / net R</span>
                        <strong>
                          {vpsScannerStatus
                            ? `${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFLICT.profitFactor, 2)} / ${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFLICT.netR, 2)} R · n ${vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFLICT.evaluableResolved}`
                            : "— / 0.00 R · n 0"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>CONFIRM Sharpe / +weeks</span>
                        <strong>
                          {vpsScannerStatus
                            ? `${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFIRM.sharpe, 2)} / ${providerPercent(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.CONFIRM.positiveWindowFraction)}`
                            : "— / —"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>ABSTAIN cohort PF / net R</span>
                        <strong>
                          {vpsScannerStatus
                            ? `${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.ABSTAIN.profitFactor, 2)} / ${providerMetric(vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.ABSTAIN.netR, 2)} R · n ${vpsScannerStatus.ensembleCampaign.highConvictionOverlayPerformance.ABSTAIN.evaluableResolved}`
                            : "— / 0.00 R · n 0"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Decision policy checks</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.consensusPassed ?? 0} passed · {vpsScannerStatus?.lastEnsembleDecision.consensusRequired ?? 0} required
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Expert provenance</span>
                        <strong>
                          {vpsScannerStatus?.expertRegistry
                            ? `${vpsScannerStatus.expertRegistry.trainedModelCount} trained · ${vpsScannerStatus.expertRegistry.heuristicPolicyCount} policies · ${vpsScannerStatus.expertRegistry.riskGuardCount} guards · ${vpsScannerStatus.expertRegistry.frozenBaselineCount} frozen`
                            : "Loading provenance"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Trained-model authority</span>
                        <strong>
                          {vpsScannerStatus?.expertRegistry.entries
                            .filter((entry) => entry.kind === "TRAINED_MODEL")
                            .map((entry) => `${entry.label} · ${entry.lifecycle}`)
                            .join(" · ") || "No trained model registered"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Net expected R</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance
                            ? `${providerMetric(vpsScannerStatus.lastEnsembleDecision.governance.netExpectedR, 3)} R`
                            : "Awaiting fresh decision"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Drift / sleeve</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance
                            ? `${vpsScannerStatus.lastEnsembleDecision.governance.driftState} · ${vpsScannerStatus.lastEnsembleDecision.governance.sleeveState} · ${vpsScannerStatus.lastEnsembleDecision.governance.sleeveEvidence?.closedTrades ?? 0}/100`
                            : "COLLECTING · 0/100"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Macro-event guard</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance?.eventRisk === "CLEAR"
                            ? `CLEAR · ${(vpsScannerStatus.lastEnsembleDecision.macroEventAssessment?.provider ?? "NONE").replaceAll("_", " ")}`
                            : vpsScannerStatus?.lastEnsembleDecision.governance?.eventRisk === "HIGH_IMPACT_BLOCK"
                              ? `BLOCKED · ${macroEventBlockDescription ?? "HIGH IMPACT"} · ${(vpsScannerStatus.lastEnsembleDecision.macroEventAssessment?.provider ?? "NONE").replaceAll("_", " ")}`
                              : "UNVERIFIED · FAIL CLOSED"}
                          {vpsScannerStatus?.lastEnsembleDecision.macroEventAssessment?.attribution ? (
                            <>
                              {" · "}
                              <a
                                href={vpsScannerStatus.lastEnsembleDecision.macroEventAssessment.attribution.url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {vpsScannerStatus.lastEnsembleDecision.macroEventAssessment.attribution.label}
                              </a>
                            </>
                          ) : null}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>Sleeve PF / Sharpe</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance?.sleeveEvidence
                            ? `${providerMetric(vpsScannerStatus.lastEnsembleDecision.governance.sleeveEvidence.profitFactor, 2)} / ${providerMetric(vpsScannerStatus.lastEnsembleDecision.governance.sleeveEvidence.sharpe, 2)}`
                            : "Awaiting resolved outcomes"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Sleeve stability</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance?.sleeveEvidence
                            ? `DD ${providerPercent(vpsScannerStatus.lastEnsembleDecision.governance.sleeveEvidence.maxDrawdown)} · +weeks ${providerPercent(vpsScannerStatus.lastEnsembleDecision.governance.sleeveEvidence.positiveWindowFraction)}`
                            : "COLLECTING"}
                        </strong>
                      </div>
                    </div>

                    <div className="ai-strategy-detail-group">
                      <div className="ai-strategy-detail">
                        <span>PAPER execution gate</span>
                        <strong>
                          {vpsScannerStatus?.lastEnsembleDecision.governance?.paperExecutionEligible
                            ? "CURRENT SETUP ELIGIBLE"
                            : "CURRENT SETUP BLOCKED"}
                        </strong>
                      </div>
                      <div className="ai-strategy-detail">
                        <span>Legacy evidence</span>
                        <strong>{providerEvidence ? `${providerEvidence.observed.closedTrades} closed v7 trades preserved` : "Loading"}</strong>
                      </div>
                    </div>
                  </div>

                  <div className="ai-promotion-path" aria-label="Strategy promotion path">
                    <div
                      className={
                        "ai-promotion-path__step " +
                        (vpsScannerStatus?.executionAuthority === "PAPER_ONLY" ? "is-ready" : "is-current")
                      }
                    >
                      <span>1</span>
                      <div>
                        <strong>Research Shadow</strong>
                        <small>Prospective evidence continues independently · shadow observations never send orders</small>
                      </div>
                    </div>
                    <div
                      className={
                        "ai-promotion-path__step " +
                        (vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                          ? "is-current"
                          : vpsScannerStatus?.multiModelPaperExecutionEnabled
                            ? "is-ready"
                            : "is-locked")
                      }
                    >
                      <span>2</span>
                      <div>
                        <strong>Governed Ensemble PAPER</strong>
                        <small>
                          {vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                            ? "Current execution stage · collecting evidence while safety gates stay active"
                            : "Dedicated PAPER only after execution governance is enabled"}
                        </small>
                      </div>
                    </div>
                    <div className="ai-promotion-path__step is-locked">
                      <span>3</span>
                      <div>
                        <strong>DEMO</strong>
                        <small>Same frozen ensemble artifact · broker-native market data and execution</small>
                      </div>
                    </div>
                    <div className="ai-promotion-path__step is-locked">
                      <span>4</span>
                      <div>
                        <strong>LIVE</strong>
                        <small>Only after DEMO validation · no automatic promotion</small>
                      </div>
                    </div>
                  </div>

                  <div className="ai-broker-parity-status">
                    <Badge variant={brokerParity.badgeVariant}>
                      {brokerParity.label}
                    </Badge>
                    <p>{brokerParity.detail}</p>
                  </div>
                </Card>
              </section>
            )}

            {showDeveloperDiagnostics && selectedBroker?.brokerId === "paper-broker" && (
              <section
                className="ai-provider-evidence"
                aria-labelledby="provider-evidence-title"
              >
                <Card className="ai-provider-evidence__card">
                  <div className="ai-provider-evidence__head">
                    <div>
                      <p className="workspace-hero__eyebrow">
                        External signal evidence
                      </p>
                      <h2 id="provider-evidence-title">
                        {vpsScannerStatus?.activeEngineDisplayName ?? "iRexPro Multi-Model Ensemble"}
                      </h2>
                      <p>
                        The legacy v7 single-model execution path is frozen and retained only as historical
                        evidence. New market opportunities are evaluated by the multi-model ensemble. Under PAPER
                        authority, only admitted setups that pass PAPER execution governance may execute through the
                        exact internal PAPER session. DEMO and LIVE remain disabled until promotion gates pass. Closed
                        M5 context and quote/microstructure research remain causal inputs.
                      </p>
                    </div>
                    <div className="ai-provider-evidence__badges">
                      <Badge variant="info">
                        {vpsScannerStatus?.executionAuthority === "PAPER_ONLY" ? "PAPER AUTHORITY" : "SHADOW ONLY"}
                      </Badge>
                      <Badge
                        variant={
                          vpsScannerStatus?.state === "ACTIVE"
                            ? "success"
                            : vpsScannerStatus?.state === "MARKET_PAUSED" ||
                                vpsScannerStatus?.state === "WAITING_FOR_CONFIGURATION"
                              ? "warning"
                              : "info"
                        }
                      >
                        {vpsScannerStatus?.state === "ACTIVE"
                          ? "MULTI-MODEL PAPER ACTIVE"
                          : vpsScannerStatus?.state === "MULTI_MODEL_SHADOW"
                            ? "MULTI-MODEL SHADOW"
                            : vpsScannerStatus?.state === "MARKET_PAUSED"
                              ? vpsScannerStatus.marketSchedule.reason === "WEEKEND"
                                ? "MARKET PAUSED · WEEKEND"
                                : "MARKET PAUSED · ROLLOVER"
                              : vpsScannerStatus?.state === "WAITING_FOR_CONFIGURATION"
                                ? "DATA KEY REQUIRED"
                                : vpsScannerStatus?.state === "WAITING_FOR_PAPER_SESSION"
                                  ? "WAITING FOR PAPER SESSION"
                                  : vpsScannerStatus?.state === "WAITING_FOR_PROVIDER_QUOTA"
                                    ? "PROVIDER QUOTA PAUSED"
                                    : vpsScannerStatus?.state === "WAITING_FOR_MARKET_DATA"
                                      ? "WAITING FOR MARKET DATA"
                                      : "ENGINE DISABLED"}
                      </Badge>
                      <Badge variant="warning">LEGACY V7 FROZEN</Badge>
                      <Badge
                        variant={
                          providerEvidence?.demoReviewEligible
                            ? "success"
                            : "info"
                        }
                      >
                        LEGACY EVIDENCE PRESERVED
                      </Badge>
                    </div>
                  </div>

                  <div className="ai-provider-evidence__metrics">
                    <div>
                      <span>Engine state</span>
                      <strong>{vpsScannerStatus?.state ?? "Unavailable"}</strong>
                    </div>
                    <div>
                      <span>Active engine</span>
                      <strong>{vpsScannerStatus?.activeEngineCode ?? "irexpro-multimodel-ensemble-v1"}</strong>
                    </div>
                    <div>
                      <span>Execution authority</span>
                      <strong>{vpsScannerStatus?.executionAuthority ?? "SHADOW_ONLY"}</strong>
                    </div>
                    <div>
                      <span>Shadow observer</span>
                      <strong>AUTO · EVIDENCE COLLECTION CONTINUES</strong>
                    </div>
                    <div>
                      <span>PAPER execution session</span>
                      <strong>
                        {vpsScannerStatus?.activePaperSession
                          ? "ACTIVE"
                          : vpsScannerStatus?.executionAuthority === "PAPER_ONLY"
                            ? "INACTIVE · EXECUTION WAITING"
                            : "INACTIVE · EXPECTED IN SHADOW"}
                      </strong>
                    </div>
                    <div>
                      <span>Market schedule</span>
                      <strong>
                        {vpsScannerStatus?.marketSchedule.paused
                          ? vpsScannerStatus.marketSchedule.reason === "WEEKEND"
                            ? "PAUSED · WEEKEND"
                            : "PAUSED · ROLLOVER"
                          : "OPEN"}
                      </strong>
                    </div>
                    <div>
                      <span>Next eligible scan</span>
                      <strong>{formatTimestamp(vpsScannerStatus?.marketSchedule.nextEligibleScanAt)}</strong>
                    </div>
                    <div>
                      <span>Legacy v7</span>
                      <strong>{vpsScannerStatus?.legacyBaselineFrozen ? "FROZEN · EVIDENCE ONLY" : "ACTIVE"}</strong>
                    </div>
                    <div>
                      <span>Live pairs cached</span>
                      <strong>{vpsScannerStatus?.marketCache.cachedInstrumentCount ?? 0} / 6</strong>
                    </div>
                    <div>
                      <span>Scan cadence</span>
                      <strong>{vpsScannerStatus?.cadenceMinutes ?? 10} min</strong>
                    </div>
                    <div>
                      <span>Ensemble decisions</span>
                      <strong>{vpsScannerStatus?.ensembleCampaign.decisions ?? 0}</strong>
                    </div>
                    <div>
                      <span>
                        {vpsScannerStatus?.executionAuthority === "PAPER_ONLY" ? "Admitted" : "Would admit"}
                      </span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.admitted ?? 0} / {vpsScannerStatus?.ensembleCampaign.decisions ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Resolved outcomes</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.evaluableResolved ?? 0} / 100
                      </strong>
                    </div>
                    <div>
                      <span>Outcome mix</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.wins ?? 0} W · {vpsScannerStatus?.ensembleCampaign.losses ?? 0} L · {vpsScannerStatus?.ensembleCampaign.expired ?? 0} EXP
                      </strong>
                    </div>
                    <div>
                      <span>Shadow net R</span>
                      <strong>
                        {providerMetric(vpsScannerStatus?.ensembleCampaign.netR ?? null, 2)} R
                      </strong>
                    </div>
                    <div>
                      <span>Shadow PF / Sharpe</span>
                      <strong>
                        {providerMetric(vpsScannerStatus?.ensembleCampaign.profitFactor ?? null, 2)} / {providerMetric(vpsScannerStatus?.ensembleCampaign.sharpe ?? null, 2)}
                      </strong>
                    </div>
                    <div>
                      <span>Campaign stability</span>
                      <strong>
                        DD {providerPercent(vpsScannerStatus?.ensembleCampaign.maxDrawdown ?? null)} · +weeks {providerPercent(vpsScannerStatus?.ensembleCampaign.positiveWindowFraction ?? null)}
                      </strong>
                    </div>
                    <div>
                      <span>CORE sleeves</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.sleeves.filter((sleeve) => sleeve.state === "CORE").length ?? 0} / {vpsScannerStatus?.ensembleCampaign.sleeves.length ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Profit-path evidence</span>
                      <strong>{vpsScannerStatus?.ensembleCampaign.profitProtection.pathResolved ?? 0} resolved</strong>
                    </div>
                    <div>
                      <span>Positive MFE → loss</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.profitProtection.positiveMfeThenLosses ?? 0} / {vpsScannerStatus?.ensembleCampaign.profitProtection.lossesWithPath ?? 0} losses
                      </strong>
                    </div>
                    <div>
                      <span>Reached +0.5R → loss</span>
                      <strong>{vpsScannerStatus?.ensembleCampaign.profitProtection.lossesAfterHalfR ?? 0}</strong>
                    </div>
                    <div>
                      <span>Reached +1R → loss</span>
                      <strong>{vpsScannerStatus?.ensembleCampaign.profitProtection.lossesAfterOneR ?? 0}</strong>
                    </div>
                    <div>
                      <span>Avg MFE / give-back</span>
                      <strong>
                        {providerMetric(vpsScannerStatus?.ensembleCampaign.profitProtection.averageMaxFavorableR ?? null, 2)} R / {providerMetric(vpsScannerStatus?.ensembleCampaign.profitProtection.averageMaxCloseGivebackR ?? null, 2)} R
                      </strong>
                    </div>
                    <div>
                      <span>Best protection shadow</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.profitProtection.counterfactuals[0]
                          ? `${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].code.replaceAll("_", " ")} · Δ ${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].deltaNetR >= 0 ? "+" : ""}${providerMetric(vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].deltaNetR, 2)} R`
                          : "Awaiting resolved outcomes"}
                      </strong>
                    </div>
                    <div>
                      <span>Protection shadow impact</span>
                      <strong>
                        {vpsScannerStatus?.ensembleCampaign.profitProtection.counterfactuals[0]
                          ? `${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].exitedEarly}/${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].observations} exits · ${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].improved} helped · ${vpsScannerStatus.ensembleCampaign.profitProtection.counterfactuals[0].worsened} hurt`
                          : "COLLECTING"}
                      </strong>
                    </div>
                    <div>
                      <span>v8.5 evidence cohort</span>
                      <strong>
                        {vpsScannerStatus?.postEntryShadow?.distinctDecisionsObserved ?? 0} / {vpsScannerStatus?.postEntryShadow?.evidenceMinimums.distinctDecisions ?? 100} decisions
                      </strong>
                    </div>
                    <div>
                      <span>Profit-eligible cohort</span>
                      <strong>
                        {vpsScannerStatus?.postEntryShadow?.eligibleProfitDecisions ?? 0} / {vpsScannerStatus?.postEntryShadow?.evidenceMinimums.eligibleProfitDecisions ?? 30} decisions
                      </strong>
                    </div>
                    <div>
                      <span>v8.5 checkpoint advice</span>
                      <strong>
                        {vpsScannerStatus?.postEntryShadow?.protectRecommendations ?? 0} PROTECT · {vpsScannerStatus?.postEntryShadow?.observeRecommendations ?? 0} OBSERVE
                      </strong>
                    </div>
                    <div>
                      <span>Exit-model promotion</span>
                      <strong>
                        {vpsScannerStatus?.postEntryShadow?.sampleMinimumSatisfied
                          ? "SAMPLE FLOOR MET · REVIEW REQUIRED"
                          : "COLLECTING · EXECUTION BLOCKED"}
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 signals</span>
                      <strong>
                        {providerEvidence?.observed.receivedSignals ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 signal mix</span>
                      <strong>
                        {providerEvidence?.observed.buySignals ?? 0} BUY ·{" "}
                        {providerEvidence?.observed.sellSignals ?? 0} SELL
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 executed</span>
                      <strong>
                        {providerEvidence?.observed.executedTrades ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 executed mix</span>
                      <strong>
                        {providerEvidence?.observed.buyExecutedTrades ?? 0} BUY
                        · {providerEvidence?.observed.sellExecutedTrades ?? 0}{" "}
                        SELL
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 risk rejected</span>
                      <strong>
                        {providerEvidence?.observed.rejectedSignals ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 realised P&amp;L</span>
                      <strong>
                        {providerEvidence == null
                          ? "—"
                          : `${providerEvidence.observed.strategyRealisedPnl >= 0 ? "+" : ""}${providerEvidence.observed.strategyRealisedPnl.toFixed(2)} USD`}
                      </strong>
                    </div>
                    <div>
                      <span>Legacy v7 closed evidence</span>
                      <strong>
                        {providerEvidence?.observed.closedTrades ?? 0} / 100
                      </strong>
                    </div>
                    <div>
                      <span>Ambiguous M5 closes</span>
                      <strong>
                        {providerEvidence?.observed.ambiguousClosedTrades ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>SL/TP same-bar events</span>
                      <strong>
                        {providerEvidence?.observed.sameBarProtectionAmbiguityCount ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Balanced accuracy</span>
                      <strong>
                        {providerPercent(
                          providerEvidence?.observed.balancedAccuracy,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Profit factor</span>
                      <strong>
                        {providerMetric(
                          providerEvidence?.observed.profitFactor,
                          3,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Evidence Sharpe</span>
                      <strong>
                        {providerMetric(
                          providerEvidence?.observed.evidenceWindowSharpeRatio,
                          3,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Max drawdown</span>
                      <strong>
                        {providerPercent(
                          providerEvidence?.observed.maxDrawdown,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Positive pairs</span>
                      <strong>
                        {providerPercent(
                          providerEvidence?.observed.positiveInstrumentFraction,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Median signal gap</span>
                      <strong>
                        {providerEvidence?.observed
                          .medianMinutesBetweenSignals == null
                          ? "—"
                          : `${providerEvidence.observed.medianMinutesBetweenSignals.toFixed(1)} min`}
                      </strong>
                    </div>
                  </div>

                  <section className="mt-4" aria-label="PAPER pair-side reliability">
                    <div style={{ display: "flex", justifyContent: "space-between", gap: "var(--space-3)", flexWrap: "wrap", marginBottom: "var(--space-3)" }}>
                      <div>
                        <strong>Pair-side PAPER reliability</strong>
                        <p className="text-sm muted mt-1" style={{ marginBottom: 0 }}>
                          Independent trend-continuation episodes · maturity floor 8 per pair/side
                        </p>
                      </div>
                      <Badge
                        variant={vpsScannerStatus?.pairSideReliability.some((row) => row.state === "RESEARCH_ONLY") ? "warning" : "info"}
                      >
                        {vpsScannerStatus?.pairSideReliability.filter((row) => row.state === "HEALTHY").length ?? 0} HEALTHY · {vpsScannerStatus?.pairSideReliability.filter((row) => row.state === "RESEARCH_ONLY").length ?? 0} RESEARCH ONLY
                      </Badge>
                    </div>
                    <div className="ai-provider-evidence__grid">
                      {(vpsScannerStatus?.pairSideReliability ?? []).map((row) => (
                        <div key={`${row.instrument}-${row.direction}`}>
                          <span>{row.instrument} · {row.direction}</span>
                          <strong>{row.state.replaceAll("_", " ")} · {row.episodes}/8</strong>
                          <small className="muted">
                            PF {providerMetric(row.profitFactor, 2)} · Sharpe {providerMetric(row.sharpe, 2)} · DD {providerPercent(row.maxDrawdown)} · {row.fullSizeEligible ? "FULL PAPER" : "RESEARCH ONLY"}
                          </small>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div
                    className="ai-provider-evidence__gates"
                    aria-label="VPS Twelve Data qualification gates"
                  >
                    {[
                      ["BA ≥ 0.52", providerEvidence?.checks.balancedAccuracy],
                      ["Sharpe ≥ 1.0", providerEvidence?.checks.sharpeRatio],
                      ["PF ≥ 1.15", providerEvidence?.checks.profitFactor],
                      ["DD ≤ 12%", providerEvidence?.checks.maxDrawdown],
                      [
                        "Positive weeks ≥ 60%",
                        providerEvidence?.checks.positiveWindowFraction,
                      ],
                      [
                        "Positive pairs ≥ 67%",
                        providerEvidence?.checks.positiveInstrumentFraction,
                      ],
                      ["Confidence ≥ 60%", providerEvidence?.checks.confidence],
                      [
                        "Closed trades ≥ 100",
                        providerEvidence?.checks.evidence,
                      ],
                      ["Median gap ≤ 10m", providerEvidence?.checks.frequency],
                      [
                        "Evidence cohort integrity",
                        providerEvidence?.checks.evidenceCohortIntegrity,
                      ],
                    ].map(([label, passed]) => (
                      <span
                        key={String(label)}
                        className={passed ? "is-passed" : "is-pending"}
                      >
                        {passed ? "✓" : "·"} {String(label)}
                      </span>
                    ))}
                  </div>
                  {providerEvidence?.profitProtectionShadow ? (
                    <div className="ai-shadow-calibration">
                      <div className="ai-shadow-calibration__header">
                        <div>
                          <span className="workspace-hero__eyebrow">Profit path shadow</span>
                          <h3>MFE / MAE / give-back telemetry</h3>
                        </div>
                        <span className="badge badge--info">OBSERVE ONLY · EXITS UNCHANGED</span>
                      </div>
                      <p className="muted">
                        This measures how much profit trades reached and later gave back. It does not move v7 stops,
                        take partial profit, or close positions.
                      </p>
                      <div className="ai-provider-evidence__metrics">
                        <div><span>Path-observed closed</span><strong>{providerEvidence.profitProtectionShadow.observedClosedTrades}</strong></div>
                        <div><span>Losing trades observed</span><strong>{providerEvidence.profitProtectionShadow.losingTradesObserved}</strong></div>
                        <div><span>Losers previously positive</span><strong>{providerEvidence.profitProtectionShadow.losersWithPositiveMfe}</strong></div>
                        <div><span>Positive-MFE loser rate</span><strong>{providerPercent(providerEvidence.profitProtectionShadow.loserPositiveMfeFraction)}</strong></div>
                        <div><span>Avg peak profit</span><strong>{providerMetric(providerEvidence.profitProtectionShadow.averageMaxFavorablePnl, 2)} USD</strong></div>
                        <div><span>Avg adverse path</span><strong>{providerMetric(providerEvidence.profitProtectionShadow.averageMaxAdversePnl, 2)} USD</strong></div>
                        <div><span>Avg give-back</span><strong>{providerMetric(providerEvidence.profitProtectionShadow.averageProfitGiveback, 2)} USD</strong></div>
                        <div><span>Losers reached +$3 / +$5 / +$10</span><strong>{providerEvidence.profitProtectionShadow.losingTradesThatReached.usd3} / {providerEvidence.profitProtectionShadow.losingTradesThatReached.usd5} / {providerEvidence.profitProtectionShadow.losingTradesThatReached.usd10}</strong></div>
                      </div>
                    </div>
                  ) : null}

                  {providerEvidence?.driftDiagnostics ? (
                    <div className="ai-shadow-calibration">
                      <div className="ai-shadow-calibration__header">
                        <div>
                          <span className="workspace-hero__eyebrow">
                            Model drift monitor
                          </span>
                          <h3>Recent edge vs earlier evidence</h3>
                        </div>
                        <span
                          className={
                            providerEvidence.driftDiagnostics.status === "STABLE"
                              ? "badge badge--success"
                              : providerEvidence.driftDiagnostics.status === "DEGRADED"
                                ? "badge badge--warning"
                                : "badge badge--info"
                          }
                        >
                          {providerEvidence.driftDiagnostics.status.replaceAll("_", " ")}
                        </span>
                      </div>
                      <p className="muted">
                        Diagnostic only. This compares the latest {providerEvidence.driftDiagnostics.recentWindowSize}
                        {" "}qualification-closed trades with the earlier v7 cohort and never changes execution.
                      </p>
                      <div className="ai-provider-evidence__metrics">
                        <div>
                          <span>Recent P&amp;L</span>
                          <strong>
                            {providerEvidence.driftDiagnostics.recent.realisedPnl >= 0 ? "+" : ""}
                            {providerEvidence.driftDiagnostics.recent.realisedPnl.toFixed(2)} USD
                          </strong>
                        </div>
                        <div>
                          <span>Recent PF</span>
                          <strong>{providerMetric(providerEvidence.driftDiagnostics.recent.profitFactor, 3)}</strong>
                        </div>
                        <div>
                          <span>Recent win rate</span>
                          <strong>{providerPercent(providerEvidence.driftDiagnostics.recent.winRate)}</strong>
                        </div>
                        <div>
                          <span>Reference PF</span>
                          <strong>{providerMetric(providerEvidence.driftDiagnostics.reference.profitFactor, 3)}</strong>
                        </div>
                        <div>
                          <span>PF ratio</span>
                          <strong>{providerMetric(providerEvidence.driftDiagnostics.recentToReferenceProfitFactorRatio, 3)}</strong>
                        </div>
                        <div>
                          <span>Reference trades</span>
                          <strong>{providerEvidence.driftDiagnostics.reference.closedTrades}</strong>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {providerEvidence?.shadowCalibration ? (
                    <div className="ai-shadow-calibration">
                      <div className="ai-shadow-calibration__header">
                        <div>
                          <span className="workspace-hero__eyebrow">
                            Shadow calibration
                          </span>
                          <h3>Confidence &amp; pair diagnostics</h3>
                        </div>
                        <span className="badge badge--info">
                          DIAGNOSTIC ONLY · v7 UNCHANGED
                        </span>
                      </div>

                      <p className="muted">
                        This layer observes v7 without changing signal admission,
                        confidence thresholds, position sizing, SL/TP, or the v7
                        evidence counter. Pair/side adaptations remain locked until
                        the minimum evidence requirements are met.
                      </p>

                      <div className="ai-provider-evidence__metrics">
                        <div>
                          <span>Brier score</span>
                          <strong>
                            {providerMetric(
                              providerEvidence.shadowCalibration.brierScore,
                              3,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Calibration error</span>
                          <strong>
                            {providerPercent(
                              providerEvidence.shadowCalibration
                                .expectedCalibrationError,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Confidence ↔ P&amp;L</span>
                          <strong>
                            {providerMetric(
                              providerEvidence.shadowCalibration
                                .confidencePnlCorrelation,
                              3,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Adaptive-use gate</span>
                          <strong>
                            {
                              providerEvidence.shadowCalibration
                                .minimumEvidenceBeforeAdaptiveUse
                                .globalClosedTrades
                            }{" "}
                            closed
                          </strong>
                        </div>
                      </div>

                      <div className="ai-calibration-table-scroll">
                        <table className="ai-calibration-table">
                          <thead>
                            <tr>
                              <th>Pair / side</th>
                              <th>Closed</th>
                              <th>W / L</th>
                              <th>Win rate</th>
                              <th>P&amp;L</th>
                              <th>PF</th>
                              <th>Avg conf.</th>
                              <th>Shadow status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {providerEvidence.shadowCalibration.pairDirection
                              .filter((row) => row.closedTrades > 0)
                              .map((row) => (
                                <tr
                                  key={`${row.instrument}-${row.direction}`}
                                >
                                  <td>
                                    <strong>
                                      {row.instrument} {row.direction}
                                    </strong>
                                  </td>
                                  <td>{row.closedTrades}</td>
                                  <td>
                                    {row.wins} / {row.losses}
                                  </td>
                                  <td>{providerPercent(row.winRate)}</td>
                                  <td>
                                    <strong>
                                      {row.realisedPnl > 0 ? "+" : ""}
                                      {row.realisedPnl.toFixed(2)} USD
                                    </strong>
                                  </td>
                                  <td>
                                    {providerMetric(row.profitFactor, 3)}
                                  </td>
                                  <td>
                                    {providerPercent(row.averageConfidence)}
                                  </td>
                                  <td>
                                    <span
                                      className={
                                        row.evidenceStatus === "EARLY_ACTIONABLE"
                                          ? "badge badge--warning"
                                          : "badge badge--info"
                                      }
                                    >
                                      {row.evidenceStatus ===
                                      "EARLY_ACTIONABLE"
                                        ? "EARLY ACTIONABLE"
                                        : "OBSERVE"}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                          </tbody>
                        </table>
                      </div>

                      <div className="ai-calibration-table-scroll">
                        <table className="ai-calibration-table">
                          <thead>
                            <tr>
                              <th>Confidence band</th>
                              <th>Closed</th>
                              <th>Observed win rate</th>
                              <th>Avg confidence</th>
                              <th>Calibration gap</th>
                              <th>Avg P&amp;L</th>
                              <th>PF</th>
                            </tr>
                          </thead>
                          <tbody>
                            {providerEvidence.shadowCalibration.confidenceBins
                              .filter((bin) => bin.count > 0)
                              .map((bin) => (
                                <tr key={`${bin.lower}-${bin.upper}`}>
                                  <td>
                                    {(bin.lower * 100).toFixed(0)}–
                                    {(bin.upper * 100).toFixed(0)}%
                                  </td>
                                  <td>{bin.count}</td>
                                  <td>
                                    {providerPercent(bin.observedWinRate)}
                                  </td>
                                  <td>
                                    {providerPercent(bin.avgConfidence)}
                                  </td>
                                  <td>
                                    {bin.calibrationGap == null
                                      ? "—"
                                      : `${bin.calibrationGap >= 0 ? "+" : ""}${(
                                          bin.calibrationGap * 100
                                        ).toFixed(1)} pp`}
                                  </td>
                                  <td>
                                    {bin.averagePnl == null
                                      ? "—"
                                      : `${bin.averagePnl >= 0 ? "+" : ""}${bin.averagePnl.toFixed(
                                          2,
                                        )} USD`}
                                  </td>
                                  <td>
                                    {providerMetric(bin.profitFactor, 3)}
                                  </td>
                                </tr>
                              ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}

                  {providerEvidence?.v8ProspectiveShadow ? (
                    <div className="ai-v8-shadow">
                      <div className="ai-shadow-calibration__header">
                        <div>
                          <span className="workspace-hero__eyebrow">
                            Legacy v8 shadow archive
                          </span>
                          <h3>Frozen meta-filter screening</h3>
                        </div>
                        <span
                          className={
                            providerEvidence.v8ProspectiveShadow
                              .screeningReadyForDedicatedPaper
                              ? "badge badge--success"
                              : "badge badge--info"
                          }
                        >
                          {providerEvidence.v8ProspectiveShadow
                            .screeningReadyForDedicatedPaper
                            ? "LEGACY SCREEN PASSED · ARCHIVED"
                            : "ARCHIVED SHADOW EVIDENCE"}
                        </span>
                      </div>

                      <p className="muted">
                        This preserves the earlier v8 meta-filter experiment against
                        legacy v7 opportunities for audit and comparison. It no longer has
                        execution authority and is not the active strategy architecture.
                        The active research path is the iRexPro Multi-Model Ensemble.
                      </p>

                      <div className="ai-provider-evidence__metrics">
                        <div>
                          <span>Tagged</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.taggedSignals}
                          </strong>
                        </div>
                        <div>
                          <span>Would admit</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.admittedSignals}
                          </strong>
                        </div>
                        <div>
                          <span>Would reject</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.rejectedSignals}
                          </strong>
                        </div>
                        <div>
                          <span>Admission rate</span>
                          <strong>
                            {providerPercent(
                              providerEvidence.v8ProspectiveShadow.admittedFraction,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Closed shadow evidence</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.closedTrades} / 100
                          </strong>
                        </div>
                        <div>
                          <span>W / L</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.wins} /{" "}
                            {providerEvidence.v8ProspectiveShadow.losses}
                          </strong>
                        </div>
                        <div>
                          <span>Shadow P&amp;L</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.realisedPnl >= 0
                              ? "+"
                              : ""}
                            {providerEvidence.v8ProspectiveShadow.realisedPnl.toFixed(
                              2,
                            )}{" "}
                            USD
                          </strong>
                        </div>
                        <div>
                          <span>Rejected closed W / L</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.rejectedWins} /{" "}
                            {providerEvidence.v8ProspectiveShadow.rejectedLosses}
                          </strong>
                        </div>
                        <div>
                          <span>Rejected cohort P&amp;L</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow.rejectedRealisedPnl >= 0
                              ? "+"
                              : ""}
                            {providerEvidence.v8ProspectiveShadow.rejectedRealisedPnl.toFixed(
                              2,
                            )}{" "}
                            USD
                          </strong>
                        </div>
                        <div>
                          <span>Rejected cohort PF</span>
                          <strong>
                            {providerMetric(
                              providerEvidence.v8ProspectiveShadow.rejectedProfitFactor,
                              3,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Profit factor</span>
                          <strong>
                            {providerMetric(
                              providerEvidence.v8ProspectiveShadow.profitFactor,
                              3,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Balanced accuracy</span>
                          <strong>
                            {providerPercent(
                              providerEvidence.v8ProspectiveShadow
                                .balancedAccuracy,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Evidence Sharpe</span>
                          <strong>
                            {providerMetric(
                              providerEvidence.v8ProspectiveShadow
                                .evidenceWindowSharpeRatio,
                              3,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Positive pairs</span>
                          <strong>
                            {providerPercent(
                              providerEvidence.v8ProspectiveShadow
                                .positiveInstrumentFraction,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span>Median signal gap</span>
                          <strong>
                            {providerEvidence.v8ProspectiveShadow
                              .medianMinutesBetweenSignals == null
                              ? "—"
                              : providerEvidence.v8ProspectiveShadow.medianMinutesBetweenSignals.toFixed(
                                  1,
                                ) + " min"}
                          </strong>
                        </div>
                        <div>
                          <span>Latest v8 probability</span>
                          <strong>
                            {providerPercent(
                              providerEvidence.v8ProspectiveShadow
                                .latestProbability,
                            )}
                          </strong>
                        </div>
                      </div>

                      <div
                        className="ai-provider-evidence__gates"
                        aria-label="v8 prospective shadow screening checks"
                      >
                        {[
                          [
                            "BA ≥ 0.52",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .balancedAccuracy,
                          ],
                          [
                            "Sharpe ≥ 1.0",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .sharpeRatio,
                          ],
                          [
                            "PF ≥ 1.15",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .profitFactor,
                          ],
                          [
                            "Positive weeks ≥ 60%",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .positiveWindowFraction,
                          ],
                          [
                            "Positive pairs ≥ 67%",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .positiveInstrumentFraction,
                          ],
                          [
                            "Underlying confidence ≥ 60%",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .confidence,
                          ],
                          [
                            "Closed shadow trades ≥ 100",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .evidence,
                          ],
                          [
                            "Median gap ≤ 10m",
                            providerEvidence.v8ProspectiveShadow.screeningChecks
                              .frequency,
                          ],
                        ].map(([label, passed]) => (
                          <span
                            key={String(label)}
                            className={passed ? "is-passed" : "is-pending"}
                          >
                            {passed ? "✓" : "·"} {String(label)}
                          </span>
                        ))}
                      </div>

                      <p className="ai-provider-evidence__footnote">
                        This is screening evidence, not qualification evidence.
                        v8 shadow has no isolated account-equity drawdown because
                        v7 still owns execution. If every screening check matures,
                        the next step is a separate v8 PAPER cohort starting from
                        zero evidence.
                      </p>
                    </div>
                  ) : null}

                  {providerEvidence?.planBEnsembleShadow ? (
                    <div className="ai-v8-shadow">
                      <div className="ai-shadow-calibration__header">
                        <div>
                          <span className="workspace-hero__eyebrow">
                            Plan B multimodel ensemble
                          </span>
                          <h3>Regime-aware prospective screening</h3>
                        </div>
                        <span className="badge badge--info">
                          SHADOW ONLY · NO EXECUTION CHANGES
                        </span>
                      </div>

                      <p className="muted">
                        The ensemble separates regime, direction quality,
                        expected-return economics and trade quality before
                        producing one shadow decision. Every component is stored
                        so weak decisions can be diagnosed instead of hidden
                        behind a single confidence number.
                      </p>

                      <div className="ai-provider-evidence__metrics">
                        <div>
                          <span>Tagged</span>
                          <strong>{providerEvidence.planBEnsembleShadow.taggedSignals}</strong>
                        </div>
                        <div>
                          <span>Would admit</span>
                          <strong>{providerEvidence.planBEnsembleShadow.admittedSignals}</strong>
                        </div>
                        <div>
                          <span>Would reject</span>
                          <strong>{providerEvidence.planBEnsembleShadow.rejectedSignals}</strong>
                        </div>
                        <div>
                          <span>Admission rate</span>
                          <strong>{providerPercent(providerEvidence.planBEnsembleShadow.admittedFraction)}</strong>
                        </div>
                        <div>
                          <span>Closed evidence</span>
                          <strong>{providerEvidence.planBEnsembleShadow.closedTrades}</strong>
                        </div>
                        <div>
                          <span>W / L</span>
                          <strong>
                            {providerEvidence.planBEnsembleShadow.wins} /{" "}
                            {providerEvidence.planBEnsembleShadow.losses}
                          </strong>
                        </div>
                        <div>
                          <span>Shadow P&amp;L</span>
                          <strong>
                            {providerEvidence.planBEnsembleShadow.realisedPnl >= 0 ? "+" : ""}
                            {providerEvidence.planBEnsembleShadow.realisedPnl.toFixed(2)} USD
                          </strong>
                        </div>
                        <div>
                          <span>Profit factor</span>
                          <strong>
                            {providerMetric(providerEvidence.planBEnsembleShadow.profitFactor, 3)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg direction quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageDirectionQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg trade quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageTradeQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg exit quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageExitQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg pair/side quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averagePairSideQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg session quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageSessionQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Model consensus</span>
                          <strong>
                            {providerMetric(providerEvidence.planBEnsembleShadow.averageConsensusPassed, 1)} / {providerMetric(providerEvidence.planBEnsembleShadow.averageConsensusRequired, 1)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg portfolio quality</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averagePortfolioQuality)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg portfolio risk</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averagePortfolioRiskScore)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg open exposure</span>
                          <strong>
                            {providerMetric(providerEvidence.planBEnsembleShadow.averageOpenPositionCount, 1)} positions
                          </strong>
                        </div>
                        <div>
                          <span>Avg same-instrument load</span>
                          <strong>
                            {providerMetric(providerEvidence.planBEnsembleShadow.averageSameInstrumentCount, 1)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg meta probability</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageMetaProbability)}
                          </strong>
                        </div>
                        <div>
                          <span>Avg ensemble score</span>
                          <strong>
                            {providerPercent(providerEvidence.planBEnsembleShadow.averageEnsembleScore)}
                          </strong>
                        </div>
                      </div>

                      <div className="ai-provider-evidence__gates">
                        {Object.entries(providerEvidence.planBEnsembleShadow.pairSideRouteCounts).map(
                          ([route, count]) => (
                            <span key={`pair-${route}`} className={route === "CORE" ? "is-pass" : "is-pending"}>
                              Pair/side {route.toLowerCase()} · {count}
                            </span>
                          ),
                        )}
                        {Object.entries(providerEvidence.planBEnsembleShadow.regimeCounts).map(
                          ([regime, count]) => (
                            <span key={regime} className="is-pending">
                              {regime.replaceAll("_", " ")} · {count}
                            </span>
                          ),
                        )}
                      </div>

                      <p className="ai-provider-evidence__footnote">
                        {providerEvidence.planBEnsembleShadow.methodology}
                      </p>
                    </div>
                  ) : null}

                  <p className="ai-provider-evidence__footnote">
                    Passing every v7 gate only permits a separate DEMO review.
                    Automatic DEMO and LIVE promotion remain disabled.
                  </p>
                </Card>
              </section>
            )}

            {automationOn && (
              <section
                className="ai-runtime-panel ai-cockpit"
                data-ai-state={aiVisualState}
                aria-label="AI trading cockpit"
              >
                <div className="ai-cockpit__topbar">
                  <div>
                    <p className="workspace-hero__eyebrow">Live market</p>
                    <div className="trade-help-line"><h2>Market</h2><TradingHelp topic="market" /></div>
                  </div>
                  <div className="ai-cockpit__status">
                    <MotionStatusOrb
                      tone={
                        aiVisualState === "error"
                          ? "error"
                          : aiVisualState === "blocked"
                            ? "warning"
                            : aiVisualState === "signal"
                              ? "info"
                              : "success"
                      }
                      active={automationOn}
                    />
                    <Badge
                      variant={
                        aiVisualState === "error"
                          ? "error"
                          : aiVisualState === "blocked"
                            ? "warning"
                            : "success"
                      }
                    >
                      {aiVisualState === "signal"
                        ? "SIGNAL READY"
                        : aiVisualState === "blocked"
                          ? "WAITING"
                          : aiVisualState === "error"
                            ? "DATA ISSUE"
                            : "SCANNING"}
                    </Badge>

                  </div>
                </div>

                <div
                  className="ai-cockpit__instruments"
                  aria-label="Active trading chart instruments"
                >
                  {watchedInstruments.map((instrument) => (
                    <button
                      key={instrument}
                      type="button"
                      className={
                        instrument === chartInstrument ? "is-active" : ""
                      }
                      onClick={() => setChartInstrument(instrument)}
                    >
                      {instrument}
                    </button>
                  ))}
                </div>

                <div className="ai-cockpit__grid">
                  <div className="ai-cockpit__chart-card">
                    <div className="ai-cockpit__chart-head">
                      <div>
                        <span className="ai-cockpit__label">
                          {visibleChartMarket?.instrument ?? chartInstrument}
                        </span>
                        <strong>{visibleChartMarket?.quote.bid ?? "—"}</strong>
                        <small className="ai-chart-load-status" role="status">
                          {chartTransitioning
                            ? `${chartLoading ? "Loading" : "Waiting for"} ${chartInstrument} · ${chartTimeframe}${visibleChartMarket ? " (previous view)" : ""}`
                            : `${chartTimeframe} market view`}
                        </small>
                      </div>
                      <div className="ai-cockpit__timeframes">
                        {(["M1", "M5", "M15", "H1", "H4"] as const).map((timeframe) => (
                          <button
                            key={timeframe}
                            type="button"
                            className={
                              chartTimeframe === timeframe ? "is-active" : ""
                            }
                            onClick={() => setChartTimeframe(timeframe)}
                          >
                            {timeframe}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="ai-cockpit__market-stats">
                      <div>
                        <span>Open</span>
                        <strong>{latestChartCandle?.open ?? "—"}</strong>
                      </div>
                      <div>
                        <span>High</span>
                        <strong>{latestChartCandle?.high ?? "—"}</strong>
                      </div>
                      <div>
                        <span>Low</span>
                        <strong>{latestChartCandle?.low ?? "—"}</strong>
                      </div>
                      <div>
                        <span>Spread</span>
                        <strong>{visibleChartMarket?.quote.spread ?? "—"}</strong>
                      </div>
                      <div
                        className={
                          chartMove != null && chartMove < 0
                            ? "is-down"
                            : "is-up"
                        }
                      >
                        <span>Last move</span>
                        <strong>
                          {chartMove == null || chartMovePercent == null
                            ? "—"
                            : `${chartMove >= 0 ? "+" : ""}${chartMove.toFixed(3)} (${chartMovePercent >= 0 ? "+" : ""}${chartMovePercent.toFixed(3)}%)`}
                        </strong>
                      </div>
                    </div>
                    <MarketPriceChart
                      seriesKey={`${visibleChartMarket?.instrument ?? "empty"}-${visibleChartMarket?.timeframe ?? "empty"}`}
                      transitioning={chartTransitioning}
                      candles={visibleChartMarket?.candles ?? []}
                    />
                  </div>

                  <details className="ai-dashboard-details ai-market-advanced">
                    <summary>Market analysis</summary>
                  <aside className={`ai-market-readiness ai-market-readiness--${tradeReadiness.band.toLowerCase()}`}>
                    <div className="trade-help-line"><span className="ai-cockpit__label">Current AI view</span><TradingHelp topic="analysis" /></div>
                    <strong>{tradeReadiness.headline}</strong>
                    <p>{tradeReadiness.detail}</p>
                    {tradeReadiness.secondaryChecks?.length ? (
                      <div
                        className="ai-market-readiness__extra-checks"
                        aria-label="Other active trade restrictions"
                      >
                        <span>Other active restrictions</span>
                        <ul>
                          {tradeReadiness.secondaryChecks.map((check) => (
                            <li key={check}>{check}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {tradeReadiness.researchNote ? (
                      <details className="ai-market-readiness__research">
                        <summary>Commission research · not blocking</summary>
                        <p>{tradeReadiness.researchNote}</p>
                      </details>
                    ) : null}
                    {!tradeReadiness.tradeExpected ? (
                      <small className="ai-market-readiness__score-explainer">
                        Readiness measures setup strength, not permission to open a trade.
                      </small>
                    ) : null}
                    <div className="ai-market-readiness__score">
                      <span>Readiness</span>
                      <b>{tradeReadiness.scoreUnavailable ? "—" : `${tradeReadiness.score}/100`}</b>
                    </div>
                    {tradeReadiness.instrument ? (
                      <div className="ai-market-readiness__focus">
                        <span>
                          {researchOnlyAiFocus
                            ? "Research-only focus"
                            : tradeReadiness.tradeExpected
                              ? "Qualified entry candidate"
                              : "Setup under evaluation"}
                        </span>
                        <b>{tradeReadiness.instrument}{tradeReadiness.direction ? ` · ${tradeReadiness.direction}` : ""}</b>
                        {researchOnlyAiFocus ? (
                          <small>This pair is not one of the four enabled DEMO instruments. Scanning it does not permit an entry; the chart stays on an enabled pair.</small>
                        ) : null}
                      </div>
                    ) : null}
                  </aside>
                  </details>
                </div>

                {showDeveloperDiagnostics ? (
                <details className="ai-cockpit__technical">
                  <summary>Technical details</summary>
                  <div className="ai-cockpit__technical-grid">
                    <div>
                      <span>Model</span>
                      <strong>
                        {automationRuntime?.model_version ?? "Awaiting model"}
                      </strong>
                    </div>
                    <div>
                      <span>Timeframes</span>
                      <strong>{automationRuntime?.timeframe ?? "MTF"}</strong>
                    </div>
                    <div>
                      <span>Last scan</span>
                      <strong>
                        {formatTimestamp(automationRuntime?.last_run_at)}
                      </strong>
                    </div>
                    <div>
                      <span>Next scan</span>
                      <strong>
                        {formatTimestamp(automationRuntime?.next_run_at)}
                      </strong>
                    </div>
                    <div>
                      <span>Replay steps</span>
                      <strong>
                        {automationRuntime?.replay_steps_total ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span>Executions</span>
                      <strong>
                        {automationRuntime?.executions_succeeded_total ?? 0}{" "}
                        succeeded
                      </strong>
                    </div>
                    <div>
                      <span>Last decision</span>
                      <strong>
                        {automationRuntime?.last_decision?.replaceAll(
                          "_",
                          " ",
                        ) ?? "WAITING"}
                      </strong>
                    </div>
                    <div>
                      <span>Market timestamp</span>
                      <strong>
                        {formatTimestamp(
                          automationRuntime?.last_market_data_at,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span>Fast market feed</span>
                      <strong>
                        {fastMarkFeed.provider ?? "VERIFYING"} · {fastMarkFeed.state.replaceAll("_", " ")} · {fastMarkFeed.freshCount}/{fastMarkFeed.expectedCount}
                      </strong>
                    </div>
                    <div>
                      <span>Feed last tick</span>
                      <strong>
                        {formatMarkFreshness(fastMarkFeed.latestObservedAt)}
                      </strong>
                    </div>
                    <div>
                      <span>Feed source lag</span>
                      <strong>
                        {fastMarkFeed.latestSourceLagMs == null
                          ? "Not available"
                          : `${Math.round(fastMarkFeed.latestSourceLagMs)} ms latest${
                              fastMarkFeed.maxFreshSourceLagMs == null
                                ? ""
                                : ` · ${Math.round(fastMarkFeed.maxFreshSourceLagMs)} ms max`
                            }`}
                      </strong>
                    </div>
                    <div>
                      <span>M5 reference divergence</span>
                      <strong>
                        {fastMarkFeed.divergencePips == null || fastMarkFeed.divergenceBps == null
                          ? "Not comparable"
                          : `${fastMarkFeed.divergencePips.toFixed(2)} pips · ${fastMarkFeed.divergenceBps.toFixed(2)} bps`}
                      </strong>
                    </div>
                    <div>
                      <span>Feed authority</span>
                      <strong>READ-ONLY · EXECUTION SEPARATE</strong>
                    </div>
                  </div>
                </details>
                ) : null}
              </section>
            )}

            <section
              id="simple-open-positions"
              className="ai-section ai-section--positions"
              aria-labelledby="open-positions-title"
            >
              <div className="ai-section__heading ai-section__heading--positions">
                <div>
                  <p className="workspace-hero__eyebrow">Live exposure</p>
                  <div className="trade-help-line"><h2 id="open-positions-title">Open Positions</h2><TradingHelp topic="positions" /></div>
                </div>
                <div className="ai-position-toolbar">
                  <div
                    className="ai-position-total"
                    aria-label="Total unrealized profit or loss"
                  >
                    <span>Total unrealized P&amp;L</span>
                    <strong
                      className={
                        totalUnrealisedPnlUnavailable || positionDisplay.lastKnown
                          ? ""
                          : totalUnrealisedPnl?.startsWith("-")
                            ? "is-negative"
                            : "is-positive"
                      }
                    >
                      {openPositionPnlLabel}
                    </strong>
                  </div>
                  <div
                    className="ai-view-toggle"
                    role="group"
                    aria-label="Open position display"
                  >
                    <button
                      type="button"
                      className={positionView === "table" ? "is-active" : ""}
                      aria-pressed={positionView === "table"}
                      onClick={() => setPositionView("table")}
                    >
                      Table
                    </button>
                    <button
                      type="button"
                      className={positionView === "grid" ? "is-active" : ""}
                      aria-pressed={positionView === "grid"}
                      onClick={() => setPositionView("grid")}
                    >
                      Grid
                    </button>
                  </div>
                  <Badge variant={aiOpenPositions.length && !positionDisplay.lastKnown ? "success" : "info"}>
                    {positionDisplay.countLabel}
                  </Badge>
                  <div className="ai-position-close-slot">
                  {aiOpenPositions.length > 0 && (
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      loading={closingAllPositions}
                      disabled={closingAllPositions || closingTradeId !== null}
                      onClick={() => void closeAllPositionsNow()}
                    >
                      {closingAllPositions ? "Closing all…" : "Close all"}
                    </Button>
                  )}
                  </div>
                </div>
              </div>
              <div className="ai-positions-viewport" tabIndex={0} aria-label="Open position list">
              {aiOpenPositions.length === 0 ? (
                <Card className="ai-empty-card">
                  <strong>{positionDisplay.emptyConfirmed ? "No positions open right now" : "Current positions not verified"}</strong>
                  {recentExecutionActivity.executionCount > 0 ? (
                    <p className="muted">
                      <strong>AI traded in the last 24 hours:</strong>{" "}
                      {recentExecutionActivity.executionCount}{" "}
                      {recentExecutionActivity.executionCount === 1
                        ? "execution"
                        : "executions"}
                      {" · "}
                      {recentExecutionActivity.wins}{" "}
                      {recentExecutionActivity.wins === 1 ? "win" : "wins"}
                      {" · "}
                      {recentExecutionActivity.losses}{" "}
                      {recentExecutionActivity.losses === 1 ? "loss" : "losses"}
                      {recentExecutionActivity.netRealisedPnl !== null
                        ? ` · ${
                            recentExecutionActivity.netRealisedPnl.startsWith("-")
                              ? ""
                              : "+"
                          }${money(
                            recentExecutionActivity.netRealisedPnl,
                            recentExecutionActivity.accountCurrency,
                          )}`
                        : ""}
                      {recentExecutionActivity.latestOpenedAt
                        ? ` · Last opened ${formatTimestamp(
                            recentExecutionActivity.latestOpenedAt,
                          )}`
                        : ""}
                    </p>
                  ) : null}
                  <p className="muted">
                    {positionDisplay.emptyConfirmed ? "Current unrealized P&L: " : "Position feed: "}
                    {openPositionPnlLabel}.
                  </p>
                  {latestClosedTrade ? (
                    <>
                      <p className="muted">
                        <strong>Latest completed AI trade:</strong>{" "}
                        {latestClosedTrade.instrument} {latestClosedTrade.direction}
                        {" · "}
                        {latestClosedTrade.lotSize} lot
                        {" · "}
                        {latestClosedTrade.realisedPnl?.startsWith("-") ? "" : "+"}
                        {money(
                          latestClosedTrade.realisedPnl,
                          latestClosedTrade.accountCurrency,
                        )}
                        {latestClosedTrade.closedAt
                          ? ` · Closed ${formatTimestamp(latestClosedTrade.closedAt)}`
                          : ""}
                      </p>
                      <p className="muted">
                        See Closed Trades below for the full execution history.
                      </p>
                    </>
                  ) : (
                    <p className="muted">
                      When AI automation opens a trade, its entry, current
                      price, costs and live unrealized P&amp;L will appear here.
                    </p>
                  )}
                </Card>
              ) : positionView === "table" ? (
                <PositionTable
                  positions={aiOpenPositions}
                  closingTradeId={closingTradeId}
                  onClose={(tradeId) => void closePositionNow(tradeId)}
                />
              ) : (
                <div className="ai-position-grid">
                  {aiOpenPositions.map((position) => (
                    <PositionCard
                      key={position.id}
                      position={position}
                      closing={closingTradeId === position.id}
                      onClose={(tradeId) => void closePositionNow(tradeId)}
                    />
                  ))}
                </div>
              )}
              </div>
            </section>

            <section
              className="ai-trading-grid ai-trading-grid--history"
              aria-label="Closed trades and recent AI activity"
            >
              <section
                id="simple-closed-trades"
                className="ai-section ai-history-card ai-section--closed-trades"
                aria-labelledby="closed-trades-title"
              >
                <div className="ai-section__heading">
                  <div>
                    <p className="workspace-hero__eyebrow">
                      Completed positions
                    </p>
                    <div className="trade-help-line"><h2 id="closed-trades-title">
                      Closed Trades &amp; Realized P&amp;L
                    </h2><TradingHelp topic="closed" /></div>
                  </div>
                  <div className="ai-section__heading-actions">
                    <Badge
                      variant={recentClosedTrades.length ? "success" : "info"}
                    >
                      {recentClosedTrades.length} recent
                    </Badge>
                    <Link href={closedTradeHistoryHref} prefetch={false} className="ai-text-link">
                      View all
                    </Link>
                  </div>
                </div>
                <div className="ai-history-viewport">
                {recentClosedTrades.length === 0 ? (
                  <Card className="ai-empty-card ai-empty-card--compact">
                    <strong>
                      No closed trades in the latest execution history
                    </strong>
                    <p className="muted">
                      Closed positions stay separate so realized profit or loss
                      remains easy to audit.
                    </p>
                  </Card>
                ) : (
                  <div className="ai-activity-list ai-activity-list--scroll">
                    {recentClosedTrades.map((trade) => (
                      <ExecutionRow key={trade.id} trade={trade} />
                    ))}
                  </div>
                )}
                </div>
              </section>

              <section
                className="ai-section ai-history-card ai-section--activity"
                aria-labelledby="recent-ai-activity-title"
              >
                <div className="ai-section__heading">
                  <div>
                    <p className="workspace-hero__eyebrow">
                      Orders &amp; decisions
                    </p>
                    <div className="trade-help-line"><h2 id="recent-ai-activity-title">Recent AI Activity</h2><TradingHelp topic="activity" /></div>
                  </div>
                  <Link href="/live-account" className="ai-text-link">
                    View all
                  </Link>
                </div>
                <div className="ai-history-viewport">
                {!execution || execution.recentExecutions.length === 0 ? (
                  <Card className="ai-empty-card ai-empty-card--compact">
                    <strong>No execution activity yet</strong>
                    <p className="muted">
                      Orders, fills, execution outcomes and AI workflow
                      decisions will appear here.
                    </p>
                  </Card>
                ) : (
                  <div className="ai-activity-list ai-activity-list--scroll">
                    {execution.recentExecutions.slice(0, 10).map((trade) => (
                      <ExecutionRow key={trade.id} trade={trade} />
                    ))}
                  </div>
                )}
                </div>
              </section>
            </section>

            <details className="ai-dashboard-details ai-engine-advanced">
              <summary>Advanced model information</summary>
            <section className="ai-active-model-strip" aria-label="Active AI decision engine">
              <div className="ai-active-model-strip__identity">
                <div className="trade-help-line"><span>Active decision engine</span><TradingHelp topic="model" /></div>
                <strong>{activeModelUi.label}</strong>
                <small>{activeModelUi.engineCode}</small>
                <strong data-testid="active-model-session-mode">Model policy (session): {describeCurrentTradingSession(terminal)}</strong>
              </div>
              <div className="ai-active-model-strip__signals" role="region" aria-label="Live model signal details" tabIndex={0}>
                <span>DEMO session: {describeProviderSessionModes(terminal, "DEMO")}</span>
                <span>LIVE session: {describeProviderSessionModes(terminal, "LIVE")}</span>
                <span>LIVE permission: {describeLiveModePermission(terminal?.risk?.liveModePermission)}</span>
                <span>Last evaluated account: {activeModelUi.evaluatedAccountLabel}</span>
                <span>{activeModelUi.planBLabel}</span>
                <span>{activeModelUi.trainedExpertLabel}</span>
                <span>{activeModelUi.m1TimingLabel}</span>
              </div>
              <Badge variant={activeModelUi.executable ? "success" : "info"}>
                {activeModelUi.executable ? "QUORUM READY" : "SCANNING"}
              </Badge>
            </section>
            <details className="ai-dashboard-details">
              <summary>Global policy diagnostics</summary>
              <p className="muted text-sm">Model policy (global): {activeModelUi.authorityLabel}</p>
              <p className="muted text-sm">This is the engine-wide preset, not the mode of the current trading session.</p>
            </details>

              <div
                className="ai-overview-summary-stack"
                aria-label="Trading snapshot"
              >
                <Card className="ai-overview-card ai-overview-card--compact">
                  <span className="ai-control-card__label">Open positions</span>
                  <strong className="ai-overview-card__value">
                    {positionDisplay.countLabel}
                  </strong>
                  <span className="muted text-sm">
                    AI-managed positions
                  </span>
                </Card>

                <Card className="ai-overview-card ai-overview-card--compact">
                  <span className="ai-control-card__label">Market status</span>
                  <strong className="ai-overview-card__value">
                    {market?.quote.bid ?? automationRuntime?.last_market_data_close ?? "—"}
                  </strong>
                  <span className="muted text-sm">
                    {market
                      ? `Updated ${formatTimestamp(market.quote.timestamp)}`
                      : automationRuntime?.last_market_data_at
                        ? `Updated ${formatTimestamp(automationRuntime.last_market_data_at)}`
                        : "Waiting for a market update"}
                  </span>
                </Card>
              </div>
              <Link href="/ai/counter" className="ai-text-link">MAIN vs COUNTER · Research</Link>
            </details>
            <section
              className="ai-simple-note"
              aria-label="Automatic risk protection"
            >
              <div>
                <div className="trade-help-line"><strong>Automatic risk protection is active</strong><TradingHelp topic="safeguards" /></div>
                <span>
                  There is no fixed trades-per-day cap. The AI may take every
                  qualified opportunity while daily loss, drawdown,
                  concurrent-position, margin, market-safety and kill-switch
                  protections remain enforced by the server.
                </span>
              </div>
              <Link href="/onboarding/risk" className="ai-text-link">
                View protection
              </Link>
            </section>
          </>
        )}

        <style jsx global>{`
          .ai-trader__hero,
          .ai-runtime-panel,
          .ai-control-card,
          .ai-overview-card,
          .ai-history-card {
            transition:
              transform 180ms ease,
              border-color 180ms ease,
              box-shadow 180ms ease,
              background 180ms ease;
          }
          .ai-runtime-panel {
            position: relative;
            overflow: hidden;
          }
          .ai-runtime-panel::after {
            content: "";
            position: absolute;
            top: 0;
            left: -38%;
            width: 38%;
            height: 1px;
            background: linear-gradient(
              90deg,
              transparent,
              rgba(56, 189, 248, 0.9),
              transparent
            );
            opacity: 0;
            pointer-events: none;
          }
          .ai-runtime-panel[data-ai-state="running"],
          .ai-runtime-panel[data-ai-state="scanning"] {
            border-color: rgba(34, 197, 94, 0.28);
            box-shadow:
              0 18px 50px rgba(2, 6, 23, 0.18),
              inset 0 0 30px rgba(34, 197, 94, 0.025);
          }
          .ai-runtime-panel[data-ai-state="running"]::after,
          .ai-runtime-panel[data-ai-state="scanning"]::after {
            opacity: 0.72;
            animation: irexSweep 3.2s linear infinite;
          }
          .ai-runtime-panel[data-ai-state="signal"] {
            border-color: rgba(56, 189, 248, 0.42);
            box-shadow: 0 20px 56px rgba(14, 165, 233, 0.12);
          }
          .ai-runtime-panel[data-ai-state="signal"]::after {
            opacity: 0.95;
            animation: irexSweep 1.35s linear infinite;
          }
          .ai-runtime-panel[data-ai-state="blocked"] {
            border-color: rgba(245, 158, 11, 0.34);
          }
          .ai-runtime-panel[data-ai-state="error"] {
            border-color: rgba(239, 68, 68, 0.36);
          }
          @keyframes irexSweep {
            from {
              transform: translateX(0);
            }
            to {
              transform: translateX(365%);
            }
          }
          @media (prefers-reduced-motion: reduce) {
            .ai-runtime-panel::after {
              animation: none !important;
            }
            .ai-trader__hero,
            .ai-runtime-panel,
            .ai-control-card,
            .ai-overview-card,
            .ai-history-card {
              transition: none !important;
            }
          }
        `}</style>

        {traderView === "simple" && terminal && !loading && !pendingAutomationAction && (
          <nav className="simple-trader-nav" aria-label="Simple trader navigation">
            <a href="#simple-trader-title"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4v3m0 10v3M4 12h3m10 0h3"/></svg>Overview</a>
            <a href="#simple-account-controls"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></svg>Controls</a>
            <a href="#simple-open-positions"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="12" width="4" height="8" rx="1"/><rect x="10" y="8" width="4" height="12" rx="1"/><rect x="16" y="4" width="4" height="16" rx="1"/></svg>Positions</a>
            <a href="#simple-closed-trades"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg>History</a>
          </nav>
        )}

        {pendingAutomationAction && (
          <div
            className="ai-confirm-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !togglingAutomation) {
                setPendingAutomationAction(null);
              }
            }}
          >
            <section
              className="ai-confirm-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="ai-confirm-title"
              aria-describedby="ai-confirm-description"
            >
              <div className="ai-confirm-dialog__header">
                <span className="ai-control-card__label">
                  {pendingAutomationAction === "RESET_RISK_PROTECTION" ||
                  pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START"
                    ? "Risk protection"
                    : pendingAutomationAction === "STOP"
                      ? "Confirmation required"
                      : "Ready to start"}
                </span>
                <h2 id="ai-confirm-title">
                  {pendingAutomationAction === "ENABLE_DEMO_AUTHORIZATION"
                    ? "Enable automated trading on this validated DEMO account?"
                    : pendingAutomationAction === "RESET_RISK_PROTECTION"
                      ? "Reset risk protection and continue AI Trading?"
                    : pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START"
                      ? "Reset risk protection and start AI Trading?"
                      : pendingAutomationAction === "STOP"
                        ? automationSuspended
                          ? "End paused AI session and close AI positions?"
                          : "Stop AI Trading and close AI positions?"
                        : "Start AI Trading?"}
                </h2>
              </div>

              <p
                id="ai-confirm-description"
                className="ai-confirm-dialog__description"
              >
                {pendingAutomationAction === "ENABLE_DEMO_AUTHORIZATION"
                  ? "The existing FULL_AUTO session is running, but its selected DEMO broker authorization is not ACTIVE. Confirming requests DEMO-only broker activation through the server's existing validated authorization endpoint. LIVE funds are never enabled; the AI still has to pass all model, profitability, risk and dispatch checks."
                  : pendingAutomationAction === "RESET_RISK_PROTECTION"
                    ? "A hard risk limit was reached, so new AI entries are paused. If you continue, iRexPro will keep every realised profit and loss in your history, reset the daily-loss measurement window, rebase maximum drawdown to current verified broker equity, and resume this AI session only after fresh server checks pass."
                  : pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START"
                    ? "Risk protection stopped the previous AI session. If you continue, iRexPro will keep every realised profit and loss in your history, reset the current risk window, then request a new AI session through the normal broker, allocation and execution gates. The new session establishes its drawdown baseline from current verified broker equity."
                    : pendingAutomationAction === "STOP"
                      ? automationSuspended
                        ? "This session is already blocking new AI entries. Confirming will end the paused session and immediately request closure of every currently open position that iRexPro can prove was opened by the AI."
                        : "Confirming will stop new AI trading first, then immediately request closure of every currently open position that iRexPro can prove was opened by the AI."
                      : "Confirm that you want iRexPro AI to begin trading this broker account automatically using the capital you allocated."}
              </p>

              <div
                className="ai-confirm-facts"
                aria-label="AI Trading confirmation details"
              >
                <div>
                  <span>Broker</span>
                  <strong>{connectionLabel(selectedBroker)}</strong>
                </div>
                <div>
                  <span>AI allocation</span>
                  <strong>
                    {money(
                      allocation?.allocatedCapital,
                      allocation?.accountCurrency,
                    )}
                  </strong>
                </div>
                <div>
                  <span>Open positions shown</span>
                  <strong>{positionDisplay.countLabel}</strong>
                </div>
              </div>

              {pendingAutomationAction === "ENABLE_DEMO_AUTHORIZATION" ? (
                <Alert variant="warning">
                  Only the selected, previously validated DEMO broker can be
                  activated. This can permit new DEMO orders under existing
                  server-enforced protections; it does not override negative
                  expectancy, model-admission or loss limits.
                </Alert>
              ) : pendingAutomationAction === "RESET_RISK_PROTECTION" ||
              pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START" ? (
                <Alert variant="warning">
                  <strong>Continuing can create additional losses today.</strong>{" "}
                  {pendingAutomationAction === "RESET_RISK_PROTECTION"
                    ? "Choose Keep Session Paused if you do not want iRexPro to take more trades after this risk limit was reached."
                    : "Choose Keep Protection Active if you do not want iRexPro to start a new AI session after this risk limit was reached."}{" "}
                  Historical P&L is not changed. The daily-loss window and drawdown baseline restart from this confirmed reset; all other server risk and market checks remain enforced.
                </Alert>
              ) : pendingAutomationAction === "STOP" ? (
                <Alert variant="warning">
                  <strong>Stopping also closes AI-opened positions.</strong>{" "}
                  Broker market conditions determine the actual exit price. If a
                  broker cannot immediately prove a closure, iRexPro will report
                  it as unresolved/reconciliation pending instead of pretending
                  it is closed.
                </Alert>
              ) : (
                <Alert variant={selectedBroker?.accountType === "LIVE" ? "warning" : "info"}>
                  {selectedBroker?.accountType === "LIVE" ? (
                    <div className="ai-confirm-dialog__live-warning">
                      <strong>You selected a real-money LIVE account.</strong>
                      <p>
                        Confirming requests this account&apos;s LIVE authorization
                        from the server and starts the AI only if the provider is
                        production-verified and all trading gates pass. The AI
                        may then open and close real-money positions; losses can
                        exceed the amount expected at a stop in volatile markets.
                        If certification is incomplete, no session is started.
                      </p>
                    </div>
                  ) : (
                    <>
                      Once started, the AI may open, manage and close positions
                      automatically within your allocation and server-enforced
                      protections until you stop AI Trading.
                    </>
                  )}
                </Alert>
              )}

              <div className="ai-confirm-dialog__actions">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={togglingAutomation}
                  onClick={() => setPendingAutomationAction(null)}
                >
                  {pendingAutomationAction === "RESET_RISK_PROTECTION"
                    ? "Keep Session Paused"
                    : pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START"
                      ? "Keep Protection Active"
                      : pendingAutomationAction === "STOP"
                        ? automationSuspended
                          ? "Keep Session Paused"
                          : "Keep AI Trading Running"
                        : "Cancel"}
                </Button>
                <Button
                  type="button"
                  variant={
                    pendingAutomationAction === "STOP" ? "danger" : "primary"
                  }
                  loading={togglingAutomation}
                  autoFocus
                  onClick={() => void confirmAutomationAction()}
                >
                  {pendingAutomationAction === "ENABLE_DEMO_AUTHORIZATION"
                    ? "Activate DEMO automation"
                    : pendingAutomationAction === "RESET_RISK_PROTECTION"
                      ? "Reset & Continue AI Trading"
                    : pendingAutomationAction === "RESET_RISK_PROTECTION_AND_START"
                      ? "Reset & Start AI Trading"
                      : pendingAutomationAction === "STOP"
                        ? automationSuspended
                          ? "End Session & Close AI Positions"
                          : "Stop & Close AI Positions"
                        : "Start AI Trading"}
                </Button>
              </div>
            </section>
          </div>
        )}
      </main>
    </DashboardShell>
  );
}
