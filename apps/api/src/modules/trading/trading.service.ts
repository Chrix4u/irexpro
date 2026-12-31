import { readAccountDailyLossPolicy } from '../risk/account-daily-loss-policy';
import { resolveApprovedLiveExecutionPolicy } from '../risk/account-live-risk-policy';
import {
  allowsLiveExecutionMode,
  LIVE_MODE_PERMISSION_MESSAGE,
} from '../risk/live-execution-mode-policy';
import {
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { BrokerService } from '../broker/broker.service';
import { RiskService } from '../risk/risk.service';
import { RiskRejectionCode } from '../risk/interfaces/risk.interface';
import { ExecutionService, type AiPositionCloseRouter } from '../execution/execution.service';
import { AllocationService } from '../execution/services/allocation.service';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';
import { AuditService } from '../audit/audit.service';
import { DomainEventBus } from '../events/event-bus.service';
import { DomainEventType } from '../events/enums/domain-event-type.enum';
import { AiEngineClient } from '../ai-engine-client/ai-engine-client.service';
import { AuditAction } from '../../common/enums/audit-action.enum';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import { TradingSession, TradingSessionStatus } from '../execution/entities/trading-session.entity';
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import { BrokerConnectionRequiredException } from '../execution/execution-session.resolution';
import { OnboardingService } from '../users/onboarding.service';
import { TradingNotReadyException } from '../../common/exceptions/trading-not-ready.exception';
import { BrokerConnection } from '../broker/entities/broker-connection.entity';
import { BrokerConnectionStatus, BrokerMode } from '../broker/interfaces/broker-adapter.interface';
import { BrokerAuthorizationStatus } from '../broker/authorization/broker-authorization-status';
import {
  BrokerAccountSnapshotService,
  SnapshotNotFreshError,
} from '../broker/services/broker-account-snapshot.service';
import { BrokerAccountSnapshot } from '../broker/entities/broker-account-snapshot.entity';
import { ExactDecimal } from '../../common/utils/exact-decimal';
import { TradeCloseReason } from '../execution/entities/trade.entity';
import { AuthService } from '../auth/auth.service';
import { AiRuntimePreference } from './entities/ai-runtime-preference.entity';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../execution/runtime-handover/order-runtime-operation.service';

export type AiStopPositionCloseState = 'COMPLETE' | 'PARTIAL' | 'UNKNOWN';

export interface StopTradingSessionResult {
  message: string;
  sessionId: string;
  positionCloseSummary: {
    state: AiStopPositionCloseState;
    targetCount: number | null;
    closedCount: number;
    unresolvedCount: number | null;
  };
}

/**
 * TradingService — Trading session lifecycle management.
 *
 * Sprint 29 amendment: the centralized OnboardingService.canStartTrading()
 * gate is enforced as the FIRST check in startTradingSession(). This cannot
 * be bypassed — it runs inside the service, not just the controller.
 *
 * Mandatory gates before starting a session (ALL must pass):
 *   1. OnboardingService.canStartTrading() — identity/eligibility complete,
 *      broker CONNECTED, kill switch NOT active, and user ACTIVE.
 *   2. Broker connection is CONNECTED AND healthy (fresh health check).
 *   3. User has explicitly allocated AI capital for the exact broker account.
 *   4. Live trading (if requested) requires explicit broker enablement.
 *
 * Risk limits are server-managed. The exact broker session is the explicit
 * execution-mode decision, subject to the saved LIVE permission ceiling.
 * DEMO execution does not require LIVE permission.
 *
 * Subscription/payment state is intentionally NOT an access or trading gate.
 * Users may access the application and start trading without a paid plan.
 * Monetization is handled separately from realised performance.
 *
 * CRITICAL: Signal routing is NOT managed here.
 * Signals flow through: AI Signal Engine → Strategy Orchestrator → Broker Connection Gate
 * → Risk Engine → Execution Engine → Broker Adapter.
 * The risk gate remains between AI signals and broker execution — AI never
 * directly executes broker orders.
 *
 * See: docs/architecture/04-system-architecture.md §6
 * See: docs/architecture/09-broker-integration-architecture.md
 */
@Injectable()
export class TradingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TradingService.name);

  /** Max staleness for broker health check before requiring a fresh check. */
  private static readonly BROKER_HEALTH_MAX_STALENESS_MS = 5 * 60 * 1000; // 5 minutes

  /** Preferred majors for the first AI scheduler release. The effective
   * watchlist is always intersected with the bound broker's proven canonical
   * instrument list before registration. */
  private static readonly AI_PREFERRED_INSTRUMENTS = [
    'EURUSD',
    'GBPUSD',
    'USDJPY',
    'AUDUSD',
    'USDCAD',
    'USDCHF',
  ] as const;

  constructor(
    private readonly brokerService: BrokerService,
    private readonly riskService: RiskService,
    private readonly onboardingService: OnboardingService,
    @Inject(forwardRef(() => ExecutionService))
    private readonly executionService: ExecutionService,
    private readonly allocationService: AllocationService,
    private readonly dailyRiskPeriodService: DailyRiskPeriodService,
    private readonly auditService: AuditService,
    private readonly eventBus: DomainEventBus,
    private readonly aiEngineClient: AiEngineClient,
    private readonly configService: ConfigService,
    // Round 6 (§6/#297/#312): the durable account-snapshot authority the
    // session's opening financial state binds to (fail-closed — never `?? '0'`).
    private readonly brokerAccountSnapshotService: BrokerAccountSnapshotService,
    private readonly authService: AuthService,
    @InjectRepository(AiRuntimePreference)
    private readonly aiRuntimePreferenceRepo: Repository<AiRuntimePreference>,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly runtimeOrderOperations?: OrderRuntimeOperationService,
  ) {}

  private schedulerRecoveryTimer?: ReturnType<typeof setInterval>;
  private schedulerRecoveryRunning = false;
  private schedulerRecoveryCursor: string | null = null;

  onModuleInit(): void {
    if (this.runtimeOrderOperations || !this.aiEngineClient.isSchedulerIntegrationEnabled()) return;
    // No scheduler registration is coupled to a page visit. Recover already
    // ACTIVE DEMO jobs after restarts; LIVE remains native-engine-only.
    this.schedulerRecoveryTimer = setInterval(() => {
      void this.recoverActiveDemoSchedulerJobs();
    }, 30_000);
    this.schedulerRecoveryTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.schedulerRecoveryTimer) clearInterval(this.schedulerRecoveryTimer);
  }

  getManagedSchedulerRecoveryCycle() {
    if (!this.runtimeOrderOperations) throw new Error('Managed DEMO recovery unavailable');
    return Object.freeze({ intervalMs: 30_000, run: () => this.recoverActiveDemoSchedulerJobs() });
  }

  private async recoverActiveDemoSchedulerJobs(): Promise<void> {
    if (this.schedulerRecoveryRunning || !this.aiEngineClient.isSchedulerIntegrationEnabled())
      return;
    this.schedulerRecoveryRunning = true;
    try {
      // The durable fence is the admission authority. A missing/unreadable
      // row fails closed; no job is registered while maintenance is held.
      const manager = this.aiRuntimePreferenceRepo.manager;
      const admission = await manager.query(
        'SELECT operator_token IS NULL AS open FROM trading.maintenance_admission WHERE id=1',
      );
      if (admission.length !== 1 || admission[0].open !== true) return;
      const rows: { id: string; user_id: string; broker_connection_id: string }[] =
        await manager.query(
          `SELECT s.id, s.user_id, s.broker_connection_id
          FROM trading.trading_sessions s
          JOIN broker.broker_connections c ON c.id=s.broker_connection_id AND c.user_id=s.user_id
          WHERE s.status='ACTIVE' AND c.account_type='DEMO'
            AND c.deleted_at IS NULL AND c.status='CONNECTED'
            AND (c.broker_id='paper-broker' OR
              (c.credential_status='VERIFIED' AND c.authorization_status='ACTIVE'))
            AND ($1::uuid IS NULL OR s.id > $1::uuid)
          ORDER BY s.id LIMIT 25`,
          [this.schedulerRecoveryCursor],
        );
      this.schedulerRecoveryCursor = rows.length === 25 ? rows[rows.length - 1].id : null;
      // Reuse the existing identity-bound recovery path, at bounded concurrency.
      // This neither creates nor resumes a persisted session, nor admits LIVE.
      for (let i = 0; i < rows.length; i += 5) {
        const allowed = await manager.query(
          'SELECT operator_token IS NULL AS open FROM trading.maintenance_admission WHERE id=1',
        );
        if (allowed.length !== 1 || allowed[0].open !== true) return;
        await Promise.allSettled(
          rows
            .slice(i, i + 5)
            .filter(
              (row) => this.runtimeOrderOperations || !this.isVpsForexScannerUser(row.user_id),
            )
            .map(async (row) => {
              const operations = this.runtimeOrderOperations;
              if (!operations) return this.getAutomationRuntimeStatus(row.user_id, row.id);
              if (!(await operations.canRunAccount(row.broker_connection_id))) return;
              return operations.withAccountWork(row.broker_connection_id, () =>
                this.readAutomationRuntimeStatus(
                  row.user_id,
                  row.id,
                  true,
                  row.broker_connection_id,
                ),
              );
            }),
        );
      }
    } catch {
      this.logger.warn('Active DEMO scheduler recovery deferred; authority evidence unavailable');
    } finally {
      this.schedulerRecoveryRunning = false;
    }
  }

  async getAdvancedAiControls(userId: string, stepUpToken: string) {
    await this.authService.verifyAdvancedControlsStepUpToken(userId, stepUpToken);

    const preference = await this.aiRuntimePreferenceRepo.findOne({ where: { userId } });
    const storedConfidenceFloor = Number(preference?.executionConfidenceFloor ?? '0.600');
    const confidenceFloor =
      Number.isFinite(storedConfidenceFloor) &&
      storedConfidenceFloor >= 0.6 &&
      storedConfidenceFloor <= 0.7
        ? storedConfidenceFloor
        : 0.6;

    let modelMetadata = null;
    try {
      modelMetadata = await this.aiEngineClient.getActiveModelMetadata();
    } catch (err) {
      this.logger.warn(
        `Advanced AI controls could not load model qualification: ${(err as Error).message}`,
      );
    }

    const gate = modelMetadata?.research_gate ?? null;
    return {
      controls: {
        executionConfidenceFloor: confidenceFloor,
        executionConfidenceMin: 0.6,
        executionConfidenceMax: 0.7,
        qualifiedMinimumConfidence: 0.6,
        appliesTo: 'ALL_EXECUTION_MODES',
        revision: preference?.revision ?? 1,
      },
      modelQualification: gate
        ? {
            modelVersion: modelMetadata?.version ?? null,
            passed: gate.research_gate_passed === true,
            thresholds: gate.thresholds ?? {},
            observed: gate.observed ?? {},
            checks: gate.checks ?? {},
            editable: false,
          }
        : null,
    };
  }

  async updateAdvancedAiControls(
    userId: string,
    stepUpToken: string,
    executionConfidenceFloor: number,
  ) {
    await this.authService.verifyAdvancedControlsStepUpToken(userId, stepUpToken);
    if (
      !Number.isFinite(executionConfidenceFloor) ||
      executionConfidenceFloor < 0.6 ||
      executionConfidenceFloor > 0.7
    ) {
      throw new ForbiddenException(
        'Execution confidence must stay within the LIVE-promotable 0.60–0.70 range',
      );
    }

    let preference = await this.aiRuntimePreferenceRepo.findOne({ where: { userId } });
    if (!preference) {
      preference = this.aiRuntimePreferenceRepo.create({
        userId,
        executionConfidenceFloor: executionConfidenceFloor.toFixed(3),
        revision: 1,
      });
    } else {
      preference.executionConfidenceFloor = executionConfidenceFloor.toFixed(3);
      preference.revision += 1;
    }
    preference = await this.aiRuntimePreferenceRepo.save(preference);

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.ADVANCED_AI_CONTROLS_UPDATED,
      severity: AuditSeverity.WARNING,
      resourceType: 'AiRuntimePreference',
      resourceId: preference.id,
      metadata: {
        revision: preference.revision,
        executionConfidenceFloor: preference.executionConfidenceFloor,
        appliesTo: 'ALL_EXECUTION_MODES',
        qualifiedMinimumConfidence: 0.6,
      },
    });

    return this.getAdvancedAiControls(userId, stepUpToken);
  }

  async getExecutionConfidenceFloor(userId: string): Promise<number> {
    const preference = await this.aiRuntimePreferenceRepo.findOne({ where: { userId } });
    const value = Number(preference?.executionConfidenceFloor ?? '0.600');
    return Number.isFinite(value) && value >= 0.6 && value <= 0.7 ? value : 0.6;
  }

  /**
   * Start a new trading session bound to the EXACT requested broker connection.
   *
   * Sprint 29 amendment: enforces the centralized canStartTrading gate FIRST,
   * before any other check. This gate cannot be bypassed.
   *
   * Round 5 (architect issue #295): the session is the authoritative execution
   * target — brokerConnectionId is REQUIRED (never discovered via
   * findActiveConnectionForUser), and the persisted executionMode +
   * authorityGeneration bind all future NEW-exposure decisions to this exact
   * (session, connection, mode) triple.
   *
   * @param userId - the authenticated user's ID
   * @param brokerConnectionId - the EXACT broker connection to bind (required)
   * @param executionMode - durable execution mode (defaults to PAPER_ONLY)
   */
  async startTradingSession(
    userId: string,
    brokerConnectionId?: string,
    executionMode: ExecutionMode = ExecutionMode.PAPER_ONLY,
  ): Promise<TradingSession> {
    // ── Gate 1 (Sprint 29): Centralized onboarding readiness gate ────────────
    // This is the HARD gate — profile + risk acknowledgement + broker + kill
    // switch + user status. Cannot be bypassed. Returns structured 403 with
    // missingSteps so the frontend can direct the user to the right page.
    const readiness = await this.onboardingService.canStartTrading(userId);
    if (!readiness.allowed) {
      throw new TradingNotReadyException(readiness.missingSteps);
    }

    // ── Gate 2: EXACT broker connection (Round 5 — no discovery fallback) ────
    // The connection that will execute this session's new exposure is chosen
    // HERE, by id, and bound into the session row. findConnectionById scopes
    // by userId (ownership) and throws NotFound otherwise.
    if (!brokerConnectionId) {
      throw new BrokerConnectionRequiredException();
    }
    const connection = await this.resolveConnection(userId, brokerConnectionId);
    this.assertBrokerConnectionHealthy(connection);
    this.assertVpsScannerExecutionAuthority(userId, connection, executionMode);

    // ── Gate 3: Explicit AI capital allocation for this exact account ───────
    const allocation = await this.allocationService.getUserCapitalAllocationState(
      userId,
      connection.id,
    );
    if (!allocation.hasAllocation || !allocation.allocatedCapital) {
      throw new ForbiddenException('Allocate capital to AI Trading before turning automation on.');
    }

    // A DAILY loss breach remains a UTC-day budget unless the user explicitly
    // confirmed a durable reset for THIS logical account + currency. Stop/Start
    // alone still cannot bypass it.
    await this.assertDailyRiskCooldownAllowsStart(
      userId,
      connection.id,
      allocation.logicalAccountKey,
      allocation.accountCurrency,
      connection.accountType,
    );

    // Risk policy is server-managed. The profile still exists because the
    // execution engine snapshots and enforces its conservative limits.
    const riskProfile = await this.riskService.getOrCreateProfile(userId);
    if (
      connection.accountType === BrokerMode.LIVE &&
      !allowsLiveExecutionMode(riskProfile.allowedTradingModes, executionMode)
    ) {
      throw new ForbiddenException(LIVE_MODE_PERMISSION_MESSAGE);
    }

    // ── Gate 4: LIVE FULL_AUTO requires explicit broker enablement ──────────
    // FULL_AUTO describes automatic provider execution; it does not imply a
    // LIVE environment. Real-provider DEMO accounts may use FULL_AUTO inside
    // the broker's demo environment. Only a LIVE connection additionally
    // requires the separate audited liveTradingEnabled authorization.
    if (
      executionMode === ExecutionMode.FULL_AUTO &&
      connection.accountType === BrokerMode.LIVE &&
      !connection.liveTradingEnabled
    ) {
      throw new ForbiddenException(
        'Live trading is not enabled on this broker connection. ' +
          'Enable live trading explicitly before requesting FULL_AUTO mode.',
      );
    }

    // ── Gate 5 (Round 6, §6/#297/#312): fail-closed coherent opening state ──
    // No production TradingSession may start with invented zero financial
    // state. The opening balance/equity/currency come from ONE coherent
    // observation of the EXACT requested connection — the durable accepted
    // versioned snapshot when one exists (LIVE: freshness-enforced), else a
    // STRICT broker-account read with non-null parseable balance/equity and a
    // known currency. Missing / stale / malformed / unknown currency / read
    // failure ⇒ NO session (typed, audited, fail-closed). Health-check
    // timestamps are NEVER treated as financial freshness.
    const opening = await this.acquireOpeningFinancialState(userId, connection);

    // Sprint 32: snapshot the risk profile at session start so future edits
    // don't rewrite history. The snapshot is a deterministic JSON object of
    // risk-relevant fields (no credentials/secrets/PII).
    // A stale or unprovable approved LIVE policy is a typed conflict, never
    // an unhandled 500: the owner must revoke or re-approve it first. This
    // stays fail-closed — no session may start on a broken approval chain.
    let approvedLivePolicy: ReturnType<typeof resolveApprovedLiveExecutionPolicy> = null;
    try {
      approvedLivePolicy = resolveApprovedLiveExecutionPolicy(
        riskProfile,
        connection,
        opening.binding?.accountCurrency ?? '',
      );
    } catch (error) {
      throw new ConflictException(
        'The approved LIVE risk policy for this account no longer matches the ' +
          `current profile revision (${(error as Error).message}). Revoke or ` +
          're-approve the account policy before starting a session.',
      );
    }
    const riskProfileSnapshot = this.riskService.createRiskProfileSnapshot(riskProfile);
    if (approvedLivePolicy) {
      Object.assign(riskProfileSnapshot, {
        approvedLivePolicyRevision: approvedLivePolicy.profileRevision,
        maxTradeRiskPercent: approvedLivePolicy.maxTradeRiskPercent,
        maxDailyLossPercent: approvedLivePolicy.maxDailyLossPercent,
        maxLeverageAllowed: approvedLivePolicy.maxEffectiveLeverage,
      });
    }

    const session = await this.executionService.startSession(
      userId,
      connection.id,
      opening.balance,
      riskProfileSnapshot,
      executionMode,
      opening.binding,
    );

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.AI_TRADING_ENABLED,
      severity: AuditSeverity.INFO,
      resourceType: 'TradingSession',
      resourceId: session.id,
      metadata: {
        brokerConnectionId: connection.id,
        openingBalance: opening.balance,
        openingSource: opening.source,
        openingSnapshotId: opening.binding?.openingSnapshotId ?? null,
        openingSnapshotGeneration: opening.binding?.openingSnapshotGeneration ?? null,
        accountCurrency: opening.binding?.accountCurrency ?? null,
        sessionId: session.id,
        executionMode: session.executionMode,
        authorityGeneration: session.authorityGeneration,
        allowedTradingModes: riskProfile.allowedTradingModes,
      },
    });

    this.eventBus.publish(DomainEventType.TRADING_SESSION_STARTED, userId, {
      sessionId: session.id,
      userId,
      brokerConnectionId: connection.id,
      executionMode: session.executionMode,
      authorityGeneration: session.authorityGeneration,
      status: session.status,
      startedAt: session.startedAt,
    });

    this.logger.log(
      `Trading session started: userId=${userId} sessionId=${session.id} mode=${session.executionMode}`,
    );

    // Notify the legacy Python AI scheduler only when this session is not
    // owned by the VPS-native external-evidence scanner. Exact binding keeps
    // research/replay signals from contaminating the live-provider evidence
    // stream while leaving every other user/account unchanged.
    const multiModelOwnsUser = this.isVpsForexScannerUser(userId);
    if (multiModelOwnsUser) {
      this.logger.log(
        `Legacy AI scheduler registration skipped session=${session.id}: iRexPro multi-model engine owns user=${userId}`,
      );
    } else
      try {
        const instruments = await this.resolveAiSchedulerInstruments(userId, connection.id);
        if (instruments.length > 0) {
          const marketDataConnectionId = await this.resolveAiSchedulerMarketDataConnectionId(
            userId,
            connection,
          );
          void this.aiEngineClient
            .notifySessionStarted({
              userId,
              tradingSessionId: session.id,
              brokerConnectionId: connection.id,
              marketDataConnectionId,
              instruments,
              timeframe: 'H1',
              source: 'broker',
              accountType: connection.accountType,
              mode: session.executionMode,
              brokerId: connection.brokerId,
              researchUat:
                connection.brokerId === 'paper-broker' &&
                session.executionMode === ExecutionMode.PAPER_ONLY,
              workflowProbeEnabled: false,
              replayStepsPerCycle: this.getResearchReplayStepsPerCycle(),
              confidenceThresholdOverride: await this.getExecutionConfidenceFloor(userId),
              intervalSeconds:
                connection.brokerId === 'paper-broker' &&
                session.executionMode === ExecutionMode.PAPER_ONLY
                  ? 10
                  : undefined,
            })
            .catch((err: Error) =>
              this.logger.warn(
                `AI engine start notification failed session=${session.id}: ${err.message}`,
              ),
            );
        } else {
          this.logger.warn(
            `AI engine scheduler not registered session=${session.id}: broker exposes none of the preferred instruments`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `AI engine watchlist resolution failed session=${session.id}: ${(err as Error).message}`,
        );
      }

    return session;
  }

  /**
   * Explicit + audited execution-mode change on an ACTIVE session
   * (Round 5, architect issue #298).
   *
   * The same risk-profile / live-enablement gates as startTradingSession apply
   * (a mode change must not bypass them). ExecutionService performs the CAS
   * generation bump and invalidates outstanding authority (RiskGrants /
   * SEMI_AUTO confirmations).
   */
  async changeExecutionMode(
    userId: string,
    sessionId: string,
    newMode: ExecutionMode,
  ): Promise<TradingSession> {
    // Ownership: the session must belong to the requesting user.
    const session = await this.executionService.findSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw new NotFoundException(`Trading session ${sessionId} not found`);
    }

    // A move to PAPER_ONLY reduces authority and must remain available.
    // For automated modes, resolve the exact session binding, not another
    // account; unknown or mismatched bindings cannot grant new authority.
    if (newMode !== ExecutionMode.PAPER_ONLY) {
      const profile = await this.riskService.getOrCreateProfile(userId);
      const connections = await this.brokerService.findConnectionsByIds([
        session.brokerConnectionId,
      ]);
      const connection = connections.find((item) => item.id === session.brokerConnectionId);
      if (!connection || connection.userId !== userId) {
        throw new ForbiddenException('The session broker connection could not be verified.');
      }
      if (connection.accountType === BrokerMode.LIVE) {
        if (!allowsLiveExecutionMode(profile.allowedTradingModes, newMode)) {
          throw new ForbiddenException(LIVE_MODE_PERMISSION_MESSAGE);
        }
        if (newMode === ExecutionMode.FULL_AUTO && !connection.liveTradingEnabled) {
          throw new ForbiddenException(
            'Live trading is not enabled on the session broker connection. ' +
              'Enable live trading explicitly before requesting FULL_AUTO mode.',
          );
        }
      }
    }

    return this.executionService.changeExecutionMode(userId, sessionId, newMode);
  }

  private async assertDailyRiskCooldownAllowsStart(
    userId: string,
    brokerConnectionId: string,
    logicalAccountKey: string,
    accountCurrency: string,
    accountType: BrokerMode,
  ): Promise<void> {
    const violations = await this.riskService.getViolations(userId, 20);
    const dailyLoss = violations.find((violation) => {
      if (violation.rejectionCode !== RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED) return false;
      const scope = (violation.riskContext ?? {}) as Record<string, unknown>;
      return (
        scope.brokerConnectionId === brokerConnectionId &&
        (scope.logicalAccountKey == null || scope.logicalAccountKey === logicalAccountKey) &&
        (scope.accountCurrency == null || scope.accountCurrency === accountCurrency)
      );
    });
    // Legacy violations with no broker attribution cannot impose a cooldown
    // on another account. Actual risk and allocation guards remeasure loss.
    if (!dailyLoss) return;
    const evaluatedAt = new Date(dailyLoss.evaluatedAt);
    const now = new Date();
    if (!Number.isFinite(evaluatedAt.getTime()) || evaluatedAt > now) return;

    const query = (sql: string, params: unknown[]) =>
      this.aiRuntimePreferenceRepo.manager.query(sql, params);
    const live = accountType === BrokerMode.LIVE;
    const policy = await readAccountDailyLossPolicy(query, {
      userId,
      brokerConnectionId,
      logicalAccountKey,
      currency: accountCurrency,
      accountType: live ? 'LIVE' : 'DEMO',
    });
    if (policy.mode === 'DISABLED') return;
    let start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    let resumeAt = new Date(start.getTime() + 86400000);
    if (live) {
      const [day] = await query(
        "SELECT date_trunc('day', NOW()) AS start, date_trunc('day', NOW()) + interval '1 day' AS finish",
        [],
      );
      start = new Date(day?.start);
      resumeAt = new Date(day?.finish);
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(resumeAt.getTime()))
        throw new ForbiddenException('The LIVE risk period could not be verified.');
    }
    if (evaluatedAt < start || evaluatedAt >= resumeAt) return;

    const resetAt =
      policy.resetAt ??
      (!live && !policy.persisted
        ? await this.dailyRiskPeriodService.getDailyLossResetAt({
            userId,
            logicalAccountKey,
            accountCurrency,
            now,
          })
        : null);
    if (resetAt && resetAt >= evaluatedAt) return;

    const resetAllowed = policy.mode === 'OWNER_DECISION';
    throw new ForbiddenException({
      statusCode: 403,
      code: 'DAILY_RISK_COOLDOWN_ACTIVE',
      message: resetAllowed
        ? 'AI Trading is paused by daily-loss protection. Use the account daily-loss decision to keep protection or reset it.'
        : 'Automatic daily-loss protection is active until the next risk period.',
      rejectionCode: dailyLoss.rejectionCode,
      rejectionReason: dailyLoss.rejectionReason,
      evaluatedAt: evaluatedAt.toISOString(),
      resumeAt: resumeAt.toISOString(),
      resetAllowed,
    });
  }

  async resetDailyLossProtection(
    userId: string,
    sessionId: string,
    confirmed: boolean,
  ): Promise<{
    session: TradingSession;
    resetAt: string;
    resetCount: number;
    message: string;
  }> {
    if (confirmed !== true) {
      throw new ForbiddenException(
        'Explicit user confirmation is required before risk protection can be reset.',
      );
    }

    const session = await this.executionService.getSessionByIdForUser(userId, sessionId);
    if (!session) {
      throw new NotFoundException('The trading session is not available for daily-loss reset.');
    }
    if (session.status !== TradingSessionStatus.SUSPENDED_RISK_LIMIT) {
      throw new ForbiddenException(
        'Daily-loss reset is available only while risk protection is suspended.',
      );
    }

    // This legacy endpoint may only reset a proven maximum-drawdown
    // suspension. It never touches the account's daily-loss cutoff.
    const [proof] = await this.aiRuntimePreferenceRepo.manager.query(
      `SELECT metadata->>'reason' AS reason, created_at AS evaluated_at
       FROM audit.audit_logs
       WHERE actor_user_id=$1 AND resource_type='TradingSession' AND resource_id=$2
         AND action='RISK_SESSION_SUSPENDED' AND metadata->>'newGeneration'=$3
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [userId, session.id, String(session.authorityGeneration)],
    );
    if (proof?.reason !== RiskRejectionCode.MAX_DRAWDOWN_REACHED) {
      throw new ForbiddenException(
        'Daily-loss suspensions require the account owner decision; this control only resets a verified maximum-drawdown suspension.',
      );
    }
    const evaluatedAt = new Date(proof.evaluated_at);
    const now = new Date();
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new ForbiddenException('The risk suspension timestamp could not be verified.');
    }

    const allocation = await this.allocationService.getUserCapitalAllocationState(
      userId,
      session.brokerConnectionId,
    );
    if (!allocation.logicalAccountKey || !allocation.accountCurrency) {
      throw new ForbiddenException(
        'The broker account risk scope could not be verified for reset.',
      );
    }

    const accountState = await this.brokerService.getBrokerAccountState(session.brokerConnectionId);
    const resetEquity = accountState ? ExactDecimal.tryParse(accountState.equity) : null;
    if (
      !accountState ||
      !resetEquity?.isPositive() ||
      accountState.currency.trim().toUpperCase() !== allocation.accountCurrency.trim().toUpperCase()
    ) {
      throw new ForbiddenException(
        'Fresh broker equity could not be verified for the risk reset. AI Trading remains paused.',
      );
    }
    const resetPeakEquityTo = accountState.equity;

    const resumed = await this.executionService.resumeRiskSuspendedSession(userId, session.id, {
      resetPeakEquityTo,
      expectedGeneration: session.authorityGeneration,
    });

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_PROTECTION_RESET_CONFIRMED,
      severity: AuditSeverity.WARNING,
      resourceType: 'TradingSession',
      resourceId: session.id,
      metadata: {
        brokerConnectionId: session.brokerConnectionId,
        logicalAccountKey: allocation.logicalAccountKey,
        accountCurrency: allocation.accountCurrency,
        violationEvaluatedAt: evaluatedAt.toISOString(),
        resetAt: now.toISOString(),
        resetCount: 1,
        triggeredBy: RiskRejectionCode.MAX_DRAWDOWN_REACHED,
        previousPeakEquity: session.peakEquity,
        resetPeakEquityTo,
        previousAuthorityGeneration: session.authorityGeneration,
        newAuthorityGeneration: resumed.authorityGeneration,
        historicalPnlPreserved: true,
      },
    });

    this.eventBus.publish(DomainEventType.TRADING_SESSION_STARTED, userId, {
      sessionId: resumed.id,
      userId,
      brokerConnectionId: resumed.brokerConnectionId,
      executionMode: resumed.executionMode,
      authorityGeneration: resumed.authorityGeneration,
      status: resumed.status,
      startedAt: resumed.startedAt,
      resumedFromRiskProtectionReset: true,
      riskResetTriggeredBy: RiskRejectionCode.MAX_DRAWDOWN_REACHED,
    });

    return {
      session: resumed,
      resetAt: now.toISOString(),
      resetCount: 1,
      message:
        'Risk protection was reset from this moment and AI Trading resumed with a fresh drawdown baseline. Historical P&L was not changed.',
    };
  }

  async resetDailyLossProtectionForBroker(
    userId: string,
    brokerConnectionId: string,
    confirmed: boolean,
  ): Promise<{ resetAt: string; resetCount: number; message: string }> {
    if (confirmed !== true) {
      throw new ForbiddenException(
        'Explicit user confirmation is required before risk protection can be reset.',
      );
    }

    await this.brokerService.findConnectionById(brokerConnectionId, userId);
    throw new ForbiddenException(
      'Use the authenticated account daily-loss protection decision for this broker account.',
    );
  }

  /**
   * Stop the user's active AI trading session AND flatten AI-opened positions.
   *
   * Ordering is safety-critical: end the session first so outstanding
   * authority is invalidated and no new AI exposure can be committed, then
   * request closure of every currently OPEN position with durable iRexPro AI
   * provenance. Provider refusals/ambiguous outcomes are reported honestly
   * rather than being presented as closed.
   *
   * A close failure never reactivates the session. New exposure stays disabled
   * while unresolved broker truth remains visible for reconciliation.
   */
  async stopTradingSession(
    userId: string,
    sessionId: string,
    routeClose?: AiPositionCloseRouter,
  ): Promise<StopTradingSessionResult> {
    // CONCURRENT ACCOUNT AUTHORITY: resolve the EXACT session being stopped.
    // Stopping DEMO must never close LIVE positions, and vice versa.
    const session = await this.executionService.getSessionByIdForUser(userId, sessionId);

    if (!session) {
      throw new NotFoundException('No current trading session found.');
    }

    if (session.id !== sessionId) {
      throw new ForbiddenException('Session ID does not match your current session.');
    }

    // Stop NEW exposure first and durably mark this session for late-fill
    // flattening by the reconciliation worker.
    await this.executionService.endSession(userId, TradingSessionStatus.ENDED, {
      closeAiPositionsOnStop: true,
      expectedSessionId: session.id,
    });

    let closeState: AiStopPositionCloseState = 'COMPLETE';
    let targetCount: number | null = 0;
    let closedCount = 0;
    let unresolvedCount: number | null = 0;

    try {
      const closeResults = await this.executionService.closeAllAiOpenPositions(
        userId,
        TradeCloseReason.MANUAL_CLOSE,
        {
          brokerConnectionId: session.brokerConnectionId,
          sessionId: session.id,
        },
        ...(routeClose ? [routeClose] : []),
      );
      targetCount = closeResults.length;
      closedCount = closeResults.filter((result) => result.closed).length;
      unresolvedCount = closeResults.length - closedCount;
      closeState = unresolvedCount === 0 ? 'COMPLETE' : 'PARTIAL';
    } catch (err) {
      closeState = 'UNKNOWN';
      targetCount = null;
      unresolvedCount = null;
      this.logger.error(
        'AI Trading stopped but AI-position closure could not be verified for user ' +
          userId +
          ': ' +
          (err as Error).message,
      );
    }

    const positionCloseSummary = {
      state: closeState,
      targetCount,
      closedCount,
      unresolvedCount,
    };

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.AI_TRADING_DISABLED,
      severity:
        closeState === 'COMPLETE'
          ? AuditSeverity.INFO
          : closeState === 'PARTIAL'
            ? AuditSeverity.WARNING
            : AuditSeverity.CRITICAL,
      resourceType: 'TradingSession',
      resourceId: sessionId,
      metadata: {
        sessionId,
        reason: 'user-requested-stop-and-flatten',
        positionCloseSummary,
      },
    });

    this.eventBus.publish(DomainEventType.TRADING_SESSION_STOPPED, userId, {
      sessionId,
      userId,
      brokerConnectionId: session.brokerConnectionId,
      status: TradingSessionStatus.ENDED,
      endedAt: new Date(),
      positionCloseSummary,
    });

    this.logger.log(
      'Trading session stopped: userId=' +
        userId +
        ' sessionId=' +
        sessionId +
        ' closeState=' +
        closeState +
        ' closed=' +
        closedCount +
        '/' +
        (targetCount ?? 'unknown'),
    );

    void this.aiEngineClient
      .notifySessionStopped({ tradingSessionId: sessionId })
      .catch((err: Error) =>
        this.logger.warn(
          'AI engine stop notification failed session=' + sessionId + ': ' + err.message,
        ),
      );

    const message =
      closeState === 'UNKNOWN'
        ? 'AI Trading stopped, but AI position closure could not be verified. Check Positions & Activity.'
        : closeState === 'PARTIAL'
          ? 'AI Trading stopped. ' +
            closedCount +
            ' of ' +
            targetCount +
            ' AI-opened positions were confirmed closed; ' +
            unresolvedCount +
            ' require broker/reconciliation follow-up.'
          : targetCount === 0
            ? 'AI Trading stopped. No AI-opened positions were open.'
            : 'AI Trading stopped and all ' +
              closedCount +
              ' AI-opened positions were confirmed closed.';

    return { message, sessionId, positionCloseSummary };
  }

  /**
   * CONCURRENT ACCOUNT AUTHORITY: the browser control plane reads ALL open
   * sessions (one per account). A single-session read is ambiguous when DEMO
   * and LIVE run together, so it is no longer provided.
   */
  /** Pause ONE account's session; the other account is untouched. */
  async pauseTradingSession(userId: string, sessionId: string): Promise<TradingSession> {
    return this.executionService.pauseSession(userId, sessionId);
  }

  /** Resume ONE paused session; pre-pause authority is never revived. */
  async resumeTradingSession(userId: string, sessionId: string): Promise<TradingSession> {
    return this.executionService.resumeSession(userId, sessionId);
  }

  async listOpenSessions(userId: string): Promise<TradingSession[]> {
    return this.executionService.listOpenSessions(userId);
  }

  async getOpenSessionForConnection(
    userId: string,
    brokerConnectionId: string,
  ): Promise<TradingSession | null> {
    return this.executionService.getOpenSessionForConnection(userId, brokerConnectionId);
  }

  async getLatestEndedSession(userId: string): Promise<TradingSession | null> {
    return this.executionService.getLatestEndedSessionForClient(userId);
  }

  async getAutomationRuntimeStatus(userId: string, sessionId: string) {
    // Managed HTTP status reads are purely observational. Only the explicit
    // owner-scoped recovery loop may repair or stop the remote scheduler.
    return this.readAutomationRuntimeStatus(userId, sessionId, !this.runtimeOrderOperations);
  }

  private async readAutomationRuntimeStatus(
    userId: string,
    sessionId: string,
    allowSchedulerMutation: boolean,
    expectedConnectionId?: string,
  ) {
    const session = await this.executionService.findSessionById(sessionId);
    if (
      !session ||
      session.userId !== userId ||
      (expectedConnectionId !== undefined && session.brokerConnectionId !== expectedConnectionId)
    ) {
      throw new NotFoundException(`Trading session ${sessionId} not found`);
    }

    const [connection] = await this.brokerService.findConnectionsByIds([
      session.brokerConnectionId,
    ]);
    if (!connection) {
      return {
        enabled: this.aiEngineClient.isSchedulerIntegrationEnabled(),
        registered: false,
        trading_session_id: sessionId,
        active: false,
        instruments: [],
        timeframe: null,
        interval_seconds: null,
        source: null,
        last_run_at: null,
        next_run_at: null,
        last_decision: 'BLOCKED',
        last_reason: 'broker_connection_unavailable',
        last_confidence_score: null,
        last_confidence_at: null,
        confidence_threshold: null,
        model_version: null,
        model_mode: null,
        model_loaded: null,
        last_market_data_at: null,
        market_data_age_seconds: null,
        market_data_cache_bypassed: false,
        last_publish_failed: false,
      };
    }

    // Model approval is about the bound broker ENVIRONMENT, not whether the
    // session is automatic. A provider DEMO account may use FULL_AUTO safely
    // inside the provider sandbox; LIVE stays blocked until a separately
    // live-approved model path exists.
    if (connection.accountType === BrokerMode.LIVE) {
      return {
        enabled: this.aiEngineClient.isSchedulerIntegrationEnabled(),
        registered: false,
        trading_session_id: sessionId,
        active: false,
        instruments: [],
        timeframe: null,
        interval_seconds: null,
        source: null,
        last_run_at: null,
        next_run_at: null,
        last_decision: 'BLOCKED',
        last_reason: 'model_not_approved_for_live',
        last_confidence_score: null,
        last_confidence_at: null,
        confidence_threshold: null,
        model_version: null,
        model_mode: null,
        model_loaded: null,
        last_market_data_at: null,
        market_data_age_seconds: null,
        market_data_cache_bypassed: false,
        last_publish_failed: false,
      };
    }

    // Once a user is assigned to the VPS-native multi-model engine, the
    // legacy Python scheduler must neither run nor self-heal on ANY broker
    // connection for that user. The exact PAPER binding remains the evidence
    // ledger; a real-provider DEMO connection may simultaneously supply
    // broker-native MTF data without regaining legacy signal authority.
    if (this.isVpsForexScannerUser(userId)) {
      const exactEvidenceBinding = this.isVpsForexScannerBinding(
        userId,
        session.brokerConnectionId,
      );
      try {
        const legacyRuntime = await this.aiEngineClient.getSessionStatus(sessionId);
        if (legacyRuntime.registered && allowSchedulerMutation) {
          await this.aiEngineClient.notifySessionStopped({ tradingSessionId: sessionId });
        }
      } catch (error) {
        this.logger.warn(
          `VPS scanner owns automation status for session ${sessionId}; legacy scheduler cleanup was unavailable: ${(error as Error).message}`,
        );
      }
      return {
        enabled: true,
        registered: true,
        trading_session_id: sessionId,
        active: session.status === TradingSessionStatus.ACTIVE,
        instruments: [...TradingService.AI_PREFERRED_INSTRUMENTS],
        timeframe: 'M5',
        interval_seconds: 600,
        source: exactEvidenceBinding ? 'vps-twelvedata' : 'vps-twelvedata+broker-mtf',
        last_run_at: null,
        next_run_at: null,
        last_decision: 'MULTI_MODEL_SHADOW',
        last_reason: exactEvidenceBinding
          ? 'multimodel_evidence_binding_owns_session'
          : 'multimodel_user_owns_broker_session',
        last_confidence_score: null,
        last_confidence_at: null,
        confidence_threshold: null,
        model_version: 'irexpro-multimodel-ensemble-v1',
        model_mode: 'PROSPECTIVE_SHADOW_ONLY',
        model_loaded: true,
        last_market_data_at: null,
        market_data_age_seconds: null,
        market_data_cache_bypassed: false,
        last_publish_failed: false,
        research_uat: false,
        replay_steps_per_cycle: 0,
        replay_steps_last_cycle: 0,
        replay_steps_total: 0,
        signals_published_total: 0,
        last_strategy_outcome: null,
        last_strategy_reason: null,
        last_trade_id: null,
        executions_succeeded_total: 0,
        downstream_rejected_total: 0,
      };
    }

    const runtime = await this.aiEngineClient.getSessionStatus(sessionId);

    // AI scheduler jobs are intentionally in-memory. If the Python service was
    // restarted while this trading session remained ACTIVE, heal the missing
    // registration from the durable session authority instead of requiring the
    // user to Stop/Start manually.
    if (
      allowSchedulerMutation &&
      runtime.enabled &&
      !runtime.registered &&
      session.status === TradingSessionStatus.ACTIVE
    ) {
      const instruments = await this.resolveAiSchedulerInstruments(
        userId,
        session.brokerConnectionId,
      );
      if (instruments.length === 0) {
        return {
          ...runtime,
          last_decision: 'BLOCKED',
          last_reason: 'broker_supported_instruments_unavailable',
        };
      }

      const marketDataConnectionId = await this.resolveAiSchedulerMarketDataConnectionId(
        userId,
        connection,
      );
      await this.aiEngineClient.notifySessionStarted({
        userId,
        tradingSessionId: session.id,
        brokerConnectionId: session.brokerConnectionId,
        marketDataConnectionId,
        instruments,
        timeframe: 'H1',
        source: 'broker',
        accountType: connection.accountType,
        mode: session.executionMode,
        brokerId: connection.brokerId,
        researchUat:
          connection.brokerId === 'paper-broker' &&
          session.executionMode === ExecutionMode.PAPER_ONLY,
        workflowProbeEnabled: false,
        replayStepsPerCycle: this.getResearchReplayStepsPerCycle(),
        confidenceThresholdOverride: await this.getExecutionConfidenceFloor(userId),
        intervalSeconds:
          connection.brokerId === 'paper-broker' &&
          session.executionMode === ExecutionMode.PAPER_ONLY
            ? 10
            : undefined,
      });
      return this.aiEngineClient.getSessionStatus(sessionId);
    }

    return runtime;
  }

  private async resolveAiSchedulerMarketDataConnectionId(
    userId: string,
    executionConnection: BrokerConnection,
  ): Promise<string> {
    if (executionConnection.brokerId !== 'paper-broker') {
      return executionConnection.id;
    }

    const connections = await this.brokerService.findConnectionsByUser(userId);
    const providerMarketDataConnection = connections.find(
      (candidate) =>
        candidate.id !== executionConnection.id &&
        candidate.brokerId === 'metatrader5' &&
        candidate.accountType === BrokerMode.DEMO &&
        candidate.status === BrokerConnectionStatus.CONNECTED &&
        Boolean(candidate.encryptedCredentials) &&
        Boolean(candidate.credentialIv) &&
        Boolean(candidate.credentialTag),
    );

    if (providerMarketDataConnection) {
      this.logger.log(
        `PAPER execution ${executionConnection.id} using provider market data ${providerMarketDataConnection.id}`,
      );
      return providerMarketDataConnection.id;
    }

    return executionConnection.id;
  }

  private assertVpsScannerExecutionAuthority(
    userId: string,
    connection: BrokerConnection,
    executionMode: ExecutionMode,
  ): void {
    if (!this.isVpsForexScannerUser(userId)) return;

    const configuredPaperConnectionId = this.configService
      .get<string>('vpsForexScanner.brokerConnectionId', '')
      .trim();
    const exactPaperResearchBinding =
      connection.id === configuredPaperConnectionId &&
      connection.brokerId === 'paper-broker' &&
      executionMode === ExecutionMode.PAPER_ONLY;
    if (exactPaperResearchBinding) return;

    const promotedDemoBinding =
      connection.id !== configuredPaperConnectionId &&
      connection.brokerId !== 'paper-broker' &&
      connection.accountType === BrokerMode.DEMO &&
      executionMode === ExecutionMode.FULL_AUTO &&
      connection.demoValidated === true &&
      connection.authorizationStatus === BrokerAuthorizationStatus.ACTIVE &&
      connection.liveTradingEnabled !== true;
    if (promotedDemoBinding) return;

    // The owner may select the already-linked Pepperstone LIVE account and
    // confirm Start without an additional operator workflow AFTER the actual
    // provider is independently certified and this exact connection is
    // ACTIVE. Nothing about a $50 balance, a DEMO validation, an OAuth link
    // or the browser button is evidence of production certification.
    // Separate position-sizing and dispatch safeguards remain authoritative.
    const certifiedOwnerLiveBinding =
      connection.id !== configuredPaperConnectionId &&
      connection.brokerId === 'pepperstone-ctrader' &&
      connection.accountType === BrokerMode.LIVE &&
      connection.accountCurrency === 'USD' &&
      executionMode === ExecutionMode.FULL_AUTO &&
      connection.status === BrokerConnectionStatus.CONNECTED &&
      connection.authorizationStatus === BrokerAuthorizationStatus.ACTIVE &&
      connection.liveTradingEnabled === true &&
      this.brokerService.isProductionLiveEligible(connection.brokerId);
    if (certifiedOwnerLiveBinding) return;

    throw new ForbiddenException(
      'Multi-model LIVE start requires the exact owner-linked Pepperstone USD LIVE account, ' +
        'ACTIVE broker authorization, and independent production-LIVE provider certification. ' +
        'No real-money AI session was started.',
    );
  }

  private isVpsForexScannerUser(userId: string): boolean {
    if (this.configService.get<boolean>('vpsForexScanner.enabled', false) !== true) return false;
    const configuredUserId = this.configService.get<string>('vpsForexScanner.userId', '').trim();
    const key = this.configService.get<string>('vpsForexScanner.apiKey', '').trim();
    return Boolean(key && key.toLowerCase() !== 'demo' && configuredUserId === userId);
  }

  private isVpsForexScannerBinding(userId: string, brokerConnectionId: string): boolean {
    if (!this.isVpsForexScannerUser(userId)) return false;
    const configuredConnectionId = this.configService
      .get<string>('vpsForexScanner.brokerConnectionId', '')
      .trim();
    return configuredConnectionId === brokerConnectionId;
  }

  private getResearchReplayStepsPerCycle(): number {
    const raw = Number(process.env.RESEARCH_PAPER_REPLAY_STEPS_PER_CYCLE ?? '1');
    if (!Number.isSafeInteger(raw)) return 1;
    return Math.min(30, Math.max(1, raw));
  }

  private async resolveAiSchedulerInstruments(
    userId: string,
    brokerConnectionId: string,
  ): Promise<string[]> {
    const instruments = await this.brokerService.getSupportedInstrumentsForConnection(
      userId,
      brokerConnectionId,
    );
    const supported = new Set(
      instruments
        .map((instrument) => instrument.symbol?.trim().toUpperCase())
        .filter((symbol): symbol is string => Boolean(symbol)),
    );

    return TradingService.AI_PREFERRED_INSTRUMENTS.filter((symbol) => supported.has(symbol));
  }

  async getSessionById(userId: string, sessionId: string): Promise<TradingSession | null> {
    const session = await this.executionService.findSessionById(sessionId);
    if (!session || session.userId !== userId) return null;
    return session;
  }

  // ─── Internal helpers ──────────────────────────────────────────────────

  /**
   * Round 6 (§6): the coherent, non-invented opening financial state.
   *
   * LIVE — the DURABLE accepted snapshot with the NEW-exposure freshness gate
   * (missing / stale / malformed / unknown currency ⇒ no session, typed
   * fail-closed with an audit trail). The ENTIRE binding (balance, equity,
   * currency, snapshot id + generation) comes from that ONE observation —
   * never blended with a second read.
   *
   * PAPER/DEMO — the latest accepted snapshot when one exists (same coherent
   * binding); otherwise a STRICT broker-account read: absent state,
   * null/unparseable balance or equity, or an unknown currency starts NO
   * session (the `?? '0'` / synthesized-USD era is over).
   */
  private async acquireOpeningFinancialState(
    userId: string,
    connection: BrokerConnection,
  ): Promise<{
    balance: string;
    source: 'ACCEPTED_SNAPSHOT' | 'BROKER_ACCOUNT_READ';
    binding?: {
      accountCurrency: string;
      openingSnapshotId: string;
      openingSnapshotGeneration: number;
      initialPeakEquity: string;
    };
  }> {
    if (connection.accountType === BrokerMode.LIVE) {
      let snapshot: BrokerAccountSnapshot;
      try {
        try {
          snapshot = await this.brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure(
            connection.id,
          );
        } catch (snapshotError) {
          // The normal observation cadence is longer than the LIVE freshness
          // window. Refresh exactly once, only for missing/stale observations.
          if (
            !(snapshotError instanceof SnapshotNotFreshError) ||
            !['SNAPSHOT_STALE', 'SNAPSHOT_MISSING'].includes(snapshotError.failure.code)
          ) {
            throw snapshotError;
          }
          await this.brokerService.observeAccountSnapshotNow(userId, connection.id);
          snapshot = await this.brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure(
            connection.id,
          );
        }
      } catch (err) {
        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.AI_TRADING_DISABLED,
          severity: AuditSeverity.WARNING,
          resourceType: 'TradingSession',
          resourceId: 'not-started',
          metadata: {
            brokerConnectionId: connection.id,
            blockedReason: 'OPENING_SNAPSHOT_UNAVAILABLE',
            detail: (err as Error).message,
          },
        });
        throw new ForbiddenException(
          `LIVE trading requires a fresh accepted account snapshot for connection ` +
            `${connection.id} — ${(err as Error).message} (fail-closed, no session started).`,
        );
      }
      const fields = this.requireSnapshotFinancialFields(snapshot, connection.id);
      return {
        balance: fields.balance,
        source: 'ACCEPTED_SNAPSHOT',
        binding: {
          accountCurrency: fields.currency,
          openingSnapshotId: snapshot.id,
          openingSnapshotGeneration: snapshot.generation,
          initialPeakEquity: fields.equity,
        },
      };
    }

    // PAPER / DEMO: prefer the accepted versioned snapshot.
    try {
      const snapshot = await this.brokerAccountSnapshotService.readLatestAcceptedSnapshot(
        connection.id,
      );
      if (snapshot) {
        const fields = this.requireSnapshotFinancialFields(snapshot, connection.id);
        return {
          balance: fields.balance,
          source: 'ACCEPTED_SNAPSHOT',
          binding: {
            accountCurrency: fields.currency,
            openingSnapshotId: snapshot.id,
            openingSnapshotGeneration: snapshot.generation,
            initialPeakEquity: fields.equity,
          },
        };
      }
    } catch (err) {
      throw new ForbiddenException(
        `Broker account snapshot authority could not be read for connection ` +
          `${connection.id} — ${(err as Error).message} (fail-closed, no session started).`,
      );
    }

    // No accepted snapshot yet: STRICT projection read (never invented).
    let state: { balance: string | null; equity: string | null; currency?: string | null } | null;
    try {
      state = await this.brokerService.getBrokerAccountState(connection.id);
    } catch (err) {
      throw new ForbiddenException(
        `Broker account state read failed for connection ${connection.id} — ` +
          `${(err as Error).message} (fail-closed, no session started).`,
      );
    }
    const projectionBalance = state?.balance ?? null;
    const projectionEquity = state?.equity ?? null;
    const projectionCurrency = state?.currency ?? null;
    const malformed =
      !projectionBalance ||
      !projectionEquity ||
      !projectionCurrency ||
      !ExactDecimal.tryParse(projectionBalance) ||
      !ExactDecimal.tryParse(projectionEquity);
    if (malformed) {
      throw new ForbiddenException(
        `Broker account financial state is unavailable for connection ${connection.id} ` +
          '(missing/unparseable balance or equity, or unknown currency) — no trading ' +
          'session may start on invented state (fail-closed).',
      );
    }
    return {
      balance: projectionBalance,
      source: 'BROKER_ACCOUNT_READ',
      // No snapshot provenance on this path — the session's opening-snapshot
      // binding stays null (never fabricated), and the projection read's
      // currency/equity are persisted through the audit + session columns.
      binding: undefined,
    };
  }

  /**
   * §6: one coherent observation — returns the NARROWED non-null parseable
   * money fields + known currency (throws typed ForbiddenException otherwise).
   */
  private requireSnapshotFinancialFields(
    snapshot: BrokerAccountSnapshot,
    connectionId: string,
  ): { balance: string; equity: string; currency: string } {
    if (
      !snapshot.balance ||
      !snapshot.equity ||
      !snapshot.currency ||
      !ExactDecimal.tryParse(snapshot.balance) ||
      !ExactDecimal.tryParse(snapshot.equity)
    ) {
      throw new ForbiddenException(
        `Accepted account snapshot for connection ${connectionId} carries malformed ` +
          'financial fields — no trading session may start from it (fail-closed).',
      );
    }
    return {
      balance: snapshot.balance,
      equity: snapshot.equity,
      currency: snapshot.currency,
    };
  }

  /**
   * Resolve the EXACT requested broker connection (Round 5, issue #295).
   *
   * There is NO fallback to findActiveConnectionForUser — the exact connection
   * is named by the caller and scoped by userId (ownership). Non-CONNECTED is
   * rejected before any session state is touched.
   */
  private async resolveConnection(userId: string, requestedId: string): Promise<BrokerConnection> {
    const conn = await this.brokerService.findConnectionById(requestedId, userId);
    if (conn.status !== BrokerConnectionStatus.CONNECTED) {
      throw new ForbiddenException(
        `Broker connection is ${conn.status}, not CONNECTED. Connect it before starting a session.`,
      );
    }
    return conn;
  }

  private assertBrokerConnectionHealthy(connection: BrokerConnection): void {
    if (connection.consecutiveFailureCount >= 3) {
      throw new ForbiddenException(
        'Broker connection has repeated health-check failures. ' +
          'Test or reconnect your broker before starting a session.',
      );
    }

    if (!connection.lastHealthCheckAt) {
      throw new ForbiddenException(
        'Broker connection has no health check on record. ' +
          'Test your broker connection before starting a session.',
      );
    }

    const staleness = Date.now() - connection.lastHealthCheckAt.getTime();
    if (staleness > TradingService.BROKER_HEALTH_MAX_STALENESS_MS) {
      throw new ForbiddenException(
        'Broker health check is stale. Test your broker connection before starting a session.',
      );
    }
  }
}
