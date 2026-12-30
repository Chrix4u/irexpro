import {
  accountDailyLossCap,
  readAccountDailyLossPolicy,
  readScopedLossAfterReset,
  readLiveDailyLossEquity,
} from './account-daily-loss-policy';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ExactDecimal } from '../../common/utils/exact-decimal';
import { TradeCloseReason } from '../execution/entities/trade.entity';
import {
  MANAGED_EMERGENCY_TARGETS,
  ManagedEmergencyTargetService,
} from '../execution/runtime-handover/managed-emergency-target.service';
import { RiskProfile } from './entities/risk-profile.entity';
import {
  PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
  resolveApprovedLiveExecutionPolicy,
  readReviewableLiveRiskProposal,
  liveRiskProposalFingerprint,
  currentLiveRiskPolicy,
  normalizeLiveRiskProposal,
  type ReviewableLiveRiskProposal,
} from './account-live-risk-policy';
import type {
  ApproveAccountLiveRiskPolicyDto,
  AuthorizeAccountLiveRiskPolicyDto,
  RevokeAccountLiveRiskPolicyDto,
} from './dto/account-live-risk-policy.dto';
import {
  M1_ALIGNED_CURRENCY_REDUCE_PERCENT,
  M1_ALIGNED_CURRENCY_BLOCK_PERCENT,
} from '../ai/m1-tactical-currency-exposure';
import { CapitalBudget } from '../execution/entities/capital-budget.entity';
import {
  evaluatePepperstoneLiveMicroRisk,
  LIVE_CONCURRENT_POSITIONS_CEILING,
} from '../execution/services/pepperstone-live-micro-risk';
import { RiskViolation } from './entities/risk-violation.entity';
import { TradingSession, TradingSessionStatus } from '../execution/entities/trading-session.entity';
// Round 6 live-execution completion (§16): the autonomous session lifecycle.
import { TradingSessionStateMachine } from '../execution/entities/trading-session-state-machine';
import { TradingAuthorityGeneration } from '../users/entities/trading-authority-generation.entity';
import {
  ProposedTrade,
  RiskApprovalResult,
  RiskContextSnapshot,
  RiskDecision,
  RiskRejectionCode,
  RiskRejectionResult,
  ValidatedOrder,
} from './interfaces/risk.interface';
import { BrokerService } from '../broker/broker.service';
import { BrokerFxConversionService } from '../market-data/services/broker-fx-conversion.service';
import { BrokerConnection } from '../broker/entities/broker-connection.entity';
import { BrokerConnectionStatus, BrokerMode } from '../broker/interfaces/broker-adapter.interface';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../../common/enums/audit-action.enum';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import { UpdateRiskProfileDto } from './dto/update-risk-profile.dto';
import { ExecutionService } from '../execution/execution.service';
import { ExecutionControlService } from '../execution-control/execution-control.service';
import {
  ActiveSessionAuthority,
  ExecutionSessionResolutionService,
  SessionAuthorityNotActiveException,
} from '../execution/execution-session.resolution';
import {
  AuthoritativeOrderPayload,
  ExecutionMode,
  digestCanonicalPayload,
  normalizeDecimalStringForDigest,
} from '../execution/interfaces/execution-authority';
import { RiskGrantService } from './risk-grant.service';
import { RiskOrderGeometryService } from './risk-order-geometry.service';
import { normalizeCtraderLiveProtectionGrid } from './ctrader-live-protection-grid';
import { DomainEventBus } from '../events/event-bus.service';
import { DomainEventType } from '../events/enums/domain-event-type.enum';
import { ModuleRef } from '@nestjs/core';
import { TradingAuthorityService } from '../execution-authority/trading-authority.service';
import type { AuthorityBumpReason } from '../execution-authority/trading-authority.service';
import { SharedControlRevisionService } from '../execution-authority/shared-control-revision.service';
import { GrantInvalidationService } from '../execution-authority/grant-invalidation.service';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';
import { BrokerAccountSnapshotService } from '../broker/services/broker-account-snapshot.service';
import { SnapshotNotFreshError } from '../broker/services/broker-account-snapshot.service';
// Round 7 (P1 metrics — audit R7-audit-C A6): dependency-free in-process
// counters (lazy ModuleRef seam — see the metrics getter below).
import { MetricsService } from '../metrics/metrics.service';
import { METRIC_NAMES } from '../metrics/metric-names';

/** Default pip size for standard 5-digit pairs (EURUSD, GBPUSD, etc.) */
const DEFAULT_PIP_SIZE = '0.0001';
/** Default pip size for JPY pairs (USDJPY, GBPJPY, etc.) */
const JPY_PIP_SIZE = '0.01';

/** Exact-decimal division scale for PERCENT risk ratios (conservative divUp). */
const RISK_PERCENT_SCALE = 8;
/** Exact-decimal division scale for drawdown ratios (conservative divUp). */
const DRAWDOWN_SCALE = 8;
/** Exact-decimal division scale for effective-leverage ratios (divUp). */
const LEVERAGE_SCALE = 8;

/**
 * RiskService — The mandatory, non-bypassable pre-trade validation gateway.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * CORE INVARIANT — NEVER VIOLATE:
 *   1. validateProposedTrade() MUST be called before ANY broker order
 *   2. Only APPROVED decisions allow execution to proceed
 *   3. The pipeline is FAIL CLOSED — any internal error = REJECTED
 *   4. APPROVED decisions cannot be fabricated — they must come from this service
 *   5. Round 5 (#296): NO rule is ever SKIPPED on a failed state query —
 *      safety queries that cannot be answered REJECT (sanitized
 *      RISK_ENGINE_QUERY_FAILED), never substitute zero/empty/default
 *   6. Round 5 (#313): ALL safety-critical arithmetic uses ExactDecimal —
 *      no parseFloat, no Number(), no epsilon comparisons. Boundary
 *      semantics are EXACT: loss >= limit rejects at equality;
 *      requiredMargin > freeMargin rejects only when strictly greater
 *      (equality passes); drawdown/risk percent use conservative divUp.
 *   7. Round 5 (#295/#298): the authority target is the EXACT ACTIVE
 *      TradingSession (resolved through the execution-module seam) — this
 *      service never rediscovers "the latest active BrokerConnection".
 *   8. Round 5 (#301): every APPROVED decision carries a durable RiskGrant
 *      issued by RiskGrantService — approval without a persisted grant is
 *      impossible (issuance failure fails closed).
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Validation pipeline:
 *   Step 0: Authority binding (ProposedTrade session fields — REQUIRED)
 *   Step 1: Pre-conditions (control plane, kill switch, session + exact
 *           connection, LIVE authorization)
 *   Step 2: Load broker account state (fail-closed, typed)
 *   Step 3: Account-level checks (daily loss vs session opening balance,
 *           drawdown vs monotonic session peak, margin)
 *   Step 4: Position-level checks (concurrent trades, daily trades,
 *           position size, instrument)
 *   Step 5: Order integrity (mandatory SL/TP, SL distance, TP direction)
 *   Step 6: Volatility, market regime, per-trade risk % and effective leverage
 *   Step 7: Duplicate prevention (idempotency)
 *   Step 8: APPROVED — durable RiskGrant issuance (+ SEMI_AUTO confirmation)
 *
 * See: docs/architecture/11-risk-engine-architecture.md
 */
@Injectable()
export class RiskService {
  private readonly logger = new Logger(RiskService.name);

  constructor(
    @InjectRepository(RiskProfile)
    private profileRepo: Repository<RiskProfile>,
    @InjectRepository(RiskViolation)
    private violationRepo: Repository<RiskViolation>,
    @InjectRepository(TradingSession)
    private readonly sessionRepo: Repository<TradingSession>,
    @InjectRepository(TradingAuthorityGeneration)
    private readonly authorityGenerationRepo: Repository<TradingAuthorityGeneration>,
    private brokerService: BrokerService,
    private auditService: AuditService,
    @Inject(forwardRef(() => ExecutionService))
    private executionService: ExecutionService,
    private readonly executionControlService: ExecutionControlService,
    private readonly eventBus: DomainEventBus,
    @Inject(forwardRef(() => ExecutionSessionResolutionService))
    private readonly sessionResolution: ExecutionSessionResolutionService,
    private readonly riskGrantService: RiskGrantService,
    private readonly orderGeometry: RiskOrderGeometryService,
    // ── Round 6: unified execution-authority seams ──────────────────────────
    // All PLAIN (leaf) dependencies — ExecutionAuthorityModule and
    // DailyRiskPeriodModule are acyclic, so NO provider-level forwardRef is
    // added here (the Round-5 RiskModule↔ExecutionModule forwardRef cycle
    // stays exactly as committed; stacking provider-level forwardRef onto it
    // is what crashed full-graph DI compilation in the lost tree).
    private readonly tradingAuthorityService: TradingAuthorityService,
    private readonly sharedControlRevisionService: SharedControlRevisionService,
    private readonly dailyRiskPeriod: DailyRiskPeriodService,
    private readonly grantInvalidation: GrantInvalidationService,
    private readonly brokerAccountSnapshotService: BrokerAccountSnapshotService,
    /** Reserved lazy-resolution seam for cycle-prone execution-side
     * collaborators (resolved at CALL time, never in the constructor). */
    private readonly moduleRef: ModuleRef,
    @Optional()
    @Inject(MANAGED_EMERGENCY_TARGETS)
    private readonly managedEmergencyTargets?: ManagedEmergencyTargetService,
  ) {}

  /**
   * Round 7 (P1 metrics — audit R7-audit-C A6): lazy metrics seam. Resolved
   * at CALL time via ModuleRef.get(..., { strict: false }) — the app-wide
   * lookup finds the MetricsModule singleton (registered once in AppModule).
   * Direct constructor injection was rejected: it would demand a
   * MetricsService provider in EVERY spec constructing this service (incl.
   * out-of-scope suites) plus module-file imports outside the approved file
   * scope. In isolated test contexts the lookup fails → null → the
   * `this.metrics?.increment(...)` call sites no-op. Never affects control
   * flow (MetricsService methods never throw).
   */
  private get metrics(): MetricsService | null {
    try {
      return this.moduleRef.get(MetricsService, { strict: false });
    } catch {
      return null;
    }
  }

  private get brokerFxConversion(): BrokerFxConversionService | null {
    try {
      return this.moduleRef.get(BrokerFxConversionService, { strict: false });
    } catch {
      return null;
    }
  }

  // ─── Main validation entry point ──────────────────────────────────────────

  /**
   * Validate a proposed trade signal through the complete risk pipeline.
   *
   * This is the ONLY entry point for trade validation. It must be called
   * before every order, without exception.
   *
   * Returns:
   *   APPROVED   — trade may proceed to ExecutionService (carries a durable
   *                RiskGrant handle the execution side MUST verify + consume)
   *   REJECTED   — trade is blocked; reason logged in RiskViolation
   *   SUSPENDED  — trading session suspended; requires manual review
   */
  async validateProposedTrade(
    userId: string,
    trade: ProposedTrade,
    options?: {
      /**
       * Round 7 (SEMI_AUTO confirm-path P0 fix): the id of the PENDING
       * ExecutionConfirmation this evaluation is RE-AUTHORIZING. Passed
       * through to RiskGrantService.issueGrant so the user's existing
       * one-time confirmation is RE-BOUND to the fresh grant (instead of
       * being revoked by the supersession) — the commitment CAS then binds
       * confirmation + fresh grant correctly. Only the SEMI_AUTO confirm()
       * path sets this.
       */
      rebindConfirmationId?: string;
    },
  ): Promise<RiskDecision> {
    const evaluatedAt = new Date();

    // FAIL CLOSED wrapper — any uncaught error = REJECTED
    try {
      return await this.runValidationPipeline(userId, trade, evaluatedAt, options);
    } catch (err) {
      this.logger.error(
        `Risk Engine error for user ${userId}, signal ${trade.signalId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      // Never approve on system error — always reject
      return this.buildRejection(
        trade.signalId,
        RiskRejectionCode.RISK_ENGINE_ERROR,
        `Risk Engine internal error: ${(err as Error).message}`,
        evaluatedAt,
      );
    }
  }

  // ─── Pipeline ──────────────────────────────────────────────────────────────

  private async runValidationPipeline(
    userId: string,
    trade: ProposedTrade,
    evaluatedAt: Date,
    options?: { rebindConfirmationId?: string },
  ): Promise<RiskDecision> {
    const appliedRules: string[] = [];
    const contextSnapshot: Partial<RiskContextSnapshot> = {
      userId,
      signalId: trade.signalId,
      proposedLotSize: trade.requestedLotSize,
      proposedInstrument: trade.instrument,
      checkedAt: evaluatedAt,
      // Round 5 (#295/#298): record the authority binding the evaluation saw.
      sessionId: trade.sessionId,
      sessionGeneration: trade.sessionGeneration,
      executionMode: trade.executionMode,
      brokerConnectionId: trade.brokerConnectionId,
    };

    // ── Step 0: Authority binding (REQUIRED before ANY other check) ────────
    // Round 5 (#295/#298/#301): NEW-exposure validation is bound to the EXACT
    // session authority. A ProposedTrade without the binding is unroutable —
    // there is no honest default, so it fails closed BEFORE any other rule
    // (kill switch, controls, broker checks — none may run first).
    const bindingError = this.requireAuthorityBinding(trade);
    if (bindingError) {
      appliedRules.push('AUTHORITY_BINDING:MISSING');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.AUTHORITY_BINDING_REQUIRED,
        bindingError,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('AUTHORITY_BINDING:OK');

    // ── Step 1: Pre-condition checks (fail fast) ────────────────────────────

    // 1a-pre. Emergency control plane (Sprint 50, Directive §28) — checked
    // FIRST so GLOBAL/USER-level disable affects newly submitted work
    // immediately, before any broker/connection discovery. Fail-closed: an
    // unreadable control store blocks execution.
    //
    // Architect correction A1: this EARLY check covers the GLOBAL and USER
    // scopes only (no connection context is known yet). After the
    // authoritative session-bound connection is loaded (1c), the pipeline
    // re-evaluates the control plane with the COMPLETE context — user +
    // provider + broker connection — so all four scopes are genuinely
    // enforced at the risk boundary.
    const earlyControlRejection = await this.evaluateControlGate(
      { userId },
      userId,
      trade,
      contextSnapshot,
      evaluatedAt,
    );
    if (earlyControlRejection) return earlyControlRejection;
    appliedRules.push('EXECUTION_CONTROL:OK');

    // 1a. Kill switch (checked before session resolution — fastest rejection)
    let profile = await this.getOrCreateProfile(userId);
    contextSnapshot.killSwitchActive = profile.killSwitchActive;

    if (profile.killSwitchActive) {
      appliedRules.push('KILL_SWITCH');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.KILL_SWITCH_ACTIVE,
        'Kill switch is active — all trading suspended',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('KILL_SWITCH:OK');

    // 1b. Resolve the ACTIVE TradingSession authority (issue #295) — the
    // session is THE authoritative execution target; this pipeline NEVER
    // calls findActiveConnectionForUser() to rediscover a connection.
    let authority: ActiveSessionAuthority;
    try {
      authority = await this.sessionResolution.resolveActiveSessionAuthority(userId, {
        sessionId: trade.sessionId!,
        brokerConnectionId: trade.brokerConnectionId!,
      });
    } catch (err) {
      if (err instanceof SessionAuthorityNotActiveException) {
        appliedRules.push('SESSION_AUTHORITY');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.SESSION_NOT_ACTIVE,
          'No ACTIVE trading session — start an explicit session before requesting new exposure',
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      throw err; // unexpected resolution failure → wrapper fail-closed
    }

    const session = await this.sessionRepo.findOne({
      where: { id: authority.sessionId, userId },
    });
    if (!session) {
      appliedRules.push('SESSION_AUTHORITY:VANISHED');
      return this.buildRejection(
        trade.signalId,
        RiskRejectionCode.RISK_ENGINE_ERROR,
        'Resolved trading session could not be loaded — authority state is inconsistent',
        evaluatedAt,
      );
    }
    contextSnapshot.sessionId = session.id;
    contextSnapshot.sessionGeneration = session.authorityGeneration;
    contextSnapshot.executionMode = session.executionMode;
    contextSnapshot.brokerConnectionId = session.brokerConnectionId;

    // 1b-continued. The signal's binding must match the CURRENT authority —
    // a stale generation/connection/mode binding means the signal was built
    // against a superseded authority state; it is rejected (never silently
    // rebound) and the producer must re-build it from the fresh session.
    const authorityMismatch = this.describeAuthorityMismatch(trade, session, authority);
    if (authorityMismatch) {
      appliedRules.push('SESSION_AUTHORITY:MISMATCH');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.SESSION_AUTHORITY_MISMATCH,
        authorityMismatch,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('SESSION_AUTHORITY:OK');

    // 1c. Load the EXACT session-bound broker connection (ownership enforced
    // by findConnectionById; no discovery fallback).
    let connection: BrokerConnection;
    try {
      connection = await this.brokerService.findConnectionById(session.brokerConnectionId, userId);
    } catch {
      appliedRules.push('BROKER_CONNECTION');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.BROKER_DISCONNECTED,
        `Session-bound broker connection ${session.brokerConnectionId} is not available to this user — cannot place orders`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    if (connection.status !== BrokerConnectionStatus.CONNECTED) {
      appliedRules.push('BROKER_CONNECTION');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.BROKER_DISCONNECTED,
        `Session-bound broker connection ${connection.id} is ${connection.status}, not CONNECTED — cannot place orders`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    contextSnapshot.brokerConnected = true;
    appliedRules.push('BROKER_CONNECTION:OK');

    // 1c-pre. Emergency control plane — COMPLETE four-scope context
    // (architect correction A1): now that the session-bound connection is
    // known, re-evaluate the control plane against user + provider + broker
    // connection. This is the gate that genuinely enforces PROVIDER and
    // BROKER_CONNECTION scopes in the risk pipeline.
    const fullControlRejection = await this.evaluateControlGate(
      {
        userId,
        brokerId: connection.brokerId,
        brokerConnectionId: connection.id,
      },
      userId,
      trade,
      contextSnapshot,
      evaluatedAt,
    );
    if (fullControlRejection) return fullControlRejection;
    appliedRules.push('EXECUTION_CONTROL_FULL_CONTEXT:OK');

    // 1d. LIVE authorization gate (Sprint 50, Directive §16): when the
    // session-bound connection is a LIVE account, its authorization state
    // machine must be ACTIVE (the only executable state). DEMO/PAPER
    // connections keep the existing behavior — LIVE isolation fails closed
    // here, never falls back to a lower-friction path.
    if (
      connection.accountType === BrokerMode.LIVE &&
      !this.brokerService.isConnectionExecutable(connection)
    ) {
      appliedRules.push('LIVE_AUTHORIZATION');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.LIVE_AUTHORIZATION_REQUIRED,
        `LIVE connection ${connection.id} authorization status is ` +
          `${connection.authorizationStatus} — live execution requires ACTIVE`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('LIVE_AUTHORIZATION:OK');

    // ── Step 2: Load broker account state (fail-closed, typed) ─────────────
    // Round 5 (#296/#313): a failed/absent/unparseable account read REJECTS —
    // it is never silently skipped toward APPROVED.
    let accountState: {
      balance: string;
      equity: string;
      freeMargin: string;
      currency?: string | null;
    } | null = null;
    try {
      accountState = await this.brokerService.getBrokerAccountState(connection.id);
    } catch (err) {
      this.logger.error(
        `Broker account state query failed for connection ${connection.id}: ${(err as Error).message}`,
      );
      appliedRules.push('ACCOUNT_STATE:QUERY_FAILED');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.RISK_ENGINE_QUERY_FAILED,
        'Risk Engine could not read the broker account state — rejecting (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    if (!accountState) {
      appliedRules.push('ACCOUNT_STATE:UNAVAILABLE');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
        'Broker account state unavailable — cannot verify account-level limits (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    const approvedLivePolicy = resolveApprovedLiveExecutionPolicy(
      profile,
      connection,
      accountState.currency?.trim().toUpperCase() ?? '',
    );
    if (approvedLivePolicy) {
      if (
        session.riskProfileSnapshot?.approvedLivePolicyRevision !==
        approvedLivePolicy.profileRevision
      ) {
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.SESSION_AUTHORITY_MISMATCH,
          'The account risk approval requires a newly authorized session bound to this policy revision',
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      // Keep the revision and user identity; final commitment fences this exact revision.
      profile = Object.assign(new RiskProfile(), profile, {
        maxTradeRiskPercent: approvedLivePolicy.maxTradeRiskPercent,
        maxDailyLossPercent: approvedLivePolicy.maxDailyLossPercent,
        maxLeverageAllowed: approvedLivePolicy.maxEffectiveLeverage,
      });
      appliedRules.push(
        'ACCOUNT_LIVE_RISK_POLICY:APPROVED_REVISION:' + approvedLivePolicy.profileRevision,
      );
    }
    contextSnapshot.brokerBalance = accountState.balance;
    contextSnapshot.brokerEquity = accountState.equity;

    const currentEquity = this.parseBrokerDecimal(accountState.equity, 'equity');
    if (!currentEquity) {
      appliedRules.push('ACCOUNT_STATE:MALFORMED');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
        `Broker equity is ${
          accountState.equity === null ||
          accountState.equity === undefined ||
          accountState.equity === ''
            ? 'unavailable'
            : `malformed ("${accountState.equity}")`
        } — cannot verify account-level limits (fail-closed)`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    // ── Step 2-live (Round 6 #297/#312/#362): LIVE NEW-exposure derives its
    // financial truth from the DURABLE accepted account snapshot (exact
    // connection, fresh observation, non-null currency) and resolves the
    // per-account DAILY-RISK PERIOD (exact baseline + UTC day budget that a
    // session restart can never reset). PAPER/DEMO keeps the projected
    // current view — nothing is ever synthesized for LIVE.
    let liveSnapshotBinding: {
      id: string;
      generation: number;
      observedAt: Date;
      currency: string;
      logicalAccountKey: string;
    } | null = null;
    let liveRiskPeriodId: string | null = null;
    if (connection.accountType === BrokerMode.LIVE) {
      try {
        let snapshot;
        try {
          snapshot = await this.brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure(
            connection.id,
          );
        } catch (snapErr) {
          // Round 7 (P1 — LIVE snapshot availability): the 30s freshness
          // window is tighter than the 60s health-check writer cadence. On
          // STALE/MISSING, make ONE bounded synchronous provider observation
          // (the same §1a write path) and re-resolve — LIVE availability
          // becomes structural instead of cadence-luck. Any refresh failure
          // propagates the ORIGINAL typed staleness error (fail-closed — a
          // failed refresh never authorizes a stale snapshot).
          if (
            snapErr instanceof SnapshotNotFreshError &&
            (snapErr.failure.code === 'SNAPSHOT_STALE' ||
              snapErr.failure.code === 'SNAPSHOT_MISSING')
          ) {
            await this.brokerService.observeAccountSnapshotNow(userId, connection.id);
            snapshot = await this.brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure(
              connection.id,
            );
          } else {
            throw snapErr;
          }
        }
        const logicalAccountKey = connection.logicalAccountKey ?? null;
        if (!logicalAccountKey) {
          throw new Error(
            'LIVE connection carries no logical account key — cannot scope the daily-risk period',
          );
        }
        // Fail-closed: the snapshot's financial identity fields must be
        // present (resolveFreshSnapshotForNewExposure already validated
        // parseability — a null field still refuses to bind authority).
        const snapshotCurrency = snapshot.currency;
        const snapshotBalance = snapshot.balance;
        const snapshotEquity = snapshot.equity;
        if (!snapshotCurrency || !snapshotBalance || !snapshotEquity) {
          throw new Error(
            'LIVE snapshot is missing currency/balance/equity — cannot bind authority (fail-closed)',
          );
        }
        liveSnapshotBinding = {
          id: snapshot.id,
          generation: snapshot.generation,
          observedAt: snapshot.providerObservedAt ?? snapshot.acceptedAt,
          currency: snapshotCurrency,
          logicalAccountKey,
        };
        const period = await this.dailyRiskPeriod.resolveDailyRiskPeriod({
          userId,
          brokerConnectionId: connection.id,
          logicalAccountKey,
          accountCurrency: snapshotCurrency,
          snapshot: { id: snapshot.id, balance: snapshotBalance, equity: snapshotEquity },
          riskProfile: { id: profile.id, revision: profile.revision ?? 0 },
        });
        liveRiskPeriodId = period.id;
      } catch (err) {
        this.logger.error(
          `LIVE snapshot/daily-risk-period authority failed for connection ${connection.id}: ${(err as Error).message}`,
        );
        appliedRules.push('ACCOUNT_STATE:LIVE_SNAPSHOT_UNAVAILABLE');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
          `LIVE account snapshot authority unavailable for connection ${connection.id} — ` +
            `${(err as Error).message} (fail-closed)`,
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
    }

    // ── Step 3: Account-level checks ───────────────────────────────────────

    // The owner setting governs only this daily-loss rule, never account sync,
    // drawdown, margin, concurrency or execution idempotency.
    try {
      const logicalAccountKey = connection.logicalAccountKey?.trim();
      const currency = (liveSnapshotBinding?.currency ?? accountState.currency)
        ?.trim()
        .toUpperCase();
      if (!logicalAccountKey || !currency) {
        appliedRules.push('DAILY_LOSS_LIMIT:ACCOUNT_PROVENANCE_UNAVAILABLE');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.RISK_ENGINE_QUERY_FAILED,
          "Today's realised loss cannot be scoped to the active broker account and currency",
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      const scope = {
        userId,
        brokerConnectionId: connection.id,
        logicalAccountKey,
        currency,
        accountType: connection.accountType,
      };
      const q = (sql: string, values: any[]) => this.profileRepo.manager.query(sql, values);
      const policy = await readAccountDailyLossPolicy(q, scope);
      if (policy.mode === 'DISABLED') {
        appliedRules.push('DAILY_LOSS_LIMIT:DISABLED_BY_OWNER');
      } else {
        const explicitLive =
          connection.accountType === BrokerMode.LIVE && Boolean(policy.persisted || policy.resetAt);
        const openingBalance = this.parseSessionDecimal(session.openingBalance);
        contextSnapshot.sessionOpeningBalance =
          session.openingBalance == null ? undefined : String(session.openingBalance);
        if (!explicitLive && !openingBalance?.isPositive()) {
          appliedRules.push('DAILY_LOSS_LIMIT:BASELINE_UNAVAILABLE');
          return this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.SESSION_BASELINE_UNAVAILABLE,
            'Trading session has no verified opening balance for daily-loss protection',
            contextSnapshot as RiskContextSnapshot,
            evaluatedAt,
          );
        }
        const exact =
          policy.persisted || policy.resetAt
            ? await readScopedLossAfterReset(q, scope, policy.resetAt)
            : await this.dailyRiskPeriod.getTodayRealisedLossExact({
                userId,
                logicalAccountKey,
                accountCurrency: currency,
                ...(policy.persisted || policy.resetAt || connection.accountType === BrokerMode.LIVE
                  ? { ownerResetAt: policy.resetAt }
                  : {}),
              });
        const todayLoss = ExactDecimal.tryParse(exact?.total ?? '');
        if (!exact?.complete) {
          appliedRules.push('DAILY_LOSS_LIMIT:INCOMPLETE_PROVENANCE');
          return this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.RISK_ENGINE_QUERY_FAILED,
            "Today's realised loss cannot be proven complete (legacy rows without account/currency provenance)",
            contextSnapshot as RiskContextSnapshot,
            evaluatedAt,
          );
        }
        if (!todayLoss) throw new Error('Unprovable daily-loss evidence');
        const basis = explicitLive ? await readLiveDailyLossEquity(q, scope) : openingBalance!;
        const cap = accountDailyLossCap(
          policy,
          basis,
          explicitLive
            ? (approvedLivePolicy?.maxDailyLossPercent ?? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT)
            : profile.maxDailyLossPercent,
          currency,
        );
        if (todayLoss.isNegative() && todayLoss.abs().gte(cap)) {
          appliedRules.push('DAILY_LOSS_LIMIT');
          contextSnapshot.dailyRealisedPnl = todayLoss.abs().toString();
          return this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
            `Daily loss ${todayLoss.abs().toFixed(2)} has reached limit ${cap.toFixed(2)} (${explicitLive ? 'verified equity' : 'opening balance'} ${basis.toFixed(2)})`,
            contextSnapshot as RiskContextSnapshot,
            evaluatedAt,
          );
        }
        appliedRules.push('DAILY_LOSS_LIMIT:OK');
      }
    } catch (err) {
      this.logger.error(
        `Daily-loss policy/evidence failed for user ${userId}: ${(err as Error).message}`,
      );
      appliedRules.push('DAILY_LOSS_LIMIT:QUERY_FAILED');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.RISK_ENGINE_QUERY_FAILED,
        'Daily-loss protection configuration or evidence could not be verified (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    // 3b. Max drawdown — Round 5 (#317): peak equity is maintained
    // MONOTONICALLY on the TradingSession via a guarded CAS write; drawdown
    // is (peak − current) / peak with EXACT decimals and a conservative
    // divUp quantization, compared exactly against maxDrawdownPercent.
    const peakEquity = await this.maintainMonotonicPeak(session.id, currentEquity);
    contextSnapshot.sessionPeakEquity = peakEquity.toString();
    if (!peakEquity.isPositive()) {
      appliedRules.push('MAX_DRAWDOWN:BASELINE_UNAVAILABLE');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.SESSION_BASELINE_UNAVAILABLE,
        `Trading session ${session.id} has no positive peak equity — cannot evaluate drawdown (fail-closed)`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    const drawdownAmount = peakEquity.sub(currentEquity);
    // peak >= current by construction (monotonic) — drawdown >= 0. EXACT
    // boundary: drawdownPercent >= maxDrawdownPercent rejects at equality.
    const drawdownPercent = drawdownAmount.divUp(peakEquity, DRAWDOWN_SCALE).mulByPowerOfTen(2);
    const maxDrawdown = this.parseProfileDecimal(profile.maxDrawdownPercent, 'maxDrawdownPercent');
    if (drawdownPercent.gte(maxDrawdown)) {
      appliedRules.push('MAX_DRAWDOWN');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.MAX_DRAWDOWN_REACHED,
        `Drawdown ${drawdownPercent.toFixed(2)}% (peak ${peakEquity.toFixed(2)}, equity ` +
          `${currentEquity.toFixed(2)}) has reached limit ${maxDrawdown.toString()}%`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('MAX_DRAWDOWN:OK');

    // 3c. Margin / account capacity check
    // Sprint 32 Gate 2: capability-aware margin validation through the broker
    // abstraction. The Risk Engine does NOT contain broker-specific margin
    // formulas — it delegates to BrokerService.getRequiredMargin() which uses
    // the adapter's getRequiredMargin() (broker-specific rules).
    //
    // For LIVE execution: compares requiredMargin vs available freeMargin.
    // EXACT boundary (#313): requiredMargin > freeMargin rejects ONLY when
    // strictly greater — equality passes (the account has exactly enough).
    // If requiredMargin cannot be established (null) → fail closed.
    // If account state is missing/malformed → fail closed.
    //
    // No arbitrary safety multipliers (e.g. 0.95) are used.
    const freeMarginUnavailable =
      accountState.freeMargin === null ||
      accountState.freeMargin === undefined ||
      accountState.freeMargin === '';
    const freeMargin = this.parseBrokerDecimal(accountState.freeMargin, 'freeMargin');
    if (!freeMargin) {
      appliedRules.push(freeMarginUnavailable ? 'MARGIN_CHECK:UNAVAILABLE' : 'MARGIN_CHECK:ERROR');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.INSUFFICIENT_MARGIN,
        freeMarginUnavailable
          ? 'Broker free margin is unavailable — cannot verify account capacity (fail-closed)'
          : `Broker free margin is malformed ("${accountState.freeMargin}") — cannot verify account capacity`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    let requiredMargin: string | null = null;
    try {
      requiredMargin = await this.brokerService.getRequiredMargin(connection.id, {
        instrument: trade.instrument,
        lotSize: trade.requestedLotSize,
        direction: trade.direction,
      });
    } catch {
      // Adapter error — fail closed
      appliedRules.push('MARGIN_CHECK:ADAPTER_ERROR');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.INSUFFICIENT_MARGIN,
        'Broker adapter error — cannot calculate required margin (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    if (requiredMargin === null) {
      // Adapter cannot calculate required margin — fail closed for safety
      appliedRules.push('MARGIN_CHECK:CAPABILITY_UNAVAILABLE');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.INSUFFICIENT_MARGIN,
        'Broker cannot calculate required margin for this order — capacity verification unavailable (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    const reqMargin = this.parseBrokerDecimal(requiredMargin, 'requiredMargin');
    if (!reqMargin) {
      appliedRules.push('MARGIN_CHECK:MALFORMED');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.INSUFFICIENT_MARGIN,
        `Required margin is malformed ("${requiredMargin}") — cannot verify capacity (fail-closed)`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    if (reqMargin.gt(freeMargin)) {
      appliedRules.push('MARGIN_CHECK');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.INSUFFICIENT_MARGIN,
        `Required margin (${reqMargin.toFixed(2)}) exceeds available free margin (${freeMargin.toFixed(2)})`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('MARGIN_CHECK:OK');

    // ── Step 4: Position-level checks ──────────────────────────────────────

    // 4a. Concurrent position COUNT is intentionally uncapped. Distinct,
    // confirmed opportunities may open additional positions even on the same
    // instrument and even in opposite directions. Safety is governed by real
    // capital/risk constraints (margin, per-trade risk, total exposure, loss,
    // drawdown, market safety and the kill switch), not an arbitrary slot count.
    // The legacy maxOpenTrades database column is compatibility-only.
    appliedRules.push('CONCURRENT_POSITION_COUNT:UNBOUNDED');

    // 4b. Daily trade COUNT is intentionally uncapped for the same reason.
    // Do not reintroduce a raw trade-count throttle here.
    appliedRules.push('DAILY_TRADE_COUNT:UNBOUNDED');

    // 4c. Position size check — EXACT decimal comparison (#313).
    const requestedLots = this.parseOrderDecimal(trade.requestedLotSize, 'requestedLotSize');
    const activeLotLimit = approvedLivePolicy?.maxLotsPerOrder ?? profile.maxPositionSizeLot;
    const maxLots = this.parseProfileDecimal(activeLotLimit, 'maxPositionSizeLot');
    let effectiveLotSize = trade.requestedLotSize;
    const allocationAwareDemoSizing =
      trade.allocationAwarePaperSizing === true &&
      connection.accountType === BrokerMode.DEMO &&
      [ExecutionMode.PAPER_ONLY, ExecutionMode.SEMI_AUTO, ExecutionMode.FULL_AUTO].includes(
        session.executionMode,
      );

    if (requestedLots.gt(maxLots) && !allocationAwareDemoSizing) {
      // Soft reduction: cap to max, don't reject outright. Allocation-aware
      // PAPER is the one exception: its lot was already derived from the
      // explicit allocation + stop distance under the durable risk-% ceiling.
      effectiveLotSize = activeLotLimit;
      this.logger.log(
        `Signal ${trade.signalId}: lot size reduced from ${requestedLots.toString()} to ` +
          `${maxLots.toString()} (maxPositionSizeLot)`,
      );
      appliedRules.push(
        `POSITION_SIZE:REDUCED_${requestedLots.toString()}_TO_${maxLots.toString()}`,
      );

      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.RISK_POSITION_SIZE_REDUCED,
        metadata: {
          signalId: trade.signalId,
          requestedLots: requestedLots.toString(),
          cappedLots: maxLots.toString(),
          instrument: trade.instrument,
        },
      });
    } else if (allocationAwareDemoSizing) {
      const allocationRule =
        session.executionMode === ExecutionMode.PAPER_ONLY
          ? 'POSITION_SIZE:ALLOCATION_AWARE_PAPER'
          : 'POSITION_SIZE:ALLOCATION_AWARE_DEMO';
      appliedRules.push(allocationRule);
      this.logger.log(
        `Signal ${trade.signalId}: allocation-aware DEMO sizing retained ${requestedLots.toString()} lots; ` +
          `legacy maxPositionSizeLot=${maxLots.toString()} is not an independent promoted-DEMO cap`,
      );
    } else {
      appliedRules.push('POSITION_SIZE:OK');
    }
    const effectiveQuantity = this.parseOrderDecimal(effectiveLotSize, 'effectiveLotSize');

    // 4d. Instrument whitelist check
    if (profile.allowedInstruments && profile.allowedInstruments.length > 0) {
      if (!profile.allowedInstruments.includes(trade.instrument)) {
        appliedRules.push('INSTRUMENT_WHITELIST');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.INSTRUMENT_NOT_ALLOWED,
          `Instrument ${trade.instrument} is not in the allowed list`,
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
    }
    appliedRules.push('INSTRUMENT_WHITELIST:OK');

    // ── Step 5: Order integrity checks ─────────────────────────────────────

    // 5a. Mandatory stop-loss
    if (!trade.stopLoss || trade.stopLoss === '0') {
      appliedRules.push('MANDATORY_SL');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.MISSING_STOP_LOSS,
        'Stop-loss is mandatory — all orders must have a valid stop-loss',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('MANDATORY_SL:OK');

    // 5b. Mandatory take-profit
    if (!trade.takeProfit || trade.takeProfit === '0') {
      appliedRules.push('MANDATORY_TP');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.MISSING_TAKE_PROFIT,
        'Take-profit is mandatory — all orders must have a valid take-profit',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('MANDATORY_TP:OK');

    // 5c/5d. LIMIT-style entries can be checked immediately against their
    // requested price. MARKET entries deliberately carry the '0' sentinel;
    // their SL distance + TP direction MUST be checked against the fresh,
    // direction-aware execution quote resolved at Step 6c below — never
    // against zero and never against a stale model reference.
    const marketEntry = isMarketEntryPrice(trade.entryPrice);
    if (marketEntry) {
      appliedRules.push('SL_DISTANCE:DEFERRED_MARKET_QUOTE');
      appliedRules.push('TP_DIRECTION:DEFERRED_MARKET_QUOTE');
    } else {
      const slDistanceCheck = this.checkStopLossDistance(trade, profile);
      if (slDistanceCheck) {
        appliedRules.push('SL_DISTANCE');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.INVALID_SL_DISTANCE,
          slDistanceCheck,
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      appliedRules.push('SL_DISTANCE:OK');

      const tpDirectionCheck = this.checkTakeProfitDirection(trade);
      if (tpDirectionCheck) {
        appliedRules.push('TP_DIRECTION');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.INVALID_TP_DIRECTION,
          tpDirectionCheck,
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      appliedRules.push('TP_DIRECTION:OK');
    }

    // ── Step 6: Volatility, regime and per-trade control checks ────────────

    // 6a. Volatility score (informational model score 0–1 — parsed to the
    // exact decimal of its shortest round-trip string; strictly-greater
    // rejects, as documented since Sprint 32).
    if (trade.volatilityScore !== undefined) {
      const maxVol = this.parseProfileDecimal(profile.maxVolatilityScore, 'maxVolatilityScore');
      const score = this.parseNumberAsDecimal(trade.volatilityScore);
      if (!score) {
        appliedRules.push('VOLATILITY:MALFORMED');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.RISK_ENGINE_ERROR,
          'Volatility score is malformed — cannot evaluate the volatility threshold',
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      if (score.gt(maxVol)) {
        appliedRules.push('VOLATILITY');
        return this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.HIGH_VOLATILITY,
          `Volatility score ${score.toString()} exceeds threshold ${maxVol.toString()}`,
          contextSnapshot as RiskContextSnapshot,
          evaluatedAt,
        );
      }
      appliedRules.push('VOLATILITY:OK');
    }

    // 6b. Market regime (#330): the regime classification from the signal
    // MUST reach the risk checks. LOW_LIQUIDITY + rejectLowLiquidity →
    // reject. When the profile enforces regime rules (rejectLowLiquidity
    // true), a MISSING or UNKNOWN regime may NOT silently pass — the
    // control cannot be verified, so NEW exposure fails closed.
    if (trade.regime === 'LOW_LIQUIDITY' && profile.rejectLowLiquidity) {
      appliedRules.push('REGIME');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.LOW_LIQUIDITY_REGIME,
        'Trade rejected: LOW_LIQUIDITY market regime detected',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    if (profile.rejectLowLiquidity && !isKnownMarketRegime(trade.regime)) {
      appliedRules.push('REGIME:UNKNOWN');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.UNKNOWN_MARKET_REGIME,
        `Market regime is ${trade.regime === undefined ? 'missing' : `unknown ("${trade.regime}")`} ` +
          'and the profile enforces regime rules — cannot verify the regime control (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('REGIME:OK');

    // 6c. Per-trade controls (#316) — maxTradeRiskPercent + maxLeverageAllowed.
    // See enforcePerTradeControls for the exact semantics. The result also
    // carries the quote reference observed for MARKET geometry (bound into
    // the issued grant).
    const { rejection: perTradeRejection, quoteRef: geometryQuoteRef } =
      await this.enforcePerTradeControls(
        userId,
        trade,
        profile,
        session,
        connection,
        currentEquity,
        effectiveQuantity,
        accountState.currency?.trim().toUpperCase() ?? '',
        appliedRules,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    if (perTradeRejection) return perTradeRejection;

    // ── Step 7: Duplicate prevention (risk layer) ─────────────────────────
    // Sprint 32: the Execution layer has an atomic DB unique-constraint check
    // on idempotency_key. The Risk layer additionally checks for an EXISTING
    // trade with this signalId — a duplicate is rejected early with
    // DUPLICATE_SIGNAL (defense in depth before the DB constraint).
    let existingTrade: { id: string; status: string } | null = null;
    try {
      existingTrade = await this.executionService.findTradeBySignalId(trade.signalId, userId);
    } catch {
      // Fail closed: if we cannot check for duplicates, reject rather than
      // risk double-execution.
      appliedRules.push('IDEMPOTENCY:ERROR');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.RISK_ENGINE_ERROR,
        'Risk Engine error: could not verify signal idempotency',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    if (existingTrade) {
      appliedRules.push('IDEMPOTENCY:DUPLICATE');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.DUPLICATE_SIGNAL,
        `Signal ${trade.signalId} has already been processed (trade ${existingTrade.id}, status ${existingTrade.status})`,
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }
    appliedRules.push('IDEMPOTENCY:OK');

    // ── Step 8: APPROVED — durable RiskGrant issuance (#301) ───────────────

    const validatedOrder: ValidatedOrder = {
      instrument: trade.instrument,
      direction: trade.direction,
      lotSize: effectiveLotSize,
      entryPrice: trade.entryPrice,
      stopLoss: trade.stopLoss!,
      takeProfit: trade.takeProfit!,
      trailingStopPips: trade.trailingStopPips,
      idempotencyKey: trade.idempotencyKey,
      strategyTimeframe: trade.strategyTimeframe,
    };

    // Approval is impossible without a durable grant: any issuance failure
    // rejects (fail-closed) — a caller-constructed approval object can never
    // satisfy the dispatch boundary.
    let grantId: string;
    try {
      grantId = await this.issueAuthorityGrant(
        userId,
        trade,
        profile,
        session,
        connection,
        evaluatedAt,
        validatedOrder,
        geometryQuoteRef,
        liveSnapshotBinding,
        options?.rebindConfirmationId,
      );
    } catch (err) {
      this.logger.error(
        `RiskGrant issuance failed for signal ${trade.signalId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      appliedRules.push('GRANT_ISSUANCE:FAILED');
      return this.rejectAndRecord(
        userId,
        trade,
        RiskRejectionCode.RISK_ENGINE_ERROR,
        'Risk Engine could not issue the durable risk grant — approval is impossible without it (fail-closed)',
        contextSnapshot as RiskContextSnapshot,
        evaluatedAt,
      );
    }

    const result: RiskApprovalResult = {
      decision: 'APPROVED',
      signalId: trade.signalId,
      validatedOrder,
      appliedRules,
      riskScore: this.computeRiskScore(trade, profile),
      evaluatedAt,
      // Round 5 (#301/#295/#298): the durable authority this approval binds.
      grantId,
      sessionId: session.id,
      sessionGeneration: session.authorityGeneration,
      executionMode: session.executionMode,
      brokerConnectionId: session.brokerConnectionId,
      // Round 6 (#362): immutable per-trade provenance → the durable Trade
      // row (logical account, currency, daily-risk period). LIVE decisions
      // carry the snapshot-bound values; PAPER carries the connection's
      // durable logical-account identity plus the projected account currency
      // when the source provides one (never fabricated).
      logicalAccountKey:
        liveSnapshotBinding?.logicalAccountKey ?? connection.logicalAccountKey ?? undefined,
      accountCurrency: liveSnapshotBinding?.currency ?? accountState.currency ?? undefined,
      riskPeriodId: liveRiskPeriodId ?? undefined,
    };

    this.logger.log(
      `Signal ${trade.signalId} APPROVED for user ${userId} ` +
        `(instrument=${trade.instrument}, lots=${effectiveLotSize}, rules=${appliedRules.length}, ` +
        `grant=${grantId}, session=${session.id}@${session.authorityGeneration}, mode=${session.executionMode})`,
    );

    // Round 7 (P1 metrics): the APPROVED decision point (the durable grant
    // already stands — observability follows the fact, never gates it).
    this.metrics?.increment(METRIC_NAMES.RISK_APPROVALS);

    this.eventBus.publish(DomainEventType.RISK_SIGNAL_APPROVED, userId, {
      userId,
      instrument: trade.instrument,
      direction: trade.direction,
      decision: 'APPROVED',
    });

    return result;
  }

  // ─── Step 0 / 1b helpers ───────────────────────────────────────────────────

  /**
   * Round 5 (#295/#298): NEW-exposure validation requires the COMPLETE
   * authority binding on the ProposedTrade — sessionId, sessionGeneration,
   * executionMode AND brokerConnectionId, with a recognized execution mode.
   * Anything missing/malformed fails closed BEFORE any other check.
   */
  private requireAuthorityBinding(trade: ProposedTrade): string | null {
    if (!trade.sessionId) return 'ProposedTrade is missing the sessionId authority binding';
    if (trade.sessionGeneration === undefined || trade.sessionGeneration === null) {
      return 'ProposedTrade is missing the sessionGeneration authority binding';
    }
    if (!trade.brokerConnectionId) {
      return 'ProposedTrade is missing the brokerConnectionId authority binding';
    }
    if (
      !trade.executionMode ||
      !Object.values(ExecutionMode).includes(trade.executionMode as ExecutionMode)
    ) {
      return `ProposedTrade carries an invalid executionMode binding ("${trade.executionMode}")`;
    }
    return null;
  }

  /**
   * Human-readable (sanitized) description of a binding/authority mismatch,
   * or null when the signal binding matches the CURRENT session authority.
   * Also guards the resolution→load window: if the session's generation
   * advanced between the seam resolution and the row load, the evaluation
   * is stale and fails closed.
   */
  private describeAuthorityMismatch(
    trade: ProposedTrade,
    session: TradingSession,
    authority: ActiveSessionAuthority,
  ): string | null {
    if (authority.sessionGeneration !== session.authorityGeneration) {
      return (
        `The session authority changed during evaluation (resolved generation ` +
        `${authority.sessionGeneration}, persisted ${session.authorityGeneration}) — reload and retry`
      );
    }
    if (trade.sessionId !== session.id) {
      return `Signal session binding ${trade.sessionId} does not match the ACTIVE session ${session.id}`;
    }
    if (trade.sessionGeneration !== session.authorityGeneration) {
      return (
        `Signal session generation ${trade.sessionGeneration} does not match the current ` +
        `authority generation ${session.authorityGeneration} — the binding is stale`
      );
    }
    if (trade.brokerConnectionId !== session.brokerConnectionId) {
      return (
        `Signal connection binding ${trade.brokerConnectionId} does not match the session-bound ` +
        `connection ${session.brokerConnectionId}`
      );
    }
    if (trade.executionMode !== session.executionMode) {
      return (
        `Signal execution mode ${trade.executionMode} does not match the session mode ` +
        `${session.executionMode}`
      );
    }
    return null;
  }

  // ─── Step 6c: per-trade controls (#316) ────────────────────────────────────

  /**
   * Enforce the configured per-trade controls with EXACT decimals (#313/#316):
   *
   *  maxTradeRiskPercent — monetary risk at stop:
   *      riskAtStop = |entry − stop| × quantity × contractSize
   *      reject when riskAtStop / equity × 100 >= maxTradeRiskPercent
   *      (divUp at scale 8; EXACT equality rejects).
   *      MARKET entries use a FRESH connection-scoped quote (existing broker
   *      seam); LIMIT entries use the signal's requested entry price.
   *
   *  maxLeverageAllowed — SEMANTIC (documented per the task): EFFECTIVE ORDER
   *      LEVERAGE = notional / equity, where notional = entry × quantity ×
   *      contractSize. This is the exposure the ORDER would add relative to
   *      the account's equity — NOT the account's broker-side leverage ratio
   *      (no account-leverage check existed in this engine before Round 5;
   *      the account-side ratio remains the broker/adapter's concern).
   *      Reject when effectiveLeverage >= maxLeverageAllowed (exact).
   *
   * GEOMETRY AVAILABILITY POLICY (per the architect's #316 instruction): if
   * the contract size or a MARKET quote is unavailable for LIVE NEW exposure
   * (LIVE account bound to a non-PAPER_ONLY session), the control fails
   * CLOSED with a typed code. For PAPER/DEMO the unavailability is recorded
   * honestly in appliedRules as UNVERIFIED — no fabricated contract size,
   * no invented pip-value formula (metals report contractSize '1').
   */
  private async enforcePerTradeControls(
    userId: string,
    trade: ProposedTrade,
    profile: RiskProfile,
    session: TradingSession,
    connection: BrokerConnection,
    equity: ExactDecimal,
    quantity: ExactDecimal,
    accountCurrency: string,
    appliedRules: string[],
    contextSnapshot: RiskContextSnapshot,
    evaluatedAt: Date,
  ): Promise<{ rejection: RiskRejectionResult | null; quoteRef: Record<string, unknown> | null }> {
    const marketEntry = isMarketEntryPrice(trade.entryPrice);
    const geometry = await this.orderGeometry.resolveOrderGeometry({
      userId,
      brokerConnectionId: session.brokerConnectionId,
      instrument: trade.instrument,
      direction: trade.direction,
      needFreshQuote: marketEntry,
      strategyTimeframe: trade.strategyTimeframe,
    });

    // LIVE NEW exposure = LIVE account on a session that can dispatch it.
    const liveNewExposure =
      connection.accountType === BrokerMode.LIVE &&
      session.executionMode !== ExecutionMode.PAPER_ONLY;

    // ── entry price for the geometry ──────────────────────────────────────
    let entry: ExactDecimal | null;
    if (marketEntry) {
      if (geometry.freshQuote) {
        entry = geometry.freshQuote;
      } else if (liveNewExposure) {
        appliedRules.push('RISK_GEOMETRY:QUOTE_UNAVAILABLE');
        return {
          rejection: await this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.RISK_QUOTE_UNAVAILABLE,
            'No fresh connection-scoped quote available for this MARKET order — cannot verify the per-trade risk controls (fail-closed)',
            contextSnapshot,
            evaluatedAt,
          ),
          quoteRef: null,
        };
      } else {
        entry = null; // unverified geometry on PAPER/DEMO — recorded below
      }
    } else {
      entry = this.parseOrderDecimal(trade.entryPrice, 'entryPrice');
    }

    // Allocation-aware PAPER MARKET signals carry geometry generated from a
    // closed-bar/model reference. Re-anchor the exact intended stop/target
    // distances to THIS fresh executable quote before validating them. This
    // prevents harmless quote movement from shrinking a valid 5.1-pip stop
    // below the 5-pip policy while preserving both risk distance and R:R.
    if (
      marketEntry &&
      entry &&
      connection.accountType === BrokerMode.DEMO &&
      trade.allocationAwarePaperSizing === true &&
      trade.paperMarketReferenceEntryPrice
    ) {
      const referenceEntry = ExactDecimal.tryParse(trade.paperMarketReferenceEntryPrice);
      const originalStop = ExactDecimal.tryParse(trade.stopLoss ?? '');
      const originalTake = ExactDecimal.tryParse(trade.takeProfit ?? '');
      if (
        referenceEntry?.isPositive() &&
        originalStop?.isPositive() &&
        originalTake?.isPositive()
      ) {
        const stopDistance = referenceEntry.sub(originalStop).abs();
        const targetDistance = originalTake.sub(referenceEntry).abs();
        const geometryDirectionValid =
          trade.direction === 'BUY'
            ? originalStop.lt(referenceEntry) && originalTake.gt(referenceEntry)
            : originalStop.gt(referenceEntry) && originalTake.lt(referenceEntry);
        if (geometryDirectionValid && stopDistance.isPositive() && targetDistance.isPositive()) {
          trade.stopLoss =
            trade.direction === 'BUY'
              ? entry.sub(stopDistance).toString()
              : entry.add(stopDistance).toString();
          trade.takeProfit =
            trade.direction === 'BUY'
              ? entry.add(targetDistance).toString()
              : entry.sub(targetDistance).toString();
          appliedRules.push(
            session.executionMode === ExecutionMode.PAPER_ONLY
              ? 'PAPER_MARKET_GEOMETRY:REBASED'
              : 'DEMO_MARKET_GEOMETRY:REBASED',
          );
        }
      }
    }

    // Correct non-executable fractional model prices BEFORE risk approval.
    // Never change the already-grid-aligned model geometry or widen the SL.
    // The subsequent mandatory minimum-distance, monetary-risk and leverage
    // checks evaluate the corrected prices; no grant is issued for invalid
    // or collapsed protection. The original strategy intent stays intact.
    if (
      marketEntry &&
      entry &&
      liveNewExposure &&
      connection.brokerId === 'pepperstone-ctrader' &&
      connection.providerBrokerIdentity === 'pepperstone' &&
      geometry.instrumentSpec &&
      trade.stopLoss &&
      trade.takeProfit
    ) {
      const normalized = normalizeCtraderLiveProtectionGrid({
        direction: trade.direction,
        entry,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        digits: geometry.instrumentSpec.digits,
      });
      if (normalized?.changed) {
        trade.stopLoss = normalized.stopLoss;
        trade.takeProfit = normalized.takeProfit;
        appliedRules.push('LIVE_MARKET_GEOMETRY:PROTECTION_GRID_NORMALIZED');
      }
    }

    // MARKET order integrity is evaluated against the SAME fresh executable
    // side used by risk geometry. This closes the historical SELL-vs-zero bug
    // and prevents stale closed-bar references from approving invalid SL/TP.
    if (marketEntry && entry) {
      const slDistanceCheck = this.checkStopLossDistance(trade, profile, entry);
      if (slDistanceCheck) {
        appliedRules.push('SL_DISTANCE:MARKET_QUOTE_REJECTED');
        return {
          rejection: await this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.INVALID_SL_DISTANCE,
            slDistanceCheck,
            {
              ...contextSnapshot,
              marketProtectionGeometry: {
                direction: trade.direction,
                executableEntry: entry.toString(),
                stopLoss: trade.stopLoss ?? null,
                takeProfit: trade.takeProfit ?? null,
                minimumStopLossPips: String(profile.minStopLossPips),
                accountType: connection.accountType,
                stage: 'STOP_DISTANCE',
              },
            },
            evaluatedAt,
          ),
          quoteRef: geometry.quoteRef,
        };
      }
      appliedRules.push('SL_DISTANCE:MARKET_QUOTE_OK');

      const tpDirectionCheck = this.checkTakeProfitDirection(trade, entry);
      if (tpDirectionCheck) {
        appliedRules.push('TP_DIRECTION:MARKET_QUOTE_REJECTED');
        return {
          rejection: await this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.INVALID_TP_DIRECTION,
            tpDirectionCheck,
            {
              ...contextSnapshot,
              marketProtectionGeometry: {
                direction: trade.direction,
                executableEntry: entry.toString(),
                stopLoss: trade.stopLoss ?? null,
                takeProfit: trade.takeProfit ?? null,
                minimumStopLossPips: String(profile.minStopLossPips),
                accountType: connection.accountType,
                stage: 'TARGET_DIRECTION',
              },
            },
            evaluatedAt,
          ),
          quoteRef: geometry.quoteRef,
        };
      }
      appliedRules.push('TP_DIRECTION:MARKET_QUOTE_OK');
    }

    // ── contract size ─────────────────────────────────────────────────────
    const contractSize = geometry.contractSize;
    if (!contractSize) {
      if (liveNewExposure) {
        appliedRules.push('RISK_GEOMETRY:CONTRACT_SIZE_UNAVAILABLE');
        return {
          rejection: await this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.CONTRACT_SIZE_UNAVAILABLE,
            `No per-instrument contract size available for ${trade.instrument} — cannot verify the per-trade risk controls (fail-closed)`,
            contextSnapshot,
            evaluatedAt,
          ),
          quoteRef: null,
        };
      }
      // Honest degradation: the controls cannot be verified without a
      // contract-size source; the unverified state is recorded, never hidden.
      appliedRules.push('MAX_TRADE_RISK:GEOMETRY_UNVERIFIED');
      appliedRules.push('LEVERAGE:GEOMETRY_UNVERIFIED');
      return { rejection: null, quoteRef: geometry.quoteRef };
    }
    if (!entry) {
      // contract size known but no usable entry (MARKET quote unavailable on
      // PAPER/DEMO) — the geometry stays unverified for the same reason.
      appliedRules.push('MAX_TRADE_RISK:GEOMETRY_UNVERIFIED');
      appliedRules.push('LEVERAGE:GEOMETRY_UNVERIFIED');
      return { rejection: null, quoteRef: geometry.quoteRef };
    }

    const stop = this.parseOrderDecimal(trade.stopLoss!, 'stopLoss');

    // ── maxTradeRiskPercent: risk at stop vs equity ───────────────────────
    // Price-distance × quantity × contractSize is denominated in the
    // instrument's QUOTE currency. Compare it with account equity only after
    // proving a deterministic conversion into the broker account currency.
    const normalizedInstrument = trade.instrument.trim().toUpperCase();
    if (!/^[A-Z]{6}$/.test(normalizedInstrument) || !/^[A-Z]{3}$/.test(accountCurrency)) {
      appliedRules.push('MAX_TRADE_RISK:CURRENCY_UNVERIFIED');
      return {
        rejection: await this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
          'Cannot prove FX base/quote and account-currency units for ' +
            trade.instrument +
            ' — rejecting (fail-closed)',
          contextSnapshot,
          evaluatedAt,
        ),
        quoteRef: geometry.quoteRef,
      };
    }
    const baseCurrency = normalizedInstrument.slice(0, 3);
    const quoteCurrency = normalizedInstrument.slice(3, 6);
    const riskAtStopQuote = entry.sub(stop).abs().mul(quantity).mul(contractSize);
    let riskAtStop: ExactDecimal;
    let notional: ExactDecimal;
    if (accountCurrency === quoteCurrency) {
      riskAtStop = riskAtStopQuote;
      notional = entry.mul(quantity).mul(contractSize);
    } else if (accountCurrency === baseCurrency) {
      // divUp is deliberate: safety ratios must never understate risk/leverage.
      riskAtStop = riskAtStopQuote.divUp(stop, 12);
      const notionalQuote = entry.mul(quantity).mul(contractSize);
      notional = notionalQuote.divUp(entry, 12);
    } else {
      // First reuse fresh same-broker evidence already persisted by the market
      // data collector. This avoids opening another cTrader spot subscription
      // in the critical pre-trade path. The resolver remains fail-closed: it
      // accepts only fresh direct/inverse or same-connection USD-bridge quotes.
      const cachedConversion = this.brokerFxConversion
        ? await this.brokerFxConversion.resolveCachedBid(
            session.brokerConnectionId,
            accountCurrency,
            quoteCurrency,
            new Date(evaluatedAt),
          )
        : null;
      const cachedBid = ExactDecimal.tryParse(cachedConversion?.rate ?? '');
      if (cachedConversion && cachedBid?.isPositive()) {
        riskAtStop = riskAtStopQuote.divUp(cachedBid, 12);
        const notionalQuote = entry.mul(quantity).mul(contractSize);
        notional = notionalQuote.divUp(cachedBid, 12);
        appliedRules.push(
          `MAX_TRADE_RISK:CURRENCY_CONVERTED:${cachedConversion.path.join('>')}:BROKER_NATIVE_CACHE`,
        );
      } else {
        // Existing direct broker quote remains the fallback authority. A BID
        // gives quote-currency units per one account-currency unit, so quote
        // risk/notional are divided by it conservatively (divUp).
        const conversionInstrument = `${accountCurrency}${quoteCurrency}`;
        let conversionQuote: Awaited<ReturnType<BrokerService['getCurrentPriceForConnection']>> =
          null;
        try {
          conversionQuote = await this.brokerService.getCurrentPriceForConnection(
            userId,
            session.brokerConnectionId,
            conversionInstrument,
            { propagateProviderError: true },
          );
        } catch {
          conversionQuote = null;
        }
        const conversionBid = ExactDecimal.tryParse(conversionQuote?.bid ?? '');
        const conversionTimestamp = conversionQuote?.timestamp
          ? new Date(conversionQuote.timestamp).getTime()
          : Number.NaN;
        const conversionAgeMs = Date.now() - conversionTimestamp;
        if (
          !conversionBid ||
          !conversionBid.isPositive() ||
          !Number.isFinite(conversionTimestamp) ||
          conversionAgeMs < -5_000 ||
          conversionAgeMs > 60_000
        ) {
          appliedRules.push('MAX_TRADE_RISK:CURRENCY_UNVERIFIED');
          return {
            rejection: await this.rejectAndRecord(
              userId,
              trade,
              RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
              `Account currency ${accountCurrency} matches neither leg of ${normalizedInstrument}; ` +
                `fresh broker conversion ${conversionInstrument} is unavailable — rejecting (fail-closed)`,
              contextSnapshot,
              evaluatedAt,
            ),
            quoteRef: geometry.quoteRef,
          };
        }
        riskAtStop = riskAtStopQuote.divUp(conversionBid, 12);
        const notionalQuote = entry.mul(quantity).mul(contractSize);
        notional = notionalQuote.divUp(conversionBid, 12);
        appliedRules.push(`MAX_TRADE_RISK:CURRENCY_CONVERTED:${conversionInstrument}`);
      }
    }
    const maxTradeRiskPercent = this.parseProfileDecimal(
      profile.maxTradeRiskPercent,
      'maxTradeRiskPercent',
    );
    if (!equity.isPositive()) {
      // Equity must be positive for the ratio; a non-positive equity fails
      // closed (it cannot represent verifiable account capacity).
      appliedRules.push('MAX_TRADE_RISK:EQUITY_UNAVAILABLE');
      return {
        rejection: await this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.ACCOUNT_STATE_UNAVAILABLE,
          'Account equity is not positive — cannot verify the per-trade risk percent (fail-closed)',
          contextSnapshot,
          evaluatedAt,
        ),
        quoteRef: geometry.quoteRef,
      };
    }
    const riskPercent = riskAtStop.divUp(equity, RISK_PERCENT_SCALE).mulByPowerOfTen(2);
    if (riskPercent.gt(maxTradeRiskPercent)) {
      appliedRules.push('MAX_TRADE_RISK');
      return {
        rejection: await this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.MAX_TRADE_RISK_EXCEEDED,
          `Risk at stop ${riskAtStop.toFixed(2)} is ${riskPercent.toFixed(2)}% of equity ` +
            `(${equity.toFixed(2)}) — exceeds the maxTradeRiskPercent limit (${maxTradeRiskPercent.toString()}%)`,
          contextSnapshot,
          evaluatedAt,
        ),
        quoteRef: geometry.quoteRef,
      };
    }
    const approvedLivePolicy = resolveApprovedLiveExecutionPolicy(
      profile,
      connection,
      accountCurrency,
    );
    if (approvedLivePolicy) {
      // Fresh geometry, exact account currency and the broker's native minimum are
      // required again; sizing evidence alone is not a risk grant.
      const brokerMinimumLots = geometry.instrumentSpec?.minLot;
      const result =
        brokerMinimumLots && riskAtStop.isPositive()
          ? evaluatePepperstoneLiveMicroRisk({
              equityUsd: equity.toString(),
              lots: quantity.toString(),
              brokerMinimumLots,
              grossRiskAtStopUsd: riskAtStop.toString(),
              approvedRiskPercent: approvedLivePolicy.maxTradeRiskPercent,
              approvedMaxLotsPerOrder: approvedLivePolicy.maxLotsPerOrder,
            })
          : null;
      if (!result?.allowed) {
        appliedRules.push('ACCOUNT_LIVE_RISK_POLICY:ALL_IN_RISK');
        return {
          rejection: await this.rejectAndRecord(
            userId,
            trade,
            RiskRejectionCode.MAX_TRADE_RISK_EXCEEDED,
            'Approved LIVE policy: cost-inclusive risk or broker minimum cannot be verified within the authorized limit',
            contextSnapshot,
            evaluatedAt,
          ),
          quoteRef: geometry.quoteRef,
        };
      }
      appliedRules.push('ACCOUNT_LIVE_RISK_POLICY:ALL_IN_RISK_OK');
    }
    appliedRules.push('MAX_TRADE_RISK:OK');

    // ── maxLeverageAllowed: EFFECTIVE ORDER LEVERAGE = notional / equity ──
    // notional above is already denominated in account currency.
    const effectiveLeverage = notional.divUp(equity, LEVERAGE_SCALE);
    const maxLeverage = this.parseProfileDecimal(
      String(profile.maxLeverageAllowed),
      'maxLeverageAllowed',
    );
    if (effectiveLeverage.gte(maxLeverage)) {
      appliedRules.push('LEVERAGE');
      return {
        rejection: await this.rejectAndRecord(
          userId,
          trade,
          RiskRejectionCode.LEVERAGE_EXCEEDED,
          `Effective order leverage ${effectiveLeverage.toFixed(2)} (notional ${notional.toFixed(2)} / ` +
            `equity ${equity.toFixed(2)}) has reached the maxLeverageAllowed limit (${profile.maxLeverageAllowed})`,
          contextSnapshot,
          evaluatedAt,
        ),
        quoteRef: geometry.quoteRef,
      };
    }
    appliedRules.push('LEVERAGE:OK');

    return { rejection: null, quoteRef: geometry.quoteRef };
  }

  // ─── Step 8: RiskGrant issuance (#301) ─────────────────────────────────────

  /**
   * Build the canonical digests + authority binding and issue the durable
   * grant through RiskGrantService. Returns the grantId. Any failure throws —
   * the caller rejects (no APPROVED without a durable grant).
   */
  private async issueAuthorityGrant(
    userId: string,
    trade: ProposedTrade,
    profile: RiskProfile,
    session: TradingSession,
    connection: BrokerConnection,
    issuedAt: Date,
    validatedOrder: ValidatedOrder,
    quoteRef: Record<string, unknown> | null,
    liveSnapshot: {
      id: string;
      generation: number;
      observedAt: Date;
      currency: string;
      logicalAccountKey: string;
    } | null,
    rebindConfirmationId?: string,
  ): Promise<string> {
    // Digest of the ProposedTrade MATERIAL fields (issue #301): the exact
    // signal content this approval was derived from.
    const signalPayloadDigest = await digestCanonicalPayload({
      instrument: trade.instrument,
      direction: trade.direction,
      requestedLotSize: normalizeDecimalStringForDigest(trade.requestedLotSize),
      entryPrice: normalizeDecimalStringForDigest(trade.entryPrice),
      stopLoss: normalizeDecimalStringForDigest(trade.stopLoss),
      takeProfit: normalizeDecimalStringForDigest(trade.takeProfit),
      marketRegime: trade.regime ?? null,
      strategyTimeframe: trade.strategyTimeframe ?? null,
      sessionId: session.id,
      brokerConnectionId: session.brokerConnectionId,
    });

    // The EXACT validated order payload (immutable after issuance). MARKET
    // is the only order type this pipeline produces today; the requested
    // price is null for market entries.
    const orderPayload: AuthoritativeOrderPayload = {
      instrument: validatedOrder.instrument,
      direction: validatedOrder.direction,
      quantity: normalizeDecimalStringForDigest(validatedOrder.lotSize) ?? validatedOrder.lotSize,
      orderType: 'MARKET',
      requestedPrice: isMarketEntryPrice(validatedOrder.entryPrice)
        ? null
        : normalizeDecimalStringForDigest(validatedOrder.entryPrice),
      stopLoss: normalizeDecimalStringForDigest(validatedOrder.stopLoss),
      takeProfit: normalizeDecimalStringForDigest(validatedOrder.takeProfit),
      marketRegime: trade.regime ?? null,
      strategyTimeframe: validatedOrder.strategyTimeframe ?? null,
    };

    // Digest of the validated order — covers the material execution fields
    // including trailingStopPips + idempotencyKey (per issue #301).
    const orderPayloadDigest = await digestCanonicalPayload({
      instrument: orderPayload.instrument,
      direction: orderPayload.direction,
      quantity: orderPayload.quantity,
      entryPrice: orderPayload.requestedPrice,
      stopLoss: orderPayload.stopLoss,
      takeProfit: orderPayload.takeProfit,
      trailingStopPips: normalizeDecimalStringForDigest(validatedOrder.trailingStopPips),
      idempotencyKey: validatedOrder.idempotencyKey,
      marketRegime: orderPayload.marketRegime,
      strategyTimeframe: orderPayload.strategyTimeframe,
    });

    // RiskProfile binding: the profile has no version column — bind the id +
    // a content digest of the risk-relevant fields (normalized decimals).
    const riskProfileHash = await digestCanonicalPayload({
      maxDailyLossPercent: normalizeDecimalStringForDigest(profile.maxDailyLossPercent),
      maxDrawdownPercent: normalizeDecimalStringForDigest(profile.maxDrawdownPercent),
      maxPositionSizeLot: normalizeDecimalStringForDigest(profile.maxPositionSizeLot),
      minStopLossPips: normalizeDecimalStringForDigest(profile.minStopLossPips),
      allowedInstruments: profile.allowedInstruments ?? null,
      maxVolatilityScore: normalizeDecimalStringForDigest(profile.maxVolatilityScore),
      rejectLowLiquidity: profile.rejectLowLiquidity,
      maxTradeRiskPercent: normalizeDecimalStringForDigest(profile.maxTradeRiskPercent),
      maxLeverageAllowed: profile.maxLeverageAllowed,
      allowedTradingModes: profile.allowedTradingModes,
      killSwitchActive: profile.killSwitchActive,
    });

    // User trading-authority generation (issue #300): read the per-user
    // monotonic row; absent row = never bumped = generation 1. (There is no
    // bump service yet — reading the row binds the real value the day one
    // lands, and the session generation binding above covers session-level
    // authority in the meantime.)
    // Round 6 (#300): delegated to the server-authoritative
    // TradingAuthorityService — fail-closed (an unavailable authority store
    // can NEVER be equivalent to generation 1).
    const authorityGeneration = await this.readUserAuthorityGeneration(userId);

    // Round 6 (#363): shared cross-replica control-plane revisions observed
    // at issuance. A failed shared store fails NEW exposure CLOSED (§16) —
    // a stale replica must never execute against newer policy.
    let tradingPolicyRevision: number | null = null;
    let providerVerificationRevision: number | null = null;
    let executionControlRevision: number | null = null;
    try {
      tradingPolicyRevision =
        await this.sharedControlRevisionService.getCurrentTradingPolicyRevision();
      providerVerificationRevision =
        await this.sharedControlRevisionService.getCurrentProviderVerificationRevision();
      executionControlRevision =
        await this.sharedControlRevisionService.getCurrentExecutionControlRevision();
    } catch (err) {
      throw new Error(
        `Shared control-plane revision read failed — NEW exposure fails closed: ${(err as Error).message}`,
      );
    }

    const { grant } = await this.riskGrantService.issueGrant({
      userId,
      signalId: trade.signalId,
      signalPayloadDigest,
      sessionId: session.id,
      sessionGeneration: session.authorityGeneration,
      executionMode: session.executionMode,
      brokerConnectionId: session.brokerConnectionId,
      // Read-only from the EXACT session-bound connection (never discovered).
      // Round 6 (#21) PARTIAL: no per-provider verification evidence
      // fingerprint is persisted on the connection today — bound null rather
      // than fabricated; the shared provider-verification REVISION is bound
      // below and the LIVE verification gates fail closed independently.
      providerBrokerIdentity: connection.providerBrokerIdentity ?? null,
      providerVerificationFingerprint: null,
      riskProfileId: profile.id,
      // Round 6 (#15): the durable monotonic risk-profile revision.
      riskProfileVersion: profile.revision ?? null,
      riskProfileHash,
      // Round 6 (#297/#312): snapshot authority binding — LIVE NEW-exposure
      // carries the durable accepted snapshot (non-null); PAPER/DEMO paths
      // without snapshot provenance bind null explicitly (never fabricated).
      accountSnapshotId: liveSnapshot?.id ?? null,
      accountSnapshotGeneration: liveSnapshot?.generation ?? null,
      accountSnapshotObservedAt: liveSnapshot?.observedAt ?? null,
      authorityGeneration,
      // Round 6 (#299/#15): the risk-profile revision doubles as the
      // kill-switch generation (bumped atomically on kill-switch changes and
      // material edits — a boolean flip can never resurrect old grants).
      killSwitchGeneration: profile.revision ?? null,
      executionControlRevision,
      // Round 6 (#363): shared cross-replica control-plane revisions.
      tradingPolicyRevision,
      providerVerificationRevision,
      // #361 fencing: the credential generation observed at issuance — any
      // rotation between approval and dispatch blocks NEW exposure at the
      // final boundary.
      credentialGeneration: connection.credentialGeneration ?? null,
      orderPayloadDigest,
      orderPayload,
      quoteRef,
      issuedAt,
      // Round 7 (SEMI_AUTO confirm-path P0 fix): carry the user's existing
      // one-time confirmation over to the fresh grant (see
      // RiskGrantService.issueGrant).
      rebindConfirmationId,
    });

    return grant.id;
  }

  private async readUserAuthorityGeneration(userId: string): Promise<number> {
    // Round 6 (#300): delegated to the server-authoritative
    // TradingAuthorityService (fail-closed guarded seeding, atomic monotonic
    // CAS bumps, audited reason codes, optional transactional EntityManager).
    // An unavailable authority store is NEVER equivalent to generation 1.
    return this.tradingAuthorityService.getCurrentGeneration(userId);
  }

  // ─── Step 3b: monotonic peak equity (#317) ─────────────────────────────────

  /**
   * Maintain the session's peak equity MONOTONICALLY with a guarded CAS write:
   *
   *   UPDATE trading_sessions
   *      SET peak_equity = :fresh
   *    WHERE id = :id AND (peak_equity IS NULL OR peak_equity <= :fresh)
   *
   * Zero affected rows means a concurrent writer already persisted a HIGHER
   * peak (or this fresh value is not a new peak) — the row is reloaded and
   * the persisted peak is used. The returned peak is therefore never below
   * the persisted monotonic maximum, and drawdown is always measured from
   * the true running peak — never from a stale or writable race loser.
   */
  private async maintainMonotonicPeak(
    sessionId: string,
    freshEquity: ExactDecimal,
  ): Promise<ExactDecimal> {
    const fresh = freshEquity.toString();
    const result = await this.sessionRepo
      .createQueryBuilder()
      .update()
      .set({ peakEquity: fresh })
      .where('id = :id AND (peak_equity IS NULL OR peak_equity <= :fresh)', {
        id: sessionId,
        fresh,
      })
      .execute();
    const affected = (result as { affected?: number }).affected ?? 0;
    if (affected > 0) {
      return freshEquity;
    }
    // Lost the CAS (a higher peak persisted concurrently, or fresh is not a
    // new peak) — reload and use the persisted monotonic peak.
    const reloaded = await this.sessionRepo.findOne({ where: { id: sessionId } });
    const persisted = reloaded ? this.parseSessionDecimal(reloaded.peakEquity) : null;
    if (persisted && persisted.gte(freshEquity)) {
      return persisted;
    }
    // Row unreadable/vanished — fresh is the only known truth; never lower.
    return freshEquity;
  }

  // ─── Public utility methods ───────────────────────────────────────────────

  /**
   * Create a deterministic JSON snapshot of the risk-relevant fields of a
   * RiskProfile for storage in TradingSession.riskProfileSnapshot.
   *
   * Sprint 32: the snapshot represents the risk configuration that governed a
   * session at creation/start time. Future Risk Profile edits must not rewrite
   * history — the snapshot is immutable once stored.
   *
   * The snapshot contains ONLY risk configuration — no credentials, tokens,
   * encrypted broker secrets, or unrelated PII. The structure is a plain JSON
   * object (no methods/classes) so it serializes deterministically to the
   * jsonb column.
   */
  createRiskProfileSnapshot(profile: RiskProfile): Record<string, unknown> {
    return {
      // Account-level limits
      maxDailyLossPercent: profile.maxDailyLossPercent,
      maxDrawdownPercent: profile.maxDrawdownPercent,
      // Position-level monetary limits (position COUNT is unbounded)
      maxPositionSizeLot: profile.maxPositionSizeLot,
      minStopLossPips: profile.minStopLossPips,
      // Instrument / volatility controls
      allowedInstruments: profile.allowedInstruments,
      maxVolatilityScore: profile.maxVolatilityScore,
      rejectLowLiquidity: profile.rejectLowLiquidity,
      // Sprint 29 onboarding risk controls
      maxTradeRiskPercent: profile.maxTradeRiskPercent,
      maxLeverageAllowed: profile.maxLeverageAllowed,
      allowedTradingModes: profile.allowedTradingModes,
      // Kill switch state at session start
      killSwitchActive: profile.killSwitchActive,
      // Snapshot metadata (NOT the profile's internal id/userId — those are on
      // the session already; we only store risk configuration here)
      snapshotVersion: 1,
      snapshotCreatedAt: new Date().toISOString(),
    };
  }

  /**
   * Check if the kill switch is active for a user.
   * Safe to call frequently — only reads the cached profile.
   */
  async isKillSwitchActive(userId: string): Promise<boolean> {
    const profile = await this.profileRepo.findOne({ where: { userId } });
    return profile?.killSwitchActive ?? false;
  }

  /**
   * Check if the user has an active broker connection.
   */
  async hasBrokerConnection(userId: string): Promise<boolean> {
    return this.brokerService.hasActiveConnection(userId);
  }

  /**
   * Check daily loss limit breach (informational status query — the risk
   * PIPELINE is the enforcement boundary and fails closed; this method
   * reports false when the state cannot be determined).
   *
   * Round 5 (#313/#317): EXACT decimals + the session opening-balance
   * baseline (same arithmetic as the pipeline's Step 3a).
   */
  async hasDailyLossLimitBreached(userId: string, brokerConnectionId?: string): Promise<boolean> {
    try {
      const profile = await this.getOrCreateProfile(userId);
      const authority = await this.sessionResolution.resolveActiveSessionAuthority(
        userId,
        brokerConnectionId ? { brokerConnectionId } : undefined,
      );
      const session = await this.sessionRepo.findOne({
        where: { id: authority.sessionId, userId },
      });
      if (!session) return false;

      const openingBalance = this.parseSessionDecimal(session.openingBalance);

      // Issue #43: informational status must use the same exact,
      // logical-account + account-currency scoped measurement as the
      // enforcement path. Never raw-sum another broker account or currency.
      const connection = await this.brokerService.findConnectionById(
        session.brokerConnectionId,
        userId,
      );
      if (connection.status !== BrokerConnectionStatus.CONNECTED) return false;

      const accountState = await this.brokerService.getBrokerAccountState(connection.id);
      const logicalAccountKey = connection.logicalAccountKey?.trim() || null;
      const accountCurrency = accountState?.currency?.trim() || null;
      if (!logicalAccountKey || !accountCurrency) return false;

      const scope = {
        userId,
        brokerConnectionId: connection.id,
        logicalAccountKey,
        currency: accountCurrency,
        accountType: connection.accountType,
      };
      const q = (sql: string, values: any[]) => this.profileRepo.manager.query(sql, values);
      const policy = await readAccountDailyLossPolicy(q, scope);
      if (policy.mode === 'DISABLED') return false;
      const exact =
        policy.persisted || policy.resetAt
          ? await readScopedLossAfterReset(q, scope, policy.resetAt)
          : await this.dailyRiskPeriod.getTodayRealisedLossExact({
              userId,
              logicalAccountKey,
              accountCurrency,
              ...(policy.persisted || policy.resetAt || connection.accountType === BrokerMode.LIVE
                ? { ownerResetAt: policy.resetAt }
                : {}),
            });
      const todayLoss = ExactDecimal.tryParse(exact?.total ?? '');
      if (!exact?.complete || !todayLoss?.isNegative()) return false;
      const approved = resolveApprovedLiveExecutionPolicy(profile, connection, accountCurrency);
      const explicitLive =
        connection.accountType === BrokerMode.LIVE && (policy.persisted || policy.resetAt);
      if (!explicitLive && !openingBalance?.isPositive()) return false;
      const maxLossAmount = accountDailyLossCap(
        policy,
        explicitLive ? await readLiveDailyLossEquity(q, scope) : openingBalance!,
        approved?.maxDailyLossPercent ??
          (explicitLive ? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT : profile.maxDailyLossPercent),
        accountCurrency,
      );
      return todayLoss.abs().gte(maxLossAmount);
    } catch {
      // Informational query only — the pipeline rejects fail-closed on the
      // same conditions; this method never drives an approval.
      return false;
    }
  }

  // ─── Profile management ───────────────────────────────────────────────────

  async getOrCreateProfile(userId: string): Promise<RiskProfile> {
    const existing = await this.profileRepo.findOne({ where: { userId } });
    if (existing) return existing;

    const profile = this.profileRepo.create({ userId });
    return this.profileRepo.save(profile);
  }

  /**
   * Privileged, release-gated approval of the exact acknowledged account proposal.
   * Does not start a session, place an order, alter broker authority or reset a loss period.
   */
  async approveAccountLiveRiskPolicy(adminUserId: string, dto: ApproveAccountLiveRiskPolicyDto) {
    // Disabled by default. The release operator must pin the independently
    // reviewed proposal fingerprint, which includes exact owner/account/revision.
    if (
      process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED !== 'enabled' ||
      process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT !== dto.reviewFingerprint ||
      !/^[a-f0-9]{64}$/.test(dto.reviewFingerprint)
    ) {
      throw new ForbiddenException(
        'LIVE risk policy approval is not enabled for this reviewed proposal',
      );
    }
    return this.commitAccountLiveRiskPolicy(adminUserId, dto);
  }

  /** Owner authorization is distinct from the legacy privileged override.
   * It keeps profile/broker risk ceilings and never starts a session.
   * The authenticated principal, not a body-supplied user ID, owns the request.
   */
  async authorizeAccountLiveRiskPolicy(userId: string, dto: AuthorizeAccountLiveRiskPolicyDto) {
    let proposal: ReviewableLiveRiskProposal | null;
    try {
      proposal = readReviewableLiveRiskProposal(normalizeLiveRiskProposal(dto));
    } catch {
      throw new BadRequestException('Invalid risk settings or missing exact risk acknowledgment');
    }
    if (
      !proposal ||
      dto.acknowledgeRisk !== true ||
      !Number.isSafeInteger(dto.expectedProfileRevision) ||
      dto.expectedProfileRevision < 1
    ) {
      throw new BadRequestException(
        'Complete acknowledged risk settings and current profile revision required',
      );
    }
    return this.commitAccountLiveRiskPolicy(
      userId,
      {
        userId,
        brokerConnectionId: dto.brokerConnectionId,
        expectedProfileRevision: dto.expectedProfileRevision,
      },
      proposal,
    );
  }

  private async commitAccountLiveRiskPolicy(
    actorUserId: string,
    dto: Omit<ApproveAccountLiveRiskPolicyDto, 'reviewFingerprint'> & {
      reviewFingerprint?: string;
    },
    ownerProposal?: ReviewableLiveRiskProposal,
  ) {
    if (ownerProposal && actorUserId !== dto.userId) {
      throw new ForbiddenException('Only the account owner may authorize these settings');
    }
    const connection = await this.brokerService.findConnectionById(
      dto.brokerConnectionId,
      dto.userId,
    );
    if (
      !connection.logicalAccountKey ||
      connection.accountType !== BrokerMode.LIVE ||
      connection.brokerId !== 'pepperstone-ctrader' ||
      connection.providerBrokerIdentity !== 'pepperstone' ||
      connection.accountCurrency !== 'USD' ||
      connection.status !== BrokerConnectionStatus.CONNECTED ||
      !connection.liveTradingEnabled ||
      !this.brokerService.isConnectionExecutable(connection)
    ) {
      throw new ForbiddenException('Exact eligible LIVE broker account required');
    }
    // A recent health check may carry balances but no native position count.
    // Refresh that incomplete observation just as we refresh a missing or stale one.
    const missingNativeCount = new Error('Broker snapshot lacks native position count');
    const readSnapshot = async () => {
      const snapshot = await this.brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure(
        connection.id,
      );
      if (ownerProposal && snapshot.openPositionsCount == null) throw missingNativeCount;
      return snapshot;
    };
    // Never refresh malformed financial evidence into an authorization.
    const canRefresh = (error: unknown) =>
      !!ownerProposal &&
      (error === missingNativeCount ||
        (error instanceof SnapshotNotFreshError &&
          (error.failure.code === 'SNAPSHOT_STALE' || error.failure.code === 'SNAPSHOT_MISSING')));
    let refreshSnapshot = false;
    if (ownerProposal) {
      try {
        await readSnapshot();
      } catch (error) {
        if (!canRefresh(error)) throw error;
        refreshSnapshot = true;
      }
    }
    const proveNative = async (refresh: boolean) => {
      const proof = refresh
        ? await this.brokerService.readLivePolicyNativeExposure(connection.id, dto.userId, true)
        : await this.brokerService.readLivePolicyNativeExposure(connection.id, dto.userId);
      if (proof.positionCount !== 0 || proof.pendingOrderCount !== 0) {
        throw new ConflictException(
          'LIVE risk policy approval requires verified quiescent broker state',
        );
      }
      return proof;
    };
    let observation = await proveNative(refreshSnapshot);
    let snapshot;
    try {
      try {
        snapshot = await readSnapshot();
      } catch (error) {
        if (refreshSnapshot || !canRefresh(error)) throw error;
        // A previously fresh snapshot can cross the limit during the native read.
        observation = await proveNative(true);
        snapshot = await readSnapshot();
      }
    } catch (error) {
      if (
        ownerProposal &&
        (error instanceof SnapshotNotFreshError || error === missingNativeCount)
      ) {
        throw new ConflictException('Fresh broker account evidence could not be verified');
      }
      throw error;
    }
    if (
      observation.connection.id !== connection.id ||
      observation.connection.logicalAccountKey !== connection.logicalAccountKey ||
      observation.connection.credentialGeneration !== connection.credentialGeneration ||
      snapshot.currency !== 'USD' ||
      snapshot.openPositionsCount !== 0 ||
      !snapshot.leverage ||
      snapshot.leverage !== connection.accountLeverage ||
      !ExactDecimal.tryParse(snapshot.equity ?? '')?.isPositive()
    ) {
      throw new ConflictException(
        'LIVE risk policy approval requires verified quiescent broker state',
      );
    }
    const result = await this.profileRepo.manager.transaction(async (em) => {
      const profile = await em.getRepository(RiskProfile).findOne({
        where: { userId: dto.userId },
        lock: { mode: 'pessimistic_write' },
      });
      const currentConnection = await em.getRepository(BrokerConnection).findOne({
        where: { id: connection.id, userId: dto.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !profile ||
        profile.revision !== dto.expectedProfileRevision ||
        !profile.riskAcknowledgementAccepted ||
        !currentConnection ||
        currentConnection.deletedAt ||
        currentConnection.logicalAccountKey !== connection.logicalAccountKey ||
        currentConnection.credentialGeneration !== connection.credentialGeneration ||
        currentConnection.accountLeverage !== snapshot.leverage ||
        !currentConnection.liveTradingEnabled ||
        currentConnection.status !== BrokerConnectionStatus.CONNECTED ||
        !this.brokerService.isConnectionExecutable(currentConnection)
      ) {
        throw new ConflictException('LIVE risk policy review authority changed');
      }
      const budget = await em.getRepository(CapitalBudget).findOne({
        where: { userId: dto.userId, logicalAccountKey: connection.logicalAccountKey! },
        lock: { mode: 'pessimistic_write' },
      });
      const proposal =
        ownerProposal ?? readReviewableLiveRiskProposal(budget?.liveRiskPolicyProposal);
      if (!proposal || budget?.accountCurrency !== 'USD') {
        throw new BadRequestException('Complete acknowledged account proposal required');
      }
      const fingerprint = liveRiskProposalFingerprint(
        {
          userId: dto.userId,
          connectionId: connection.id,
          logicalAccountKey: connection.logicalAccountKey!,
          profileRevision: profile.revision,
        },
        proposal,
      );
      if (ownerProposal) {
        // Concurrency is an owner-selected limit within the platform ceiling.
        // All other profile, broker and currency-exposure ceilings still apply.
        const ceiling = currentLiveRiskPolicy(profile);
        if (
          ExactDecimal.parse(proposal.maxTradeRiskPercent).gt(
            ExactDecimal.parse(ceiling.maxTradeRiskPercent),
          ) ||
          ExactDecimal.parse(proposal.maxDailyLossPercent).gt(
            ExactDecimal.parse(ceiling.maxDailyLossPercent),
          ) ||
          proposal.maxEffectiveLeverage >
            Math.min(ceiling.maxEffectiveLeverage, snapshot.leverage!) ||
          proposal.currencyExposureReducePercent > M1_ALIGNED_CURRENCY_REDUCE_PERCENT ||
          proposal.currencyExposureBlockPercent > M1_ALIGNED_CURRENCY_BLOCK_PERCENT ||
          (proposal.maxConcurrentPositions ?? 1) > LIVE_CONCURRENT_POSITIONS_CEILING
        ) {
          throw new BadRequestException(
            'Selected settings exceed current platform, profile or verified broker limits',
          );
        }
      } else if (fingerprint !== dto.reviewFingerprint) {
        throw new ConflictException('Reviewed proposal changed');
      }
      const busy = await em.query(
        `SELECT 1 WHERE
         EXISTS (SELECT 1 FROM trading.trading_sessions WHERE user_id=$1 AND status<>'ENDED')
         OR EXISTS (SELECT 1 FROM trading.trades WHERE user_id=$1 AND broker_connection_id=$2 AND status IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
         OR EXISTS (SELECT 1 FROM trading.orders o LEFT JOIN trading.trades t ON t.id=o.trade_id
           WHERE o.broker_connection_id=$2 AND o.status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
           AND (t.id IS NULL OR t.status<>'CLOSED'))
         OR EXISTS (SELECT 1 FROM trading.trade_intents WHERE user_id=$1 AND broker_connection_id=$2 AND status='CREATED' AND expires_at>NOW())`,
        [dto.userId, connection.id],
      );
      if (busy.length !== 0)
        throw new ConflictException('End trading and settle all positions/orders before approval');
      const {
        currencyExposureReducePercent,
        currencyExposureBlockPercent,
        acknowledgeRisk,
        ...policy
      } = proposal;
      void acknowledgeRisk;
      const nextRevision = profile.revision + 1;
      const record = {
        brokerConnectionId: connection.id,
        logicalAccountKey: connection.logicalAccountKey,
        profileRevision: nextRevision,
        policy,
        currencyExposureReducePercent,
        currencyExposureBlockPercent,
        approvedBy: actorUserId,
        authorizationKind: ownerProposal ? 'OWNER_SELF_SERVICE' : 'ADMIN_REVIEW',
        approvedAt: new Date().toISOString(),
        reviewFingerprint: fingerprint,
      };
      // Validate the exact record as consumed by all execution stages BEFORE persistence.
      const resolved = resolveApprovedLiveExecutionPolicy(
        { ...profile, revision: nextRevision, approvedLiveRiskPolicy: record },
        currentConnection,
        snapshot.currency!,
      );
      if (!resolved) throw new ConflictException('Approved policy scope could not be established');
      profile.approvedLiveRiskPolicy = record;
      await em.getRepository(RiskProfile).save(profile);
      await this.bumpProfileRevisionAndAuthority(em, dto.userId, 'RISK_PROFILE_MATERIAL_EDIT');
      if (ownerProposal) {
        // Keep the saved selections and executable authority in one atomic transaction.
        budget!.liveRiskPolicyProposal = { ...ownerProposal };
        await em.getRepository(CapitalBudget).save(budget!);
        await this.auditService.logInTransaction(
          {
            actorUserId,
            action: AuditAction.RISK_PROFILE_UPDATED,
            resourceType: 'RiskProfile',
            resourceId: profile.id,
            metadata: {
              event: 'ACCOUNT_LIVE_RISK_POLICY_OWNER_AUTHORIZED',
              brokerConnectionId: connection.id,
              policy: resolved,
              acknowledgedRisk: true,
              reviewFingerprint: fingerprint,
            },
          },
          em,
        );
      }
      return { policy: resolved, profileId: profile.id, reviewFingerprint: fingerprint };
    });
    if (!ownerProposal)
      await this.auditService.log({
        actorUserId,
        action: AuditAction.RISK_PROFILE_UPDATED,
        resourceType: 'RiskProfile',
        resourceId: result.profileId,
        metadata: {
          event: 'ACCOUNT_LIVE_RISK_POLICY_APPROVED',
          targetUserId: dto.userId,
          brokerConnectionId: connection.id,
          policy: result.policy,
          reviewFingerprint: result.reviewFingerprint,
        },
      });
    return {
      approvedPolicy: result.policy,
      reviewFingerprint: result.reviewFingerprint,
      sessionStarted: false,
    };
  }

  /** Owner may revoke the exact approval without a release flag. No session is started. */
  async revokeAccountLiveRiskPolicy(userId: string, dto: RevokeAccountLiveRiskPolicyDto) {
    if (dto.acknowledgeReturnToBaseline !== true)
      throw new BadRequestException('Explicit return-to-baseline acknowledgement required');
    const connection = await this.brokerService.findConnectionById(dto.brokerConnectionId, userId);
    const result = await this.profileRepo.manager.transaction(async (em) => {
      const profile = await em.getRepository(RiskProfile).findOne({
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      const record = profile?.approvedLiveRiskPolicy;
      if (
        !profile ||
        profile.revision !== dto.expectedProfileRevision ||
        !record ||
        !connection.logicalAccountKey ||
        record.brokerConnectionId !== connection.id ||
        record.logicalAccountKey !== connection.logicalAccountKey
      ) {
        throw new ConflictException(
          'Exact approved account policy or current revision unavailable',
        );
      }
      const busy = await em.query(
        `SELECT 1 WHERE
         EXISTS (SELECT 1 FROM trading.trading_sessions WHERE user_id=$1 AND status<>'ENDED')
         OR EXISTS (SELECT 1 FROM trading.trades WHERE user_id=$1 AND broker_connection_id=$2 AND status IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
         OR EXISTS (SELECT 1 FROM trading.orders o LEFT JOIN trading.trades t ON t.id=o.trade_id
           WHERE o.broker_connection_id=$2 AND o.status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
           AND (t.id IS NULL OR t.status<>'CLOSED'))
         OR EXISTS (SELECT 1 FROM trading.trade_intents WHERE user_id=$1 AND broker_connection_id=$2 AND status='CREATED' AND expires_at>NOW())`,
        [userId, connection.id],
      );
      if (busy.length)
        throw new ConflictException(
          'End trading and settle local positions/orders before revocation',
        );
      await em.getRepository(RiskProfile).save({ id: profile.id, approvedLiveRiskPolicy: null });
      await this.bumpProfileRevisionAndAuthority(em, userId, 'RISK_PROFILE_MATERIAL_EDIT');
      return { profileId: profile.id, revoked: true, sessionStarted: false };
    });
    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_PROFILE_UPDATED,
      resourceType: 'RiskProfile',
      resourceId: result.profileId,
      metadata: { event: 'ACCOUNT_LIVE_RISK_POLICY_REVOKED', brokerConnectionId: connection.id },
    });
    return { revoked: result.revoked, sessionStarted: result.sessionStarted };
  }

  async updateProfile(userId: string, dto: UpdateRiskProfileDto): Promise<RiskProfile> {
    const profile = await this.getOrCreateProfile(userId);

    if (dto.maxDailyLossPercent !== undefined)
      profile.maxDailyLossPercent = dto.maxDailyLossPercent.toFixed(2);
    if (dto.maxDrawdownPercent !== undefined)
      profile.maxDrawdownPercent = dto.maxDrawdownPercent.toFixed(2);
    // dto.maxOpenTrades is a legacy compatibility input and intentionally has
    // no effect: concurrent position count is unbounded.
    if (dto.maxPositionSizeLot !== undefined)
      profile.maxPositionSizeLot = dto.maxPositionSizeLot.toFixed(4);
    if (dto.minStopLossPips !== undefined) profile.minStopLossPips = dto.minStopLossPips.toFixed(2);
    if (dto.allowedInstruments !== undefined) profile.allowedInstruments = dto.allowedInstruments;
    if (dto.maxVolatilityScore !== undefined)
      profile.maxVolatilityScore = dto.maxVolatilityScore.toFixed(2);
    if (dto.rejectLowLiquidity !== undefined) profile.rejectLowLiquidity = dto.rejectLowLiquidity;

    // Sprint 29: new onboarding fields
    if (dto.maxTradeRiskPercent !== undefined)
      profile.maxTradeRiskPercent = dto.maxTradeRiskPercent.toFixed(2);
    if (dto.maxLeverageAllowed !== undefined) profile.maxLeverageAllowed = dto.maxLeverageAllowed;
    if (dto.allowedTradingModes !== undefined)
      profile.allowedTradingModes = dto.allowedTradingModes;

    // Sprint 29: risk acknowledgement — only record when transitioning to true
    const wasAccepted = profile.riskAcknowledgementAccepted;
    if (dto.riskAcknowledgementAccepted !== undefined) {
      profile.riskAcknowledgementAccepted = dto.riskAcknowledgementAccepted;
      if (dto.riskAcknowledgementAccepted && !wasAccepted) {
        profile.riskAcknowledgementAcceptedAt = new Date();
      }
    }

    // Round 6 (#15/#2): material risk-policy edits advance the durable
    // risk-profile revision + TradingAuthorityGeneration and invalidate the
    // user's NEW-exposure authority ATOMICALLY WITH the edit. Display-only
    // edits (outside the material set below) do not bump.
    const materialFields: (keyof UpdateRiskProfileDto)[] = [
      'maxDailyLossPercent',
      'maxDrawdownPercent',
      'maxPositionSizeLot',
      'minStopLossPips',
      'maxVolatilityScore',
      'rejectLowLiquidity',
      'allowedInstruments',
      'maxTradeRiskPercent',
      'maxLeverageAllowed',
      'allowedTradingModes',
      'riskAcknowledgementAccepted',
    ];
    const materialChange = materialFields.some((field) => dto[field] !== undefined);

    // A generic profile edit must not overwrite the server-approved record or
    // roll back a newer revision loaded by a concurrent approval. Save only
    // the fields explicitly submitted by this endpoint.
    const profileUpdate: Partial<RiskProfile> = { id: profile.id, userId };
    for (const field of materialFields) {
      if (dto[field] !== undefined) {
        (profileUpdate as Record<string, unknown>)[field] = profile[field as keyof RiskProfile];
      }
    }
    if (dto.riskAcknowledgementAccepted === true && !wasAccepted) {
      profileUpdate.riskAcknowledgementAcceptedAt = profile.riskAcknowledgementAcceptedAt;
    }
    await this.profileRepo.manager.transaction(async (em) => {
      await em.getRepository(RiskProfile).save(profileUpdate);
      if (materialChange) {
        await this.bumpProfileRevisionAndAuthority(em, userId, 'RISK_PROFILE_MATERIAL_EDIT');
      }
    });

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_PROFILE_UPDATED,
      resourceType: 'RiskProfile',
      resourceId: profile.id,
      metadata: { changes: dto },
    });

    // Sprint 29: separate audit for risk acknowledgement acceptance
    if (dto.riskAcknowledgementAccepted && !wasAccepted) {
      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.RISK_ACKNOWLEDGEMENT_ACCEPTED,
        resourceType: 'RiskProfile',
        resourceId: profile.id,
        metadata: { acceptedAt: profile.riskAcknowledgementAcceptedAt },
      });
    }

    return profile;
  }

  async toggleKillSwitch(
    userId: string,
    active: boolean,
    reason?: string,
    ipAddress?: string,
  ): Promise<RiskProfile> {
    // Round 6 (#299/#4): the kill-switch fact, the monotonic risk-profile
    // revision (the kill-switch generation), the TradingAuthorityGeneration
    // bump, and the NEW-exposure authority invalidation (ACTIVE grants +
    // PENDING confirmations) ALL commit in ONE transaction. Turning the
    // switch OFF advances authority AGAIN — a boolean flip can never
    // resurrect pre-switch grants (G1 → kill ON → G2 → kill OFF → G3:
    // G1 stays dead).
    const profile = await this.profileRepo.manager.transaction(async (em) => {
      const profiles = em.getRepository(RiskProfile);
      let row = await profiles.findOne({ where: { userId } });
      if (!row) row = profiles.create({ userId });
      row.killSwitchActive = active;
      row.killSwitchReason = reason ?? null;
      // Never save a stale revision or approval record during an emergency edit.
      const saved = await profiles.save({
        id: row.id,
        userId,
        killSwitchActive: row.killSwitchActive,
        killSwitchReason: row.killSwitchReason,
      });
      if (!row.id) row.id = saved.id;

      await this.bumpProfileRevisionAndAuthority(em, userId, 'KILL_SWITCH_TOGGLED');
      if (active && this.managedEmergencyTargets)
        await this.managedEmergencyTargets.captureWithinTransaction(em, userId);

      return row;
    });

    // Audits follow the durable write (failure never rolls back authority).
    await this.auditService.log({
      actorUserId: userId,
      action: active
        ? AuditAction.RISK_KILL_SWITCH_ACTIVATED
        : AuditAction.RISK_KILL_SWITCH_DEACTIVATED,
      resourceType: 'RiskProfile',
      resourceId: profile.id,
      ipAddress,
      metadata: { active, reason },
      severity: active ? AuditSeverity.WARNING : AuditSeverity.INFO,
    });

    this.logger.log(
      `Kill switch ${active ? 'ACTIVATED' : 'DEACTIVATED'} for user ${userId}. Reason: ${reason ?? 'none'}`,
    );

    // ── Round 6 §17 — the FOURTH STOP LEVEL: on ACTIVATION the kill switch
    // EMERGENCY-FLATTENS every OPEN position of the user (control-exempt,
    // market-safety-exempt CLOSE_POSITION operations through the §14
    // serialized close path). The durable authority already stands — a
    // flatten failure NEVER rolls it back; per-trade outcomes are audited
    // honestly and reconciliation converges unknowns. Deactivation NEVER
    // re-opens positions (only new decisions can, after re-validation).
    // Round 7 (P1 — durable flatten): the flatten is enqueued as a DURABLE
    // BullMQ job (crash-surviving, retrying) before the in-process fast
    // path runs — a process death between the authority write above and the
    // flatten can no longer lose the emergency de-risking.
    if (active) {
      // Round 7 (P1 metrics): activation-only flatten counter (deactivation
      // never re-opens positions — nothing to count there).
      this.metrics?.increment(METRIC_NAMES.KILL_SWITCH_FLATTENS);
      const flatten = this.managedEmergencyTargets
        ? this.managedEmergencyTargets.runOwnedCycle((tradeId, targetUserId) =>
            this.executionService.closeTrade(
              tradeId,
              targetUserId,
              TradeCloseReason.KILL_SWITCH_FORCE_CLOSE,
            ),
          )
        : this.executionService.requestDurableEmergencyFlatten(userId, 'KILL_SWITCH_ACTIVATE');
      await flatten.catch((err) =>
        this.logger.error(
          `Kill-switch emergency flatten failed for user ${userId} (authority stands; ` +
            `the durable job retries; reconciliation will converge): ${(err as Error).message}`,
        ),
      );
    }

    return profile;
  }

  /**
   * Round 6 (#15/#2 atomicity): monotonic risk-profile revision CAS +
   * TradingAuthorityGeneration bump + user-scoped NEW-exposure invalidation,
   * all inside the CALLER's transaction. The forbidden pattern is
   * save-fact → commit → best-effort bump later (an execution race).
   */
  private async bumpProfileRevisionAndAuthority(
    em: EntityManager,
    userId: string,
    reason: AuthorityBumpReason,
  ): Promise<void> {
    const profiles = em.getRepository(RiskProfile);
    await profiles
      .createQueryBuilder()
      .update()
      .set({ revision: () => 'COALESCE(revision, 0) + 1', updatedAt: new Date() })
      .where('user_id = :userId', { userId })
      .execute();
    await this.tradingAuthorityService.bumpGeneration(userId, reason, em);
    await this.grantInvalidation.invalidateUserNewExposureAuthority(userId, reason, em);
  }

  async getViolations(userId: string, limit = 50): Promise<RiskViolation[]> {
    return this.violationRepo.find({
      where: { userId },
      order: { evaluatedAt: 'DESC' },
      take: limit,
    });
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────

  /**
   * Strict exact-decimal parse of a BROKER-sourced string (account state).
   * Returns null on malformed values — call sites fail closed with typed
   * codes (never substitute a default and continue).
   */
  private parseBrokerDecimal(value: string | null | undefined, field: string): ExactDecimal | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = ExactDecimal.tryParse(value);
    if (!parsed) {
      this.logger.warn(`Broker decimal field "${field}" is malformed: "${value}"`);
    }
    return parsed;
  }

  /**
   * Parse a TradingSession numeric column (PostgreSQL returns strings; the
   * sqlite test harness hydrates numerics as numbers — both accepted via
   * their shortest round-trip string).
   */
  private parseSessionDecimal(value: string | number | null | undefined): ExactDecimal | null {
    if (value === null || value === undefined) return null;
    return ExactDecimal.tryParse(typeof value === 'number' ? String(value) : value);
  }

  /**
   * Parse a JS number from a service boundary (daily P&L, volatility score)
   * as the exact decimal of its shortest round-trip string. NaN/Infinity
   * fail closed (null).
   */
  private parseNumberAsDecimal(value: number): ExactDecimal | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return ExactDecimal.tryParse(String(value));
  }

  /**
   * Parse a RiskProfile numeric column — profile fields are trusted config,
   * so a malformed value is an engine/configuration error that throws
   * (caught by the fail-closed wrapper as RISK_ENGINE_ERROR).
   */
  private parseProfileDecimal(value: string | number, field: string): ExactDecimal {
    const parsed =
      typeof value === 'number' ? this.parseNumberAsDecimal(value) : ExactDecimal.tryParse(value);
    if (!parsed) {
      throw new Error(`RiskProfile field "${field}" is not a valid decimal: "${String(value)}"`);
    }
    return parsed;
  }

  /** Parse an order/signal decimal field (fail-closed on malformed). */
  private parseOrderDecimal(value: string, field: string): ExactDecimal {
    const parsed = ExactDecimal.tryParse(value);
    if (!parsed) {
      throw new Error(`ProposedTrade field "${field}" is not a valid decimal: "${String(value)}"`);
    }
    return parsed;
  }

  /** EXACT stop-loss distance check in pips (#313 — no float arithmetic). */
  private checkStopLossDistance(
    trade: ProposedTrade,
    profile: RiskProfile,
    entryOverride?: ExactDecimal,
  ): string | null {
    if (!trade.stopLoss || (!trade.entryPrice && !entryOverride)) return null;

    const entry = entryOverride ?? this.parseOrderDecimal(trade.entryPrice, 'entryPrice');
    const sl = this.parseOrderDecimal(trade.stopLoss, 'stopLoss');
    const minPips = this.parseProfileDecimal(profile.minStopLossPips, 'minStopLossPips');

    if (trade.direction === 'BUY' && sl.gte(entry)) {
      return `Stop-loss ${sl.toString()} must be below entry ${entry.toString()} for BUY direction`;
    }
    if (trade.direction === 'SELL' && sl.lte(entry)) {
      return `Stop-loss ${sl.toString()} must be above entry ${entry.toString()} for SELL direction`;
    }
    const pipSize = ExactDecimal.parse(
      trade.instrument.includes('JPY') ? JPY_PIP_SIZE : DEFAULT_PIP_SIZE,
    );

    const slDistancePips = entry.sub(sl).abs().div(pipSize, { scale: 6, mode: 'HALF_UP' });

    if (slDistancePips.lt(minPips)) {
      return (
        `Stop-loss distance ${slDistancePips.toFixed(1)} pips is below minimum ` +
        `${minPips.toString()} pips for ${trade.instrument}`
      );
    }
    return null;
  }

  /** EXACT take-profit direction check (#313 — no float arithmetic). */
  private checkTakeProfitDirection(
    trade: ProposedTrade,
    entryOverride?: ExactDecimal,
  ): string | null {
    if (!trade.takeProfit || (!trade.entryPrice && !entryOverride)) return null;

    const entry = entryOverride ?? this.parseOrderDecimal(trade.entryPrice, 'entryPrice');
    const tp = this.parseOrderDecimal(trade.takeProfit, 'takeProfit');

    if (trade.direction === 'BUY' && tp.lte(entry)) {
      return `Take-profit ${tp.toString()} must be above entry ${entry.toString()} for BUY direction`;
    }
    if (trade.direction === 'SELL' && tp.gte(entry)) {
      return `Take-profit ${tp.toString()} must be below entry ${entry.toString()} for SELL direction`;
    }
    return null;
  }

  /**
   * Heuristic 0–100 risk score (DISPLAY ONLY — never a safety boundary).
   * Exact-decimal parsing keeps the lot ratio deterministic; the composite
   * score intentionally remains a coarse display heuristic.
   */
  private computeRiskScore(trade: ProposedTrade, profile: RiskProfile): number {
    let score = 0;
    const maxLots = this.parseProfileDecimal(profile.maxPositionSizeLot, 'maxPositionSizeLot');
    const requestedLots = this.parseOrderDecimal(trade.requestedLotSize, 'requestedLotSize');

    // Position size relative to max (0–30 points) — exact ratio, quantized
    // DOWN (display heuristic; never overstates the score).
    let ratio: number;
    if (maxLots.isZero()) {
      ratio = 0;
    } else {
      ratio = requestedLots.divDown(maxLots, 6).toApproximateNumber();
    }
    score += Math.min(30, ratio * 30);

    // Volatility (0–40 points)
    if (trade.volatilityScore !== undefined && Number.isFinite(trade.volatilityScore)) {
      score += trade.volatilityScore * 40;
    }

    // Regime risk (0–30 points)
    if (trade.regime === 'HIGH_VOLATILITY') score += 30;
    else if (trade.regime === 'LOW_LIQUIDITY') score += 20;
    else if (trade.regime === 'RANGING') score += 5;

    return Math.min(100, Math.round(score));
  }

  /**
   * Emergency-control gate evaluation (architect correction A1).
   *
   * Evaluates the control plane with whatever context is known at the call
   * site — { userId } early in the pipeline (GLOBAL/USER fail-fast), and the
   * complete { userId, brokerId, brokerConnectionId } context once the
   * session-bound connection has been loaded (all four scopes). Returns
   * the REJECTION decision when a control blocks, or null when allowed.
   * Fail-closed: an unreadable control store rejects the trade.
   */
  private async evaluateControlGate(
    context: { userId: string; brokerId?: string; brokerConnectionId?: string },
    userId: string,
    trade: ProposedTrade,
    contextSnapshot: Partial<RiskContextSnapshot>,
    evaluatedAt: Date,
  ): Promise<RiskRejectionResult | null> {
    const controlPermission = await this.executionControlService
      .checkExecutionPermission(context)
      .catch(() => ({
        allowed: false as const,
        blockedBy: {
          scope: 'GLOBAL' as const,
          scopeKey: null,
          reason: 'EXECUTION_CONTROL_CHECK_FAILED',
        },
      }));

    if (controlPermission.allowed) return null;

    const control = controlPermission.blockedBy;
    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.EXECUTION_CONTROL_BLOCKED,
      resourceType: 'AiSignal',
      resourceId: trade.signalId,
      metadata: {
        scope: control?.scope,
        scopeKey: control?.scopeKey,
        reason: control?.reason,
      },
      severity: AuditSeverity.WARNING,
    });
    return this.rejectAndRecord(
      userId,
      trade,
      RiskRejectionCode.EXECUTION_CONTROL_ACTIVE,
      `Execution blocked by emergency control (scope=${control?.scope}${
        control?.scopeKey ? `, key=${control.scopeKey}` : ''
      }): ${control?.reason}`,
      contextSnapshot as RiskContextSnapshot,
      evaluatedAt,
    );
  }

  private buildRejection(
    signalId: string,
    code: RiskRejectionCode,
    reason: string,
    evaluatedAt: Date,
  ): RiskRejectionResult {
    // Round 7 (P1 metrics): the fail-closed wrapper's rejection path (e.g.
    // RISK_ENGINE_ERROR) never passes through rejectAndRecord — count it too.
    this.metrics?.increment(METRIC_NAMES.RISK_REJECTIONS, { code });
    return {
      decision: 'REJECTED',
      signalId,
      rejectionCode: code,
      rejectionReason: reason,
      evaluatedAt,
    };
  }

  private async rejectAndRecord(
    userId: string,
    trade: ProposedTrade,
    code: RiskRejectionCode,
    reason: string,
    context: RiskContextSnapshot,
    evaluatedAt: Date,
  ): Promise<RiskRejectionResult> {
    const decision: RiskRejectionResult = {
      decision:
        code === RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED ||
        code === RiskRejectionCode.MAX_DRAWDOWN_REACHED
          ? 'SUSPENDED'
          : 'REJECTED',
      signalId: trade.signalId,
      rejectionCode: code,
      rejectionReason: reason,
      evaluatedAt,
    };

    // Round 7 (P1 metrics): the REJECTION funnel — every typed rejection code
    // in the pipeline flows through here (one site, complete coverage).
    this.metrics?.increment(METRIC_NAMES.RISK_REJECTIONS, { code });

    // Record violation asynchronously — don't block the rejection response
    this.violationRepo
      .save(
        this.violationRepo.create({
          userId,
          signalId: trade.signalId,
          rejectionCode: code,
          rejectionReason: reason,
          riskContext: context as unknown as Record<string, unknown>,
        }),
      )
      .catch((err) =>
        this.logger.error(`Failed to record risk violation: ${(err as Error).message}`),
      );

    // ── Round 6 §16: AUTONOMOUS session degradation on hard risk breaches.
    // A daily-loss / drawdown breach is not just a per-signal rejection —
    // the ACTIVE session itself degrades to SUSPENDED_RISK_LIMIT (guarded
    // CAS + authorityGeneration bump), every grant for the session is
    // invalidated, and the boundary's session re-verification fails closed
    // for anything still in flight. Failures here NEVER break the rejection
    // (the durable violation + rejection already stand; the next signal
    // re-attempts the degradation idempotently).
    if (
      code === RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED ||
      code === RiskRejectionCode.MAX_DRAWDOWN_REACHED
    ) {
      await this.suspendSessionForRiskLimit(userId, code, trade.sessionId).catch((err) =>
        this.logger.error(
          `Session risk-limit suspension failed for user ${userId} ` +
            `(rejection stands; retried on the next signal): ${(err as Error).message}`,
        ),
      );
    }

    this.logger.warn(`Signal ${trade.signalId} REJECTED for user ${userId}: [${code}] ${reason}`);

    return decision;
  }

  /**
   * Round 6 §16 — autonomously degrade the user's ACTIVE trading session to
   * SUSPENDED_RISK_LIMIT on a hard risk breach (daily-loss / drawdown):
   * guarded CAS on (id, ACTIVE) + authorityGeneration+1, then session-scoped
   * grant invalidation. Idempotent: a session already degraded (or ended) is
   * a no-op; the §16 state machine forbids everything else.
   */
  private async suspendSessionForRiskLimit(
    userId: string,
    code: RiskRejectionCode,
    sessionId?: string,
  ): Promise<void> {
    // CONCURRENT ACCOUNT AUTHORITY: the breach belongs to the account whose
    // trade was rejected. Suspend THAT session only — a user-wide lookup could
    // suspend the OTHER account's session (halting innocent LIVE/DEMO
    // exposure) while leaving the breached account ACTIVE past its limit. A
    // missing session id (legacy caller) may target only the sole ACTIVE
    // session and never guesses between accounts.
    let session: TradingSession | null = null;
    if (sessionId) {
      session = await this.sessionRepo.findOne({
        where: { id: sessionId, userId, status: TradingSessionStatus.ACTIVE },
      });
    } else {
      const active = await this.sessionRepo.find({
        where: { userId, status: TradingSessionStatus.ACTIVE },
        order: { startedAt: 'DESC' },
      });
      session = active.length === 1 ? active[0]! : null;
    }
    if (!session) return; // nothing ACTIVE to degrade (idempotent)

    TradingSessionStateMachine.assertTransition(
      session.status,
      TradingSessionStatus.SUSPENDED_RISK_LIMIT,
    );

    const bump = await this.sessionRepo
      .createQueryBuilder()
      .update()
      .set({
        status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
        authorityGeneration: () => 'authority_generation + 1',
        updatedAt: new Date(),
      })
      .where('id = :id AND user_id = :userId AND status = :active', {
        id: session.id,
        userId,
        active: TradingSessionStatus.ACTIVE,
      })
      .execute();

    if (!bump.affected) {
      // A concurrent writer (mode change / end / another breach reaction)
      // won — its own transition owns the session. Never double-apply.
      this.logger.warn(
        `Session ${session.id} risk-limit suspension lost the CAS race — the concurrent ` +
          'transition owns the session (guard held)',
      );
      return;
    }

    // Session-scoped invalidation: every ACTIVE grant + PENDING confirmation
    // for this session dies with the generation bump (fail-closed at the
    // boundary for anything in flight).
    await this.riskGrantService.invalidateGrantsForSession(
      session.id,
      `SESSION_SUSPENDED_RISK_LIMIT:${code}`,
    );

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_SESSION_SUSPENDED,
      resourceType: 'TradingSession',
      resourceId: session.id,
      severity: AuditSeverity.CRITICAL,
      metadata: {
        sessionId: session.id,
        previousGeneration: session.authorityGeneration,
        newGeneration: session.authorityGeneration + 1,
        reason: code,
        status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
        source: 'risk-engine:autonomous-degradation',
      },
    });

    this.eventBus.publish(DomainEventType.TRADING_SESSION_STOPPED, userId, {
      userId,
      sessionId: session.id,
      status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
      reason: code,
      source: 'risk-engine:autonomous-degradation',
    });
  }
}

// ─── Module-level pure helpers ───────────────────────────────────────────────

/**
 * MARKET entry detection: the strategy pipeline maps "no suggested entry
 * price" (market order) to the literal '0' (see strategy-orchestrator).
 * Absent/empty/'0' entry prices are MARKET entries; anything else is the
 * signal's requested (limit-style) entry price.
 */
function isMarketEntryPrice(entryPrice: string | undefined): boolean {
  if (!entryPrice) return true;
  const trimmed = entryPrice.trim();
  if (trimmed === '' || trimmed === '0') return true;
  return false;
}

/** Recognized market regimes (#330) — anything else is UNKNOWN (fail-closed). */
function isKnownMarketRegime(regime: string | undefined): boolean {
  return (
    regime === 'TRENDING' ||
    regime === 'RANGING' ||
    regime === 'LOW_LIQUIDITY' ||
    regime === 'HIGH_VOLATILITY'
  );
}
