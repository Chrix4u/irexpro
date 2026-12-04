import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { AuditAction } from '../../../common/enums/audit-action.enum';
import { AuditService } from '../../audit/audit.service';
import { DataSource } from 'typeorm';
import { BrokerService } from '../../broker/broker.service';
import type {
  BrokerPosition,
  LiveRelativeProtectionReceipt,
} from '../../broker/interfaces/broker-adapter.interface';
import { verifyRelativeProtectionAgainstAllocation } from '../../broker/adapters/ctrader/ctrader-live-protection-receipt';
import { DemoProtectedProfitRunnerOrchestrator } from './demo-protected-profit-runner-orchestrator.service';
import { evaluateVerifiedProfitRunnerHold } from './verified-profit-stop-runner-policy';
import { type DemoProfitStopIntentState } from './demo-profit-stop-amendment-state';
import { CTRADER_FAMILY_BROKER_IDS } from '../../broker/registry/broker-catalog';
import { ExecutionService } from '../execution.service';
import { TradeCloseReason } from '../entities/trade.entity';
import { evaluatePaperProfitLock } from '../../broker/adapters/paper-broker.adapter';
import {
  evaluateLiveProfitProtection,
  isFreshLiveProtectionMark,
  verifyLiveProtectionBarriers,
} from './live-profit-protection-policy';
import type { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { evaluateProtectedRunnerShadow } from './protected-runner-shadow';
import { evaluateVerifiedProtectedRunnerStopShadow } from './verified-profit-runner-stop-shadow';
import { evaluateProfitLockPatienceShadow } from './profit-lock-patience-shadow';
import {
  evaluateCandleAwareProfitExitShadow,
  composeAsOfNativeM5FromFiveM1,
  type CompletedProfitExitCandle,
} from './candle-aware-profit-patience-shadow';
import { evaluateZaiP1ReversalDemoPreflight } from './zai-p1-reversal-demo-canary';
import { evaluatePepperstonePeakLossRescue } from './pepperstone-peak-loss-rescue';
import { evaluatePepperstoneDemoNetProfitLock } from './pepperstone-demo-net-profit-lock';
import { evaluatePepperstoneDemoExitMonitor } from './pepperstone-demo-exit-signal-monitor';
import {
  evaluateCtraderStopDistanceProof,
  normalizeIndicativeCtraderStopToTick,
} from './ctrader-native-min-stop-distance-shadow';
import {
  evaluatePepperstoneDemoAdverseCut,
  PEPPERSTONE_DEMO_ADVERSE_CUT_ARTIFACT,
} from './pepperstone-demo-adverse-cut';
import {
  evaluatePepperstoneDemoPostPeakAdverseRescue,
  PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE_ARTIFACT,
} from './pepperstone-demo-post-peak-rescue';
import { evaluatePepperstoneHighPeakGivebackShadow } from './pepperstone-high-peak-giveback-shadow';
import {
  evaluatePepperstoneDemoRolloverExposure,
  isForexFinalTenMinutesBeforeRollover,
  PEPPERSTONE_DEMO_ROLLOVER_EXPOSURE_ARTIFACT,
} from './pepperstone-rollover-exposure-shadow';

const LIVE_DEMO_PROFIT_PROTECTION_INTERVAL_MS = 5_000;
// Maximum ordinary adverse-thesis grace from actual position open. A new
// interval never starts at each scan/restart; a hard broker SL is never moved.
export const CONTINUATION_RECOVERY_GRACE_MINUTES = 4.5;

export interface LiveDemoM1AdverseEvidence {
  completedBars: number;
  adverseBars: number;
  alignedLatestBodyPressure: number;
  alignedMomentum3: number;
  latestAgeSeconds: number;
  /** Independently observed cTrader quotes, never inferred from trendbar tick volume. */
  liveQuoteBars?: number;
  /** Count of truly consecutive latest completed, independently quoted M1 bars. */
  consecutiveLiveQuoteBars?: number;
  latestLiveSpreadPrice?: number | null;
}

export interface LiveDemoAdverseProtectionDecision {
  shouldClose: boolean;
  reason:
    | 'TOO_EARLY'
    | 'INVALID_RISK'
    | 'PROFIT_PROTECTION_OWNS_TRADE'
    | 'NOT_ADVERSE'
    | 'M1_EVIDENCE_UNAVAILABLE'
    | 'RECOVERY_FORMING'
    | 'ADVERSE_THESIS_FAILED'
    | 'EMERGENCY_ADVERSE_CUT'
    | 'HOLD';
  currentR: number | null;
}

/**
 * A narrowly scoped hold for EXISTING trend-continuation positions, never a
 * new entry permission. Does not suppress broker stop, emergency adverse cut,
 * confirmed opposite reversal, profit protection, or manual exit.
 * Fail-closed on missing/stale same-side context and broker quote evidence.
 */
export function evaluateContinuationRecoveryGrace(input: {
  tradeDirection: 'BUY' | 'SELL';
  strategyRoute: string | null;
  elapsedMinutes: number;
  currentR: number | null;
  adverseReason: LiveDemoAdverseProtectionDecision['reason'];
  m1Evidence: LiveDemoM1AdverseEvidence | null;
  m5Aligned: number | null;
  m15Aligned: number | null;
  alignmentObservedAt: Date | null;
  observedAt: Date;
  authoritativeStop: number | null;
  brokerStop: number | null;
  currentPrice: number | null;
}): boolean {
  if (
    input.strategyRoute !== 'TREND_CONTINUATION' ||
    input.adverseReason !== 'ADVERSE_THESIS_FAILED' ||
    !Number.isFinite(input.elapsedMinutes) ||
    input.elapsedMinutes < 1 ||
    input.elapsedMinutes >= CONTINUATION_RECOVERY_GRACE_MINUTES ||
    input.currentR === null ||
    !Number.isFinite(input.currentR) ||
    input.currentR <= -0.65 ||
    input.currentR > -0.45 ||
    input.authoritativeStop === null ||
    input.authoritativeStop <= 0 ||
    input.brokerStop === null ||
    input.brokerStop <= 0 ||
    // A configured DB stop is not sufficient: the broker must actually show
    // the same protective stop for the currently open position.
    Math.abs(input.brokerStop - input.authoritativeStop) >
      Math.max(0.00001, input.authoritativeStop * 1e-7) ||
    input.currentPrice === null ||
    input.currentPrice <= 0 ||
    (input.tradeDirection === 'BUY'
      ? input.currentPrice <= input.authoritativeStop
      : input.currentPrice >= input.authoritativeStop)
  ) {
    return false;
  }
  const m1 = input.m1Evidence;
  if (
    !m1 ||
    m1.completedBars < 2 ||
    (m1.consecutiveLiveQuoteBars ?? 0) < 2 ||
    m1.latestAgeSeconds < 0 ||
    m1.latestAgeSeconds > 90 ||
    !Number.isFinite(m1.alignedLatestBodyPressure) ||
    !Number.isFinite(m1.alignedMomentum3)
  ) {
    return false;
  }
  if (
    input.m5Aligned === null ||
    input.m15Aligned === null ||
    !Number.isFinite(input.m5Aligned) ||
    !Number.isFinite(input.m15Aligned) ||
    input.m5Aligned <= 0 ||
    input.m15Aligned <= 0 ||
    !input.alignmentObservedAt
  ) {
    return false;
  }
  const asOfAge = (input.observedAt.getTime() - input.alignmentObservedAt.getTime()) / 1000;
  return Number.isFinite(asOfAge) && asOfAge >= 0 && asOfAge <= 150;
}

export interface LiveDemoTrainedExpertThesis {
  direction: 'BUY' | 'SELL' | null;
  allBrokerNative: boolean;
  longVotes: number;
  shortVotes: number;
  ensembleConfidence: number | null;
  freshnessSeconds: number | null;
}

export interface LiveDemoAuthoritativeThesis {
  direction: 'BUY' | 'SELL';
  evaluatedAt: Date;
  executionAuthority: string;
  blockers: string[];
  planBStrategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null;
  authorityExecutable: boolean;
  trainedExpert: LiveDemoTrainedExpertThesis | null;
}

export interface LiveDemoThesisProtectionDecision {
  shouldClose: boolean;
  reason:
    | 'INVALID_RISK'
    | 'NO_THESIS'
    | 'THESIS_STALE'
    | 'SAME_DIRECTION'
    | 'OPPOSITE_EXPERT_PROFIT_HARVEST'
    | 'OPPOSITE_NOT_CONFIRMED_REVERSAL'
    | 'CONFIRMED_REVERSAL_NEAR_BREAKEVEN'
    | 'CONFIRMED_REVERSAL_HARD_CUT'
    | 'CONFIRMED_REVERSAL_RECOVERY_WINDOW'
    | 'CONFIRMED_REVERSAL_GRACE_EXPIRED';
  currentR: number | null;
}

export function evaluateLiveDemoThesisProtection(input: {
  tradeDirection: 'BUY' | 'SELL';
  currentPnl: number;
  initialRiskPnl: number;
  observedAt: Date;
  latestThesis: LiveDemoAuthoritativeThesis | null;
}): LiveDemoThesisProtectionDecision {
  const hold = (
    reason: LiveDemoThesisProtectionDecision['reason'],
    currentR: number | null,
  ): LiveDemoThesisProtectionDecision => ({ shouldClose: false, reason, currentR });
  if (!Number.isFinite(input.initialRiskPnl) || input.initialRiskPnl <= 0) {
    return hold('INVALID_RISK', null);
  }
  const currentR = input.currentPnl / input.initialRiskPnl;
  const thesis = input.latestThesis;
  if (!thesis) return hold('NO_THESIS', currentR);

  const thesisAgeSeconds = (input.observedAt.getTime() - thesis.evaluatedAt.getTime()) / 1000;
  if (!Number.isFinite(thesisAgeSeconds) || thesisAgeSeconds < 0 || thesisAgeSeconds > 150) {
    return hold('THESIS_STALE', currentR);
  }
  if (thesis.direction === input.tradeDirection) return hold('SAME_DIRECTION', currentR);

  const expert = thesis.trainedExpert;
  const opposingExpertVotes =
    input.tradeDirection === 'BUY' ? (expert?.shortVotes ?? 0) : (expert?.longVotes ?? 0);
  const sameDirectionExpertVotes =
    input.tradeDirection === 'BUY' ? (expert?.longVotes ?? 0) : (expert?.shortVotes ?? 0);
  const unanimousFreshExpertOpposition =
    expert?.direction === thesis.direction &&
    expert.allBrokerNative === true &&
    opposingExpertVotes >= 3 &&
    sameDirectionExpertVotes === 0 &&
    expert.ensembleConfidence !== null &&
    expert.ensembleConfidence >= 0.7 &&
    expert.freshnessSeconds !== null &&
    expert.freshnessSeconds >= 0 &&
    expert.freshnessSeconds <= 120;

  if (currentR >= 0.15 && unanimousFreshExpertOpposition) {
    return { shouldClose: true, reason: 'OPPOSITE_EXPERT_PROFIT_HARVEST', currentR };
  }

  const confirmedReversal =
    thesis.executionAuthority === 'BROKER_NATIVE' &&
    thesis.blockers.length === 0 &&
    thesis.authorityExecutable === true &&
    thesis.planBStrategyRoute === 'CONFIRMED_REVERSAL';
  if (!confirmedReversal) return hold('OPPOSITE_NOT_CONFIRMED_REVERSAL', currentR);

  if (currentR >= -0.12) {
    return { shouldClose: true, reason: 'CONFIRMED_REVERSAL_NEAR_BREAKEVEN', currentR };
  }
  if (currentR <= -0.35) {
    return { shouldClose: true, reason: 'CONFIRMED_REVERSAL_HARD_CUT', currentR };
  }
  if (thesisAgeSeconds >= 45) {
    return { shouldClose: true, reason: 'CONFIRMED_REVERSAL_GRACE_EXPIRED', currentR };
  }
  return hold('CONFIRMED_REVERSAL_RECOVERY_WINDOW', currentR);
}

/**
 * DEMO-only adverse-thesis guard.
 *
 * Broker SL remains the hard backstop. This guard only acts after at least one
 * completed broker-native M1 candle confirms that a materially losing trade is
 * still moving against its entry thesis. A trade that already armed the
 * profit-lock is owned by profit protection instead, preventing competing exit
 * authorities.
 */
export function evaluateLiveDemoAdverseProtection(input: {
  elapsedMinutes: number;
  currentPnl: number;
  initialRiskPnl: number;
  maxFavorablePnl: number;
  profitLockArmed: boolean;
  m1Evidence: LiveDemoM1AdverseEvidence | null;
}): LiveDemoAdverseProtectionDecision {
  const hold = (
    reason: LiveDemoAdverseProtectionDecision['reason'],
    currentR: number | null,
  ): LiveDemoAdverseProtectionDecision => ({ shouldClose: false, reason, currentR });
  if (!Number.isFinite(input.initialRiskPnl) || input.initialRiskPnl <= 0) {
    return hold('INVALID_RISK', null);
  }
  const currentR = input.currentPnl / input.initialRiskPnl;
  if (!Number.isFinite(input.elapsedMinutes) || input.elapsedMinutes < 1) {
    return hold('TOO_EARLY', currentR);
  }
  if (input.profitLockArmed) return hold('PROFIT_PROTECTION_OWNS_TRADE', currentR);
  if (currentR >= 0) return hold('NOT_ADVERSE', currentR);

  const evidence = input.m1Evidence;
  if (
    !evidence ||
    evidence.completedBars < 1 ||
    evidence.latestAgeSeconds < 0 ||
    evidence.latestAgeSeconds > 90
  ) {
    return hold('M1_EVIDENCE_UNAVAILABLE', currentR);
  }

  if (evidence.alignedLatestBodyPressure > 0.2 && evidence.alignedMomentum3 >= 0) {
    return hold('RECOVERY_FORMING', currentR);
  }

  const favorableR = Math.max(0, input.maxFavorablePnl) / input.initialRiskPnl;
  const latestStillOpposing = evidence.alignedLatestBodyPressure <= -0.35;
  const persistentOpposition =
    evidence.completedBars >= 2 &&
    evidence.adverseBars >= Math.min(2, evidence.completedBars) &&
    evidence.alignedMomentum3 <= -0.15;

  if (currentR <= -0.65 && favorableR < 0.15 && latestStillOpposing) {
    return { shouldClose: true, reason: 'EMERGENCY_ADVERSE_CUT', currentR };
  }
  if (currentR <= -0.45 && favorableR < 0.15 && latestStillOpposing && persistentOpposition) {
    return { shouldClose: true, reason: 'ADVERSE_THESIS_FAILED', currentR };
  }
  return hold('HOLD', currentR);
}

/**
 * Prospective pre-exit trend recheck run in SHADOW mode as-of the moment
 * an existing DEMO profit lock asks to close. A proposed HOLD is research
 * evidence only; it cannot delay, cancel or replace the protective close.
 */
export interface LiveDemoProfitLockTrendRecheckDecision {
  wouldHoldIfEnabled: boolean;
  reason:
    | 'NO_THESIS'
    | 'THESIS_STALE'
    | 'THESIS_NOT_EXECUTABLE'
    | 'THESIS_OPPOSES_TRADE'
    | 'EXPERT_NOT_ALIGNED'
    | 'M1_LIVE_EVIDENCE_MISSING'
    | 'M1_MOMENTUM_NOT_SUPPORTIVE'
    | 'CONTINUATION_CANDIDATE';
  thesisAgeSeconds: number | null;
}

export function evaluateLiveDemoProfitLockTrendRecheck(input: {
  tradeDirection: 'BUY' | 'SELL';
  observedAt: Date;
  latestThesis: LiveDemoAuthoritativeThesis | null;
  m1Evidence: LiveDemoM1AdverseEvidence | null;
}): LiveDemoProfitLockTrendRecheckDecision {
  const reject = (
    reason: LiveDemoProfitLockTrendRecheckDecision['reason'],
    thesisAgeSeconds: number | null,
  ): LiveDemoProfitLockTrendRecheckDecision => ({
    wouldHoldIfEnabled: false,
    reason,
    thesisAgeSeconds,
  });
  const thesis = input.latestThesis;
  if (!thesis) return reject('NO_THESIS', null);

  const thesisAgeSeconds = (input.observedAt.getTime() - thesis.evaluatedAt.getTime()) / 1_000;
  if (!Number.isFinite(thesisAgeSeconds) || thesisAgeSeconds < 0 || thesisAgeSeconds > 90) {
    return reject('THESIS_STALE', thesisAgeSeconds);
  }
  if (
    thesis.executionAuthority !== 'BROKER_NATIVE' ||
    !thesis.authorityExecutable ||
    thesis.blockers.length > 0
  ) {
    return reject('THESIS_NOT_EXECUTABLE', thesisAgeSeconds);
  }
  if (thesis.direction !== input.tradeDirection) {
    return reject('THESIS_OPPOSES_TRADE', thesisAgeSeconds);
  }

  const expert = thesis.trainedExpert;
  const supportingVotes =
    input.tradeDirection === 'BUY' ? (expert?.longVotes ?? 0) : (expert?.shortVotes ?? 0);
  const opposingVotes =
    input.tradeDirection === 'BUY' ? (expert?.shortVotes ?? 0) : (expert?.longVotes ?? 0);
  if (
    !expert ||
    !expert.allBrokerNative ||
    expert.direction !== input.tradeDirection ||
    supportingVotes < 2 ||
    opposingVotes > 0 ||
    expert.ensembleConfidence === null ||
    expert.ensembleConfidence < 0.7 ||
    expert.freshnessSeconds === null ||
    expert.freshnessSeconds < 0 ||
    expert.freshnessSeconds > 60
  ) {
    return reject('EXPERT_NOT_ALIGNED', thesisAgeSeconds);
  }

  const m1 = input.m1Evidence;
  if (
    !m1 ||
    m1.completedBars < 2 ||
    (m1.liveQuoteBars ?? 0) < 2 ||
    m1.latestAgeSeconds < 0 ||
    m1.latestAgeSeconds > 90
  ) {
    return reject('M1_LIVE_EVIDENCE_MISSING', thesisAgeSeconds);
  }
  if (m1.alignedLatestBodyPressure < 0.15 || m1.alignedMomentum3 < 0.1 || m1.adverseBars > 1) {
    return reject('M1_MOMENTUM_NOT_SUPPORTIVE', thesisAgeSeconds);
  }
  return { wouldHoldIfEnabled: true, reason: 'CONTINUATION_CANDIDATE', thesisAgeSeconds };
}

/**
 * Read-only parity check for Pepperstone/IC Markets DEMO positions.
 * Compare the existing cTrader profit lock against the prior BROKER-observed
 * mark to identify the first candidate exit; never grant execution authority.
 */
export function evaluateAlternativeDemoProfitLockShadow(input: {
  previousObservationCount: number;
  previousMaxFavorablePnl: number;
  previousProfitGiveback: number;
  maxFavorablePnl: number;
  currentPnl: number;
  initialRiskPnl: number | null;
  isM1Strategy: boolean;
  strategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null;
}) {
  const disabled = {
    mode: 'SHADOW_ONLY' as const,
    wouldClose: false,
    firstCrossing: false,
    protectedFloorPnl: null as string | null,
    retentionFraction: null as string | null,
    noTradeAuthority: true as const,
    modifiesExecution: false as const,
  };
  const risk = input.initialRiskPnl;
  if (
    risk === null ||
    !Number.isFinite(risk) ||
    risk <= 0 ||
    ![
      input.previousMaxFavorablePnl,
      input.previousProfitGiveback,
      input.maxFavorablePnl,
      input.currentPnl,
    ].every(Number.isFinite)
  ) {
    return disabled;
  }
  const options = {
    initialRiskPnl: money(risk),
    isM1Strategy: input.isM1Strategy,
    strategyRoute: input.strategyRoute,
  };
  const current = evaluatePaperProfitLock({
    ...options,
    maxFavorablePnl: money(input.maxFavorablePnl),
    currentPnl: money(input.currentPnl),
  });
  const previous = evaluatePaperProfitLock({
    ...options,
    maxFavorablePnl: money(input.previousMaxFavorablePnl),
    currentPnl: money(input.previousMaxFavorablePnl - input.previousProfitGiveback),
  });
  return {
    mode: 'SHADOW_ONLY' as const,
    wouldClose: current.shouldClose,
    firstCrossing:
      input.previousObservationCount > 0 && current.shouldClose && !previous.shouldClose,
    protectedFloorPnl: current.protectedFloorPnl,
    retentionFraction: current.retentionFraction,
    noTradeAuthority: true as const,
    modifiesExecution: false as const,
  };
}

interface OpenAiTradeRow {
  trade_id: string;
  user_id: string;
  broker_connection_id: string;
  external_order_id: string | null;
  external_position_id: string | null;
  verified_stored_position_id: string | null;
  instrument: string;
  direction: 'BUY' | 'SELL';
  max_favorable_pnl: string | number | null;
  max_adverse_pnl: string | number | null;
  profit_giveback: string | number | null;
  path_observation_count: string | number | null;
  path_peak_observed_at: Date | string | null;
  initial_risk_pnl: string | number | null;
  live_initial_risk_pnl?: string | number | null;
  fill_price?: string | number | null;
  trade_intent_id?: string | null;
  stop_loss: string | number | null;
  take_profit: string | number | null;
  path_last_observed_at: Date | string | null;
  lot_size: string | number | null;
  account_currency: string | null;
  opened_at: Date | string | null;
  is_m1_strategy: boolean;
  strategy_route: string | null;
  guarded_pullback_continuation?: boolean;
}

function finite(value: unknown): number | null {
  // A missing broker P&L is NOT zero profit. Never manufacture an observed
  // path point (or let an unquoted close appear as a break-even reading).
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Accept only standard FX presentation aliases, not arbitrary symbol suffixes.
function sameLiveFxInstrument(a: string, b: string): boolean {
  const canonical = (name: string) =>
    /^[A-Za-z]{3}\/?[A-Za-z]{3}$/.test(name) ? name.replace('/', '').toUpperCase() : name;
  return canonical(a) === canonical(b);
}

function money(value: number): string {
  return value.toFixed(8);
}

/**
 * Shared cTrader position observer for DEMO and LIVE accounts.
 *
 * Path telemetry uses the same broker-backed calculation in both modes.
 * Existing experimental DEMO exit authority remains separately fenced;
 * collecting LIVE observations never authorizes a close or amendment.
 */
@Injectable()
export class LiveDemoProfitProtectionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveDemoProfitProtectionService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  // One non-blocking audit per position/minute, not every 5s price-path tick.
  private readonly rolloverShadowObservedMinute = new Map<string, number>();
  // Independent read-only candlestick recheck, at most once per position/minute.
  // Never holds up five-second broker profit protection or modifies orders.
  private readonly exitIntelligenceObservedMinute = new Map<string, number>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly brokerService: BrokerService,
    private readonly executionService: ExecutionService,
    @Optional() private readonly auditService?: AuditService,
    @Optional()
    private readonly protectedRunnerOrchestrator?: DemoProtectedProfitRunnerOrchestrator,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    const initial = setTimeout(() => void this.runOnce(), 2_000);
    initial.unref?.();
    this.timer = setInterval(() => void this.runOnce(), LIVE_DEMO_PROFIT_PROTECTION_INTERVAL_MS);
    this.timer.unref?.();
    this.logger.log(
      `cTrader DEMO profit protection enabled cadence=${LIVE_DEMO_PROFIT_PROTECTION_INTERVAL_MS / 1000}s authority=PROFIT_PROTECTION liveProtectionRequested=${process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION === 'enabled'}`,
    );
    this.logger.log(
      'Owner exact-account LIVE profit protection ' +
        (process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION === 'enabled'
          ? 'REQUESTED_REQUIRES_SCOPE_AND_FRESH_EVIDENCE'
          : 'DISABLED_OBSERVATION_ONLY'),
    );
    this.logger.log(
      `Pepperstone owner USD DEMO progressive TP-relative peak retention ` +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_PROGRESSIVE_TP_RETENTION === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK === 'enabled' &&
        !!process.env.VPS_FOREX_SCANNER_USER_ID
          ? 'ENABLED_DEMO_ONLY'
          : 'DISABLED') +
        ' originalBrokerTP_SL=UNCHANGED LIVE=false',
    );
    this.logger.log(
      `Pepperstone owner USD DEMO tiered alternate peak retention (65/75/80) ` +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION === 'enabled' &&
        !!process.env.VPS_FOREX_SCANNER_USER_ID
          ? 'ENABLED_DEMO_ONLY'
          : 'DISABLED') +
        ' LIVE=false brokerSL_TP=UNCHANGED',
    );
    this.logger.log(
      `Pepperstone cTrader DEMO alternate-route 0.50R after-fee giveback ` +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK === 'enabled' &&
        process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK === 'enabled'
          ? 'ENABLED_DEMO_ONLY'
          : 'DISABLED') +
        ' LIVE=false originalBrokerTP_SL=UNCHANGED',
    );
    this.logger.log(
      'Pepperstone owner USD DEMO persistent adverse M1 cut ' +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT === 'enabled' &&
        !!process.env.VPS_FOREX_SCANNER_USER_ID
          ? 'ENABLED_DEMO_ONLY'
          : 'DISABLED') +
        ' requires=2_consecutive_broker_native_adverse_M1 live=false originalBrokerSL_TP=UNCHANGED',
    );
    this.logger.log(
      `Pepperstone cTrader DEMO early-net-giveback protection ` +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK === 'enabled'
          ? 'ENABLED_DEMO_ONLY'
          : 'DISABLED_SHADOW_ONLY') +
        ' LIVE=false originalBrokerTP_SL=UNCHANGED',
    );
    this.logger.log(
      'Pepperstone owner USD DEMO continuing-position M1 exit intelligence ' +
        (process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR === 'enabled'
          ? 'ENABLED_SHADOW_ONLY'
          : 'DISABLED') +
        ' independentReview=once_per_position_minute profitLockCadence=5s ' +
        'brokerSL_TP=UNCHANGED tradingAuthority=NONE',
    );
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.exitIntelligenceObservedMinute.clear();
  }

  async runOnce(observedAt = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.loadOpenAiTrades();
      const groups = new Map<string, OpenAiTradeRow[]>();
      for (const row of rows) {
        const key = `${row.user_id}:${row.broker_connection_id}`;
        const group = groups.get(key) ?? [];
        group.push(row);
        groups.set(key, group);
      }

      for (const trades of groups.values()) {
        const first = trades[0];
        if (!first) continue;
        try {
          const snapshot = await this.brokerService.getOpenPositionsForConnection(
            first.broker_connection_id,
            first.user_id,
          );
          const accountMode = String(snapshot.connection.accountType).toUpperCase();
          if (
            !CTRADER_FAMILY_BROKER_IDS.includes(snapshot.connection.brokerId) ||
            snapshot.connection.id !== first.broker_connection_id ||
            !['DEMO', 'LIVE'].includes(accountMode)
          ) {
            continue;
          }
          for (const trade of trades) {
            const verifiedStoredPositionId = trade.verified_stored_position_id;
            const telemetryOnlyPositionResolution =
              !trade.external_position_id &&
              !!verifiedStoredPositionId &&
              verifiedStoredPositionId !== trade.external_order_id;
            const providerPositionId =
              trade.external_position_id ?? verifiedStoredPositionId ?? trade.external_order_id;
            if (!providerPositionId) continue;
            const matchingPositions = snapshot.positions.filter(
              (position) => position.externalOrderId === providerPositionId,
            );
            if (matchingPositions.length !== 1) continue;
            const position = matchingPositions[0];
            if (!position || position.markIsStale === true) continue;
            // LIVE observations require a fresh, matching provider position.
            // This cannot confer exit authority or change provider orders.
            if (
              accountMode === 'LIVE' &&
              (!isFreshLiveProtectionMark(position, Date.now()) ||
                snapshot.positions.filter((p) => p.externalOrderId === providerPositionId)
                  .length !== 1 ||
                !sameLiveFxInstrument(position.instrument, trade.instrument) ||
                position.direction !== trade.direction)
            )
              continue;
            const currentPnl = finite(position.unrealisedPnl);
            // Broker-native price-path evidence has value even if the capital
            // allocation's R-at-stop proof is absent. Risk-less observations
            // must never activate an automated exit.
            if (currentPnl === null) continue;

            const previousPeak = finite(trade.max_favorable_pnl) ?? 0;
            const previousAdverse = finite(trade.max_adverse_pnl) ?? 0;
            const maxFavorablePnl = Math.max(0, previousPeak, currentPnl);
            const maxAdversePnl = Math.min(0, previousAdverse, currentPnl);
            const profitGiveback = Math.max(0, maxFavorablePnl - currentPnl);
            const observationCount = Math.max(0, Number(trade.path_observation_count) || 0) + 1;
            const isNewPeak = currentPnl > previousPeak;
            const markTime = accountMode === 'LIVE' ? position.markObservedAt! : observedAt;
            const peakObservedAt = isNewPeak
              ? markTime
              : trade.path_peak_observed_at
                ? new Date(trade.path_peak_observed_at)
                : markTime;

            await this.persistTelemetry({
              tradeId: trade.trade_id,
              maxFavorablePnl,
              maxAdversePnl,
              profitGiveback,
              observationCount,
              peakObservedAt,
              observedAt: markTime,
            });

            // A stored order-to-position proof may restore telemetry identity,
            // but it must never widen the existing trade/exit authority. Keep
            // every LIVE/DEMO exit and amendment path on the trade's own
            // external_position_id/external_order_id identity.
            if (telemetryOnlyPositionResolution) continue;

            // Observation is shared; existing DEMO-only execution pilots stay fenced.
            if (accountMode === 'LIVE') {
              await this.protectApprovedLivePosition(
                trade,
                position,
                snapshot.connection,
                snapshot.positions,
                maxFavorablePnl,
                currentPnl,
                peakObservedAt,
              );
              continue;
            }
            if (accountMode !== 'DEMO') continue;

            // Owner Pepperstone USD DEMO: analyze ongoing profitable positions
            // independently of whether a NEW order has broker authority.
            // Purely observational; never delays profit-lock evaluation,
            // changes the live exit, or reuses an as-of snapshot after closure.
            const monitorRisk = finite(trade.initial_risk_pnl);
            if (
              this.auditService &&
              process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR === 'enabled' &&
              snapshot.connection.brokerId === 'pepperstone-ctrader' &&
              !!process.env.VPS_FOREX_SCANNER_USER_ID &&
              trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
              trade.account_currency === 'USD' &&
              trade.is_m1_strategy &&
              monitorRisk !== null &&
              monitorRisk > 0
            ) {
              const minuteKey = Math.floor(observedAt.getTime() / 60_000);
              if (this.exitIntelligenceObservedMinute.get(trade.trade_id) !== minuteKey) {
                this.exitIntelligenceObservedMinute.set(trade.trade_id, minuteKey);
                // Bound in-process keys without resetting execution or broker
                // evidence. The per-trade timestamp is advisory only.
                if (this.exitIntelligenceObservedMinute.size > 250)
                  this.exitIntelligenceObservedMinute.clear();
                void this.recordPepperstoneDemoExitMonitor(
                  trade,
                  observedAt,
                  currentPnl,
                  maxFavorablePnl,
                  {
                    instrument: position.instrument,
                    direction: position.direction,
                    lotSize: finite(position.lotSize),
                    entry: finite(position.openPrice),
                    mark: finite(position.currentPrice),
                    stop: finite(position.stopLoss),
                    takeProfit: finite(position.takeProfit),
                  },
                ).catch((error) =>
                  this.logger.warn(
                    'Owner DEMO exit-intelligence observation skipped: ' + (error as Error).message,
                  ),
                );
              }
            }

            // A rollover-exposure audit NEVER waits ahead of an active SL,
            // profit-lock or adverse-thesis exit. Run it in a separate,
            // explicitly read-only/audit-only path after snapshot validation.
            // Only near actual NY 17:00 rollover and only cTrader Pepperstone
            // DEMO. This cannot close, extend, reopen or resize anything.
            if (
              this.auditService &&
              snapshot.connection.brokerId === 'pepperstone-ctrader' &&
              isForexFinalTenMinutesBeforeRollover(observedAt)
            ) {
              const minuteKey = Math.floor(observedAt.getTime() / 60_000);
              if (this.rolloverShadowObservedMinute.get(trade.trade_id) !== minuteKey) {
                this.rolloverShadowObservedMinute.set(trade.trade_id, minuteKey);
                void this.recordPepperstoneRolloverExposureShadow({
                  trade,
                  observedAt,
                  currentPnl,
                  brokerDirection: position.direction,
                  brokerInstrument: position.instrument,
                  brokerLots: finite(position.lotSize),
                  brokerEntry: finite(position.openPrice),
                  brokerStop: finite(position.stopLoss),
                }).catch((error) => {
                  this.logger.warn(
                    `Pepperstone rollover SHADOW observation skipped: ${(error as Error).message}`,
                  );
                });
              }
            }

            // Every ALREADY installed positive-stop runner has a separate,
            // five-second stop/TP/ledger/candle/expert inspection, even when
            // the original peak giveback gate is not crossed again. An expired
            // or unprovable runner CLOSES rather than becoming an indefinite
            // hold. All flags default off; LIVE is never enrolled.
            if (
              this.isOwnerDemoProtectedRunnerScope(
                trade,
                snapshot.connection.brokerId,
                String(snapshot.connection.accountType).toUpperCase(),
              )
            ) {
              const managed = await this.manageExistingBrokerProtectedRunner(
                trade,
                position,
                observedAt,
                currentPnl,
                maxFavorablePnl,
              );
              if (managed === 'HOLD') continue;
              if (managed === 'CLOSE') {
                await this.executionService.closeTrade(
                  trade.trade_id,
                  trade.user_id,
                  TradeCloseReason.PROFIT_PROTECTION,
                );
                continue;
              }
            }

            // Optional, deliberately scoped net-positive giveback protection
            // over cTrader's ALREADY-net-unrealized P&L. Historical round-trip
            // fees are held as an EXTRA conservative close-cost reserve.
            // for verified existing Pepperstone DEMO M1 positions only.
            // The independent alternate-route switch is explicitly opt-in
            // on Pepperstone DEMO only. Never silently widen continuation,
            // LIVE-account or other-broker closing authority.
            if (
              snapshot.connection.brokerId === 'pepperstone-ctrader' &&
              process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK === 'enabled'
            ) {
              const risk = finite(trade.initial_risk_pnl);
              const previousCurrentPnl = previousPeak - (finite(trade.profit_giveback) ?? 0);
              const candidate =
                risk !== null &&
                risk > 0 &&
                trade.is_m1_strategy &&
                (trade.strategy_route === 'TREND_CONTINUATION'
                  ? (maxFavorablePnl >= risk * 0.2 && maxFavorablePnl < risk * 0.5) ||
                    (trade.guarded_pullback_continuation === true &&
                      !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.account_currency === 'USD' &&
                      maxFavorablePnl >= risk * 0.5)
                  : process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK === 'enabled' &&
                    // The pilot is owner-scoped to the known USD DEMO account.
                    // An unset owner ID cannot broaden an exit to other tenants.
                    !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                    trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                    trade.account_currency === 'USD' &&
                    (trade.strategy_route === 'EARLY_TRANSITION' ||
                      trade.strategy_route === 'CONFIRMED_REVERSAL') &&
                    maxFavorablePnl >= risk * 0.5) &&
                currentPnl > 0 &&
                previousPeak > 0 &&
                previousCurrentPnl > currentPnl &&
                Number(trade.path_observation_count) >= 3;
              if (candidate) {
                try {
                  const fees = await this.loadCausalPepperstoneDemoCostEstimate(trade, observedAt);
                  const bookedCommission = finite(position.commission);
                  const bookedSwap = finite(position.swap);
                  const knownBookedCost =
                    Math.max(0, -(bookedCommission ?? 0)) + Math.max(0, -(bookedSwap ?? 0));
                  const conservativeExitReserve = fees
                    ? Math.max(fees.estimatedCost, knownBookedCost)
                    : null;
                  const lockInput: Parameters<typeof evaluatePepperstoneDemoNetProfitLock>[0] = {
                    brokerId: snapshot.connection.brokerId,
                    accountType: String(snapshot.connection.accountType).toUpperCase(),
                    tradeInstrument: trade.instrument,
                    brokerInstrument: position.instrument,
                    tradeDirection: trade.direction,
                    brokerDirection: position.direction,
                    tradeLotSize: finite(trade.lot_size) ?? Number.NaN,
                    brokerLotSize: finite(position.lotSize) ?? Number.NaN,
                    isM1Strategy: trade.is_m1_strategy,
                    strategyRoute: trade.strategy_route,
                    guardedPullbackContinuation: trade.guarded_pullback_continuation === true,
                    tieredRetentionEnabled:
                      process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION === 'enabled' &&
                      process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK ===
                        'enabled' &&
                      !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.account_currency === 'USD',
                    progressiveTpRetentionEnabled:
                      process.env.IREXPRO_PEPPERSTONE_DEMO_PROGRESSIVE_TP_RETENTION === 'enabled' &&
                      process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION === 'enabled' &&
                      !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                      trade.account_currency === 'USD',
                    initialRiskPnl: risk,
                    brokerEntryPrice: finite(position.openPrice),
                    currentPrice: finite(position.currentPrice),
                    authoritativeStop: finite(trade.stop_loss),
                    brokerStop: finite(position.stopLoss),
                    authoritativeTakeProfit: finite(trade.take_profit),
                    brokerTakeProfit: finite(position.takeProfit),
                    openedAt: trade.opened_at ? new Date(trade.opened_at) : null,
                    previousObservationAt: trade.path_last_observed_at
                      ? new Date(trade.path_last_observed_at)
                      : null,
                    observedAt,
                    previousObservationCount: Number(trade.path_observation_count),
                    previousObservedBrokerNetPnl: previousCurrentPnl,
                    maxFavorableBrokerNetPnl: maxFavorablePnl,
                    currentBrokerNetPnl: currentPnl,
                    conservativeExitReserve,
                    feeSampleCount: fees?.sampleCount ?? 0,
                    feeEvidenceSource: fees?.source ?? null,
                  };
                  const decision = evaluatePepperstoneDemoNetProfitLock(lockInput);
                  if (decision.shouldClose) {
                    // A broker-protected continuation can be considered only
                    // after a fresh, causally eligible candle + trained
                    // expert decision and an acknowledged, persisted positive
                    // stop. Otherwise the existing close remains mandatory.
                    // This deliberately cannot execute without FOUR flags.
                    if (
                      await this.maybeStartBrokerProtectedProfitRunner({
                        trade,
                        position,
                        observedAt,
                        currentPnl,
                        maxFavorablePnl,
                        risk: risk!,
                        conservativeExitReserve,
                        historicalFeeSamples: fees?.sampleCount ?? 0,
                      })
                    ) {
                      continue;
                    }
                    // Decision-time counterfactual only, NOT a simulated fill.
                    // If legacy would've held, the new exit was advanced by
                    // the 65/75/80% policy. Keep this observable in server logs.
                    const legacyDecision = decision.tieredRetentionActive
                      ? evaluatePepperstoneDemoNetProfitLock({
                          ...lockInput,
                          tieredRetentionEnabled: false,
                        })
                      : null;
                    // This is a decision comparison, not a counterfactual fill:
                    // the old tiered rule may have closed later or differently.
                    const tierOnlyDecision = decision.progressiveTpRetentionActive
                      ? evaluatePepperstoneDemoNetProfitLock({
                          ...lockInput,
                          progressiveTpRetentionEnabled: false,
                        })
                      : null;
                    this.logger.warn(
                      `Pepperstone DEMO NET_PROFIT_PROTECTION trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                        `peakBrokerNet=${money(maxFavorablePnl)} nowBrokerNet=${money(currentPnl)} ` +
                        `extraExitReserve=${money(conservativeExitReserve!)} feeSource=${fees!.source} ` +
                        `netAfterExtraReserve=${money(decision.estimatedNetAfterReserve!)} protectedBrokerNetFloor=${money(decision.protectedBrokerNetFloor!)} ` +
                        `tiered=${decision.tieredRetentionActive} progressiveTP=${decision.progressiveTpRetentionActive} ` +
                        `tpPotential=${decision.projectedTpAmount ?? 'n/a'} peakFractionTP=${decision.tpPeakFraction ?? 'n/a'} peakRetention=${decision.retentionFraction ?? 'n/a'} ` +
                        `legacy55WouldClose=${legacyDecision?.shouldClose ?? 'n/a'} legacy55Floor=${legacyDecision?.protectedBrokerNetFloor ?? 'n/a'} ` +
                        `oldTierWouldClose=${tierOnlyDecision?.shouldClose ?? 'n/a'} oldTierFloor=${tierOnlyDecision?.protectedBrokerNetFloor ?? 'n/a'} ` +
                        `brokerStop=VERIFIED live=false`,
                    );
                    // An owned CLOSE_POSITION only. ExecutionService performs
                    // broker dispatch, durable close-attempt idempotence and
                    // trade reconciliation. Neither TP nor SL is amended.
                    // Ask the latest independent expert/M1 trend thesis what
                    // it expects next, using only decision-time evidence.
                    // The as-of consultation is deliberately non-blocking:
                    // until a positive broker-side protective stop is
                    // independently installed and confirmed, a bullish
                    // forecast must NOT override an already-due profit close.
                    if (
                      this.auditService &&
                      (trade.strategy_route === 'EARLY_TRANSITION' ||
                        trade.strategy_route === 'CONFIRMED_REVERSAL' ||
                        trade.guarded_pullback_continuation === true)
                    ) {
                      void this.recordProfitLockTrendRecheck(
                        trade,
                        observedAt,
                        currentPnl,
                        risk!,
                        {
                          entryPrice: position.openPrice,
                          currentPrice: position.currentPrice,
                          takeProfitPrice: position.takeProfit,
                          stopLossPrice: position.stopLoss,
                          brokerInstrument: position.instrument,
                          brokerDirection: position.direction,
                          brokerLots: position.lotSize,
                        },
                        snapshot.connection.brokerId,
                      );
                    }
                    await this.executionService.closeTrade(
                      trade.trade_id,
                      trade.user_id,
                      TradeCloseReason.PROFIT_PROTECTION,
                    );
                    continue;
                  }
                } catch (error) {
                  // Do not claim a profit close on an unverified or failed
                  // provider dispatch. The original broker SL/TP stays live.
                  this.logger.warn(
                    `Pepperstone DEMO net-profit close unavailable trade=${trade.trade_id}: ` +
                      (error as Error).message,
                  );
                }
              }
            }

            // Alternative cTrader-family DEMO accounts retain their original
            // broker TP/SL. A first-crossing observation shows exactly where
            // the existing cTrader lock WOULD have exited, without sacrificing
            // a potential full-TP winner or affecting the entry scanner.
            if (snapshot.connection.brokerId !== 'ctrader') {
              const risk = finite(trade.initial_risk_pnl);
              const strategyRoute =
                trade.strategy_route === 'TREND_CONTINUATION' ||
                trade.strategy_route === 'CONFIRMED_REVERSAL' ||
                trade.strategy_route === 'EARLY_TRANSITION'
                  ? trade.strategy_route
                  : null;
              const shadow = evaluateAlternativeDemoProfitLockShadow({
                previousObservationCount: Math.max(0, Number(trade.path_observation_count) || 0),
                previousMaxFavorablePnl: previousPeak,
                previousProfitGiveback: finite(trade.profit_giveback) ?? 0,
                maxFavorablePnl,
                currentPnl,
                initialRiskPnl: risk,
                isM1Strategy: trade.is_m1_strategy,
                strategyRoute,
              });
              if (shadow.firstCrossing && this.auditService) {
                try {
                  const fees = await this.loadCausalRunnerCostEstimate(trade, observedAt);
                  const protectedGrossFloor = Number(shadow.protectedFloorPnl);
                  await this.auditService.log({
                    actorUserId: trade.user_id,
                    action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
                    resourceType: 'Trade',
                    resourceId: trade.trade_id,
                    metadata: {
                      mode: 'SHADOW_ONLY',
                      observedAt: observedAt.toISOString(),
                      brokerId: snapshot.connection.brokerId,
                      instrument: trade.instrument,
                      direction: trade.direction,
                      strategyRoute,
                      peakGrossPnl: money(maxFavorablePnl),
                      currentGrossPnl: money(currentPnl),
                      grossGiveback: money(profitGiveback),
                      initialRiskPnl: money(risk!),
                      retentionFraction: shadow.retentionFraction,
                      hypotheticalGrossFloor: shadow.protectedFloorPnl,
                      hypotheticalNetFloor:
                        fees && Number.isFinite(protectedGrossFloor)
                          ? money(protectedGrossFloor - fees.estimatedCost)
                          : null,
                      estimatedBrokerCosts: fees?.estimatedCost ?? null,
                      feeSampleCount: fees?.sampleCount ?? 0,
                      feeEvidence: fees ? 'CAUSAL_ACCOUNT_SYMBOL_FEES' : 'INSUFFICIENT',
                      hypotheticalAction: 'WOULD_CLOSE',
                      actualAction: 'HOLD_BROKER_TP_SL',
                      noTradeAuthority: true,
                      modifiesExecution: false,
                    },
                  });
                } catch (error) {
                  this.logger.warn(
                    'Alternative DEMO profit-lock shadow observation deferred; broker TP/SL unchanged: ' +
                      (error as Error).message,
                  );
                }
              }
              // Distinguish a late, confirmed peak-to-loss reversal from the
              // much earlier ordinary 0.395R profit lock. The latter would
              // harvest some Pepperstone trades that ultimately reach TP.
              // This narrower rescue is RESEARCH ONLY: no feature flag,
              // execution path or broker-side stop mutation can promote it.
              if (snapshot.connection.brokerId === 'pepperstone-ctrader') {
                const observedAtPeak = finite(trade.max_favorable_pnl) ?? 0;
                // The active early-net-profit lock intentionally stops at
                // 0.50R. Capture the separate >1R-to-positive-deep-giveback
                // research case so TP runners are NOT prematurely harvested
                // by an unvalidated broad trailing stop. All broker actions
                // remain owned by the original active DEMO policy.
                const highPeakPositiveGivebackWindow =
                  risk !== null &&
                  risk > 0 &&
                  observedAtPeak >= risk &&
                  currentPnl > 0 &&
                  currentPnl <= Math.min(risk * 0.4, observedAtPeak * 0.35) &&
                  Number(trade.path_observation_count) >= 12;
                if (highPeakPositiveGivebackWindow) {
                  try {
                    const [causalCost, m1] = await Promise.all([
                      this.loadCausalPepperstoneDemoCostEstimate(trade, observedAt),
                      this.loadCausalM1Evidence(trade, observedAt),
                    ]);
                    const highPeak = evaluatePepperstoneHighPeakGivebackShadow({
                      brokerId: snapshot.connection.brokerId,
                      accountType: String(snapshot.connection.accountType),
                      accountCurrency: trade.account_currency,
                      tradeInstrument: trade.instrument,
                      brokerInstrument: position.instrument,
                      tradeDirection: trade.direction,
                      brokerDirection: position.direction,
                      tradeLotSize: finite(trade.lot_size) ?? Number.NaN,
                      brokerLotSize: finite(position.lotSize) ?? Number.NaN,
                      strategyRoute,
                      isM1Strategy: trade.is_m1_strategy,
                      initialRiskPnl: risk,
                      previousPeakPnl: observedAtPeak,
                      previousObservedPnl: observedAtPeak - (finite(trade.profit_giveback) ?? 0),
                      currentBrokerNetPnl: currentPnl,
                      previousObservationCount: Math.max(
                        0,
                        Number(trade.path_observation_count) || 0,
                      ),
                      elapsedMinutes: trade.opened_at
                        ? (observedAt.getTime() - new Date(trade.opened_at).getTime()) / 60_000
                        : Number.NaN,
                      openedAt: trade.opened_at ? new Date(trade.opened_at) : null,
                      observedAt,
                      previousObservationAt: trade.path_last_observed_at
                        ? new Date(trade.path_last_observed_at)
                        : null,
                      brokerEntryPrice: finite(position.openPrice),
                      currentPrice: finite(position.currentPrice),
                      authoritativeStop: finite(trade.stop_loss),
                      brokerStop: finite(position.stopLoss),
                      authoritativeTakeProfit: finite(trade.take_profit),
                      brokerTakeProfit: finite(position.takeProfit),
                      conservativeExtraExitCost: causalCost?.estimatedCost ?? null,
                      causalFeeSampleCount: causalCost?.sampleCount ?? 0,
                      m1: m1
                        ? {
                            completedBars: m1.completedBars,
                            adverseBars: m1.adverseBars,
                            liveQuoteBars: m1.liveQuoteBars ?? 0,
                            consecutiveLiveQuoteBars: m1.consecutiveLiveQuoteBars ?? 0,
                            alignedLatestBodyPressure: m1.alignedLatestBodyPressure,
                            alignedMomentum3: m1.alignedMomentum3,
                            latestAgeSeconds: m1.latestAgeSeconds,
                          }
                        : null,
                    });
                    if (highPeak.wouldProtectIfIndependentlyQualified && this.auditService) {
                      const existing = (await this.dataSource.query(
                        `
                          SELECT id FROM audit.audit_logs
                          WHERE actor_user_id=$1 AND action=$2 AND resource_type='Trade'
                            AND resource_id=$3 AND metadata->>'artifact'=$4
                          LIMIT 1
                        `,
                        [
                          trade.user_id,
                          AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
                          trade.trade_id,
                          highPeak.artifact,
                        ],
                      )) as unknown;
                      if (Array.isArray(existing) && existing.length === 0) {
                        await this.auditService.log({
                          actorUserId: trade.user_id,
                          action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
                          resourceType: 'Trade',
                          resourceId: trade.trade_id,
                          metadata: {
                            ...highPeak,
                            observedAt: observedAt.toISOString(),
                            instrument: trade.instrument,
                            direction: trade.direction,
                            hypotheticalAction: 'WOULD_CLOSE_HIGH_PEAK_REVERSAL_AFTER_COSTS',
                            actualAction: 'HOLD_BROKER_TP_SL',
                            brokerNativeM1Confirmation: true,
                            brokerExtraFeeReserve: causalCost?.estimatedCost ?? null,
                            noTradeAuthority: true,
                            modifiesExecution: false,
                          },
                        });
                      }
                    }
                  } catch (error) {
                    this.logger.warn(
                      'Pepperstone DEMO high-peak reversal research deferred; broker TP/SL unchanged: ' +
                        (error as Error).message,
                    );
                  }
                }
                const eligibleForRescueResearch =
                  risk !== null &&
                  risk > 0 &&
                  observedAtPeak >= 0.5 * risk &&
                  currentPnl <= -0.25 * risk &&
                  currentPnl > -0.85 * risk;
                if (eligibleForRescueResearch) {
                  try {
                    const openedAt = trade.opened_at ? new Date(trade.opened_at) : null;
                    const m1 = await this.loadCausalM1Evidence(trade, observedAt);
                    const rescue = evaluatePepperstonePeakLossRescue({
                      brokerId: snapshot.connection.brokerId,
                      accountType: String(snapshot.connection.accountType).toUpperCase(),
                      tradeInstrument: trade.instrument,
                      brokerInstrument: position.instrument,
                      tradeDirection: trade.direction,
                      brokerDirection: position.direction,
                      tradeLotSize: finite(trade.lot_size) ?? Number.NaN,
                      brokerLotSize: finite(position.lotSize) ?? Number.NaN,
                      strategyRoute,
                      isM1Strategy: trade.is_m1_strategy,
                      initialRiskPnl: risk,
                      previousPeakPnl: observedAtPeak,
                      currentPnl,
                      previousObservationCount: Math.max(
                        0,
                        Number(trade.path_observation_count) || 0,
                      ),
                      elapsedMinutes:
                        openedAt && Number.isFinite(openedAt.getTime())
                          ? (observedAt.getTime() - openedAt.getTime()) / 60_000
                          : Number.NaN,
                      authoritativeStop: finite(trade.stop_loss),
                      brokerStop: finite(position.stopLoss),
                      currentPrice: finite(position.currentPrice),
                      brokerEntryPrice: finite(position.openPrice),
                      m1: m1
                        ? {
                            completedBars: m1.completedBars,
                            adverseBars: m1.adverseBars,
                            liveQuoteBars: m1.liveQuoteBars ?? 0,
                            consecutiveLiveQuoteBars: m1.consecutiveLiveQuoteBars ?? 0,
                            alignedLatestBodyPressure: m1.alignedLatestBodyPressure,
                            alignedMomentum3: m1.alignedMomentum3,
                            latestAgeSeconds: m1.latestAgeSeconds,
                          }
                        : null,
                    });
                    // The M1 confirmation requires two completed adverse bars.
                    // It may arrive AFTER the first loss-band crossing, so a
                    // crossing-only audit silently misses the first *confirmed*
                    // rescue. Deduplicate by trade+artifact in durable audit
                    // history instead; this branch can NEVER close a position.
                    if (rescue.wouldReduceDrawdown && this.auditService) {
                      const logged = (await this.dataSource.query(
                        `
                          SELECT id FROM audit.audit_logs
                          WHERE actor_user_id=$1
                            AND action=$2 AND resource_type='Trade'
                            AND resource_id=$3 AND metadata->>'artifact'=$4
                          LIMIT 1
                        `,
                        [
                          trade.user_id,
                          AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
                          trade.trade_id,
                          rescue.artifact,
                        ],
                      )) as unknown;
                      // A failed/invalid idempotence lookup never authorizes
                      // an audit or changes the broker TP/SL. A restarted
                      // scanner must not log the same confirmed case again.
                      if (Array.isArray(logged) && logged.length === 0) {
                        await this.auditService.log({
                          actorUserId: trade.user_id,
                          action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
                          resourceType: 'Trade',
                          resourceId: trade.trade_id,
                          metadata: {
                            ...rescue,
                            observedAt: observedAt.toISOString(),
                            instrument: trade.instrument,
                            direction: trade.direction,
                            peakGrossPnl: money(observedAtPeak),
                            currentGrossPnl: money(currentPnl),
                            initialRiskPnl: money(risk),
                            hypotheticalAction: 'WOULD_CLOSE_PEAK_TO_LOSS_RESCUE',
                            actualAction: 'HOLD_BROKER_TP_SL',
                            noTradeAuthority: true,
                            modifiesExecution: false,
                          },
                        });
                      }
                    }
                  } catch (error) {
                    // No research query or audit failure can suppress the
                    // broker's existing TP/SL or affect other positions.
                    this.logger.warn(
                      'Pepperstone DEMO peak-loss research unavailable; broker TP/SL unchanged: ' +
                        (error as Error).message,
                    );
                  }
                }
              }
              // Narrow owner Pepperstone USD DEMO rescue for the exact
              // 0.30-0.50R CONFIRMED_REVERSAL protection gap that allowed
              // a +$30.26 peak to close at -$113.92 net. This never changes
              // new-entry authorization, the broker SL/TP, or LIVE trades.
              // Only 3 independently adverse M1 bars and >=2 consecutive
              // live-quoted bars permit a loss-limiting close. A stale quote,
              // recovered winner, mismatch or failed close cannot fabricate
              // a rescue; the existing broker SL stays authoritative.
              if (
                process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE === 'enabled' &&
                snapshot.connection.brokerId === 'pepperstone-ctrader' &&
                !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.account_currency === 'USD' &&
                trade.is_m1_strategy &&
                strategyRoute === 'CONFIRMED_REVERSAL' &&
                risk !== null &&
                risk > 0 &&
                maxFavorablePnl >= risk * 0.3 &&
                maxFavorablePnl < risk * 0.5 &&
                currentPnl <= 0 &&
                currentPnl > -risk * 0.7
              ) {
                try {
                  const m1 = await this.loadCausalM1Evidence(trade, observedAt);
                  const openedAt = trade.opened_at ? new Date(trade.opened_at) : null;
                  const verdict = evaluatePepperstoneDemoPostPeakAdverseRescue({
                    enabled: true,
                    brokerId: snapshot.connection.brokerId,
                    accountType: String(snapshot.connection.accountType).toUpperCase(),
                    accountCurrency: trade.account_currency,
                    ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID,
                    userId: trade.user_id,
                    strategyRoute,
                    isM1Strategy: trade.is_m1_strategy,
                    tradeInstrument: trade.instrument,
                    brokerInstrument: position.instrument,
                    tradeDirection: trade.direction,
                    brokerDirection: position.direction,
                    tradeLots: finite(trade.lot_size),
                    brokerLots: finite(position.lotSize),
                    entryPrice: finite(position.openPrice),
                    currentPrice: finite(position.currentPrice),
                    originalStop: finite(trade.stop_loss),
                    brokerStop: finite(position.stopLoss),
                    originalTakeProfit: finite(trade.take_profit),
                    brokerTakeProfit: finite(position.takeProfit),
                    initialRiskPnl: risk,
                    peakBrokerNetPnl: maxFavorablePnl,
                    currentBrokerNetPnl: currentPnl,
                    previousObservationCount: Number(trade.path_observation_count),
                    elapsedMinutes:
                      openedAt && Number.isFinite(openedAt.getTime())
                        ? (observedAt.getTime() - openedAt.getTime()) / 60_000
                        : Number.NaN,
                    m1: m1
                      ? {
                          completedBars: m1.completedBars,
                          adverseBars: m1.adverseBars,
                          liveQuoteBars: m1.liveQuoteBars ?? 0,
                          consecutiveLiveQuoteBars: m1.consecutiveLiveQuoteBars ?? 0,
                          alignedLatestBodyPressure: m1.alignedLatestBodyPressure,
                          alignedMomentum3: m1.alignedMomentum3,
                          latestAgeSeconds: m1.latestAgeSeconds,
                          latestLiveSpreadPrice: m1.latestLiveSpreadPrice ?? null,
                        }
                      : null,
                  });
                  if (verdict.shouldClose) {
                    this.logger.warn(
                      'Pepperstone DEMO POST_PEAK_ADVERSE_RESCUE trade=' +
                        trade.trade_id +
                        ' ' +
                        trade.instrument +
                        ' ' +
                        trade.direction +
                        ' route=' +
                        strategyRoute +
                        ' peakBrokerNet=' +
                        money(maxFavorablePnl) +
                        ' currentBrokerNet=' +
                        money(currentPnl) +
                        ' initialRisk=' +
                        money(risk) +
                        ' 3_ADVERSE_M1_BARS brokerSL_TP=UNCHANGED LIVE=false',
                    );
                    await this.executionService.closeTrade(
                      trade.trade_id,
                      trade.user_id,
                      TradeCloseReason.AI_CLOSE_SIGNAL,
                      {
                        source: 'BROKER_ADVERSE_PROTECTION',
                        reasonCode: PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE_ARTIFACT,
                      },
                    );
                    continue;
                  }
                } catch (error) {
                  this.logger.warn(
                    'Pepperstone DEMO post-peak rescue unavailable trade=' +
                      trade.trade_id +
                      ': ' +
                      (error as Error).message,
                  );
                }
              }

              // The historical Pepperstone branch was shadow-only for losses:
              // it continued before the generic cTrader thesis/adverse rules.
              // This independent, owner-verified USD DEMO pilot can now cut
              // a materially losing alternate-route trade ONLY when two
              // consecutive completed broker-native M1 candles independently
              // confirm persistent adverse price action and spread remains
              // within the original broker stop geometry. Existing winners,
              // pending broker stops, other tenants and LIVE stay untouched.
              if (
                snapshot.connection.brokerId === 'pepperstone-ctrader' &&
                process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT === 'enabled' &&
                !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.account_currency === 'USD' &&
                trade.is_m1_strategy &&
                (strategyRoute === 'EARLY_TRANSITION' || strategyRoute === 'CONFIRMED_REVERSAL') &&
                currentPnl < 0
              ) {
                try {
                  // No candle or feed lookup failure can fabricate a signal.
                  const adverseM1 = await this.loadCausalM1Evidence(trade, observedAt);
                  const openDate = trade.opened_at ? new Date(trade.opened_at) : null;
                  const verdict = evaluatePepperstoneDemoAdverseCut({
                    enabled: true,
                    brokerId: snapshot.connection.brokerId,
                    accountType: String(snapshot.connection.accountType).toUpperCase(),
                    accountCurrency: trade.account_currency,
                    ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID,
                    userId: trade.user_id,
                    isM1Strategy: trade.is_m1_strategy,
                    strategyRoute,
                    tradeInstrument: trade.instrument,
                    brokerInstrument: position.instrument,
                    tradeDirection: trade.direction,
                    brokerDirection: position.direction,
                    tradeLotSize: finite(trade.lot_size),
                    brokerLotSize: finite(position.lotSize),
                    entryPrice: finite(position.openPrice),
                    currentPrice: finite(position.currentPrice),
                    authoritativeStop: finite(trade.stop_loss),
                    brokerStop: finite(position.stopLoss),
                    initialRiskPnl: finite(trade.initial_risk_pnl),
                    currentBrokerNetPnl: currentPnl,
                    maxFavorableBrokerNetPnl: maxFavorablePnl,
                    elapsedMinutes:
                      openDate && Number.isFinite(openDate.getTime())
                        ? (observedAt.getTime() - openDate.getTime()) / 60_000
                        : Number.NaN,
                    priorObservationCount: Number(trade.path_observation_count),
                    m1: adverseM1,
                  });
                  if (verdict.shouldClose) {
                    this.logger.warn(
                      'Pepperstone DEMO PERSISTENT_ADVERSE_CUT trade=' +
                        trade.trade_id +
                        ' instrument=' +
                        trade.instrument +
                        ' route=' +
                        strategyRoute +
                        ' currentBrokerNet=' +
                        money(currentPnl) +
                        ' initialRisk=' +
                        money(finite(trade.initial_risk_pnl)!) +
                        ' currentR=' +
                        verdict.currentRiskMultiple?.toFixed(3) +
                        ' evidence=TWO_COMPLETED_BROKER_NATIVE_ADVERSE_M1' +
                        ' brokerSL_TP=UNCHANGED live=false',
                    );
                    // ExecutionService owns the durable close-intent and
                    // broker reconciliation; a dispatch may fail or slip.
                    await this.executionService.closeTrade(
                      trade.trade_id,
                      trade.user_id,
                      TradeCloseReason.AI_CLOSE_SIGNAL,
                      {
                        source: 'BROKER_ADVERSE_PROTECTION',
                        reasonCode: PEPPERSTONE_DEMO_ADVERSE_CUT_ARTIFACT,
                      },
                    );
                  }
                } catch (error) {
                  // No unverified provider data can justify a new exit;
                  // the original broker-side SL remains authoritative.
                  this.logger.warn(
                    'Pepperstone DEMO persistent adverse review deferred trade=' +
                      trade.trade_id +
                      ': ' +
                      (error as Error).message,
                  );
                }
              }
              continue;
            }
            const initialRisk = finite(trade.initial_risk_pnl);
            if (initialRisk === null || initialRisk <= 0) continue;

            const authoritativeStop = finite(trade.stop_loss);
            const currentPrice = finite(position.currentPrice);
            const stopBreached =
              authoritativeStop !== null &&
              authoritativeStop > 0 &&
              currentPrice !== null &&
              ((trade.direction === 'BUY' && currentPrice <= authoritativeStop) ||
                (trade.direction === 'SELL' && currentPrice >= authoritativeStop));
            if (stopBreached) {
              this.logger.warn(
                `cTrader DEMO STOP_LOSS_CATCHUP trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                  `current=${currentPrice} authorityStop=${authoritativeStop}`,
              );
              await this.executionService.closeTrade(
                trade.trade_id,
                trade.user_id,
                TradeCloseReason.STOP_LOSS_HIT,
              );
              continue;
            }

            const strategyRoute =
              trade.strategy_route === 'TREND_CONTINUATION' ||
              trade.strategy_route === 'CONFIRMED_REVERSAL' ||
              trade.strategy_route === 'EARLY_TRANSITION'
                ? trade.strategy_route
                : null;
            const decision = evaluatePaperProfitLock({
              maxFavorablePnl: money(maxFavorablePnl),
              currentPnl: money(currentPnl),
              initialRiskPnl: money(initialRisk),
              isM1Strategy: trade.is_m1_strategy,
              strategyRoute,
            });
            if (decision.shouldClose) {
              this.logger.warn(
                `cTrader DEMO PROFIT_PROTECTION trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                  `peak=${money(maxFavorablePnl)} current=${money(currentPnl)} risk=${money(initialRisk)} ` +
                  `giveback=${money(profitGiveback)} floor=${decision.protectedFloorPnl} retain=${decision.retentionFraction}`,
              );
              // The real profit lock still closes immediately. Reconstruct
              // a causal as-of-decision trend check AFTER dispatch for
              // prospective research; a shadow HOLD never creates exposure.
              await this.executionService.closeTrade(
                trade.trade_id,
                trade.user_id,
                TradeCloseReason.PROFIT_PROTECTION,
              );
              await this.recordProfitLockTrendRecheck(trade, observedAt, currentPnl, initialRisk, {
                entryPrice: position.openPrice,
                currentPrice: position.currentPrice,
                takeProfitPrice: position.takeProfit,
                stopLossPrice: position.stopLoss,
                brokerInstrument: position.instrument,
                brokerDirection: position.direction,
                brokerLots: position.lotSize,
              });
              continue;
            }

            const latestThesis = await this.loadLatestAiThesis(trade, observedAt);
            const thesisDecision = evaluateLiveDemoThesisProtection({
              tradeDirection: trade.direction,
              currentPnl,
              initialRiskPnl: initialRisk,
              observedAt,
              latestThesis,
            });
            if (thesisDecision.shouldClose) {
              this.logger.warn(
                `cTrader DEMO AI_CLOSE_SIGNAL trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                  `reason=${thesisDecision.reason} currentR=${thesisDecision.currentR?.toFixed(3) ?? 'n/a'} ` +
                  `peak=${money(maxFavorablePnl)} current=${money(currentPnl)} risk=${money(initialRisk)}`,
              );
              await this.executionService.closeTrade(
                trade.trade_id,
                trade.user_id,
                TradeCloseReason.AI_CLOSE_SIGNAL,
                { source: 'BROKER_THESIS_PROTECTION', reasonCode: thesisDecision.reason },
              );
              continue;
            }

            if (currentPnl >= 0 || !trade.opened_at) continue;
            const openedAt = new Date(trade.opened_at);
            if (!Number.isFinite(openedAt.getTime())) continue;
            const m1Evidence = await this.loadCausalM1Evidence(trade, observedAt);
            const adverseDecision = evaluateLiveDemoAdverseProtection({
              elapsedMinutes: Math.max(0, (observedAt.getTime() - openedAt.getTime()) / 60_000),
              currentPnl,
              initialRiskPnl: initialRisk,
              maxFavorablePnl,
              profitLockArmed: decision.armed,
              m1Evidence,
            });
            if (!adverseDecision.shouldClose) continue;

            // Only ordinary, moderate adverse-thesis continuation cuts can
            // receive a bounded re-evaluation. All emergency, broker stop,
            // qualified opposite-reversal and protective exits already ran.
            // A failed/slow research-context read must NOT prevent closing.
            if (
              adverseDecision.reason === 'ADVERSE_THESIS_FAILED' &&
              trade.is_m1_strategy &&
              strategyRoute === 'TREND_CONTINUATION'
            ) {
              let alignedContext: {
                m5Aligned: number | null;
                m15Aligned: number | null;
                observedAt: Date;
              } | null = null;
              try {
                alignedContext = await this.loadPositionSideAlignmentWithinDeadline(
                  trade,
                  observedAt,
                );
              } catch {
                this.logger.warn(
                  'cTrader adverse grace context unavailable; normal close remains eligible',
                );
              }
              const elapsedMinutes = (observedAt.getTime() - openedAt.getTime()) / 60_000;
              if (
                evaluateContinuationRecoveryGrace({
                  tradeDirection: trade.direction,
                  strategyRoute,
                  elapsedMinutes,
                  currentR: adverseDecision.currentR,
                  adverseReason: adverseDecision.reason,
                  m1Evidence,
                  m5Aligned: alignedContext?.m5Aligned ?? null,
                  m15Aligned: alignedContext?.m15Aligned ?? null,
                  alignmentObservedAt: alignedContext?.observedAt ?? null,
                  observedAt,
                  authoritativeStop,
                  brokerStop: finite(position.stopLoss),
                  currentPrice,
                })
              ) {
                // Avoid logging the same trade twelve times per minute.
                if (Math.floor(observedAt.getTime() / 5_000) % 12 === 0) {
                  this.logger.log(
                    `cTrader adverse recovery grace trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                      `elapsedMin=${elapsedMinutes.toFixed(2)} currentR=${adverseDecision.currentR?.toFixed(3) ?? 'n/a'} ` +
                      `M5M15=ALIGNED stop=UNCHANGED hardExit=ACTIVE`,
                  );
                }
                continue;
              }
            }

            this.logger.warn(
              `cTrader DEMO AI_CLOSE_SIGNAL trade=${trade.trade_id} ${trade.instrument} ${trade.direction} ` +
                `reason=${adverseDecision.reason} currentR=${adverseDecision.currentR?.toFixed(3) ?? 'n/a'} ` +
                `peak=${money(maxFavorablePnl)} current=${money(currentPnl)} risk=${money(initialRisk)}`,
            );
            await this.executionService.closeTrade(
              trade.trade_id,
              trade.user_id,
              TradeCloseReason.AI_CLOSE_SIGNAL,
              { source: 'BROKER_ADVERSE_PROTECTION', reasonCode: adverseDecision.reason },
            );
          }
        } catch (error) {
          this.logger.warn(
            `cTrader DEMO profit-protection cycle deferred connection=${first.broker_connection_id}: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * A separate owner/account opt-in for future trades only. Existing DEMO
   * pilot authority must never leak through this branch. Exact scope and
   * native evidence are checked again immediately before the existing
   * idempotent, risk-reducing close boundary.
   */
  /** A shifted broker-native barrier is not proof by itself. Accept it
   * only with an immutable request/full-fill receipt, exact current
   * ownership and unchanged original risk allocation. No broker mutation. */
  private async hasVerifiedRelativeProtection(
    trade: OpenAiTradeRow,
    position: BrokerPosition,
    connection: BrokerConnection,
  ): Promise<boolean> {
    if (
      !connection.accountId ||
      !trade.external_position_id ||
      !trade.external_order_id ||
      !trade.trade_intent_id ||
      trade.opened_at == null ||
      ![
        trade.lot_size,
        trade.fill_price,
        trade.stop_loss,
        trade.take_profit,
        trade.live_initial_risk_pnl,
      ].every((v) => typeof v === 'string')
    )
      return false;
    try {
      const rows = (await this.dataSource.query(
        `SELECT r.receipt,r.risk_snapshot
         FROM trading.live_relative_protection_receipts r
         JOIN trading.orders o ON o.id=r.order_id AND o.trade_id=r.trade_id
           AND o.user_id=r.user_id AND o.broker_connection_id=r.broker_connection_id
         JOIN trading.trades t ON t.id=r.trade_id AND t.user_id=r.user_id AND t.broker_connection_id=r.broker_connection_id
         JOIN trading.capital_allocations ca ON ca.id=r.allocation_id AND ca.trade_intent_id=t.trade_intent_id
           AND ca.user_id=r.user_id AND ca.broker_connection_id=r.broker_connection_id
         JOIN broker.broker_connections b ON b.id=r.broker_connection_id AND b.user_id=r.user_id
         WHERE r.trade_id=$1 AND r.user_id=$2 AND r.broker_connection_id=$3 AND r.credential_generation=$4
           AND r.native_position_id=$5::text AND b.account_id=$6::text AND b.credential_generation=$4
           AND b.account_type='LIVE' AND b.broker_id='pepperstone-ctrader' AND b.provider_broker_identity='pepperstone'
           AND b.account_currency='USD' AND b.status='CONNECTED' AND b.deleted_at IS NULL
           AND b.credential_status='VERIFIED' AND b.authorization_status='ACTIVE'
           AND t.status='OPEN' AND t.trade_intent_id=$7 AND t.external_position_id=$5::text
           AND t.external_order_id IN (r.native_order_id,r.native_position_id)
           AND t.account_currency='USD' AND t.instrument=$8::text AND t.direction::text=$9::text
           AND t.lot_size=$10::numeric AND t.fill_price=$11::numeric AND t.stop_loss=$12::numeric AND t.take_profit=$13::numeric
           AND o.status='FILLED' AND o.order_kind='MARKET' AND o.provider_order_id=r.native_order_id
           AND o.provider_position_id=r.native_position_id AND o.instrument=t.instrument AND o.direction::text=t.direction::text
           AND o.filled_quantity=t.lot_size AND o.requested_quantity=t.lot_size AND o.avg_fill_price=t.fill_price
           AND r.receipt->>'nativeOrderId'=r.native_order_id AND r.receipt->>'nativePositionId'=r.native_position_id
           AND r.receipt->>'nativeDealId'=r.native_deal_id
           AND ca.status='ACTIVE' AND ca.account_currency='USD' AND ca.allocated_lots=t.lot_size
           AND ca.instrument=t.instrument AND ca.direction::text=t.direction::text AND ca.created_at <= o.submitted_at
           AND r.risk_snapshot=jsonb_build_object('accountCurrency',ca.account_currency,'allocatedLots',ca.allocated_lots::text,
             'stopLossDistance',ca.sizing_inputs->>'stopLossDistance',
             'finalRiskAtStop',ca.sizing_inputs->>'finalRiskAtStop',
             'riskReferenceEntryPrice',ca.sizing_inputs->>'riskReferenceEntryPrice',
             'contractSize',ca.sizing_inputs->>'contractSize',
             'riskCurrencyConversionRate',ca.sizing_inputs->>'riskCurrencyConversionRate')
         LIMIT 2`,
        [
          trade.trade_id,
          trade.user_id,
          trade.broker_connection_id,
          connection.credentialGeneration,
          trade.external_position_id,
          connection.accountId,
          trade.trade_intent_id,
          trade.instrument,
          trade.direction,
          trade.lot_size,
          trade.fill_price,
          trade.stop_loss,
          trade.take_profit,
        ],
      )) as Array<{
        receipt: LiveRelativeProtectionReceipt;
        risk_snapshot: Record<string, unknown>;
      }>;
      if (rows.length !== 1) return false;
      return verifyRelativeProtectionAgainstAllocation(
        rows[0].receipt,
        {
          accountId: connection.accountId,
          instrument: trade.instrument,
          direction: trade.direction,
          positionId: trade.external_position_id,
          openingReference: trade.external_order_id,
          lotSize: String(trade.lot_size),
          fillPrice: String(trade.fill_price),
          modelStopLoss: String(trade.stop_loss),
          modelTakeProfit: String(trade.take_profit),
          nativeStopLoss: position.stopLoss,
          nativeTakeProfit: position.takeProfit,
          nativeFillPrice: position.openPrice,
          nativeLotSize: position.lotSize,
          openedAt: new Date(trade.opened_at),
          initialRisk: String(trade.live_initial_risk_pnl),
        },
        rows[0].risk_snapshot,
      );
    } catch {
      // An unavailable table/receipt must never produce new authority.
      return false;
    }
  }

  private async protectApprovedLivePosition(
    trade: OpenAiTradeRow,
    position: BrokerPosition,
    connection: BrokerConnection,
    positions: BrokerPosition[],
    peak: number,
    current: number,
    peakObservedAt: Date,
  ): Promise<void> {
    const approvedFrom = Date.parse(
      process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_APPROVED_FROM ?? '',
    );
    const opened = trade.opened_at == null ? NaN : new Date(trade.opened_at).getTime();
    const owner = process.env.VPS_FOREX_SCANNER_USER_ID;
    const approvedConnection = process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_CONNECTION_ID;
    const scoped = (candidate: BrokerConnection) =>
      process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION === 'enabled' &&
      !!owner &&
      !!approvedConnection &&
      candidate.id === approvedConnection &&
      candidate.id === trade.broker_connection_id &&
      candidate.userId === owner &&
      trade.user_id === owner &&
      candidate.brokerId === 'pepperstone-ctrader' &&
      candidate.providerBrokerIdentity === 'pepperstone' &&
      candidate.accountType === 'LIVE' &&
      candidate.accountCurrency === 'USD' &&
      trade.account_currency === 'USD' &&
      candidate.status === 'CONNECTED' &&
      candidate.authorizationStatus === 'ACTIVE' &&
      candidate.credentialStatus === 'VERIFIED' &&
      candidate.deletedAt === null &&
      Number.isInteger(candidate.credentialGeneration) &&
      candidate.credentialGeneration >= 0;
    if (
      !scoped(connection) ||
      !Number.isFinite(approvedFrom) ||
      !Number.isFinite(opened) ||
      opened < approvedFrom ||
      approvedFrom > Date.now() ||
      !trade.trade_intent_id ||
      !trade.external_position_id ||
      position.externalOrderId !== trade.external_position_id ||
      positions.filter((p) => p.externalOrderId === trade.external_position_id).length !== 1 ||
      !sameLiveFxInstrument(position.instrument, trade.instrument) ||
      position.direction !== trade.direction ||
      !isFreshLiveProtectionMark(position, Date.now()) ||
      position.markObservedAt!.getTime() < opened ||
      !Number.isFinite(peakObservedAt.getTime()) ||
      peakObservedAt.getTime() < opened ||
      peakObservedAt.getTime() > Date.now()
    )
      return;
    const lots = finite(trade.lot_size);
    const risk = finite(trade.live_initial_risk_pnl);
    const fill = finite(trade.fill_price);
    const stop = finite(trade.stop_loss);
    const tp = finite(trade.take_profit);
    if (lots === null || risk === null || fill === null || stop === null || tp === null) return;
    // Legacy exact model/native equality still works. Material fill-relative
    // shifts require an immutable receipt and non-widened sizing proof.
    const barriers = verifyLiveProtectionBarriers({
      direction: trade.direction === 'BUY' ? 'BUY' : 'SELL',
      tradeLotSize: lots,
      positionLotSize: finite(position.lotSize),
      modelEntryFill: fill,
      positionOpenPrice: finite(position.openPrice),
      modelStopLoss: stop,
      modelTakeProfit: tp,
      nativeStopLoss: finite(position.stopLoss),
      nativeTakeProfit: finite(position.takeProfit),
    });
    if (risk <= 0) return;
    if (
      !barriers.ok &&
      (barriers.reason !== 'BARRIER_SHIFT_UNPROVEN' ||
        !(await this.hasVerifiedRelativeProtection(trade, position, connection)))
    )
      return;
    const verdict = evaluateLiveProfitProtection({
      peak,
      current,
      initialRisk: risk,
      lots,
      strategyRoute: trade.strategy_route,
      isM1Strategy: trade.is_m1_strategy,
    });
    if (!verdict.shouldClose) return;
    // Refresh the exact connection's authorization/credential generation.
    // closeTrade revalidates its own dispatch authority and performs a
    // position-reducing operation, not an entry or stop amendment.
    const latest = await this.brokerService.findConnectionById(
      trade.broker_connection_id,
      trade.user_id,
    );
    if (
      !scoped(latest) ||
      latest.credentialGeneration !== connection.credentialGeneration ||
      latest.accountId !== connection.accountId ||
      !isFreshLiveProtectionMark(position, Date.now())
    )
      return;
    this.logger.warn(
      `Owner LIVE PROFIT_PROTECTION trade=${trade.trade_id} peak=${money(peak)} current=${money(current)} floor=${verdict.floor} reserve=${verdict.costReserve}`,
    );
    await this.executionService.closeTrade(
      trade.trade_id,
      trade.user_id,
      TradeCloseReason.PROFIT_PROTECTION,
    );
  }

  private isOwnerDemoProtectedRunnerScope(
    trade: OpenAiTradeRow,
    brokerId: string,
    accountType: string,
  ): boolean {
    return (
      brokerId === 'pepperstone-ctrader' &&
      accountType === 'DEMO' &&
      trade.account_currency === 'USD' &&
      trade.is_m1_strategy &&
      (trade.strategy_route === 'EARLY_TRANSITION' ||
        trade.strategy_route === 'CONFIRMED_REVERSAL') &&
      !!process.env.VPS_FOREX_SCANNER_USER_ID &&
      trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID
    );
  }

  private isProtectedRunnerExecutablePilotEnabled(): boolean {
    return (
      process.env.IREXPRO_PEPPERSTONE_DEMO_PROTECTED_RUNNER_EXECUTION === 'enabled' &&
      process.env.IREXPRO_PEPPERSTONE_DEMO_PROTECTED_RUNNER_AMEND === 'enabled' &&
      process.env.IREXPRO_PEPPERSTONE_DEMO_STOP_AUTHORITY_SYNC === 'enabled' &&
      process.env.IREXPRO_PEPPERSTONE_DEMO_PROTECTED_RUNNER_HOLD === 'enabled'
    );
  }

  /**
   * Fail-closed review of an ALREADY committed provider stop. This must run
   * independently of the original profit-lock trigger: that trigger assumes
   * the ORIGINAL adverse stop, so it ceases to be applicable after a stronger
   * stop is durably committed. The time horizon starts at the first commit,
   * never at the latest quote or process restart.
   */
  private async manageExistingBrokerProtectedRunner(
    trade: OpenAiTradeRow,
    position: BrokerPosition,
    observedAt: Date,
    currentPnl: number,
    peakPnl: number,
  ): Promise<'NONE' | 'HOLD' | 'CLOSE'> {
    // Do not let a missing ledger table accidentally suppress the legacy
    // profit-close rule in a stopped/older installation.
    let records: Array<{
      id: string;
      state: DemoProfitStopIntentState;
      broker_connection_id: string;
      broker_position_id: string;
      original_stop: string;
      original_take_profit: string;
      proposed_positive_stop: string;
      estimated_net_floor_after_reserve: string;
      broker_ack_at: Date | string | null;
      broker_verified_at: Date | string | null;
      authority_committed_at: Date | string | null;
      expires_at: Date | string;
      authoritative_stop: string;
      trade_status: string;
      session_status: string;
    }>;
    try {
      records = (await this.dataSource.query(
        `SELECT l.id,l.state,l.broker_connection_id,l.broker_position_id,
                l.original_stop::text,l.original_take_profit::text,
                l.proposed_positive_stop::text,
                l.estimated_net_floor_after_reserve::text,
                l.broker_ack_at,l.broker_verified_at,
                l.authority_committed_at,l.expires_at,
                t.stop_loss::text AS authoritative_stop,
                t.status AS trade_status,s.status AS session_status
           FROM trading.demo_profit_stop_amendment_intents l
           JOIN trading.trades t ON t.id=l.trade_id AND t.user_id=l.user_id
           JOIN trading.trading_sessions s ON s.id=t.trading_session_id
          WHERE l.trade_id=$1 AND l.user_id=$2
            AND l.broker_connection_id=$3
          ORDER BY l.created_at DESC LIMIT 2`,
        [trade.trade_id, trade.user_id, trade.broker_connection_id],
      )) as typeof records;
    } catch (error) {
      // Feature-off runtimes that predate the additive ledger are unchanged.
      if (!this.isProtectedRunnerExecutablePilotEnabled()) return 'NONE';
      this.logger.warn('DEMO protected runner ledger unavailable: ' + (error as Error).message);
      return 'CLOSE';
    }
    if (!records.length) return 'NONE';
    const l = records[0];
    if (
      records.length !== 1 ||
      !l ||
      l.trade_status !== 'OPEN' ||
      l.session_status !== 'ACTIVE' ||
      !Number.isFinite(new Date(l.expires_at).getTime()) ||
      new Date(l.expires_at).getTime() <= Date.now() ||
      l.state !== 'AUTHORITY_COMMITTED' ||
      !this.isProtectedRunnerExecutablePilotEnabled() ||
      !this.protectedRunnerOrchestrator
    )
      return 'CLOSE';
    const originalRisk = finite(trade.initial_risk_pnl);
    if (originalRisk === null || originalRisk <= 0) return 'CLOSE';
    const providerPositionId = trade.external_position_id ?? trade.external_order_id;
    if (
      !providerPositionId ||
      l.broker_position_id !== providerPositionId ||
      l.broker_connection_id !== trade.broker_connection_id
    )
      return 'CLOSE';
    try {
      const fresh = await this.brokerService.getOpenPositionsForConnection(
        trade.broker_connection_id,
        trade.user_id,
      );
      if (
        fresh.connection.brokerId !== 'pepperstone-ctrader' ||
        String(fresh.connection.accountType).toUpperCase() !== 'DEMO' ||
        fresh.connection.accountCurrency !== 'USD' ||
        fresh.connection.userId !== trade.user_id
      )
        return 'CLOSE';
      const providerPositions = fresh.positions.filter(
        (p) => p.externalOrderId === providerPositionId,
      );
      if (providerPositions.length !== 1) return 'CLOSE';
      const broker = providerPositions[0];
      if (
        broker.markIsStale === true ||
        broker.instrument !== trade.instrument ||
        broker.direction !== trade.direction
      )
        return 'CLOSE';
      const [candles, fees, expertSignal, latestThesis, m1Evidence, quote] = await Promise.all([
        this.loadAsOfBrokerNativeProfitExitCandles(trade, observedAt),
        this.loadCausalPepperstoneDemoCostEstimate(trade, observedAt),
        this.loadProfitLockPatienceSignal(trade, observedAt),
        this.loadLatestAiThesis(trade, observedAt),
        this.loadCausalM1Evidence(trade, observedAt),
        this.brokerService.getCurrentPriceForConnection(
          trade.user_id,
          trade.broker_connection_id,
          trade.instrument,
        ),
      ]);
      if (
        !fees ||
        !Number.isInteger(fees.sampleCount) ||
        fees.sampleCount < 5 ||
        !quote ||
        !expertSignal ||
        !latestThesis ||
        !m1Evidence
      )
        return 'CLOSE';
      const realObservedAt = new Date();
      const spread = Number(quote.ask) - Number(quote.bid);
      const ageSeconds = (realObservedAt.getTime() - new Date(quote.timestamp).getTime()) / 1000;
      const mark = trade.direction === 'BUY' ? Number(quote.bid) : Number(quote.ask);
      if (
        !Number.isFinite(spread) ||
        spread <= 0 ||
        !Number.isFinite(ageSeconds) ||
        ageSeconds < 0 ||
        ageSeconds > 5 ||
        !Number.isFinite(mark) ||
        mark <= 0 ||
        Math.abs(mark - Number(broker.currentPrice)) > spread * 3
      )
        return 'CLOSE';
      const recheck = evaluateLiveDemoProfitLockTrendRecheck({
        tradeDirection: trade.direction,
        observedAt,
        latestThesis,
        m1Evidence,
      });
      if (!recheck.wouldHoldIfEnabled) return 'CLOSE';
      const patience = evaluateProfitLockPatienceShadow({
        direction: trade.direction,
        observedAt,
        currentGrossPnl: Number(broker.unrealisedPnl),
        initialRiskPnl: originalRisk,
        maxFavorablePnl: peakPnl,
        latestSameSideM1ContinuationAt: expertSignal.sameSideContinuationAt,
        oppositeExecutableReversal: expertSignal.oppositeExecutableReversal,
        m1Evidence: {
          completedBars: m1Evidence.completedBars,
          liveQuoteBars: m1Evidence.liveQuoteBars ?? 0,
          latestAgeSeconds: m1Evidence.latestAgeSeconds,
          adverseBars: m1Evidence.adverseBars,
          alignedLatestBodyPressure: m1Evidence.alignedLatestBodyPressure,
          alignedMomentum3: m1Evidence.alignedMomentum3,
        },
      });
      if (!patience.wouldConsiderBrokerProtectedGrace) return 'CLOSE';
      const originalStop = Number(l.original_stop),
        tp = Number(l.original_take_profit);
      const candle = evaluateCandleAwareProfitExitShadow({
        brokerId: 'pepperstone-ctrader',
        accountType: 'DEMO',
        direction: trade.direction,
        asOf: observedAt,
        openedAt: trade.opened_at ? new Date(trade.opened_at) : new Date(NaN),
        entryPrice: Number(broker.openPrice),
        currentPrice: mark,
        originalStopPrice: originalStop,
        takeProfitPrice: tp,
        grossCurrentPnl: Number(broker.unrealisedPnl),
        grossPeakPnl: Math.max(peakPnl, Number(broker.unrealisedPnl)),
        initialRiskPnl: originalRisk,
        conservativeEstimatedCosts: fees.estimatedCost,
        lastTwoCompletedM1: candles.m1,
        lastCompletedM5: candles.m5,
      });
      const dt = (x: Date | string | null) => (x ? new Date(x) : null);
      const committedAt = dt(l.authority_committed_at);
      if (!committedAt) return 'CLOSE';
      const decision = evaluateVerifiedProfitRunnerHold({
        brokerId: 'pepperstone-ctrader',
        accountType: 'DEMO',
        accountCurrency: 'USD',
        userId: trade.user_id,
        ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID || null,
        tradeBrokerConnectionId: trade.broker_connection_id,
        ledgerBrokerConnectionId: l.broker_connection_id,
        tradeProviderPositionId: providerPositionId,
        ledgerProviderPositionId: l.broker_position_id,
        brokerProviderPositionId: broker.externalOrderId,
        direction: trade.direction,
        brokerDirection: broker.direction,
        tradeLots: Number(trade.lot_size),
        brokerLots: Number(broker.lotSize),
        now: realObservedAt,
        holdStartedAt: committedAt,
        brokerReadbackAt: realObservedAt,
        entryPrice: Number(broker.openPrice),
        currentBrokerMark: mark,
        originalStop,
        ledgerProposedStop: Number(l.proposed_positive_stop),
        authoritativeStop: Number(l.authoritative_stop),
        brokerReadbackStop: Number(broker.stopLoss),
        takeProfit: tp,
        brokerReadbackTakeProfit: Number(broker.takeProfit),
        brokerNetPnl: Number(broker.unrealisedPnl),
        netFloorAfterCosts: Number(l.estimated_net_floor_after_reserve),
        initialRiskPnl: originalRisk,
        estimatedExitCostsUsd: fees.estimatedCost,
        adverseSlippageReserveUsd: Math.max(0.02 * originalRisk, 0.2),
        independentExpertConfirmedOpposite: expertSignal.oppositeExecutableReversal,
        ledgerState: l.state,
        brokerAcceptedAt: dt(l.broker_ack_at),
        brokerVerifiedAt: dt(l.broker_verified_at),
        authorityCommittedAt: committedAt,
        ledgerExpiresAt: new Date(l.expires_at),
        candle,
      });
      if (decision.decision !== 'HOLD_PROTECTED') {
        this.logger.warn(
          'DEMO PROTECTED RUNNER CLOSE trade=' + trade.trade_id + ' reason=' + decision.reason,
        );
        return 'CLOSE';
      }
      this.logger.log(
        'DEMO PROTECTED RUNNER HOLD trade=' +
          trade.trade_id +
          ' brokerStop=' +
          broker.stopLoss +
          ' remainingSec=' +
          Math.max(
            0,
            Math.floor((new Date(l.expires_at).getTime() - realObservedAt.getTime()) / 1000),
          ) +
          ' nextBrokerCheckSeconds=5 live=false',
      );
      return 'HOLD';
    } catch (error) {
      this.logger.warn(
        'DEMO protected runner lost evidence, closing trade=' +
          trade.trade_id +
          ' reason=' +
          (error as Error).message.slice(0, 100),
      );
      return 'CLOSE';
    }
  }

  /**
   * Attempt a NEW positive stop only if a verified already-open DEMO trade
   * meets the independent trained expert, M1/M5 broker-native candle and
   * fee-aware protected-runner criteria. Any error leaves the ordinary
   * profit-close behavior intact; never retry an uncertain provider amend.
   */
  private async maybeStartBrokerProtectedProfitRunner(input: {
    trade: OpenAiTradeRow;
    position: BrokerPosition;
    observedAt: Date;
    currentPnl: number;
    maxFavorablePnl: number;
    risk: number;
    conservativeExitReserve: number | null;
    historicalFeeSamples: number;
  }): Promise<boolean> {
    const { trade, position, observedAt, currentPnl, maxFavorablePnl, risk } = input;
    if (
      !this.isProtectedRunnerExecutablePilotEnabled() ||
      !this.protectedRunnerOrchestrator ||
      !this.isOwnerDemoProtectedRunnerScope(trade, 'pepperstone-ctrader', 'DEMO') ||
      position.markIsStale === true ||
      risk <= 0 ||
      currentPnl <= 0 ||
      !Number.isFinite(input.conservativeExitReserve) ||
      (input.conservativeExitReserve ?? 0) <= 0 ||
      input.historicalFeeSamples < 5
    )
      return false;
    const providerPositionId = trade.external_position_id ?? trade.external_order_id;
    if (!providerPositionId || providerPositionId !== position.externalOrderId) return false;
    try {
      const [candles, signal, thesis, m1, quote, spec] = await Promise.all([
        this.loadAsOfBrokerNativeProfitExitCandles(trade, observedAt),
        this.loadProfitLockPatienceSignal(trade, observedAt),
        this.loadLatestAiThesis(trade, observedAt),
        this.loadCausalM1Evidence(trade, observedAt),
        this.brokerService.getCurrentPriceForConnection(
          trade.user_id,
          trade.broker_connection_id,
          trade.instrument,
        ),
        this.brokerService.getInstrumentSpecForConnection(
          trade.user_id,
          trade.broker_connection_id,
          trade.instrument,
        ),
      ]);
      if (!thesis || !m1 || !quote || !spec || signal.oppositeExecutableReversal) return false;
      if (
        !evaluateLiveDemoProfitLockTrendRecheck({
          tradeDirection: trade.direction,
          observedAt,
          latestThesis: thesis,
          m1Evidence: m1,
        }).wouldHoldIfEnabled
      )
        return false;
      const wait = evaluateProfitLockPatienceShadow({
        direction: trade.direction,
        observedAt,
        currentGrossPnl: currentPnl,
        initialRiskPnl: risk,
        maxFavorablePnl,
        latestSameSideM1ContinuationAt: signal.sameSideContinuationAt,
        oppositeExecutableReversal: signal.oppositeExecutableReversal,
        m1Evidence: {
          completedBars: m1.completedBars,
          liveQuoteBars: m1.liveQuoteBars ?? 0,
          latestAgeSeconds: m1.latestAgeSeconds,
          adverseBars: m1.adverseBars,
          alignedLatestBodyPressure: m1.alignedLatestBodyPressure,
          alignedMomentum3: m1.alignedMomentum3,
        },
      });
      if (!wait.wouldConsiderBrokerProtectedGrace) return false;
      const entry = Number(position.openPrice),
        mark = Number(position.currentPrice),
        stop = Number(position.stopLoss),
        tp = Number(position.takeProfit);
      const candle = evaluateCandleAwareProfitExitShadow({
        brokerId: 'pepperstone-ctrader',
        accountType: 'DEMO',
        direction: trade.direction,
        asOf: observedAt,
        openedAt: trade.opened_at ? new Date(trade.opened_at) : new Date(NaN),
        entryPrice: entry,
        currentPrice: mark,
        originalStopPrice: stop,
        takeProfitPrice: tp,
        grossCurrentPnl: currentPnl,
        grossPeakPnl: maxFavorablePnl,
        initialRiskPnl: risk,
        conservativeEstimatedCosts: input.conservativeExitReserve,
        lastTwoCompletedM1: candles.m1,
        lastCompletedM5: candles.m5,
      });
      if (!candle.wouldResearchProtectedGrace) return false;
      const ageSeconds = (Date.now() - new Date(quote.timestamp).getTime()) / 1000;
      const spread = Number(quote.ask) - Number(quote.bid);
      if (
        !Number.isFinite(ageSeconds) ||
        ageSeconds < 0 ||
        ageSeconds > 5 ||
        !Number.isFinite(spread) ||
        spread <= 0 ||
        Math.abs(mark - (trade.direction === 'BUY' ? Number(quote.bid) : Number(quote.ask))) >
          spread * 3
      )
        return false;
      const candidate = evaluateProtectedRunnerShadow({
        trendWouldHold: true,
        instrument: trade.instrument,
        direction: trade.direction,
        grossUnrealisedPnl: currentPnl,
        initialRiskPnl: risk,
        estimatedBrokerCosts: input.conservativeExitReserve,
        feeSampleCount: input.historicalFeeSamples,
        entryPrice: entry,
        currentPrice: mark,
        originalStopPrice: stop,
        takeProfitPrice: tp,
        latestLiveSpreadPrice: spread,
      });
      const digits = spec.digits;
      if (
        !candidate.eligibleForFurtherResearch ||
        candidate.indicativeProtectedStopPrice === null ||
        candidate.proposedNetFloorPnl === null ||
        digits === undefined ||
        !Number.isInteger(digits)
      )
        return false;
      const rounded = normalizeIndicativeCtraderStopToTick(
        candidate.indicativeProtectedStopPrice,
        trade.direction,
        digits,
      );
      if (rounded === null) return false;
      const providerStopPreflight = evaluateCtraderStopDistanceProof({
        ownerDemoVerified: true,
        brokerId: 'pepperstone-ctrader',
        accountType: 'DEMO',
        currency: 'USD',
        instrument: trade.instrument,
        direction: trade.direction,
        entryPrice: entry,
        originalStop: stop,
        originalTakeProfit: tp,
        proposedStop: rounded,
        lastBid: Number(quote.bid),
        lastAsk: Number(quote.ask),
        quoteObservedAt: new Date(quote.timestamp),
        observedAt: new Date(),
        symbol: spec,
      });
      if (!providerStopPreflight.candidateMeetsAdvertisedMinDistance) return false;
      const riskDistance = Math.abs(entry - stop);
      const priceGrossFloor = (risk * Math.abs(entry - rounded)) / riskDistance;
      const adverseSlipReserve = Math.max(0.02 * risk, 0.2);
      const independentNetFloor =
        priceGrossFloor - input.conservativeExitReserve! - adverseSlipReserve;
      if (!Number.isFinite(independentNetFloor) || independentNetFloor < Math.max(0.1 * risk, 1))
        return false;
      const ledgerNetFloor = Math.min(candidate.proposedNetFloorPnl, independentNetFloor);
      if (!(ledgerNetFloor > 0)) return false;
      const fmt = (p: number) => p.toFixed(digits);
      const outcome = await this.protectedRunnerOrchestrator.prepareAndCommitVerifiedPositiveStop({
        userId: trade.user_id,
        brokerConnectionId: trade.broker_connection_id,
        tradeId: trade.trade_id,
        brokerPositionId: providerPositionId,
        instrument: trade.instrument,
        direction: trade.direction,
        strategyRoute: trade.strategy_route as 'EARLY_TRANSITION' | 'CONFIRMED_REVERSAL',
        tradeLots: String(trade.lot_size),
        entryPrice: fmt(entry),
        originalStop: fmt(stop),
        originalTakeProfit: fmt(tp),
        proposedPositiveStop: fmt(rounded),
        estimatedExitCostReserve: input.conservativeExitReserve!.toFixed(8),
        estimatedNetFloorAfterReserve: ledgerNetFloor.toFixed(8),
      });
      if (outcome.status !== 'PREPARED_AND_BROKER_VERIFIED') {
        this.logger.warn(
          'DEMO stop admission unproven trade=' + trade.trade_id + ' reason=' + outcome.reason,
        );
        return false;
      }
      // Immediately re-observe the broker, ledger and candles AFTER the
      // amendment/authority transaction. An ACK alone never grants a hold.
      return (
        (await this.manageExistingBrokerProtectedRunner(
          trade,
          position,
          new Date(),
          currentPnl,
          maxFavorablePnl,
        )) === 'HOLD'
      );
    } catch (error) {
      this.logger.warn(
        'DEMO protected runner admission failed closed trade=' +
          trade.trade_id +
          ' reason=' +
          (error as Error).message.slice(0, 110),
      );
      return false;
    }
  }

  private async recordPepperstoneRolloverExposureShadow(input: {
    trade: OpenAiTradeRow;
    observedAt: Date;
    currentPnl: number;
    brokerDirection: string;
    brokerInstrument: string;
    brokerLots: number | null;
    brokerEntry: number | null;
    brokerStop: number | null;
  }): Promise<void> {
    // The caller already established an owner-scoped Pepperstone DEMO
    // connection from the broker adapter. Do not accept a changed position,
    // an unknown volume, or a stale/other-account minute quote.
    const { trade, observedAt } = input;
    if (
      input.brokerDirection !== trade.direction ||
      input.brokerInstrument.toUpperCase() !== trade.instrument.toUpperCase() ||
      input.brokerLots === null ||
      input.brokerLots <= 0 ||
      finite(trade.lot_size) === null ||
      Math.abs(input.brokerLots - finite(trade.lot_size)!) > 0.00001
    )
      return;
    const quote = (await this.dataSource.query(
      `
        SELECT last_positive_bid AS bid, last_positive_ask AS ask,
          last_positive_sample_at AS observed_at
        FROM market_data.provider_quote_candles
        WHERE connection_id=$1 AND instrument=$2 AND timeframe='M1'
          AND source='ctrader-broker-native'
          AND bucket_time >= $3::timestamptz - interval '2 minutes'
          AND bucket_time <= $3::timestamptz
          AND last_positive_sample_at <= $3::timestamptz
          AND last_positive_sample_at >= $3::timestamptz - interval '45 seconds'
        ORDER BY last_positive_sample_at DESC
        LIMIT 1
      `,
      [trade.broker_connection_id, trade.instrument, observedAt.toISOString()],
    )) as Array<{
      bid: string | number | null;
      ask: string | number | null;
      observed_at: Date | string | null;
    }>;
    const latest = quote[0] ?? null;
    const decision = evaluatePepperstoneDemoRolloverExposure({
      brokerId: 'pepperstone-ctrader',
      accountType: 'DEMO',
      observedAt,
      direction: trade.direction,
      instrument: trade.instrument,
      positionSizeLots: input.brokerLots,
      initialRiskPnl: finite(trade.initial_risk_pnl),
      currentBrokerNetPnl: input.currentPnl,
      entryPrice: input.brokerEntry,
      authoritativeStop: finite(trade.stop_loss),
      brokerStop: input.brokerStop,
      bid: latest ? finite(latest.bid) : null,
      ask: latest ? finite(latest.ask) : null,
      quoteObservedAt: latest?.observed_at ? new Date(latest.observed_at) : null,
    });
    if (!decision.wouldConsiderPreRolloverClose || !this.auditService) return;
    const rolloverDate = observedAt.toISOString().slice(0, 10);
    const existing = (await this.dataSource.query(
      `
        SELECT id FROM audit.audit_logs
        WHERE actor_user_id=$1 AND action=$2 AND resource_type='Trade'
          AND resource_id=$3 AND metadata->>'artifact'=$4
          AND metadata->>'rolloverDate'=$5
        LIMIT 1
      `,
      [
        trade.user_id,
        AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
        trade.trade_id,
        PEPPERSTONE_DEMO_ROLLOVER_EXPOSURE_ARTIFACT,
        rolloverDate,
      ],
    )) as unknown;
    if (!Array.isArray(existing) || existing.length !== 0) return;
    await this.auditService.log({
      actorUserId: trade.user_id,
      action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
      resourceType: 'Trade',
      resourceId: trade.trade_id,
      metadata: {
        ...decision,
        rolloverDate,
        observedAt: observedAt.toISOString(),
        quoteObservedAt: latest?.observed_at ? new Date(latest.observed_at).toISOString() : null,
        instrument: trade.instrument,
        direction: trade.direction,
        brokerNativeSpread: true,
        brokerPositionStopVerified: true,
        hypotheticalAction: 'WOULD_REDUCE_ROLLOVER_RISK',
        actualAction: 'HOLD_OR_EXISTING_BROKER_TP_SL',
        requiresProspectiveOutcomesBeforePromotion: true,
      },
    });
  }

  /**
   * Fresh contemporaneous cTrader bid/ask only, read from the owner DEMO
   * connection and only at/before the shadow decision. No fabricated quotes.
   */
  private async loadVerifiedRunnerAsOfNativeQuote(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ bid: number; ask: number; observedAt: Date } | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT last_positive_bid AS bid, last_positive_ask AS ask,
          last_positive_sample_at AS quote_at
        FROM market_data.provider_quote_candles
        WHERE connection_id=$1 AND instrument=$2
          AND timeframe='M1' AND source='ctrader-broker-native'
          AND last_positive_sample_at <= $3::timestamptz
          AND last_positive_sample_at >= $3::timestamptz - interval '15 seconds'
        ORDER BY last_positive_sample_at DESC
        LIMIT 1
      `,
      [trade.broker_connection_id, trade.instrument.toUpperCase(), observedAt.toISOString()],
    )) as Array<{
      bid: number | string | null;
      ask: number | string | null;
      quote_at: Date | string | null;
    }>;
    const row = rows[0];
    const bid = finite(row?.bid);
    const ask = finite(row?.ask);
    const timestamp = row?.quote_at ? new Date(row.quote_at) : null;
    return bid !== null &&
      ask !== null &&
      bid > 0 &&
      ask > bid &&
      timestamp &&
      Number.isFinite(timestamp.getTime())
      ? { bid, ask, observedAt: timestamp }
      : null;
  }

  /**
   * Independently re-analyze an OPEN position every ~minute in parallel with
   * the existing five-second profit lock. It does NOT need the new-entry
   * executable authority and never delays or supersedes an actual close.
   * The snapshot is fixed at observedAt, not after any eventual TP outcome.
   */
  private async recordPepperstoneDemoExitMonitor(
    trade: OpenAiTradeRow,
    observedAt: Date,
    currentBrokerNetPnl: number,
    peakBrokerNetPnl: number,
    position: {
      instrument: string;
      direction: string;
      lotSize: number | null;
      entry: number | null;
      mark: number | null;
      stop: number | null;
      takeProfit: number | null;
    },
  ): Promise<void> {
    if (!this.auditService) return;
    const [m1, sameSide] = await Promise.all([
      this.loadCausalM1Evidence(trade, observedAt),
      this.loadProfitLockPatienceSignal(trade, observedAt),
    ]);
    const verdict = evaluatePepperstoneDemoExitMonitor({
      enabled: process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR === 'enabled',
      ownerPepperstoneUsdDemoVerified:
        !!process.env.VPS_FOREX_SCANNER_USER_ID &&
        trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
        trade.account_currency === 'USD',
      route: trade.strategy_route,
      direction: trade.direction,
      brokerDirection: position.direction,
      instrument: trade.instrument,
      brokerInstrument: position.instrument,
      tradeLots: finite(trade.lot_size),
      brokerLots: position.lotSize,
      initialRiskPnl: finite(trade.initial_risk_pnl),
      peakBrokerNetPnl,
      currentBrokerNetPnl,
      entryPrice: position.entry,
      brokerStop: position.stop,
      authoritativeStop: finite(trade.stop_loss),
      brokerTakeProfit: position.takeProfit,
      authoritativeTakeProfit: finite(trade.take_profit),
      currentPrice: position.mark,
      observedAt,
      sameSideContinuationAt: sameSide.sameSideContinuationAt,
      oppositeExecutableReversal: sameSide.oppositeExecutableReversal,
      m1: m1
        ? {
            completedBars: m1.completedBars,
            liveQuoteBars: m1.liveQuoteBars ?? 0,
            consecutiveLiveQuoteBars: m1.consecutiveLiveQuoteBars ?? 0,
            latestAgeSeconds: m1.latestAgeSeconds,
            adverseBars: m1.adverseBars,
            alignedLatestBodyPressure: m1.alignedLatestBodyPressure,
            alignedMomentum3: m1.alignedMomentum3,
          }
        : null,
    });
    // If an ALREADY OPEN reversal/transition appears fit to continue,
    // independently estimate whether a positive broker stop might exist.
    // This extra evidence is research-only: never call modifyOrder, never
    // amend the trade record, and never bypass an existing protective close.
    let protectedRunnerReadinessShadow: ReturnType<
      typeof evaluateVerifiedProtectedRunnerStopShadow
    > | null = null;
    let protectedRunnerPreflightReason: string | null = null;
    let protectedRunnerNativeDistanceShadow: ReturnType<
      typeof evaluateCtraderStopDistanceProof
    > | null = null;
    let publishedStopDistance: string | null = null;
    let publishedStopDistanceUnit: string | null = null;
    let brokerRoundedShadowStop: number | null = null;
    if (
      verdict.recommendation === 'HEALTHY_CONTINUATION_RESEARCH' &&
      (trade.strategy_route === 'EARLY_TRANSITION' ||
        trade.strategy_route === 'CONFIRMED_REVERSAL') &&
      currentBrokerNetPnl >= (finite(trade.initial_risk_pnl) ?? Infinity) * 0.5
    ) {
      try {
        const [fees, quote] = await Promise.all([
          this.loadCausalPepperstoneDemoCostEstimate(trade, observedAt),
          this.loadVerifiedRunnerAsOfNativeQuote(trade, observedAt),
        ]);
        const runner = evaluateProtectedRunnerShadow({
          trendWouldHold: true,
          instrument: trade.instrument,
          direction: trade.direction,
          grossUnrealisedPnl: currentBrokerNetPnl,
          initialRiskPnl: finite(trade.initial_risk_pnl) ?? Number.NaN,
          estimatedBrokerCosts: fees?.estimatedCost ?? null,
          feeSampleCount: fees?.sampleCount ?? 0,
          entryPrice: position.entry,
          currentPrice: position.mark,
          originalStopPrice: finite(trade.stop_loss),
          takeProfitPrice: position.takeProfit,
          latestLiveSpreadPrice: quote
            ? quote.ask - quote.bid
            : (m1?.latestLiveSpreadPrice ?? null),
        });
        protectedRunnerReadinessShadow = evaluateVerifiedProtectedRunnerStopShadow({
          brokerId: 'pepperstone-ctrader',
          accountType: 'DEMO',
          currency: trade.account_currency,
          ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID || null,
          userId: trade.user_id,
          isM1Strategy: trade.is_m1_strategy,
          route: trade.strategy_route,
          instrument: trade.instrument,
          brokerInstrument: position.instrument,
          direction: trade.direction,
          brokerDirection:
            position.direction === 'BUY'
              ? 'BUY'
              : position.direction === 'SELL'
                ? 'SELL'
                : trade.direction === 'BUY'
                  ? 'SELL'
                  : 'BUY',
          tradeLots: finite(trade.lot_size),
          brokerLots: position.lotSize,
          entry: position.entry,
          mark: position.mark,
          originalStop: finite(trade.stop_loss),
          brokerStop: position.stop,
          takeProfit: finite(trade.take_profit),
          brokerTakeProfit: position.takeProfit,
          brokerNetPnl: currentBrokerNetPnl,
          initialRiskPnl: finite(trade.initial_risk_pnl) ?? Number.NaN,
          estimatedExtraExitReserve: fees?.estimatedCost ?? null,
          historicalFeeSamples: fees?.sampleCount ?? 0,
          observedAt,
          lastBid: quote?.bid ?? null,
          lastAsk: quote?.ask ?? null,
          quoteObservedAt: quote?.observedAt ?? null,
          runner,
        });
        protectedRunnerPreflightReason = runner.reason;
        if (
          protectedRunnerReadinessShadow.eligibleForIndependentProviderValidation &&
          protectedRunnerReadinessShadow.proposedStopForResearchOnly !== null
        ) {
          // Read-only symbol specification; missing/ambiguous broker minimum
          // stop distance FAILS CLOSED. Quotes are as-of this observation.
          // This is never a provider modification or live HOLD permission.
          const symbol =
            typeof this.brokerService.getInstrumentSpecForConnection === 'function'
              ? await this.brokerService
                  .getInstrumentSpecForConnection(
                    trade.user_id,
                    trade.broker_connection_id,
                    trade.instrument,
                  )
                  .catch(() => null)
              : null;
          // The indicative P&L-to-price slope produces off-grid decimals.
          // Never send those as a broker stop; round conservatively to the
          // SYMBOL'S published digits before the separate native preflight.
          // The original unrounded shadow proposal is retained for audit.
          publishedStopDistance = symbol?.minStopLossDistance ?? null;
          publishedStopDistanceUnit = symbol?.minStopLossDistanceUnit ?? null;
          brokerRoundedShadowStop =
            symbol?.digits == null
              ? null
              : normalizeIndicativeCtraderStopToTick(
                  protectedRunnerReadinessShadow.proposedStopForResearchOnly,
                  trade.direction,
                  symbol.digits,
                );
          protectedRunnerNativeDistanceShadow = evaluateCtraderStopDistanceProof({
            ownerDemoVerified:
              !!process.env.VPS_FOREX_SCANNER_USER_ID &&
              trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID,
            brokerId: 'pepperstone-ctrader',
            accountType: 'DEMO',
            currency: trade.account_currency ?? '',
            instrument: trade.instrument,
            direction: trade.direction,
            entryPrice: position.entry ?? Number.NaN,
            originalStop: finite(trade.stop_loss) ?? Number.NaN,
            originalTakeProfit: finite(trade.take_profit) ?? Number.NaN,
            proposedStop: brokerRoundedShadowStop ?? Number.NaN,
            lastBid: quote?.bid ?? null,
            lastAsk: quote?.ask ?? null,
            quoteObservedAt: quote?.observedAt ?? null,
            observedAt,
            symbol,
          });
        }
      } catch (error) {
        // Pure research cannot delay or revoke the existing protection policy.
        protectedRunnerPreflightReason = 'READ_ONLY_BROKER_STOP_READINESS_DATA_UNAVAILABLE';
        this.logger.warn(
          'Owner DEMO runner-stop preflight deferred: ' + (error as Error).message.slice(0, 120),
        );
      }
    }
    await this.auditService.log({
      actorUserId: trade.user_id,
      action: AuditAction.DEMO_POSITION_EXIT_INTELLIGENCE_SHADOW,
      resourceType: 'Trade',
      resourceId: trade.trade_id,
      metadata: {
        ...verdict,
        observedAt: observedAt.toISOString(),
        instrument: trade.instrument,
        direction: trade.direction,
        strategyRoute: trade.strategy_route,
        currentBrokerNetPnl,
        peakBrokerNetPnl,
        protectedRunnerPreflightReason,
        protectedRunnerReadinessShadow,
        protectedRunnerNativeDistanceShadow,
        // Provider-public symbol metadata only; differentiate actual
        // published zero from absent optional slDistance, which stays blocked.
        publishedStopDistance,
        publishedStopDistanceUnit,
        brokerRoundedShadowStop,
        m1LiveQuoteBars: m1?.liveQuoteBars ?? 0,
        m1ConsecutiveLiveQuoteBars: m1?.consecutiveLiveQuoteBars ?? 0,
        m1AlignedMomentum3: m1?.alignedMomentum3 ?? null,
        m1AlignedLatestBodyPressure: m1?.alignedLatestBodyPressure ?? null,
        m1AdverseBars: m1?.adverseBars ?? null,
        noTradeAuthority: true,
      },
    });
  }

  /**
   * Shadow-only audit, intentionally performed AFTER the protective close
   * request so database reads cannot delay the broker close. Both input
   * readers are constrained to evidence available at observedAt, never the
   * subsequent movement used to evaluate their hypothetical HOLD decisions.
   */
  private async recordProfitLockTrendRecheck(
    trade: OpenAiTradeRow,
    observedAt: Date,
    currentPnl: number,
    initialRiskPnl: number,
    positionPrices: {
      entryPrice: string | number | null;
      currentPrice: string | number | null;
      takeProfitPrice: string | number | null;
      stopLossPrice?: string | number | null;
      brokerInstrument?: string | null;
      brokerDirection?: string | null;
      brokerLots?: string | number | null;
    },
    brokerId = 'ctrader',
  ): Promise<void> {
    if (!this.auditService) return;
    try {
      const [
        latestThesis,
        m1Evidence,
        patienceSignal,
        nativeRunnerQuote,
        candleContext,
        asOfPepperstoneExitCosts,
      ] = await Promise.all([
        this.loadLatestAiThesis(trade, observedAt),
        this.loadCausalM1Evidence(trade, observedAt),
        this.loadProfitLockPatienceSignal(trade, observedAt),
        brokerId === 'pepperstone-ctrader' &&
        trade.account_currency === 'USD' &&
        !!process.env.VPS_FOREX_SCANNER_USER_ID &&
        trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID
          ? this.loadVerifiedRunnerAsOfNativeQuote(trade, observedAt).catch(() => null)
          : Promise.resolve(null),
        brokerId === 'pepperstone-ctrader'
          ? this.loadAsOfBrokerNativeProfitExitCandles(trade, observedAt).catch(() => ({
              m1: [] as CompletedProfitExitCandle[],
              m5: null as CompletedProfitExitCandle | null,
            }))
          : Promise.resolve({
              m1: [] as CompletedProfitExitCandle[],
              m5: null as CompletedProfitExitCandle | null,
            }),
        brokerId === 'pepperstone-ctrader'
          ? this.loadCausalPepperstoneDemoCostEstimate(trade, observedAt).catch(() => null)
          : Promise.resolve(null),
      ]);
      const candleAwareProfitPatienceShadow = evaluateCandleAwareProfitExitShadow({
        brokerId,
        accountType: 'DEMO',
        direction: trade.direction,
        asOf: observedAt,
        openedAt: trade.opened_at ? new Date(trade.opened_at) : new Date(NaN),
        entryPrice: finite(positionPrices.entryPrice) ?? Number.NaN,
        currentPrice: finite(positionPrices.currentPrice) ?? Number.NaN,
        originalStopPrice: finite(trade.stop_loss) ?? Number.NaN,
        takeProfitPrice: finite(trade.take_profit) ?? Number.NaN,
        grossCurrentPnl: currentPnl,
        grossPeakPnl: Math.max(currentPnl, finite(trade.max_favorable_pnl) ?? 0),
        initialRiskPnl,
        conservativeEstimatedCosts: asOfPepperstoneExitCosts?.estimatedCost ?? null,
        lastTwoCompletedM1: candleContext.m1,
        lastCompletedM5: candleContext.m5,
      });
      const recheck = evaluateLiveDemoProfitLockTrendRecheck({
        tradeDirection: trade.direction,
        observedAt,
        latestThesis,
        m1Evidence,
      });
      // This research asks whether a protected, short in-position wait was
      // reasonable; it never grants a new order or suppresses the real close.
      const patience = evaluateProfitLockPatienceShadow({
        direction: trade.direction,
        observedAt,
        currentGrossPnl: currentPnl,
        initialRiskPnl,
        maxFavorablePnl: Math.max(currentPnl, finite(trade.max_favorable_pnl) ?? 0),
        latestSameSideM1ContinuationAt: patienceSignal.sameSideContinuationAt,
        oppositeExecutableReversal: patienceSignal.oppositeExecutableReversal,
        m1Evidence: m1Evidence
          ? {
              completedBars: m1Evidence.completedBars,
              liveQuoteBars: m1Evidence.liveQuoteBars ?? 0,
              latestAgeSeconds: m1Evidence.latestAgeSeconds,
              adverseBars: m1Evidence.adverseBars,
              alignedLatestBodyPressure: m1Evidence.alignedLatestBodyPressure,
              alignedMomentum3: m1Evidence.alignedMomentum3,
            }
          : null,
      });
      // Independent EXISTING-POSITION decision frozen at the real close
      // decision timestamp. It does not mistake a NEW-ORDER admission veto for
      // evidence that this already-open position must be closed, and cannot
      // delay the actual protection close (which is dispatched beforehand).
      const independentExitIntelligenceShadow =
        brokerId === 'pepperstone-ctrader'
          ? evaluatePepperstoneDemoExitMonitor({
              enabled: process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR === 'enabled',
              ownerPepperstoneUsdDemoVerified:
                !!process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.user_id === process.env.VPS_FOREX_SCANNER_USER_ID &&
                trade.account_currency === 'USD',
              route: trade.strategy_route,
              direction: trade.direction,
              brokerDirection: positionPrices.brokerDirection ?? '',
              instrument: trade.instrument,
              brokerInstrument: positionPrices.brokerInstrument ?? '',
              tradeLots: finite(trade.lot_size),
              brokerLots: finite(positionPrices.brokerLots),
              initialRiskPnl,
              peakBrokerNetPnl: Math.max(currentPnl, finite(trade.max_favorable_pnl) ?? 0),
              currentBrokerNetPnl: currentPnl,
              entryPrice: finite(positionPrices.entryPrice),
              brokerStop: finite(positionPrices.stopLossPrice),
              authoritativeStop: finite(trade.stop_loss),
              brokerTakeProfit: finite(positionPrices.takeProfitPrice),
              authoritativeTakeProfit: finite(trade.take_profit),
              currentPrice: finite(positionPrices.currentPrice),
              observedAt,
              sameSideContinuationAt: patienceSignal.sameSideContinuationAt,
              oppositeExecutableReversal: patienceSignal.oppositeExecutableReversal,
              m1: m1Evidence
                ? {
                    completedBars: m1Evidence.completedBars,
                    liveQuoteBars: m1Evidence.liveQuoteBars ?? 0,
                    consecutiveLiveQuoteBars: m1Evidence.consecutiveLiveQuoteBars ?? 0,
                    latestAgeSeconds: m1Evidence.latestAgeSeconds,
                    adverseBars: m1Evidence.adverseBars,
                    alignedLatestBodyPressure: m1Evidence.alignedLatestBodyPressure,
                    alignedMomentum3: m1Evidence.alignedMomentum3,
                  }
                : null,
            })
          : null;
      // Historical fees are scoped by account, symbol and currency, and every
      // sample must have closed BEFORE the observed decision time.
      const fees =
        recheck.wouldHoldIfEnabled || patience.wouldConsiderBrokerProtectedGrace
          ? await this.loadCausalRunnerCostEstimate(trade, observedAt)
          : null;
      const runner = evaluateProtectedRunnerShadow({
        trendWouldHold: recheck.wouldHoldIfEnabled,
        instrument: trade.instrument,
        direction: trade.direction,
        grossUnrealisedPnl: currentPnl,
        initialRiskPnl,
        estimatedBrokerCosts: fees?.estimatedCost ?? null,
        feeSampleCount: fees?.sampleCount ?? 0,
        entryPrice: positionPrices.entryPrice == null ? null : finite(positionPrices.entryPrice),
        currentPrice:
          positionPrices.currentPrice == null ? null : finite(positionPrices.currentPrice),
        originalStopPrice: trade.stop_loss == null ? null : finite(trade.stop_loss),
        takeProfitPrice:
          positionPrices.takeProfitPrice == null ? null : finite(positionPrices.takeProfitPrice),
        latestLiveSpreadPrice: m1Evidence?.latestLiveSpreadPrice ?? null,
      });
      // An explicit broker-native, post-close shadow check: no modification
      // is possible from this research path. A candidate still needs live
      // provider tick/minimum-stop validation and acknowledged amend+reconcile
      // before any separate executable rollout.
      const verifiedRunner = evaluateVerifiedProtectedRunnerStopShadow({
        brokerId,
        accountType: 'DEMO',
        currency: trade.account_currency,
        ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID || null,
        userId: trade.user_id,
        isM1Strategy: trade.is_m1_strategy,
        route: trade.strategy_route,
        instrument: trade.instrument,
        brokerInstrument: positionPrices.brokerInstrument ?? '',
        direction: trade.direction,
        brokerDirection:
          positionPrices.brokerDirection === 'BUY'
            ? 'BUY'
            : positionPrices.brokerDirection === 'SELL'
              ? 'SELL'
              : trade.direction === 'BUY'
                ? 'SELL'
                : 'BUY',
        tradeLots: finite(trade.lot_size),
        brokerLots: finite(positionPrices.brokerLots),
        entry: finite(positionPrices.entryPrice),
        mark: finite(positionPrices.currentPrice),
        originalStop: finite(trade.stop_loss),
        brokerStop: finite(positionPrices.stopLossPrice),
        takeProfit: finite(trade.take_profit),
        brokerTakeProfit: finite(positionPrices.takeProfitPrice),
        brokerNetPnl: currentPnl,
        initialRiskPnl,
        estimatedExtraExitReserve: fees?.estimatedCost ?? null,
        historicalFeeSamples: fees?.sampleCount ?? 0,
        observedAt,
        lastBid: nativeRunnerQuote?.bid ?? null,
        lastAsk: nativeRunnerQuote?.ask ?? null,
        quoteObservedAt: nativeRunnerQuote?.observedAt ?? null,
        runner,
      });
      const patienceRunner = evaluateProtectedRunnerShadow({
        trendWouldHold: patience.wouldConsiderBrokerProtectedGrace,
        instrument: trade.instrument,
        direction: trade.direction,
        grossUnrealisedPnl: currentPnl,
        initialRiskPnl,
        estimatedBrokerCosts: fees?.estimatedCost ?? null,
        feeSampleCount: fees?.sampleCount ?? 0,
        entryPrice: positionPrices.entryPrice == null ? null : finite(positionPrices.entryPrice),
        currentPrice:
          positionPrices.currentPrice == null ? null : finite(positionPrices.currentPrice),
        originalStopPrice: trade.stop_loss == null ? null : finite(trade.stop_loss),
        takeProfitPrice:
          positionPrices.takeProfitPrice == null ? null : finite(positionPrices.takeProfitPrice),
        latestLiveSpreadPrice: m1Evidence?.latestLiveSpreadPrice ?? null,
      });
      const zaiP1Canary = evaluateZaiP1ReversalDemoPreflight({
        // The caller has already verified this exact adapter connection is
        // cTrader DEMO; no new provider authorization is inferred here.
        brokerId,
        accountType: 'DEMO',
        strategyRoute: trade.strategy_route,
        confirmedFreshTrend: recheck.wouldHoldIfEnabled,
        direction: trade.direction,
        initialLot: trade.lot_size,
        initialRiskPnl,
        currentGrossPnl: currentPnl,
        estimateRoundTripFee: fees?.estimatedCost ?? null,
        historicalFeeSamples: fees?.sampleCount ?? 0,
        entryPrice: positionPrices.entryPrice == null ? null : finite(positionPrices.entryPrice),
        currentPrice:
          positionPrices.currentPrice == null ? null : finite(positionPrices.currentPrice),
        originalStopPrice: trade.stop_loss == null ? null : finite(trade.stop_loss),
        originalTakeProfitPrice:
          positionPrices.takeProfitPrice == null ? null : finite(positionPrices.takeProfitPrice),
      });
      await this.auditService.log({
        actorUserId: trade.user_id,
        action: AuditAction.DEMO_PROFIT_LOCK_TREND_RECHECK,
        resourceType: 'Trade',
        resourceId: trade.trade_id,
        metadata: {
          mode: 'SHADOW_ONLY',
          observedAt: observedAt.toISOString(),
          recommendation: recheck.wouldHoldIfEnabled ? 'HOLD_CANDIDATE' : 'CLOSE_CANDIDATE',
          reason: recheck.reason,
          thesisAgeSeconds: recheck.thesisAgeSeconds,
          currentR: currentPnl / initialRiskPnl,
          strategyRoute: trade.strategy_route,
          originalCloseReason: TradeCloseReason.PROFIT_PROTECTION,
          m1LiveQuoteBars: m1Evidence?.liveQuoteBars ?? 0,
          m1AlignedMomentum3: m1Evidence?.alignedMomentum3 ?? null,
          m1LatestAgeSeconds: m1Evidence?.latestAgeSeconds ?? null,
          runnerShadow: runner,
          independentExitIntelligenceShadow,
          brokerVerifiedRunnerReadinessShadow: verifiedRunner,
          protectedGraceShadow: patience,
          // Independent M1+M5 as-of candle check of the existing position.
          // Evaluated AFTER broker close dispatch; cannot veto an exit.
          candleAwareProfitPatienceShadow,
          // Freeze only provider-native, connection-scoped candles that were
          // inserted AND last updated before the exit decision. Future 2/5/10
          // minute outcomes must be labeled in a separate later research job.
          causalExitCandleSnapshot: {
            artifact: 'irexpro-causal-candle-exit-snapshot-v1',
            source: 'ctrader-broker-native',
            observedAt: observedAt.toISOString(),
            evaluationHorizonMinutes: [2, 5, 10],
            futureOutcomeAtDecision: null,
            m1: candleContext.m1.map((bar) => ({
              startedAt: bar.startedAt.toISOString(),
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              brokerNativeSampleCount: bar.brokerNativeSampleCount,
            })),
            m5: candleContext.m5
              ? {
                  startedAt: candleContext.m5.startedAt.toISOString(),
                  open: candleContext.m5.open,
                  high: candleContext.m5.high,
                  low: candleContext.m5.low,
                  close: candleContext.m5.close,
                  brokerNativeSampleCount: candleContext.m5.brokerNativeSampleCount,
                  provenance: candleContext.m5.provenance ?? 'STORED_BROKER_NATIVE_M5',
                }
              : null,
          },
          protectedGraceRunnerShadow: patienceRunner,
          protectedGraceOppositeExecutableReversal: patienceSignal.oppositeExecutableReversal,
          m1AlignedLatestBodyPressure: m1Evidence?.alignedLatestBodyPressure ?? null,
          m1AdverseBars: m1Evidence?.adverseBars ?? null,
          zaiP1Canary,
          runnerCostEvidence: fees ? 'RECENT_CLOSED_TRADES_BEFORE_DECISION' : 'INSUFFICIENT',
          noTradeAuthority: true,
        },
      });
    } catch (error) {
      // A research observation must never impede execution, even if its
      // historical read, adapter, audit repository or serialization fails.
      this.logger.warn(
        `cTrader DEMO shadow trend recheck unavailable trade=${trade.trade_id}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Immutable read-only broker-native candle snapshot AS OF the exit decision.
   * Broker connection identity, closed bar bounds and last tick time are all
   * required; historical data appended later cannot leak into the audit.
   * No provider request, trading action or position mutation.
   */
  private async loadAsOfBrokerNativeProfitExitCandles(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m1: CompletedProfitExitCandle[]; m5: CompletedProfitExitCandle | null }> {
    const query = async (timeframe: 'M1' | 'M5', limit: number) =>
      this.dataSource.query(
        `SELECT bucket_time, open, high, low, close, sample_count
         FROM market_data.provider_quote_candles
         WHERE connection_id=$1 AND instrument=$2 AND timeframe=$3
           AND source='ctrader-broker-native'
           AND bucket_time + CASE WHEN $3='M1' THEN interval '1 minute'
                                  ELSE interval '5 minutes' END <= $4::timestamptz
           -- Historical candle values are mutable/rebuilt. Require that
           -- both original INSERT and last UPDATE precede this decision:
           -- a candle inserted or revised later is NOT causal evidence.
           AND created_at <= $4::timestamptz
           AND updated_at <= $4::timestamptz
           AND last_sample_at <= $4::timestamptz
           AND sample_count > 0
         ORDER BY bucket_time DESC LIMIT $5`,
        [
          trade.broker_connection_id,
          trade.instrument.toUpperCase(),
          timeframe,
          observedAt.toISOString(),
          limit,
        ],
      ) as Promise<
        Array<{
          bucket_time: Date | string;
          open: string;
          high: string;
          low: string;
          close: string;
          sample_count: number;
        }>
      >;
    const [m1Rows, m5Rows] = await Promise.all([query('M1', 10), query('M5', 1)]);
    const convert = (
      row: {
        bucket_time: Date | string;
        open: string;
        high: string;
        low: string;
        close: string;
        sample_count: number;
      },
      timeframeMinutes: 1 | 5,
    ): CompletedProfitExitCandle => ({
      startedAt: new Date(row.bucket_time),
      timeframeMinutes,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      brokerNativeSampleCount: Number(row.sample_count),
    });
    return {
      // The fast reversal expert uses exactly the last two completed M1.
      // Additional completed M1 bars are ONLY to reconstruct a UTC-aligned
      // M5 when its separately stored provider-native row arrived late.
      m1: m1Rows
        .slice(0, 2)
        .map((row) => convert(row, 1))
        .reverse(),
      m5: (() => {
        const expectedStart = Math.floor(observedAt.getTime() / 300_000) * 300_000 - 300_000;
        const persisted = m5Rows[0] ? convert(m5Rows[0], 5) : null;
        if (persisted && persisted.startedAt.getTime() === expectedStart) {
          return { ...persisted, provenance: 'STORED_BROKER_NATIVE_M5' as const };
        }
        // An older M5 from a previous window is NOT evidence of the just
        // completed period. Recompose from five strictly as-of eligible M1
        // rows, or abstain rather than fabricate a contemporary M5.
        return composeAsOfNativeM5FromFiveM1(
          observedAt,
          m1Rows.map((row) => convert(row, 1)),
        );
      })(),
    };
  }

  /**
   * Research-only as-of M1 continuation observations for the held position.
   * A separate NEW entry may still be OOD, unprofitable or unadmitted.
   * This query cannot grant any broker authority.
   */
  private async loadProfitLockPatienceSignal(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ sameSideContinuationAt: Date | null; oppositeExecutableReversal: boolean }> {
    const rows = (await this.dataSource.query(
      `
        SELECT
          MAX(evaluated_at) FILTER (
            WHERE direction = $4 AND route = 'M1_TREND_CONTINUATION'
          ) AS same_side_continuation_at,
          COALESCE(BOOL_OR(
            direction <> $4
            AND route = 'M1_CONFIRMED_REVERSAL'
            AND execution_authority = 'BROKER_NATIVE'
            AND blockers = '[]'::jsonb
            AND evaluated_at >= $5::timestamptz - interval '90 seconds'
          ), false) AS opposite_executable_reversal
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1
          AND broker_connection_id = $2
          AND instrument = $3
          AND evaluated_at <= $5::timestamptz
          AND evaluated_at >= $5::timestamptz - interval '180 seconds'
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        trade.direction,
        observedAt.toISOString(),
      ],
    )) as Array<{
      same_side_continuation_at: Date | string | null;
      opposite_executable_reversal: boolean | string | null;
    }>;
    const row = rows[0];
    const time = row?.same_side_continuation_at ? new Date(row.same_side_continuation_at) : null;
    return {
      sameSideContinuationAt: time && Number.isFinite(time.getTime()) ? time : null,
      oppositeExecutableReversal:
        row?.opposite_executable_reversal === true || row?.opposite_executable_reversal === 'true',
    };
  }

  /**
   * Conservative p90 of positive historical commission/financing cost per
   * lot. A minimum of five past, same-account/symbol/currency samples is
   * required; no future closes can influence a proposed runner.
   */
  private async loadCausalPepperstoneDemoCostEstimate(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{
    estimatedCost: number;
    sampleCount: number;
    source: 'SAME_SYMBOL' | 'SAME_ACCOUNT_FX_MAJORS';
  } | null> {
    // Prefer five or more closed fills for the EXACT instrument. No fallback
    // ever substitutes guessed or zero commission.
    const sameSymbol = await this.loadCausalRunnerCostEstimate(trade, observedAt);
    if (sameSymbol) return { ...sameSymbol, source: 'SAME_SYMBOL' };
    const lots = finite(trade.lot_size);
    if (lots === null || lots <= 0 || !trade.account_currency) return null;
    // Commission tariffs for this broker's six FX majors are empirically
    // observed per lot on the same connection and account currency, strictly
    // BEFORE the decision. Require >=8 priced past closes for fallback.
    const rows = (await this.dataSource.query(
      `
        SELECT COUNT(*)::int sample_count,
               percentile_cont(0.9) WITHIN GROUP (ORDER BY cost_per_lot) p90_cost_per_lot
        FROM (
          SELECT (
            ABS(t.commission) + GREATEST(0, -COALESCE(t.swap,0))
          ) / NULLIF(t.lot_size,0) cost_per_lot
          FROM trading.trades t
          WHERE t.user_id=$1 AND t.broker_connection_id=$2
            AND t.account_currency=$3
            AND t.instrument IN ('EURUSD','GBPUSD','AUDUSD','USDJPY','USDCHF','USDCAD')
            AND t.status='CLOSED' AND t.commission IS NOT NULL
            AND t.lot_size>0
            AND t.closed_at < $4::timestamptz
            AND t.closed_at >= $4::timestamptz - interval '21 days'
          ORDER BY t.closed_at DESC
          LIMIT 40
        ) fx_family_fees
      `,
      [trade.user_id, trade.broker_connection_id, trade.account_currency, observedAt.toISOString()],
    )) as Array<{ sample_count: string | number; p90_cost_per_lot: string | number | null }>;
    const samples = Number(rows[0]?.sample_count ?? 0);
    const feePerLot = finite(rows[0]?.p90_cost_per_lot);
    if (!Number.isInteger(samples) || samples < 8 || feePerLot === null || feePerLot <= 0)
      return null;
    return {
      estimatedCost: feePerLot * lots,
      sampleCount: samples,
      source: 'SAME_ACCOUNT_FX_MAJORS',
    };
  }

  private async loadCausalRunnerCostEstimate(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ estimatedCost: number; sampleCount: number } | null> {
    const lotSize = trade.lot_size == null ? null : finite(trade.lot_size);
    if (!lotSize || lotSize <= 0 || !trade.account_currency) return null;
    const rows = (await this.dataSource.query(
      `
        SELECT COUNT(*)::int AS sample_count,
               percentile_cont(0.9) WITHIN GROUP (ORDER BY fee_per_lot) AS p90_cost_per_lot
        FROM (
          SELECT (
            ABS(t.commission) + GREATEST(0, -COALESCE(t.swap, 0))
          ) / NULLIF(t.lot_size, 0) AS fee_per_lot
          FROM trading.trades t
          WHERE t.broker_connection_id = $1
            AND t.instrument = $2
            AND t.account_currency = $3
            AND t.status = 'CLOSED'
            AND t.closed_at < $4::timestamptz
            AND t.closed_at >= $4::timestamptz - interval '21 days'
            AND t.lot_size > 0
            AND t.commission IS NOT NULL
          ORDER BY t.closed_at DESC
          LIMIT 40
        ) past_fees
      `,
      [
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        trade.account_currency,
        observedAt.toISOString(),
      ],
    )) as Array<{ sample_count: string | number; p90_cost_per_lot: string | number | null }>;
    const row = rows[0];
    const sampleCount = Number(row?.sample_count ?? 0);
    const costPerLot = row?.p90_cost_per_lot == null ? null : finite(row.p90_cost_per_lot);
    if (
      !Number.isInteger(sampleCount) ||
      sampleCount < 5 ||
      costPerLot === null ||
      costPerLot <= 0
    ) {
      return null;
    }
    return { estimatedCost: costPerLot * lotSize, sampleCount };
  }

  private async loadOpenAiTrades(): Promise<OpenAiTradeRow[]> {
    return (await this.dataSource.query(`
      SELECT
        t.id AS trade_id,
        t.user_id,
        t.broker_connection_id,
        t.external_order_id,
        t.external_position_id,
        CASE
          WHEN t.external_position_id IS NULL
            AND verified_order_position.candidate_count = 1
            AND verified_order_position.valid_count = 1
          THEN verified_order_position.provider_position_id
          ELSE NULL
        END AS verified_stored_position_id,
        t.instrument,
        t.direction,
        t.lot_size,
        t.fill_price,
        t.trade_intent_id,
        t.account_currency,
        t.max_favorable_pnl,
        t.max_adverse_pnl,
        t.profit_giveback,
        t.path_observation_count,
        t.path_peak_observed_at,
        t.opened_at,
        COALESCE(
          NULLIF(ti.metadata->>'multimodel_plan_b_route', ''),
          CASE NULLIF(ti.metadata->>'m1_tactical_route', '')
            WHEN 'M1_TREND_CONTINUATION' THEN 'TREND_CONTINUATION'
            WHEN 'M1_CONFIRMED_REVERSAL' THEN 'CONFIRMED_REVERSAL'
            WHEN 'M1_EARLY_TRANSITION' THEN 'EARLY_TRANSITION'
            ELSE NULLIF(ti.metadata->>'m1_tactical_route', '')
          END
        ) AS strategy_route,
        (ti.metadata->>'m1_guarded_pullback_continuation' = 'true')
          AS guarded_pullback_continuation,
        COALESCE(
          NULLIF(ca.sizing_inputs->>'finalRiskAtStop', '')::numeric,
          NULLIF(ca.sizing_inputs->>'riskAmount', '')::numeric
        ) AS initial_risk_pnl,
        NULLIF(ca.sizing_inputs->>'finalRiskAtStop', '')::numeric AS live_initial_risk_pnl,
        t.stop_loss,
        t.take_profit,
        t.path_last_observed_at,
        (
          COALESCE(ti.metadata->>'m1_rollout_phase', '') <> ''
          OR COALESCE(ti.metadata->>'timeframe', '') = 'M1'
          OR COALESCE(ti.strategy_code, '') LIKE '%multimodel%'
        ) AS is_m1_strategy
      FROM trading.trades t
      LEFT JOIN trading.trade_intents ti ON ti.id = t.trade_intent_id
        AND ti.user_id = t.user_id AND ti.broker_connection_id = t.broker_connection_id
      LEFT JOIN LATERAL (
        SELECT
          count(*) AS candidate_count,
          count(*) FILTER (WHERE valid_proof) AS valid_count,
          max(provider_position_id) FILTER (WHERE valid_proof) AS provider_position_id
        FROM (
          SELECT
            o.provider_position_id,
            (
              o.provider_order_id ~ '^[1-9][0-9]*
        AND t.signal_id IS NOT NULL
        AND (t.external_position_id IS NOT NULL OR t.external_order_id IS NOT NULL)
      ORDER BY t.opened_at ASC
    `)) as OpenAiTradeRow[];
  }

  private async loadLatestAiThesis(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoAuthoritativeThesis | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT
          direction,
          evaluated_at,
          execution_authority,
          blockers,
          governance,
          COALESCE(
            NULLIF(governance->'multimodelEnsemble'->>'strategyRoute', ''),
            CASE route
              WHEN 'M1_TREND_CONTINUATION' THEN 'TREND_CONTINUATION'
              WHEN 'M1_CONFIRMED_REVERSAL' THEN 'CONFIRMED_REVERSAL'
              WHEN 'M1_EARLY_TRANSITION' THEN 'EARLY_TRANSITION'
              ELSE NULL
            END
          ) AS plan_b_strategy_route,
          COALESCE(
            NULLIF(governance->'multimodelAuthority'->>'executable', '')::boolean,
            false
          ) AS authority_executable,
          NULLIF(governance->'multimodelTrainedExpert'->>'direction', '') AS expert_direction,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'allBrokerNative', '')::boolean,
            false
          ) AS expert_all_broker_native,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'longVotes', '')::int,
            0
          ) AS expert_long_votes,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'shortVotes', '')::int,
            0
          ) AS expert_short_votes,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'ensembleConfidence',
            ''
          )::numeric AS expert_ensemble_confidence,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'freshnessSeconds',
            ''
          )::numeric AS expert_freshness_seconds
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1
          AND broker_connection_id = $2
          AND instrument = $3
          AND evaluated_at <= $4::timestamptz
          AND evaluated_at >= $4::timestamptz - interval '150 seconds'
        ORDER BY
          evaluated_at DESC,
          CASE WHEN execution_authority = 'BROKER_NATIVE' THEN 0 ELSE 1 END,
          CASE WHEN COALESCE(governance->'routeDecision'->>'eligible', 'false') = 'true' THEN 0 ELSE 1 END,
          CASE WHEN route <> 'ABSTAIN' THEN 0 ELSE 1 END,
          created_at DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        observedAt.toISOString(),
      ],
    )) as Array<{
      direction: string;
      evaluated_at: Date | string;
      execution_authority: string;
      blockers: unknown;
      governance: unknown;
      plan_b_strategy_route: string | null;
      authority_executable: boolean | string | number | null;
      expert_direction: string | null;
      expert_all_broker_native: boolean | string | number | null;
      expert_long_votes: number | string | null;
      expert_short_votes: number | string | null;
      expert_ensemble_confidence: number | string | null;
      expert_freshness_seconds: number | string | null;
    }>;
    const row = rows[0];
    if (!row || (row.direction !== 'BUY' && row.direction !== 'SELL')) return null;
    const evaluatedAt = new Date(row.evaluated_at);
    if (!Number.isFinite(evaluatedAt.getTime())) return null;

    let blockers: string[] = [];
    if (Array.isArray(row.blockers)) {
      blockers = row.blockers.filter((value): value is string => typeof value === 'string');
    } else if (typeof row.blockers === 'string') {
      try {
        const parsed = JSON.parse(row.blockers) as unknown;
        if (Array.isArray(parsed)) {
          blockers = parsed.filter((value): value is string => typeof value === 'string');
        }
      } catch {
        blockers = [];
      }
    }

    let governance: Record<string, unknown> = {};
    if (row.governance && typeof row.governance === 'object' && !Array.isArray(row.governance)) {
      governance = row.governance as Record<string, unknown>;
    } else if (typeof row.governance === 'string') {
      try {
        const parsed = JSON.parse(row.governance) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          governance = parsed as Record<string, unknown>;
        }
      } catch {
        governance = {};
      }
    }
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const ensemble = record(governance.multimodelEnsemble);
    const authority = record(governance.multimodelAuthority);
    const expertJson = record(governance.multimodelTrainedExpert);
    const routeValue = row.plan_b_strategy_route ?? ensemble.strategyRoute;
    const route =
      routeValue === 'TREND_CONTINUATION' ||
      routeValue === 'CONFIRMED_REVERSAL' ||
      routeValue === 'EARLY_TRANSITION'
        ? routeValue
        : null;
    const expertDirectionValue = row.expert_direction ?? expertJson.direction;
    const expertDirection =
      expertDirectionValue === 'BUY' || expertDirectionValue === 'SELL'
        ? expertDirectionValue
        : null;
    const expertConfidence = finite(
      row.expert_ensemble_confidence ?? expertJson.ensembleConfidence,
    );
    const expertFreshness = finite(row.expert_freshness_seconds ?? expertJson.freshnessSeconds);
    const longVotes = finite(row.expert_long_votes ?? expertJson.longVotes) ?? 0;
    const shortVotes = finite(row.expert_short_votes ?? expertJson.shortVotes) ?? 0;
    const bool = (value: unknown): boolean =>
      value === true || value === 'true' || value === 1 || value === '1';

    return {
      direction: row.direction,
      evaluatedAt,
      executionAuthority: String(row.execution_authority ?? ''),
      blockers,
      planBStrategyRoute: route,
      authorityExecutable: bool(row.authority_executable ?? authority.executable),
      trainedExpert: expertDirection
        ? {
            direction: expertDirection,
            allBrokerNative: bool(row.expert_all_broker_native ?? expertJson.allBrokerNative),
            longVotes,
            shortVotes,
            ensembleConfidence: expertConfidence,
            freshnessSeconds: expertFreshness,
          }
        : null,
    };
  }

  private async loadPositionSideAlignmentWithinDeadline(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // A broken/slow diagnostic query must never postpone the original
    // protective broker close for an indefinite period.
    let deadline: NodeJS.Timeout | null = null;
    try {
      const timeout = new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), 500);
      });
      return await Promise.race([this.loadRecentPositionSideAlignment(trade, observedAt), timeout]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private async loadRecentPositionSideAlignment(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // Same-side existing-trade trend context is NOT a new entry authority.
    // Use only decisions actually persisted before this close checkpoint.
    const rows = (await this.dataSource.query(
      `
        SELECT created_at, candidate->>'alignedM5' AS aligned_m5,
          candidate->>'alignedM15' AS aligned_m15
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1 AND broker_connection_id = $2
          AND instrument = $3 AND direction = $4
          AND created_at <= $5::timestamptz
          AND created_at >= $5::timestamptz - interval '150 seconds'
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        trade.direction,
        observedAt.toISOString(),
      ],
    )) as Array<{
      created_at: Date | string;
      aligned_m5: string | number | null;
      aligned_m15: string | number | null;
    }>;
    const row = rows[0];
    if (!row) return null;
    const timestamp = new Date(row.created_at);
    if (!Number.isFinite(timestamp.getTime())) return null;
    return {
      m5Aligned: row.aligned_m5 === null ? null : finite(row.aligned_m5),
      m15Aligned: row.aligned_m15 === null ? null : finite(row.aligned_m15),
      observedAt: timestamp,
    };
  }

  private async loadCausalM1Evidence(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoM1AdverseEvidence | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT bucket_time, open, high, low, close, spread_close, sample_count, positive_quote_sample_count, last_quote_sample_at, source
        FROM market_data.provider_quote_candles
        WHERE connection_id = $1
          AND instrument = $2
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time + interval '1 minute' <= $3::timestamptz
        ORDER BY bucket_time DESC
        LIMIT 3
      `,
      [trade.broker_connection_id, trade.instrument.toUpperCase(), observedAt.toISOString()],
    )) as Array<{
      bucket_time: Date | string;
      open: string | number;
      high: string | number;
      low: string | number;
      close: string | number;
      sample_count: string | number;
      positive_quote_sample_count?: string | number;
      last_quote_sample_at?: Date | string | null;
      spread_close?: string | number | null;
      source: string;
    }>;
    if (!rows.length) return null;
    const sign = trade.direction === 'BUY' ? 1 : -1;
    const parsed = rows.flatMap((row) => {
      const open = finite(row.open);
      const high = finite(row.high);
      const low = finite(row.low);
      const close = finite(row.close);
      const samples = finite(row.sample_count);
      const bucketTime = new Date(row.bucket_time);
      const liveQuoteAt = row.last_quote_sample_at ? new Date(row.last_quote_sample_at) : null;
      const hasLiveQuote = Boolean(
        (finite(row.positive_quote_sample_count) ?? 0) > 0 &&
        liveQuoteAt &&
        Number.isFinite(liveQuoteAt.getTime()) &&
        liveQuoteAt.getTime() >= bucketTime.getTime() &&
        liveQuoteAt.getTime() < bucketTime.getTime() + 60_000 &&
        liveQuoteAt.getTime() <= observedAt.getTime(),
      );
      if (
        open === null ||
        high === null ||
        low === null ||
        close === null ||
        samples === null ||
        samples <= 0 ||
        row.source !== 'ctrader-broker-native' ||
        !Number.isFinite(bucketTime.getTime())
      ) {
        return [];
      }
      const range = Math.max(high - low, Number.EPSILON);
      return [
        {
          open,
          high,
          low,
          close,
          bucketTime,
          alignedBodyPressure: sign * ((close - open) / range),
          hasLiveQuote,
          spreadPrice: row.spread_close == null ? null : finite(row.spread_close),
          range,
        },
      ];
    });
    if (!parsed.length) return null;
    const latest = parsed[0]!;
    const oldest = parsed[parsed.length - 1]!;
    const totalRange = parsed.reduce((sum, row) => sum + row.range, 0);
    const alignedMomentum3 =
      totalRange > 0 ? sign * ((latest.close - oldest.open) / totalRange) : 0;
    const latestCloseAt = latest.bucketTime.getTime() + 60_000;
    let consecutiveLiveQuoteBars = 0;
    for (const row of parsed) {
      if (
        !row.hasLiveQuote ||
        row.bucketTime.getTime() !== latest.bucketTime.getTime() - consecutiveLiveQuoteBars * 60_000
      )
        break;
      consecutiveLiveQuoteBars++;
    }
    return {
      completedBars: parsed.length,
      adverseBars: parsed.filter((row) => row.alignedBodyPressure <= -0.15).length,
      liveQuoteBars: parsed.filter((row) => row.hasLiveQuote).length,
      consecutiveLiveQuoteBars,
      latestLiveSpreadPrice: latest.hasLiveQuote ? latest.spreadPrice : null,
      alignedLatestBodyPressure: latest.alignedBodyPressure,
      alignedMomentum3,
      latestAgeSeconds: (observedAt.getTime() - latestCloseAt) / 1000,
    };
  }

  private async persistTelemetry(input: {
    tradeId: string;
    maxFavorablePnl: number;
    maxAdversePnl: number;
    profitGiveback: number;
    observationCount: number;
    peakObservedAt: Date;
    observedAt: Date;
  }): Promise<void> {
    await this.dataSource.query(
      `
        UPDATE trading.trades
        SET max_favorable_pnl = $2,
            max_adverse_pnl = $3,
            profit_giveback = $4,
            path_observation_count = $5,
            path_peak_observed_at = $6,
            path_last_observed_at = $7,
            updated_at = now()
        WHERE id = $1
          AND status = 'OPEN'
      `,
      [
        input.tradeId,
        money(input.maxFavorablePnl),
        money(input.maxAdversePnl),
        money(input.profitGiveback),
        input.observationCount,
        input.peakObservedAt,
        input.observedAt,
      ],
    );
  }
}

              AND o.provider_position_id ~ '^[1-9][0-9]*
        AND t.signal_id IS NOT NULL
        AND (t.external_position_id IS NOT NULL OR t.external_order_id IS NOT NULL)
      ORDER BY t.opened_at ASC
    `)) as OpenAiTradeRow[];
  }

  private async loadLatestAiThesis(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoAuthoritativeThesis | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT
          direction,
          evaluated_at,
          execution_authority,
          blockers,
          governance,
          COALESCE(
            NULLIF(governance->'multimodelEnsemble'->>'strategyRoute', ''),
            CASE route
              WHEN 'M1_TREND_CONTINUATION' THEN 'TREND_CONTINUATION'
              WHEN 'M1_CONFIRMED_REVERSAL' THEN 'CONFIRMED_REVERSAL'
              WHEN 'M1_EARLY_TRANSITION' THEN 'EARLY_TRANSITION'
              ELSE NULL
            END
          ) AS plan_b_strategy_route,
          COALESCE(
            NULLIF(governance->'multimodelAuthority'->>'executable', '')::boolean,
            false
          ) AS authority_executable,
          NULLIF(governance->'multimodelTrainedExpert'->>'direction', '') AS expert_direction,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'allBrokerNative', '')::boolean,
            false
          ) AS expert_all_broker_native,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'longVotes', '')::int,
            0
          ) AS expert_long_votes,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'shortVotes', '')::int,
            0
          ) AS expert_short_votes,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'ensembleConfidence',
            ''
          )::numeric AS expert_ensemble_confidence,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'freshnessSeconds',
            ''
          )::numeric AS expert_freshness_seconds
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1
          AND broker_connection_id = $2
          AND instrument = $3
          AND evaluated_at <= $4::timestamptz
          AND evaluated_at >= $4::timestamptz - interval '150 seconds'
        ORDER BY
          evaluated_at DESC,
          CASE WHEN execution_authority = 'BROKER_NATIVE' THEN 0 ELSE 1 END,
          CASE WHEN COALESCE(governance->'routeDecision'->>'eligible', 'false') = 'true' THEN 0 ELSE 1 END,
          CASE WHEN route <> 'ABSTAIN' THEN 0 ELSE 1 END,
          created_at DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        observedAt.toISOString(),
      ],
    )) as Array<{
      direction: string;
      evaluated_at: Date | string;
      execution_authority: string;
      blockers: unknown;
      governance: unknown;
      plan_b_strategy_route: string | null;
      authority_executable: boolean | string | number | null;
      expert_direction: string | null;
      expert_all_broker_native: boolean | string | number | null;
      expert_long_votes: number | string | null;
      expert_short_votes: number | string | null;
      expert_ensemble_confidence: number | string | null;
      expert_freshness_seconds: number | string | null;
    }>;
    const row = rows[0];
    if (!row || (row.direction !== 'BUY' && row.direction !== 'SELL')) return null;
    const evaluatedAt = new Date(row.evaluated_at);
    if (!Number.isFinite(evaluatedAt.getTime())) return null;

    let blockers: string[] = [];
    if (Array.isArray(row.blockers)) {
      blockers = row.blockers.filter((value): value is string => typeof value === 'string');
    } else if (typeof row.blockers === 'string') {
      try {
        const parsed = JSON.parse(row.blockers) as unknown;
        if (Array.isArray(parsed)) {
          blockers = parsed.filter((value): value is string => typeof value === 'string');
        }
      } catch {
        blockers = [];
      }
    }

    let governance: Record<string, unknown> = {};
    if (row.governance && typeof row.governance === 'object' && !Array.isArray(row.governance)) {
      governance = row.governance as Record<string, unknown>;
    } else if (typeof row.governance === 'string') {
      try {
        const parsed = JSON.parse(row.governance) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          governance = parsed as Record<string, unknown>;
        }
      } catch {
        governance = {};
      }
    }
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const ensemble = record(governance.multimodelEnsemble);
    const authority = record(governance.multimodelAuthority);
    const expertJson = record(governance.multimodelTrainedExpert);
    const routeValue = row.plan_b_strategy_route ?? ensemble.strategyRoute;
    const route =
      routeValue === 'TREND_CONTINUATION' ||
      routeValue === 'CONFIRMED_REVERSAL' ||
      routeValue === 'EARLY_TRANSITION'
        ? routeValue
        : null;
    const expertDirectionValue = row.expert_direction ?? expertJson.direction;
    const expertDirection =
      expertDirectionValue === 'BUY' || expertDirectionValue === 'SELL'
        ? expertDirectionValue
        : null;
    const expertConfidence = finite(
      row.expert_ensemble_confidence ?? expertJson.ensembleConfidence,
    );
    const expertFreshness = finite(row.expert_freshness_seconds ?? expertJson.freshnessSeconds);
    const longVotes = finite(row.expert_long_votes ?? expertJson.longVotes) ?? 0;
    const shortVotes = finite(row.expert_short_votes ?? expertJson.shortVotes) ?? 0;
    const bool = (value: unknown): boolean =>
      value === true || value === 'true' || value === 1 || value === '1';

    return {
      direction: row.direction,
      evaluatedAt,
      executionAuthority: String(row.execution_authority ?? ''),
      blockers,
      planBStrategyRoute: route,
      authorityExecutable: bool(row.authority_executable ?? authority.executable),
      trainedExpert: expertDirection
        ? {
            direction: expertDirection,
            allBrokerNative: bool(row.expert_all_broker_native ?? expertJson.allBrokerNative),
            longVotes,
            shortVotes,
            ensembleConfidence: expertConfidence,
            freshnessSeconds: expertFreshness,
          }
        : null,
    };
  }

  private async loadPositionSideAlignmentWithinDeadline(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // A broken/slow diagnostic query must never postpone the original
    // protective broker close for an indefinite period.
    let deadline: NodeJS.Timeout | null = null;
    try {
      const timeout = new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), 500);
      });
      return await Promise.race([this.loadRecentPositionSideAlignment(trade, observedAt), timeout]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private async loadRecentPositionSideAlignment(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // Same-side existing-trade trend context is NOT a new entry authority.
    // Use only decisions actually persisted before this close checkpoint.
    const rows = (await this.dataSource.query(
      `
        SELECT created_at, candidate->>'alignedM5' AS aligned_m5,
          candidate->>'alignedM15' AS aligned_m15
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1 AND broker_connection_id = $2
          AND instrument = $3 AND direction = $4
          AND created_at <= $5::timestamptz
          AND created_at >= $5::timestamptz - interval '150 seconds'
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        trade.direction,
        observedAt.toISOString(),
      ],
    )) as Array<{
      created_at: Date | string;
      aligned_m5: string | number | null;
      aligned_m15: string | number | null;
    }>;
    const row = rows[0];
    if (!row) return null;
    const timestamp = new Date(row.created_at);
    if (!Number.isFinite(timestamp.getTime())) return null;
    return {
      m5Aligned: row.aligned_m5 === null ? null : finite(row.aligned_m5),
      m15Aligned: row.aligned_m15 === null ? null : finite(row.aligned_m15),
      observedAt: timestamp,
    };
  }

  private async loadCausalM1Evidence(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoM1AdverseEvidence | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT bucket_time, open, high, low, close, spread_close, sample_count, positive_quote_sample_count, last_quote_sample_at, source
        FROM market_data.provider_quote_candles
        WHERE connection_id = $1
          AND instrument = $2
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time + interval '1 minute' <= $3::timestamptz
        ORDER BY bucket_time DESC
        LIMIT 3
      `,
      [trade.broker_connection_id, trade.instrument.toUpperCase(), observedAt.toISOString()],
    )) as Array<{
      bucket_time: Date | string;
      open: string | number;
      high: string | number;
      low: string | number;
      close: string | number;
      sample_count: string | number;
      positive_quote_sample_count?: string | number;
      last_quote_sample_at?: Date | string | null;
      spread_close?: string | number | null;
      source: string;
    }>;
    if (!rows.length) return null;
    const sign = trade.direction === 'BUY' ? 1 : -1;
    const parsed = rows.flatMap((row) => {
      const open = finite(row.open);
      const high = finite(row.high);
      const low = finite(row.low);
      const close = finite(row.close);
      const samples = finite(row.sample_count);
      const bucketTime = new Date(row.bucket_time);
      const liveQuoteAt = row.last_quote_sample_at ? new Date(row.last_quote_sample_at) : null;
      const hasLiveQuote = Boolean(
        (finite(row.positive_quote_sample_count) ?? 0) > 0 &&
        liveQuoteAt &&
        Number.isFinite(liveQuoteAt.getTime()) &&
        liveQuoteAt.getTime() >= bucketTime.getTime() &&
        liveQuoteAt.getTime() < bucketTime.getTime() + 60_000 &&
        liveQuoteAt.getTime() <= observedAt.getTime(),
      );
      if (
        open === null ||
        high === null ||
        low === null ||
        close === null ||
        samples === null ||
        samples <= 0 ||
        row.source !== 'ctrader-broker-native' ||
        !Number.isFinite(bucketTime.getTime())
      ) {
        return [];
      }
      const range = Math.max(high - low, Number.EPSILON);
      return [
        {
          open,
          high,
          low,
          close,
          bucketTime,
          alignedBodyPressure: sign * ((close - open) / range),
          hasLiveQuote,
          spreadPrice: row.spread_close == null ? null : finite(row.spread_close),
          range,
        },
      ];
    });
    if (!parsed.length) return null;
    const latest = parsed[0]!;
    const oldest = parsed[parsed.length - 1]!;
    const totalRange = parsed.reduce((sum, row) => sum + row.range, 0);
    const alignedMomentum3 =
      totalRange > 0 ? sign * ((latest.close - oldest.open) / totalRange) : 0;
    const latestCloseAt = latest.bucketTime.getTime() + 60_000;
    let consecutiveLiveQuoteBars = 0;
    for (const row of parsed) {
      if (
        !row.hasLiveQuote ||
        row.bucketTime.getTime() !== latest.bucketTime.getTime() - consecutiveLiveQuoteBars * 60_000
      )
        break;
      consecutiveLiveQuoteBars++;
    }
    return {
      completedBars: parsed.length,
      adverseBars: parsed.filter((row) => row.alignedBodyPressure <= -0.15).length,
      liveQuoteBars: parsed.filter((row) => row.hasLiveQuote).length,
      consecutiveLiveQuoteBars,
      latestLiveSpreadPrice: latest.hasLiveQuote ? latest.spreadPrice : null,
      alignedLatestBodyPressure: latest.alignedBodyPressure,
      alignedMomentum3,
      latestAgeSeconds: (observedAt.getTime() - latestCloseAt) / 1000,
    };
  }

  private async persistTelemetry(input: {
    tradeId: string;
    maxFavorablePnl: number;
    maxAdversePnl: number;
    profitGiveback: number;
    observationCount: number;
    peakObservedAt: Date;
    observedAt: Date;
  }): Promise<void> {
    await this.dataSource.query(
      `
        UPDATE trading.trades
        SET max_favorable_pnl = $2,
            max_adverse_pnl = $3,
            profit_giveback = $4,
            path_observation_count = $5,
            path_peak_observed_at = $6,
            path_last_observed_at = $7,
            updated_at = now()
        WHERE id = $1
          AND status = 'OPEN'
      `,
      [
        input.tradeId,
        money(input.maxFavorablePnl),
        money(input.maxAdversePnl),
        money(input.profitGiveback),
        input.observationCount,
        input.peakObservedAt,
        input.observedAt,
      ],
    );
  }
}

              AND o.instrument = t.instrument
              AND o.direction = t.direction
              AND o.filled_quantity IS NOT NULL
              AND o.avg_fill_price IS NOT NULL
              AND t.lot_size IS NOT NULL
              AND t.fill_price IS NOT NULL
              AND o.filled_quantity > 0
              AND o.avg_fill_price > 0
              AND t.lot_size > 0
              AND t.fill_price > 0
              AND o.filled_quantity = t.lot_size
              AND o.avg_fill_price = t.fill_price
            ) AS valid_proof
          FROM trading.orders o
          WHERE o.trade_id = t.id
            AND o.user_id = t.user_id
            AND o.broker_connection_id = t.broker_connection_id
            AND o.order_kind = 'MARKET'
            AND o.status = 'FILLED'
            AND o.provider_order_id = t.external_order_id
        ) proof
      ) verified_order_position ON true
      LEFT JOIN LATERAL (
        SELECT sizing_inputs
        FROM trading.capital_allocations ca0
        WHERE ca0.trade_intent_id = t.trade_intent_id
          AND ca0.user_id = t.user_id AND ca0.broker_connection_id = t.broker_connection_id
          AND ca0.created_at <= t.opened_at
        ORDER BY ca0.created_at DESC
        LIMIT 1
      ) ca ON true
      WHERE t.status = 'OPEN'
        AND t.signal_id IS NOT NULL
        AND (t.external_position_id IS NOT NULL OR t.external_order_id IS NOT NULL)
      ORDER BY t.opened_at ASC
    `)) as OpenAiTradeRow[];
  }

  private async loadLatestAiThesis(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoAuthoritativeThesis | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT
          direction,
          evaluated_at,
          execution_authority,
          blockers,
          governance,
          COALESCE(
            NULLIF(governance->'multimodelEnsemble'->>'strategyRoute', ''),
            CASE route
              WHEN 'M1_TREND_CONTINUATION' THEN 'TREND_CONTINUATION'
              WHEN 'M1_CONFIRMED_REVERSAL' THEN 'CONFIRMED_REVERSAL'
              WHEN 'M1_EARLY_TRANSITION' THEN 'EARLY_TRANSITION'
              ELSE NULL
            END
          ) AS plan_b_strategy_route,
          COALESCE(
            NULLIF(governance->'multimodelAuthority'->>'executable', '')::boolean,
            false
          ) AS authority_executable,
          NULLIF(governance->'multimodelTrainedExpert'->>'direction', '') AS expert_direction,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'allBrokerNative', '')::boolean,
            false
          ) AS expert_all_broker_native,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'longVotes', '')::int,
            0
          ) AS expert_long_votes,
          COALESCE(
            NULLIF(governance->'multimodelTrainedExpert'->>'shortVotes', '')::int,
            0
          ) AS expert_short_votes,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'ensembleConfidence',
            ''
          )::numeric AS expert_ensemble_confidence,
          NULLIF(
            governance->'multimodelTrainedExpert'->>'freshnessSeconds',
            ''
          )::numeric AS expert_freshness_seconds
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1
          AND broker_connection_id = $2
          AND instrument = $3
          AND evaluated_at <= $4::timestamptz
          AND evaluated_at >= $4::timestamptz - interval '150 seconds'
        ORDER BY
          evaluated_at DESC,
          CASE WHEN execution_authority = 'BROKER_NATIVE' THEN 0 ELSE 1 END,
          CASE WHEN COALESCE(governance->'routeDecision'->>'eligible', 'false') = 'true' THEN 0 ELSE 1 END,
          CASE WHEN route <> 'ABSTAIN' THEN 0 ELSE 1 END,
          created_at DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        observedAt.toISOString(),
      ],
    )) as Array<{
      direction: string;
      evaluated_at: Date | string;
      execution_authority: string;
      blockers: unknown;
      governance: unknown;
      plan_b_strategy_route: string | null;
      authority_executable: boolean | string | number | null;
      expert_direction: string | null;
      expert_all_broker_native: boolean | string | number | null;
      expert_long_votes: number | string | null;
      expert_short_votes: number | string | null;
      expert_ensemble_confidence: number | string | null;
      expert_freshness_seconds: number | string | null;
    }>;
    const row = rows[0];
    if (!row || (row.direction !== 'BUY' && row.direction !== 'SELL')) return null;
    const evaluatedAt = new Date(row.evaluated_at);
    if (!Number.isFinite(evaluatedAt.getTime())) return null;

    let blockers: string[] = [];
    if (Array.isArray(row.blockers)) {
      blockers = row.blockers.filter((value): value is string => typeof value === 'string');
    } else if (typeof row.blockers === 'string') {
      try {
        const parsed = JSON.parse(row.blockers) as unknown;
        if (Array.isArray(parsed)) {
          blockers = parsed.filter((value): value is string => typeof value === 'string');
        }
      } catch {
        blockers = [];
      }
    }

    let governance: Record<string, unknown> = {};
    if (row.governance && typeof row.governance === 'object' && !Array.isArray(row.governance)) {
      governance = row.governance as Record<string, unknown>;
    } else if (typeof row.governance === 'string') {
      try {
        const parsed = JSON.parse(row.governance) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          governance = parsed as Record<string, unknown>;
        }
      } catch {
        governance = {};
      }
    }
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const ensemble = record(governance.multimodelEnsemble);
    const authority = record(governance.multimodelAuthority);
    const expertJson = record(governance.multimodelTrainedExpert);
    const routeValue = row.plan_b_strategy_route ?? ensemble.strategyRoute;
    const route =
      routeValue === 'TREND_CONTINUATION' ||
      routeValue === 'CONFIRMED_REVERSAL' ||
      routeValue === 'EARLY_TRANSITION'
        ? routeValue
        : null;
    const expertDirectionValue = row.expert_direction ?? expertJson.direction;
    const expertDirection =
      expertDirectionValue === 'BUY' || expertDirectionValue === 'SELL'
        ? expertDirectionValue
        : null;
    const expertConfidence = finite(
      row.expert_ensemble_confidence ?? expertJson.ensembleConfidence,
    );
    const expertFreshness = finite(row.expert_freshness_seconds ?? expertJson.freshnessSeconds);
    const longVotes = finite(row.expert_long_votes ?? expertJson.longVotes) ?? 0;
    const shortVotes = finite(row.expert_short_votes ?? expertJson.shortVotes) ?? 0;
    const bool = (value: unknown): boolean =>
      value === true || value === 'true' || value === 1 || value === '1';

    return {
      direction: row.direction,
      evaluatedAt,
      executionAuthority: String(row.execution_authority ?? ''),
      blockers,
      planBStrategyRoute: route,
      authorityExecutable: bool(row.authority_executable ?? authority.executable),
      trainedExpert: expertDirection
        ? {
            direction: expertDirection,
            allBrokerNative: bool(row.expert_all_broker_native ?? expertJson.allBrokerNative),
            longVotes,
            shortVotes,
            ensembleConfidence: expertConfidence,
            freshnessSeconds: expertFreshness,
          }
        : null,
    };
  }

  private async loadPositionSideAlignmentWithinDeadline(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // A broken/slow diagnostic query must never postpone the original
    // protective broker close for an indefinite period.
    let deadline: NodeJS.Timeout | null = null;
    try {
      const timeout = new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), 500);
      });
      return await Promise.race([this.loadRecentPositionSideAlignment(trade, observedAt), timeout]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private async loadRecentPositionSideAlignment(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<{ m5Aligned: number | null; m15Aligned: number | null; observedAt: Date } | null> {
    // Same-side existing-trade trend context is NOT a new entry authority.
    // Use only decisions actually persisted before this close checkpoint.
    const rows = (await this.dataSource.query(
      `
        SELECT created_at, candidate->>'alignedM5' AS aligned_m5,
          candidate->>'alignedM15' AS aligned_m15
        FROM trading.m1_tactical_decisions
        WHERE user_id = $1 AND broker_connection_id = $2
          AND instrument = $3 AND direction = $4
          AND created_at <= $5::timestamptz
          AND created_at >= $5::timestamptz - interval '150 seconds'
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `,
      [
        trade.user_id,
        trade.broker_connection_id,
        trade.instrument.toUpperCase(),
        trade.direction,
        observedAt.toISOString(),
      ],
    )) as Array<{
      created_at: Date | string;
      aligned_m5: string | number | null;
      aligned_m15: string | number | null;
    }>;
    const row = rows[0];
    if (!row) return null;
    const timestamp = new Date(row.created_at);
    if (!Number.isFinite(timestamp.getTime())) return null;
    return {
      m5Aligned: row.aligned_m5 === null ? null : finite(row.aligned_m5),
      m15Aligned: row.aligned_m15 === null ? null : finite(row.aligned_m15),
      observedAt: timestamp,
    };
  }

  private async loadCausalM1Evidence(
    trade: OpenAiTradeRow,
    observedAt: Date,
  ): Promise<LiveDemoM1AdverseEvidence | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT bucket_time, open, high, low, close, spread_close, sample_count, positive_quote_sample_count, last_quote_sample_at, source
        FROM market_data.provider_quote_candles
        WHERE connection_id = $1
          AND instrument = $2
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time + interval '1 minute' <= $3::timestamptz
        ORDER BY bucket_time DESC
        LIMIT 3
      `,
      [trade.broker_connection_id, trade.instrument.toUpperCase(), observedAt.toISOString()],
    )) as Array<{
      bucket_time: Date | string;
      open: string | number;
      high: string | number;
      low: string | number;
      close: string | number;
      sample_count: string | number;
      positive_quote_sample_count?: string | number;
      last_quote_sample_at?: Date | string | null;
      spread_close?: string | number | null;
      source: string;
    }>;
    if (!rows.length) return null;
    const sign = trade.direction === 'BUY' ? 1 : -1;
    const parsed = rows.flatMap((row) => {
      const open = finite(row.open);
      const high = finite(row.high);
      const low = finite(row.low);
      const close = finite(row.close);
      const samples = finite(row.sample_count);
      const bucketTime = new Date(row.bucket_time);
      const liveQuoteAt = row.last_quote_sample_at ? new Date(row.last_quote_sample_at) : null;
      const hasLiveQuote = Boolean(
        (finite(row.positive_quote_sample_count) ?? 0) > 0 &&
        liveQuoteAt &&
        Number.isFinite(liveQuoteAt.getTime()) &&
        liveQuoteAt.getTime() >= bucketTime.getTime() &&
        liveQuoteAt.getTime() < bucketTime.getTime() + 60_000 &&
        liveQuoteAt.getTime() <= observedAt.getTime(),
      );
      if (
        open === null ||
        high === null ||
        low === null ||
        close === null ||
        samples === null ||
        samples <= 0 ||
        row.source !== 'ctrader-broker-native' ||
        !Number.isFinite(bucketTime.getTime())
      ) {
        return [];
      }
      const range = Math.max(high - low, Number.EPSILON);
      return [
        {
          open,
          high,
          low,
          close,
          bucketTime,
          alignedBodyPressure: sign * ((close - open) / range),
          hasLiveQuote,
          spreadPrice: row.spread_close == null ? null : finite(row.spread_close),
          range,
        },
      ];
    });
    if (!parsed.length) return null;
    const latest = parsed[0]!;
    const oldest = parsed[parsed.length - 1]!;
    const totalRange = parsed.reduce((sum, row) => sum + row.range, 0);
    const alignedMomentum3 =
      totalRange > 0 ? sign * ((latest.close - oldest.open) / totalRange) : 0;
    const latestCloseAt = latest.bucketTime.getTime() + 60_000;
    let consecutiveLiveQuoteBars = 0;
    for (const row of parsed) {
      if (
        !row.hasLiveQuote ||
        row.bucketTime.getTime() !== latest.bucketTime.getTime() - consecutiveLiveQuoteBars * 60_000
      )
        break;
      consecutiveLiveQuoteBars++;
    }
    return {
      completedBars: parsed.length,
      adverseBars: parsed.filter((row) => row.alignedBodyPressure <= -0.15).length,
      liveQuoteBars: parsed.filter((row) => row.hasLiveQuote).length,
      consecutiveLiveQuoteBars,
      latestLiveSpreadPrice: latest.hasLiveQuote ? latest.spreadPrice : null,
      alignedLatestBodyPressure: latest.alignedBodyPressure,
      alignedMomentum3,
      latestAgeSeconds: (observedAt.getTime() - latestCloseAt) / 1000,
    };
  }

  private async persistTelemetry(input: {
    tradeId: string;
    maxFavorablePnl: number;
    maxAdversePnl: number;
    profitGiveback: number;
    observationCount: number;
    peakObservedAt: Date;
    observedAt: Date;
  }): Promise<void> {
    await this.dataSource.query(
      `
        UPDATE trading.trades
        SET max_favorable_pnl = $2,
            max_adverse_pnl = $3,
            profit_giveback = $4,
            path_observation_count = $5,
            path_peak_observed_at = $6,
            path_last_observed_at = $7,
            updated_at = now()
        WHERE id = $1
          AND status = 'OPEN'
      `,
      [
        input.tradeId,
        money(input.maxFavorablePnl),
        money(input.maxAdversePnl),
        money(input.profitGiveback),
        input.observationCount,
        input.peakObservedAt,
        input.observedAt,
      ],
    );
  }
}
