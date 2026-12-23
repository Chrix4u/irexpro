import { resumeExistingLiveDailyLossSession } from '../execution/services/live-recovery-session';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { allocationAccountLockKey } from '../execution/services/allocation-account-lock-key';
import { verifyFlatLiveBrokerExposure } from './live-recovery-broker-evidence';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { ExactDecimal } from '../../common/utils/exact-decimal';
import { BrokerService } from '../broker/broker.service';
import { BrokerConnection } from '../broker/entities/broker-connection.entity';
import { ExecutionService } from '../execution/execution.service';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';
import { DailyRiskPeriod } from '../execution/entities/daily-risk-period.entity';
import { TradingSessionStatus } from '../execution/entities/trading-session.entity';
import { RiskProfile } from '../risk/entities/risk-profile.entity';
import { LIVE_CONCURRENT_POSITIONS_CEILING } from '../execution/services/pepperstone-live-micro-risk';
import {
  PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
  resolveApprovedLiveExecutionPolicy,
} from '../risk/account-live-risk-policy';
import { AuditAction } from '../../common/enums/audit-action.enum';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import { AuditService } from '../audit/audit.service';
import { TradingService } from './trading.service';

/**
 * DailyLossProtectionService — the account-scoped daily-loss protection
 * status + explicit owner decision authority (2026-12-22 engineering
 * directive, requirement A).
 *
 * DESIGN CONTRACT
 * ───────────────
 *  - ACCOUNT SCOPING: every read and write is bound to
 *    (authenticated userId, exact brokerConnectionId, logicalAccountKey,
 *    accountCurrency, authoritative risk day). Another user's connection is a 404;
 *    another account of the SAME user never contributes measurements and
 *    never receives decisions (the broker-level gates in TradingService
 *    keep their own scope checks on top).
 *
 *  - PROTECTION STATUS is a read-only projection. It never grants or
 *    denies execution. The measured facts are the SAME ones the
 *    authoritative gates use:
 *      · LIVE (pepperstone-ctrader USD): the gross realised daily loss the
 *        allocation guard charges (realised_pnl + commission + swap,
 *        embedded provider costs, CLOSED losing trades since the allocation day boundary) against
 *        the snapshot-equity cap — identical to the deployed
 *        ALLOCATION_LIVE_MICRO_DAILY_LOSS gate and the existing notice.
 *      · DEMO: the exact account+currency scoped net losing-trade total the
 *        risk engine charges (DailyRiskPeriodService, reset-window aware)
 *        against the profile daily-loss percent of the session opening
 *        balance (the risk engine's denominator), falling back to the
 *        durable DailyRiskPeriod day baseline.
 *    Unprovable baselines surface as state=UNAVAILABLE — never guessed.
 *
 *  - REMAINING WAITING TIME: DEMO uses the UTC day; supported LIVE accounts use the allocation day.
 *    Keeping protection waits until the applicable next period,
 *    when a new risk period starts with a fresh window; the value is
 *    captured at decision time in the append-only ledger.
 *
 *  - OWNER DECISIONS (explicit acknowledgement required, acknowledged=true
 *    only — never a default):
 *      · KEEP_PROTECTION — records the owner's acknowledgement that they
 *        saw the triggered protection and chose to wait. Changes NO
 *        protection, session, trade or accounting state anywhere.
 *      · RESET_AND_RESUME — DEMO ONLY in this release. Delegates to the
 *        existing, independently reviewed reset paths in TradingService
 *        (session-scoped resume or broker-scoped cutoff), preserving every
 *        one of their gates. Historical P&L is never modified; the
 *        measurement window moves forward from the reset timestamp.
 *        LIVE accounts fail closed with a typed
 *        LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW error: no LIVE
 *        reset path exists in this release by design. The separately
 *        reviewable LIVE design package
 *        (docs/risk/live-protection-and-concurrency-review-package-20261222.md)
 *        specifies what an approved LIVE variant must prove first.
 *
 *  - DUPLICATE REQUESTS: the request claim is durable before delegation,
 *    and decisions for the same logical account are serialized. Completed
 *    replays converge on the recorded decision; uncertain claims fail closed.
 *
 *  - AUDIT: every decision and every LIVE refusal is audit-logged. The
 *    decision ledger itself is append-only (migration trigger rejects
 *    UPDATE/DELETE) so the acknowledgement trail can never be rewritten.
 */
@Injectable()
export class DailyLossProtectionService {
  /** Protection state values shared by status, ledger CHECK and decisions. */
  static readonly PROTECTION_STATES = ['ACTIVE', 'NOT_TRIGGERED', 'UNAVAILABLE'] as const;
  static readonly ACTIONS = ['KEEP_PROTECTION', 'RESET_AND_RESUME'] as const;

  constructor(
    private readonly dataSource: DataSource,
    protected readonly brokerService: BrokerService,
    private readonly executionService: ExecutionService,
    private readonly dailyRiskPeriodService: DailyRiskPeriodService,
    private readonly tradingService: TradingService,
    private readonly auditService: AuditService,
    @InjectRepository(RiskProfile)
    private readonly riskProfileRepo: Repository<RiskProfile>,
    @InjectRepository(DailyRiskPeriod)
    private readonly dailyRiskPeriodRepo: Repository<DailyRiskPeriod>,
  ) {}

  // ─── Status projection ─────────────────────────────────────────────────────

  async getStatus(
    userId: string,
    brokerConnectionId: string,
    now?: Date,
  ): Promise<DailyLossProtectionStatus> {
    const scope = await this.resolveScope(userId, brokerConnectionId);
    return this.projectStatus(scope, now ?? new Date());
  }

  // ─── Owner decisions ───────────────────────────────────────────────────────

  async recordDecision(
    userId: string,
    input: {
      brokerConnectionId: string;
      action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
      acknowledged: boolean;
      requestId: string;
      now?: Date;
    },
  ): Promise<DailyLossProtectionDecisionResult> {
    if (input.action !== 'KEEP_PROTECTION' && input.action !== 'RESET_AND_RESUME') {
      throw new BadRequestException('Action must be KEEP_PROTECTION or RESET_AND_RESUME.');
    }
    if (input.acknowledged !== true) {
      throw new BadRequestException(
        'Explicit owner acknowledgement (acknowledged=true) is required before a protection decision can be recorded.',
      );
    }
    if (typeof input.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(input.requestId)) {
      throw new BadRequestException(
        'requestId is required (1-200 chars, letters/digits/dot/underscore/colon/dash) for idempotent decision recording.',
      );
    }

    const scope = await this.resolveScope(userId, input.brokerConnectionId);
    const now = input.now ?? new Date();

    return this.withDecisionLock(
      JSON.stringify([userId, scope.logicalAccountKey, scope.accountCurrency]),
      async () => this.recordScopedDecision(userId, input, scope, now),
    );
  }

  private async recordScopedDecision(
    userId: string,
    input: { action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME'; requestId: string },
    scope: { connection: BrokerConnection; logicalAccountKey: string; accountCurrency: string },
    now: Date,
  ): Promise<DailyLossProtectionDecisionResult> {
    // Replays are bound to the exact account and action.
    const existing = await this.dataSource.query(
      `SELECT * FROM ${this.decisionsTableName()}
       WHERE user_id=$1 AND request_id=$2 LIMIT 1`,
      [userId, input.requestId],
    );
    if (Array.isArray(existing) && existing.length > 0) {
      const row = existing[0] as Record<string, unknown>;
      if (
        row.broker_connection_id !== scope.connection.id ||
        row.logical_account_key !== scope.logicalAccountKey ||
        row.account_currency !== scope.accountCurrency ||
        row.account_type !== scope.connection.accountType ||
        row.action !== input.action
      ) {
        throw new ConflictException('Request id is already bound to a different decision.');
      }
      return {
        recorded: false,
        duplicate: true,
        action: String(row.action) as 'KEEP_PROTECTION' | 'RESET_AND_RESUME',
        decisionAt: new Date(String(row.decision_at)).toISOString(),
        resetApplied: row.reset_applied === true,
        status: await this.projectStatus(scope, now),
      };
    }

    const before = await this.projectStatus(scope, now);

    if (input.action === 'KEEP_PROTECTION') {
      if (before.protection.state !== 'ACTIVE') {
        // An acknowledgement of a protection that is not currently triggered
        // would be a meaningless record — refuse rather than guess.
        throw new BadRequestException(
          before.protection.state === 'UNAVAILABLE'
            ? 'The daily-loss protection state is currently unprovable; an acknowledgement cannot be recorded against it.'
            : 'The daily-loss protection is not currently triggered; there is nothing to keep yet.',
        );
      }
      await this.claimDecisionRequest(userId, input.requestId, input.action, scope);
      const decisionAt = await this.insertDecisionRow(scope, {
        action: 'KEEP_PROTECTION',
        riskPeriodDate: before.riskPeriodDate,
        protectionState: 'ACTIVE',
        recordedLossUsd: before.protection.recordedLossUsd,
        remainingWaitSeconds: before.protection.remainingWaitSeconds,
        resetApplied: false,
        requestId: input.requestId,
        now,
      });
      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.RISK_PROTECTION_ACKNOWLEDGEMENT_RECORDED,
        severity: AuditSeverity.INFO,
        resourceType: 'BrokerConnection',
        resourceId: scope.connection.id,
        metadata: {
          brokerConnectionId: scope.connection.id,
          logicalAccountKey: scope.logicalAccountKey,
          accountCurrency: scope.accountCurrency,
          accountType: scope.connection.accountType,
          riskPeriodDate: before.riskPeriodDate,
          action: 'KEEP_PROTECTION',
          decisionAt,
          recordedLossUsd: before.protection.recordedLossUsd,
          capUsd: before.protection.capUsd,
          remainingWaitSeconds: before.protection.remainingWaitSeconds,
          protectionStateChanged: false,
          historicalPnlPreserved: true,
        },
      });
      return {
        recorded: true,
        duplicate: false,
        action: 'KEEP_PROTECTION',
        decisionAt,
        resetApplied: false,
        status: await this.projectStatus(scope, now),
      };
    }

    if (scope.connection.accountType === 'LIVE') {
      return this.recordLiveRecovery(userId, input.requestId, scope, before);
    }

    // RESET_AND_RESUME — existing DEMO delegate.
    if (before.protection.state !== 'ACTIVE') {
      throw new BadRequestException(
        before.protection.state === 'UNAVAILABLE'
          ? 'The daily-loss protection state is currently unprovable; a reset cannot be authorized against it.'
          : 'The daily-loss protection is not currently triggered; there is nothing to reset.',
      );
    }

    // Delegate to the existing reviewed reset paths, preserving ALL of their
    // gates. Their typed failures (Forbidden/NotFound/BadRequest) propagate.
    const openSession = await this.executionService.getOpenSessionForConnection(
      userId,
      scope.connection.id,
    );
    let resetOutcome: { resetAt: string; resetCount: number; message: string };
    if (openSession) {
      if (openSession.status !== TradingSessionStatus.SUSPENDED_RISK_LIMIT) {
        throw new ForbiddenException(
          'An open trading session exists for this account and is not risk-suspended. ' +
            'Use the session controls for that session instead of the protection reset.',
        );
      }
      await this.claimDecisionRequest(userId, input.requestId, input.action, scope);
      const resumed = await this.tradingService.resetDailyLossProtection(
        userId,
        openSession.id,
        true,
      );
      resetOutcome = {
        resetAt: resumed.resetAt,
        resetCount: resumed.resetCount,
        message: resumed.message,
      };
    } else {
      await this.claimDecisionRequest(userId, input.requestId, input.action, scope);
      const reset = await this.tradingService.resetDailyLossProtectionForBroker(
        userId,
        scope.connection.id,
        true,
      );
      resetOutcome = {
        resetAt: reset.resetAt,
        resetCount: reset.resetCount,
        message: reset.message,
      };
    }

    const decisionAt = await this.insertDecisionRow(scope, {
      action: 'RESET_AND_RESUME',
      riskPeriodDate: before.riskPeriodDate,
      protectionState: 'ACTIVE',
      recordedLossUsd: before.protection.recordedLossUsd,
      remainingWaitSeconds: before.protection.remainingWaitSeconds,
      resetApplied: true,
      requestId: input.requestId,
      now,
    });
    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_PROTECTION_RESET_CONFIRMED,
      severity: AuditSeverity.WARNING,
      resourceType: 'BrokerConnection',
      resourceId: scope.connection.id,
      metadata: {
        brokerConnectionId: scope.connection.id,
        logicalAccountKey: scope.logicalAccountKey,
        accountCurrency: scope.accountCurrency,
        accountType: 'DEMO',
        riskPeriodDate: before.riskPeriodDate,
        action: 'RESET_AND_RESUME',
        decisionAt,
        recordedLossUsdAtDecision: before.protection.recordedLossUsd,
        resetAt: resetOutcome.resetAt,
        resetCount: resetOutcome.resetCount,
        resetPath: openSession ? 'SESSION_SCOPED_RESUME' : 'BROKER_SCOPED_CUTOFF',
        historicalPnlPreserved: true,
      },
    });

    const after = await this.projectStatus(scope, now);
    return {
      recorded: true,
      duplicate: false,
      action: 'RESET_AND_RESUME',
      decisionAt,
      resetApplied: true,
      reset: resetOutcome,
      status: after,
    };
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /** Auth + account isolation + scope resolution for one exact connection. */
  private async recordLiveRecovery(
    userId: string,
    requestId: string,
    scope: { connection: BrokerConnection; logicalAccountKey: string; accountCurrency: string },
    before: DailyLossProtectionStatus,
  ): Promise<DailyLossProtectionDecisionResult> {
    if (
      process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL !== 'enabled' ||
      !before.ownerDecisions.liveResetAuthorization?.available
    ) {
      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.RISK_PROTECTION_RESET_REFUSED_LIVE_UNAPPROVED,
        severity: AuditSeverity.WARNING,
        resourceType: 'BrokerConnection',
        resourceId: scope.connection.id,
        metadata: {
          brokerConnectionId: scope.connection.id,
          logicalAccountKey: scope.logicalAccountKey,
          accountCurrency: scope.accountCurrency,
          accountType: 'LIVE',
          requestId: requestId,
          refusal: 'LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW',
          protectionStateAtRefusal: 'PROJECTED_ONLY',
          historicalPnlPreserved: true,
          liveStateTouched: false,
        },
      });
      throw new ForbiddenException(
        'LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW: A valid, unexpired, account-scoped LIVE recovery authorization is required.',
      );
    }
    if (before.protection.state !== 'ACTIVE') {
      throw new ConflictException('Current LIVE loss protection is not confirmed active');
    }
    const evidence = await verifyFlatLiveBrokerExposure(scope.connection, (connectionId, ownerId) =>
      this.brokerService.readLivePolicyNativeExposure(connectionId, ownerId),
    );
    const decision = await this.dataSource.transaction(async (em) => {
      const lock = await em.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', [
        allocationAccountLockKey(userId, scope.logicalAccountKey),
      ]);
      if (lock[0]?.acquired !== true) {
        throw new ConflictException('Account allocation is busy; refresh status');
      }
      const current = await em.getRepository(BrokerConnection).findOne({
        where: { id: scope.connection.id, userId },
        lock: { mode: 'pessimistic_write' },
      });
      const ageMs = Date.now() - evidence.verifiedAt.getTime();
      if (
        !current ||
        current.deletedAt ||
        current.logicalAccountKey !== scope.logicalAccountKey ||
        current.accountCurrency !== scope.accountCurrency ||
        current.accountType !== 'LIVE' ||
        current.brokerId !== 'pepperstone-ctrader' ||
        current.providerBrokerIdentity !== 'pepperstone' ||
        current.credentialGeneration !== scope.connection.credentialGeneration ||
        !current.liveTradingEnabled ||
        !this.brokerService.isConnectionExecutable(current) ||
        ageMs < 0 ||
        ageMs > 10_000
      ) {
        throw new ConflictException('The LIVE account or reconciliation evidence changed');
      }
      const local = await em.query(
        `SELECT 1 WHERE
          EXISTS (SELECT 1 FROM trading.capital_allocations
            WHERE user_id=$1 AND logical_account_key=$3 AND status='ACTIVE')
          OR EXISTS (SELECT 1 FROM trading.trades
            WHERE user_id=$1 AND broker_connection_id=$2
              AND status IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
          OR EXISTS (SELECT 1 FROM trading.orders
            WHERE broker_connection_id=$2
              AND status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
          OR EXISTS (SELECT 1 FROM trading.trade_intents
            WHERE user_id=$1 AND broker_connection_id=$2 AND status='CREATED' AND expires_at>NOW())`,
        [userId, current.id, scope.logicalAccountKey],
      );
      if (local.length)
        throw new ConflictException('Settle all open and in-flight exposure before recovery');
      const now = new Date();
      if (now.getTime() - evidence.verifiedAt.getTime() > 10_000) {
        throw new ConflictException('LIVE exposure evidence expired before commit');
      }
      const claimed = await em.query(
        `WITH claimed AS (
          UPDATE ${this.liveRecoveryTableName()}
          SET status='CONSUMED', consumed_request_id=$6, consumed_at=$7,
              reconciliation_verified_at=$8
          WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3
            AND account_currency=$4 AND account_type='LIVE' AND risk_period_date=$5
            AND risk_period_date=CURRENT_DATE AND status='APPROVED'
            AND revoked_at IS NULL AND expires_at>$7 AND allocation_guard_reviewed_at IS NOT NULL
            AND broker_credential_generation=$9
            AND EXISTS (
              SELECT 1 FROM trading.risk_profiles p
              WHERE p.user_id=$1 AND p.revision=risk_profile_revision
                AND p.approved_live_risk_policy->>'brokerConnectionId'=$2::uuid::text
                AND p.approved_live_risk_policy->>'logicalAccountKey'=$3
            )
          RETURNING id, risk_profile_revision
        ) SELECT id, risk_profile_revision FROM claimed`,
        [
          userId,
          current.id,
          scope.logicalAccountKey,
          scope.accountCurrency,
          before.riskPeriodDate,
          requestId,
          now.toISOString(),
          evidence.verifiedAt.toISOString(),
          current.credentialGeneration,
        ],
      );
      if (claimed.length !== 1)
        throw new ConflictException('LIVE recovery authorization changed or expired');
      const resumed = await resumeExistingLiveDailyLossSession((sql, args) => em.query(sql, args), {
        userId,
        connectionId: current.id,
        logicalAccountKey: scope.logicalAccountKey,
        reviewedRevision: claimed[0].risk_profile_revision,
      });
      const at = await this.insertDecisionRow(
        scope,
        {
          action: 'RESET_AND_RESUME',
          riskPeriodDate: before.riskPeriodDate,
          protectionState: 'ACTIVE',
          recordedLossUsd: before.protection.recordedLossUsd,
          remainingWaitSeconds: before.protection.remainingWaitSeconds,
          resetApplied: true,
          requestId,
          now,
        },
        em,
      );
      await this.auditService.logInTransaction(
        {
          actorUserId: userId,
          action: AuditAction.RISK_PROTECTION_RESET_CONFIRMED,
          severity: AuditSeverity.INFO,
          resourceType: 'BrokerConnection',
          resourceId: current.id,
          metadata: {
            accountType: 'LIVE',
            riskPeriodDate: before.riskPeriodDate,
            requestId,
            reconciliationVerifiedAt: evidence.verifiedAt.toISOString(),
            historicalPnlPreserved: true,
            sessionStarted: false,
            sessionId: resumed.sessionId,
            resumed: resumed.resumed,
          },
        },
        em,
      );
      return { at, ...resumed };
    });
    return {
      recorded: true,
      duplicate: false,
      action: 'RESET_AND_RESUME',
      decisionAt: decision.at,
      resetApplied: true,
      reset: {
        resetAt: decision.at,
        resetCount: 1,
        message: decision.resumed
          ? 'The existing daily-loss-suspended session resumed under the approved recovery allowance. Other risk checks still apply.'
          : 'The recovery allowance was applied to the existing active session. Other risk checks still apply.',
      },
      status: await this.projectStatus(scope, new Date()),
    };
  }

  private async resolveScope(
    userId: string,
    brokerConnectionId: string,
  ): Promise<{
    connection: BrokerConnection;
    logicalAccountKey: string;
    accountCurrency: string;
  }> {
    if (typeof userId !== 'string' || !userId) {
      throw new BadRequestException('Authenticated user is required.');
    }
    // Account isolation: a connection of ANOTHER user is a 404 — it can
    // never be addressed by id guessing.
    const connection = await this.brokerService.findConnectionById(brokerConnectionId, userId);
    if (!connection.logicalAccountKey || !connection.accountCurrency) {
      throw new NotFoundException(
        'The broker account identity is not verified yet for the daily-loss protection scope.',
      );
    }
    return {
      connection,
      logicalAccountKey: connection.logicalAccountKey,
      accountCurrency: connection.accountCurrency,
    };
  }

  /** Read-only protection projection — never an execution authority. */
  private async projectStatus(
    scope: {
      connection: BrokerConnection;
      logicalAccountKey: string;
      accountCurrency: string;
    },
    now: Date,
  ): Promise<DailyLossProtectionStatus> {
    const isLive = scope.connection.accountType === 'LIVE';
    const supportedLive =
      isLive &&
      scope.connection.brokerId === 'pepperstone-ctrader' &&
      scope.connection.providerBrokerIdentity === 'pepperstone' &&
      scope.accountCurrency === 'USD';
    const period = supportedLive
      ? await this.getLiveAllocationPeriod(now)
      : {
          day: this.utcDayKey(now),
          start: new Date(`${this.utcDayKey(now)}T00:00:00.000Z`),
          end: this.nextUtcMidnight(now),
        };
    const riskPeriodDate = period.day;
    const periodEnd = period.end;
    const remainingWaitSeconds = Math.max(
      0,
      Math.floor((periodEnd.getTime() - now.getTime()) / 1000),
    );

    let recordedLossUsd: string | null = null;
    let capPercent: string | null = null;
    let capBasisUsd: string | null = null;
    let capUsd: string | null = null;
    let measurement: 'LIVE_ALLOCATION_GUARD_GROSS' | 'RISK_ENGINE_NET' | null = null;
    let unavailabilityReason: string | null = null;
    let ownerApprovalEnabledForPolicy = false;

    if (isLive && !supportedLive) {
      unavailabilityReason =
        'No certified daily-loss diagnostic for this LIVE broker/account scope.';
    } else if (supportedLive) {
      // LIVE: the gross realised loss the allocation guard charges, against
      // the snapshot-equity cap (identical to the deployed notice + gate).
      measurement = 'LIVE_ALLOCATION_GUARD_GROSS';
      const gross = await this.getLiveGrossDailyLoss(scope.connection.id, period.start);
      const equity = await this.getLiveSnapshotEquity(scope.connection.id, now);
      const profile = await this.riskProfileRepo.findOne({
        where: { userId: scope.connection.userId },
      });
      // The independent pilot cap; an approved policy may lower it. Matches
      // the allocation guard's approvedLivePolicy?.maxDailyLossPercent ?? 4.
      let capPercentRaw: string | null = null;
      let approvedCap: string | null = null;
      let approvedPolicyUnprovable = false;
      try {
        const approved = resolveApprovedLiveExecutionPolicy(
          {
            userId: scope.connection.userId,
            revision: profile?.revision ?? 0,
            riskAcknowledgementAccepted: profile?.riskAcknowledgementAccepted === true,
            approvedLiveRiskPolicy: (profile?.approvedLiveRiskPolicy ?? null) as Record<
              string,
              unknown
            > | null,
          } as unknown as Parameters<typeof resolveApprovedLiveExecutionPolicy>[0],
          scope.connection as unknown as Parameters<typeof resolveApprovedLiveExecutionPolicy>[1],
          scope.accountCurrency,
        );
        approvedCap = approved?.maxDailyLossPercent ?? null;
        ownerApprovalEnabledForPolicy =
          approved !== null && process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL === 'enabled';
      } catch {
        approvedPolicyUnprovable = true;
      }
      capPercentRaw = approvedCap ?? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT;
      if (gross !== null && equity?.isPositive() && profile && !approvedPolicyUnprovable) {
        recordedLossUsd = gross;
        capBasisUsd = equity.toString();
        capPercent = capPercentRaw;
        capUsd = ExactDecimal.percentOf(capPercentRaw as string, equity.toString()).toString();
      } else {
        unavailabilityReason = approvedPolicyUnprovable
          ? 'The approved LIVE policy cannot be verified.'
          : gross === null
            ? 'The gross daily realised loss cannot be verified for this account.'
            : 'A current profile and fresh, provable snapshot equity are required for the cap basis.';
      }
    } else {
      // DEMO: the exact scoped net losing-trade total the risk engine
      // charges, against the profile percent of the session opening balance
      // (the risk engine's denominator), falling back to the durable day
      // baseline. Reset-window aware via DailyRiskPeriodService.
      measurement = 'RISK_ENGINE_NET';
      const exact = await this.dailyRiskPeriodService.getTodayRealisedLossExact({
        userId: scope.connection.userId,
        logicalAccountKey: scope.logicalAccountKey,
        accountCurrency: scope.accountCurrency,
        now,
      });
      const profile = await this.riskProfileRepo.findOne({
        where: { userId: scope.connection.userId },
      });
      const openSession = await this.executionService.getOpenSessionForConnection(
        scope.connection.userId,
        scope.connection.id,
      );
      let openingBalance: string | null = null;
      let capBasisSource: 'SESSION_OPENING_BALANCE' | 'DAILY_RISK_PERIOD_BASELINE' | null = null;
      const sessionBalance = openSession?.openingBalance ?? null;
      if (
        typeof sessionBalance === 'string' &&
        ExactDecimal.tryParse(sessionBalance)?.isPositive()
      ) {
        openingBalance = sessionBalance;
        capBasisSource = 'SESSION_OPENING_BALANCE';
      } else {
        const period = await this.dailyRiskPeriodRepo.findOne({
          where: {
            userId: scope.connection.userId,
            logicalAccountKey: scope.logicalAccountKey,
            riskPeriodDate,
          },
        });
        if (period && ExactDecimal.tryParse(period.openingBalance)?.isPositive()) {
          openingBalance = period.openingBalance;
          capBasisSource = 'DAILY_RISK_PERIOD_BASELINE';
        }
      }
      if (exact.complete && profile && openingBalance && capBasisSource) {
        recordedLossUsd = exact.total.startsWith('-') ? exact.total.slice(1) : exact.total;
        capPercent = profile.maxDailyLossPercent;
        capBasisUsd = openingBalance;
        capUsd = ExactDecimal.percentOf(profile.maxDailyLossPercent, openingBalance).toString();
      } else {
        unavailabilityReason = !exact.complete
          ? "Today's realised loss cannot be proven complete for this account (legacy rows without provenance)."
          : !profile
            ? 'The risk profile is unavailable for the daily-loss percent.'
            : 'No provable session opening balance or durable day baseline is available for the cap basis.';
      }
    }

    const lossExact = recordedLossUsd !== null ? ExactDecimal.tryParse(recordedLossUsd) : null;
    const capExact = capUsd !== null ? ExactDecimal.tryParse(capUsd) : null;
    let state: 'ACTIVE' | 'NOT_TRIGGERED' | 'UNAVAILABLE';
    if (recordedLossUsd === null || !lossExact || !capExact || !capPercent) {
      state = 'UNAVAILABLE';
    } else if (lossExact.gte(capExact)) {
      state = 'ACTIVE';
    } else {
      state = 'NOT_TRIGGERED';
    }

    const decisionsToday = await this.countDecisionsToday(scope, riskPeriodDate);
    const lastAcknowledgement = await this.getLatestAcknowledgement(scope, riskPeriodDate);

    // LIVE reset authorization: fail-closed pending review in this release.
    let liveResetAuthorization: DailyLossProtectionStatus['ownerDecisions']['liveResetAuthorization'] =
      isLive
        ? {
            mode: 'FAIL_CLOSED_PENDING_REVIEW' as const,
            available: false as const,
            outstandingRequirements: [
              'An explicit, independently reviewed LIVE protection-reset approval for this exact account',
              'Reviewed allocation-guard treatment of a LIVE reset window (the LIVE guard charges gross losses since the allocation day boundary, reset-blind)',
              'Broker reconciliation proof that no open/pending exposure is being masked by the reset',
              'Audit + rollback evidence for the LIVE activation, published before any LIVE reset path is enabled',
            ],
          }
        : null;

    // DEMO reset availability: offered exactly when the protection is
    // triggered. The actual path (session-scoped resume vs broker-scoped
    // cutoff) is validated with all its gates at decision time.
    const activeLiveApproval =
      isLive && process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL === 'enabled'
        ? await this.findApprovedLiveRecovery(scope.connection.userId, scope, riskPeriodDate, now)
        : null;
    if (activeLiveApproval) {
      liveResetAuthorization = {
        mode: 'APPROVED_REVIEW_ACTIVE' as const,
        available: true as const,
        approvalReference: activeLiveApproval.approval_reference,
        additionalRiskBudgetUsd: activeLiveApproval.additional_risk_budget_usd,
        expiresAt: new Date(activeLiveApproval.expires_at).toISOString(),
        outstandingRequirements: [] as [],
      };
    }
    const resetAvailable = isLive
      ? state === 'ACTIVE' && Boolean(activeLiveApproval)
      : state === 'ACTIVE';

    return {
      supported: true,
      brokerConnectionId: scope.connection.id,
      logicalAccountKey: scope.logicalAccountKey,
      accountCurrency: scope.accountCurrency,
      accountType: isLive ? ('LIVE' as const) : ('DEMO' as const),
      riskPeriodDate,
      protection: {
        state,
        unavailabilityReason: state === 'UNAVAILABLE' ? unavailabilityReason : null,
        measurement,
        recordedLossUsd: recordedLossUsd ?? '0',
        capPercent: capPercent ?? null,
        capBasisUsd: capBasisUsd ?? null,
        capUsd: capUsd ?? null,
        thresholdReached: state === 'ACTIVE',
        periodStartIso: period.start.toISOString(),
        periodEndIso: periodEnd.toISOString(),
        remainingWaitSeconds: isLive && !supportedLive ? 0 : remainingWaitSeconds,
        historicalPnlPreserved: true as const,
      },
      ownerDecisions: {
        keepProtectionAvailable: state === 'ACTIVE',
        liveApprovalRequestAvailable:
          supportedLive &&
          state === 'ACTIVE' &&
          ownerApprovalEnabledForPolicy &&
          !activeLiveApproval,
        resetAndResumeAvailable: resetAvailable,
        resetAndResumeRefusal: isLive
          ? activeLiveApproval
            ? null
            : 'LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW'
          : state === 'ACTIVE'
            ? null
            : 'PROTECTION_NOT_TRIGGERED',
        liveResetAuthorization,
        decisionsToday,
        lastAcknowledgement,
      },
      concurrentPositionAuthority: await this.projectConcurrentAuthority(
        scope,
        isLive,
        supportedLive,
      ),
    };
  }

  async findApprovedLiveRecovery(
    userId: string,
    scope: { connection: BrokerConnection; logicalAccountKey: string; accountCurrency: string },
    riskPeriodDate: string,
    now: Date,
  ) {
    const rows = await this.dataSource.query(
      `SELECT id, approval_reference, CAST(additional_risk_budget_usd AS text) AS additional_risk_budget_usd, expires_at FROM ${this.liveRecoveryTableName()}
       WHERE user_id = $1 AND broker_connection_id = $2 AND logical_account_key = $3 AND account_currency = $4
         AND risk_period_date = $5 AND status = 'APPROVED' AND revoked_at IS NULL AND expires_at > $6
         AND reconciliation_verified_at IS NOT NULL AND allocation_guard_reviewed_at IS NOT NULL
       ORDER BY authorized_at DESC LIMIT 1`,
      [
        userId,
        scope.connection.id,
        scope.logicalAccountKey,
        scope.accountCurrency,
        riskPeriodDate,
        now.toISOString(),
      ],
    );
    return rows[0] ?? null;
  }

  async createLiveRecoveryApproval(
    userId: string,
    input: {
      brokerConnectionId: string;
      expectedRecordedLossUsd: string;
      fullDayLossLimitUsd: string;
      acknowledged: boolean;
      idempotencyKey: string;
      verificationMethod: 'OWNER_PASSWORD' | 'OWNER_PASSWORD_AND_MFA';
    },
  ): Promise<DailyLossProtectionStatus> {
    if (process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL !== 'enabled') {
      throw new ForbiddenException('LIVE owner approval is not enabled for this release');
    }
    if (
      input.acknowledged !== true ||
      typeof input.idempotencyKey !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,200}$/.test(input.idempotencyKey) ||
      !['OWNER_PASSWORD', 'OWNER_PASSWORD_AND_MFA'].includes(input.verificationMethod)
    ) {
      throw new BadRequestException('Verified owner confirmation is required');
    }
    const monetary = (value: unknown) =>
      typeof value === 'string' && /^\d{1,13}(\.\d{1,4})?$/.test(value)
        ? ExactDecimal.tryParse(value)
        : null;
    const expectedLoss = monetary(input.expectedRecordedLossUsd);
    const wholeDayLimit = monetary(input.fullDayLossLimitUsd);
    if (!expectedLoss || !wholeDayLimit || !wholeDayLimit.gt(expectedLoss)) {
      throw new BadRequestException('Enter a total daily loss limit above recorded losses');
    }
    const scope = await this.resolveScope(userId, input.brokerConnectionId);
    if (scope.connection.accountType !== 'LIVE')
      throw new BadRequestException('LIVE account required');
    return this.withDecisionLock(
      JSON.stringify([userId, scope.logicalAccountKey, scope.accountCurrency]),
      async () => {
        const currentStatus = await this.projectStatus(scope, new Date());
        const initialCap = ExactDecimal.tryParse(currentStatus.protection.capUsd ?? '');
        const confirmedLoss = ExactDecimal.tryParse(currentStatus.protection.recordedLossUsd);
        const budget = wholeDayLimit.sub(expectedLoss);
        if (
          currentStatus.protection.state !== 'ACTIVE' ||
          !initialCap?.isPositive() ||
          !confirmedLoss ||
          !confirmedLoss.eq(expectedLoss) ||
          budget.gt(initialCap)
        ) {
          throw new ConflictException(
            'Current loss or recovery limit changed. Refresh the account status.',
          );
        }
        const evidence = await verifyFlatLiveBrokerExposure(scope.connection, (id, owner) =>
          this.brokerService.readLivePolicyNativeExposure(id, owner),
        );
        await this.dataSource.transaction(async (em) => {
          const lock = await em.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', [
            allocationAccountLockKey(userId, scope.logicalAccountKey),
          ]);
          if (lock[0]?.acquired !== true)
            throw new ConflictException('Account is busy. Refresh and retry.');
          const current = await em.getRepository(BrokerConnection).findOne({
            where: { id: scope.connection.id, userId },
            lock: { mode: 'pessimistic_write' },
          });
          const profile = await em.getRepository(RiskProfile).findOne({ where: { userId } });
          const reviewedAt = new Date(String(profile?.approvedLiveRiskPolicy?.approvedAt ?? ''));
          const now = new Date();
          if (
            !current ||
            current.deletedAt ||
            current.logicalAccountKey !== scope.logicalAccountKey ||
            current.credentialGeneration !== scope.connection.credentialGeneration ||
            !current.liveTradingEnabled ||
            !this.brokerService.isConnectionExecutable(current) ||
            !profile ||
            !resolveApprovedLiveExecutionPolicy(profile, current, scope.accountCurrency) ||
            !Number.isFinite(reviewedAt.getTime()) ||
            reviewedAt > now ||
            now.getTime() - evidence.verifiedAt.getTime() > 10_000
          ) {
            throw new ConflictException(
              'Current broker identity and approved account policy are required',
            );
          }
          const period = await this.getLiveAllocationPeriod(now);
          const existing = await em.query(
            `SELECT risk_period_date::text AS risk_period_date, recorded_historical_loss_usd::text AS loss,
              additional_risk_budget_usd::text AS budget FROM ${this.liveRecoveryTableName()}
              WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3
                AND account_currency=$4 AND idempotency_key=$5`,
            [
              userId,
              current.id,
              scope.logicalAccountKey,
              scope.accountCurrency,
              input.idempotencyKey,
            ],
          );
          if (existing.length) {
            if (
              existing.length !== 1 ||
              existing[0].risk_period_date !== period.day ||
              !ExactDecimal.tryParse(existing[0].loss)?.eq(expectedLoss) ||
              !ExactDecimal.tryParse(existing[0].budget)?.eq(budget)
            ) {
              throw new ConflictException('This request is already bound to a different approval');
            }
            return;
          }
          const local = await em.query(
            `SELECT 1 WHERE EXISTS (
              SELECT 1 FROM trading.capital_allocations
              WHERE user_id=$1 AND logical_account_key=$3 AND status='ACTIVE'
            ) OR EXISTS (
              SELECT 1 FROM trading.trades WHERE user_id=$1 AND broker_connection_id=$2
              AND status IN ('OPEN','PENDING','RECONCILIATION_PENDING')
            ) OR EXISTS (
              SELECT 1 FROM trading.orders WHERE broker_connection_id=$2
              AND status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
            )`,
            [userId, current.id, scope.logicalAccountKey],
          );
          const liveLoss = await this.getLiveGrossDailyLoss(current.id, period.start, em);
          const provedLoss = liveLoss === null ? null : ExactDecimal.tryParse(liveLoss);
          const expiresAt = new Date(Math.min(now.getTime() + 5 * 60_000, period.end.getTime()));
          if (
            local.length ||
            period.day !== currentStatus.riskPeriodDate ||
            !provedLoss?.eq(expectedLoss) ||
            expiresAt <= now ||
            Date.now() - evidence.verifiedAt.getTime() > 10_000
          ) {
            throw new ConflictException(
              'Exposure or daily-loss evidence changed. Refresh and retry.',
            );
          }
          await em.query(
            `INSERT INTO ${this.liveRecoveryTableName()} (
              user_id, broker_connection_id, logical_account_key, account_currency, account_type,
              risk_period_date, recorded_historical_loss_usd, daily_loss_limit_usd,
              additional_risk_budget_usd, post_auth_baseline_loss_usd, approval_reference,
              approved_by, verification_method, acknowledged, idempotency_key,
              reconciliation_verified_at, allocation_guard_reviewed_at, status, authorized_at, expires_at,
              risk_profile_revision, broker_credential_generation
            ) VALUES ($1::uuid,$2,$3,$4,'LIVE',$5,$6,$7,$8,$6,$9,$1::uuid::text,$10,true,$11,$12,$13,'APPROVED',$14,$15,$16,$17)`,
            [
              userId,
              current.id,
              scope.logicalAccountKey,
              scope.accountCurrency,
              period.day,
              expectedLoss.toString(),
              wholeDayLimit.toString(),
              budget.toString(),
              randomUUID(),
              input.verificationMethod,
              input.idempotencyKey,
              evidence.verifiedAt.toISOString(),
              reviewedAt.toISOString(),
              now.toISOString(),
              expiresAt.toISOString(),
              profile.revision,
              current.credentialGeneration,
            ],
          );
        });
        return this.projectStatus(scope, new Date());
      },
    );
  }

  async getProtectionSettings(userId: string, brokerConnectionId: string) {
    const scope = await this.resolveScope(userId, brokerConnectionId);
    const rows = await this.dataSource.query(
      `SELECT mode, configured_daily_loss_percent::text, configured_daily_loss_usd::text, updated_at
       FROM trading.daily_loss_protection_settings
       WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3 AND account_currency=$4 AND account_type=$5 LIMIT 1`,
      [
        userId,
        scope.connection.id,
        scope.logicalAccountKey,
        scope.accountCurrency,
        scope.connection.accountType,
      ],
    );
    return (
      rows[0] ?? {
        mode: 'OWNER_DECISION',
        configured_daily_loss_percent: null,
        configured_daily_loss_usd: null,
        updated_at: null,
      }
    );
  }

  async updateProtectionSettings(
    userId: string,
    input: {
      brokerConnectionId: string;
      mode: 'AUTOMATIC_PROTECTION' | 'OWNER_DECISION' | 'DISABLED';
      configuredDailyLossPercent?: string | null;
      configuredDailyLossUsd?: string | null;
      acknowledged: boolean;
      verificationMethod: string;
    },
  ) {
    if (input.acknowledged !== true)
      throw new BadRequestException('Explicit acknowledgement (acknowledged=true) is required.');
    if (!['AUTOMATIC_PROTECTION', 'OWNER_DECISION', 'DISABLED'].includes(input.mode))
      throw new BadRequestException('Invalid protection mode.');
    if (!input.verificationMethod?.trim())
      throw new BadRequestException('verificationMethod is required.');
    const scope = await this.resolveScope(userId, input.brokerConnectionId);
    if (
      scope.connection.accountType === 'LIVE' &&
      process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL !== 'enabled'
    ) {
      throw new ForbiddenException('LIVE protection changes are not enabled for this release');
    }
    const prev = await this.getProtectionSettings(userId, scope.connection.id);
    const pct = input.configuredDailyLossPercent
      ? ExactDecimal.tryParse(String(input.configuredDailyLossPercent))
      : null;
    const usd = input.configuredDailyLossUsd
      ? ExactDecimal.tryParse(String(input.configuredDailyLossUsd))
      : null;
    if (pct && !pct.gt(ExactDecimal.ZERO))
      throw new BadRequestException('configuredDailyLossPercent must be > 0.');
    if (usd && !usd.gt(ExactDecimal.ZERO))
      throw new BadRequestException('configuredDailyLossUsd must be > 0.');
    await this.dataSource.query(
      `INSERT INTO trading.daily_loss_protection_settings (user_id, broker_connection_id, logical_account_key, account_currency, account_type, mode, configured_daily_loss_percent, configured_daily_loss_usd, acknowledged, verification_method, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,NOW())
       ON CONFLICT (user_id, broker_connection_id, logical_account_key, account_currency, account_type)
       DO UPDATE SET mode=EXCLUDED.mode, configured_daily_loss_percent=EXCLUDED.configured_daily_loss_percent, configured_daily_loss_usd=EXCLUDED.configured_daily_loss_usd, acknowledged=true, verification_method=EXCLUDED.verification_method, updated_at=NOW()`,
      [
        userId,
        scope.connection.id,
        scope.logicalAccountKey,
        scope.accountCurrency,
        scope.connection.accountType,
        input.mode,
        pct?.toString() ?? null,
        usd?.toString() ?? null,
        input.verificationMethod.trim(),
      ],
    );
    await this.dataSource.query(
      `INSERT INTO trading.daily_loss_protection_settings_audit (user_id, broker_connection_id, logical_account_key, account_currency, account_type, previous_mode, new_mode, configured_daily_loss_percent, configured_daily_loss_usd, acknowledged, verification_method)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)`,
      [
        userId,
        scope.connection.id,
        scope.logicalAccountKey,
        scope.accountCurrency,
        scope.connection.accountType,
        prev.mode ?? null,
        input.mode,
        pct?.toString() ?? null,
        usd?.toString() ?? null,
        input.verificationMethod.trim(),
      ],
    );
    return this.getProtectionSettings(userId, scope.connection.id);
  }

  /** Gross daily loss exactly as the LIVE allocation guard charges it. */
  protected async getLiveGrossDailyLoss(
    brokerConnectionId: string,
    dayStart: Date,
    manager: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<string | null> {
    // Each losing trade contributes separately; winners never offset gross loss.
    const rows: Array<{ daily_loss: string | number | null }> = await manager.query(
      `SELECT COALESCE(SUM(CASE WHEN
           COALESCE(t.realised_pnl,0)+COALESCE(t.commission,0)+COALESCE(t.swap,0) < 0
         THEN -(COALESCE(t.realised_pnl,0)+COALESCE(t.commission,0)+COALESCE(t.swap,0))
         ELSE 0 END),0) AS daily_loss
       FROM ${this.tradesTableName()} t
       WHERE t.broker_connection_id=$1 AND t.status='CLOSED'
         AND t.closed_at >= $2`,
      [brokerConnectionId, dayStart.toISOString()],
    );
    const raw = rows[0]?.daily_loss;
    if (raw === null || raw === undefined) return null;
    const value = ExactDecimal.tryParse(String(raw));
    return value && !value.lt(ExactDecimal.ZERO) ? value.toString() : null;
  }

  /**
   * Investigation transparency (directive objective 1): the effective
   * concurrent-position authority for this account, and — for LIVE — the
   * missing approved policy that keeps the account on the certified
   * single-position fallback.
   */
  private async projectConcurrentAuthority(
    scope: { connection: BrokerConnection; accountCurrency: string },
    isLive: boolean,
    supportedLive: boolean,
  ): Promise<DailyLossProtectionStatus['concurrentPositionAuthority']> {
    if (!isLive) {
      const openCountRows: Array<{ n: string | number }> = await this.dataSource.query(
        `SELECT COUNT(*) AS n
         FROM ${this.tradesTableName()} t
         WHERE t.broker_connection_id=$1
           AND t.status IN ('OPEN','PENDING','RECONCILIATION_PENDING')`,
        [scope.connection.id],
      );
      const openPositionCount = Number(openCountRows[0]?.n ?? 0);
      return {
        accountType: 'DEMO' as const,
        authority: 'DEMO_CAPITAL_ALLOCATION' as const,
        effectiveCapacity: null,
        capacitySemantics:
          'DEMO concurrency is bounded by the explicit capital budget, margin sufficiency and concentration caps — not a fixed position count.',
        openPositionCount,
        approvedPolicyPresent: null,
        missingApproval: null,
        effectiveBlockingCode: null,
      };
    }
    if (!supportedLive) {
      return {
        accountType: 'LIVE',
        authority: 'UNAVAILABLE',
        effectiveCapacity: null,
        capacitySemantics:
          'No certified concurrency diagnostic for this LIVE broker/account scope.',
        openPositionCount: null,
        approvedPolicyPresent: null,
        missingApproval: null,
        effectiveBlockingCode: null,
      };
    }
    const profile = await this.riskProfileRepo.findOne({
      where: { userId: scope.connection.userId },
    });
    let approvedPresent = false;
    let stale = false;
    let capacity = 1;
    try {
      const approved = resolveApprovedLiveExecutionPolicy(
        {
          userId: scope.connection.userId,
          revision: profile?.revision ?? 0,
          riskAcknowledgementAccepted: profile?.riskAcknowledgementAccepted === true,
          approvedLiveRiskPolicy: (profile?.approvedLiveRiskPolicy ?? null) as Record<
            string,
            unknown
          > | null,
        } as unknown as Parameters<typeof resolveApprovedLiveExecutionPolicy>[0],
        scope.connection as unknown as Parameters<typeof resolveApprovedLiveExecutionPolicy>[1],
        scope.accountCurrency,
      );
      if (approved) {
        approvedPresent = true;
        capacity = Math.min(
          approved.maxConcurrentPositions ?? 1,
          LIVE_CONCURRENT_POSITIONS_CEILING,
        );
      }
    } catch {
      approvedPresent = (profile?.approvedLiveRiskPolicy ?? null) != null;
      stale = approvedPresent;
      capacity = 1;
    }
    const openCountRows: Array<{ n: string | number }> = await this.dataSource.query(
      `SELECT COUNT(*) AS n
       FROM ${this.tradesTableName()} t
       WHERE t.broker_connection_id=$1
         AND t.status IN ('OPEN','PENDING','RECONCILIATION_PENDING')`,
      [scope.connection.id],
    );
    return {
      accountType: 'LIVE' as const,
      authority:
        approvedPresent && !stale
          ? ('APPROVED_LIVE_POLICY' as const)
          : ('CERTIFIED_SINGLE_POSITION_FALLBACK' as const),
      effectiveCapacity: capacity,
      capacitySemantics: `Without an approved account-scoped LIVE risk policy the certified fallback permits exactly 1 open/pending/in-flight position (deployed release e0dae426: PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS=1, ceiling 5). The general profile "3 open trades" column is legacy compatibility-only and is not enforced anywhere.`,
      openPositionCount: Number(openCountRows[0]?.n ?? 0),
      approvedPolicyPresent: approvedPresent,
      approvedPolicyStale: stale,
      missingApproval: !approvedPresent
        ? 'No account-specific approved LIVE risk policy exists for this account. Widening concurrency above 1 requires the independently reviewed ADMIN_REVIEW approval path (owner self-service can never widen it).'
        : stale
          ? 'The approved LIVE policy is stale for the current profile revision — revoke or re-approve to restore multi-position capacity.'
          : null,
      effectiveBlockingCode:
        !approvedPresent || stale ? 'ALLOCATION_LIVE_MICRO_ONE_POSITION' : null,
    };
  }

  /** Append-only decision insert (the migration trigger rejects mutation). */
  private async insertDecisionRow(
    scope: { connection: BrokerConnection; logicalAccountKey: string; accountCurrency: string },
    decision: {
      action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
      riskPeriodDate: string;
      protectionState: 'ACTIVE' | 'NOT_TRIGGERED' | 'UNAVAILABLE';
      recordedLossUsd: string;
      remainingWaitSeconds: number;
      resetApplied: boolean;
      requestId: string;
      now: Date;
    },
    manager: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<string> {
    const riskPeriodDate = decision.riskPeriodDate;
    await manager.query(
      `INSERT INTO ${this.decisionsTableName()}
         (id, user_id, broker_connection_id, logical_account_key, account_currency,
          account_type, risk_period_date, action, request_id, protection_state,
          recorded_loss_usd, remaining_wait_seconds, reset_applied, decision_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        // Explicit uuid + decision timestamp: identical semantics to the
        // column defaults on PostgreSQL (gen_random_uuid/clock_timestamp),
        // and injectable on the sqlite mirror harness.
        randomUUID(),
        scope.connection.userId,
        scope.connection.id,
        scope.logicalAccountKey,
        scope.accountCurrency,
        scope.connection.accountType === 'LIVE' ? 'LIVE' : 'DEMO',
        riskPeriodDate,
        decision.action,
        decision.requestId,
        decision.protectionState,
        decision.recordedLossUsd,
        decision.remainingWaitSeconds,
        decision.resetApplied,
        (decision.now ?? new Date()).toISOString(),
      ],
    );
    // decision_at is the explicitly bound request instant — identical on
    // PostgreSQL and the sqlite mirror. A failed INSERT throws from the
    // driver; no result-shape dependence (sqlite3 returns no rows for
    // INSERT, PostgreSQL with RETURNING was dropped deliberately).
    return (decision.now ?? new Date()).toISOString();
  }

  private async countDecisionsToday(
    scope: { connection: BrokerConnection },
    riskPeriodDate: string,
  ): Promise<number> {
    const rows: Array<{ n: string | number }> = await this.dataSource.query(
      `SELECT COUNT(*) AS n FROM ${this.decisionsTableName()}
       WHERE user_id=$1 AND broker_connection_id=$2 AND risk_period_date=$3`,
      [scope.connection.userId, scope.connection.id, riskPeriodDate],
    );
    return Number(rows[0]?.n ?? 0);
  }

  private async getLatestAcknowledgement(
    scope: { connection: BrokerConnection },
    riskPeriodDate: string,
  ): Promise<{
    action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
    decisionAt: string;
    remainingWaitSecondsAtDecision: number;
  } | null> {
    const rows: Array<{
      action: string;
      decision_at: Date | string;
      remaining_wait_seconds: number | string;
    }> = await this.dataSource.query(
      `SELECT action, decision_at, remaining_wait_seconds
       FROM ${this.decisionsTableName()}
       WHERE user_id=$1 AND broker_connection_id=$2 AND risk_period_date=$3
       ORDER BY decision_at DESC LIMIT 1`,
      [scope.connection.userId, scope.connection.id, riskPeriodDate],
    );
    const row = rows[0];
    if (!row) return null;
    const at = new Date(
      row.decision_at instanceof Date ? row.decision_at : String(row.decision_at),
    );
    if (!Number.isFinite(at.getTime())) return null;
    return {
      action: row.action as 'KEEP_PROTECTION' | 'RESET_AND_RESUME',
      decisionAt: at.toISOString(),
      remainingWaitSecondsAtDecision: Number(row.remaining_wait_seconds),
    };
  }

  // ─── Protected seams (test override points — the sqlite mirror registers
  // the mirrors UNQUALIFIED, so specs redirect these to the mirror names;
  // production defaults stay EXACTLY the schema-qualified forms). ─────────

  protected liveRecoveryTableName(): string {
    return 'trading.live_daily_loss_recovery_approvals';
  }

  protected decisionsTableName(): string {
    return 'trading.daily_loss_protection_decisions';
  }

  protected tradesTableName(): string {
    return 'trading.trades';
  }

  /** PostgreSQL calendar-day boundary matches allocation guard, including DST. */
  protected async getLiveAllocationPeriod(
    now: Date,
  ): Promise<{ day: string; start: Date; end: Date }> {
    const rows = await this.dataSource.query(
      `SELECT to_char(date_trunc('day', $1::timestamptz), 'YYYY-MM-DD') AS day,
              date_trunc('day', $1::timestamptz) AS start_at,
              date_trunc('day', $1::timestamptz) + interval '1 day' AS end_at`,
      [now.toISOString()],
    );
    const row = rows[0];
    const start = new Date(row?.start_at);
    const end = new Date(row?.end_at);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(row?.day ?? '') ||
      !(start.getTime() <= now.getTime() && now.getTime() < end.getTime())
    ) {
      throw new ConflictException('The LIVE allocation period could not be verified.');
    }
    return { day: row.day, start, end };
  }

  /** Match the existing LIVE diagnostic's 45-second snapshot freshness bound. */
  protected async getLiveSnapshotEquity(
    connectionId: string,
    now: Date,
  ): Promise<ExactDecimal | null> {
    const rows = await this.dataSource.query(
      `SELECT equity::text AS equity, synced_at, currency
       FROM broker.broker_accounts WHERE broker_connection_id=$1 LIMIT 2`,
      [connectionId],
    );
    if (rows.length !== 1 || rows[0].currency !== 'USD' || !rows[0].synced_at) return null;
    const age = now.getTime() - new Date(rows[0].synced_at).getTime();
    if (!Number.isFinite(age) || age < 0 || age > 45_000) return null;
    return ExactDecimal.tryParse(String(rows[0].equity ?? ''));
  }

  /** Serialize new workflow decisions across API processes for the same account. */
  protected async withDecisionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      const rows = await runner.query(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        [key],
      );
      if (rows[0]?.acquired !== true)
        throw new ConflictException('Another protection decision is in progress. Refresh status.');
      return await fn();
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  }

  protected decisionRequestsTableName(): string {
    return 'trading.daily_loss_protection_requests';
  }

  /** Claim before delegation. An uncertain result cannot replay the same request id. */
  protected async claimDecisionRequest(
    userId: string,
    requestId: string,
    action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME',
    scope: { connection: BrokerConnection; logicalAccountKey: string; accountCurrency: string },
  ): Promise<void> {
    try {
      await this.dataSource.query(
        `INSERT INTO ${this.decisionRequestsTableName()}
         (user_id, request_id, broker_connection_id, logical_account_key, account_currency, action)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          userId,
          requestId,
          scope.connection.id,
          scope.logicalAccountKey,
          scope.accountCurrency,
          action,
        ],
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23505' || code === 'SQLITE_CONSTRAINT') {
        throw new ConflictException(
          'Decision request already claimed. Refresh status; an uncertain request cannot be replayed.',
        );
      }
      throw err;
    }
  }

  private utcDayKey(now: Date): string {
    return now.toISOString().slice(0, 10);
  }

  private nextUtcMidnight(now: Date): Date {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 86_400_000,
    );
  }
}

// ─── Response contracts ──────────────────────────────────────────────────────

export interface DailyLossProtectionStatus {
  supported: true;
  brokerConnectionId: string;
  logicalAccountKey: string;
  accountCurrency: string;
  accountType: 'DEMO' | 'LIVE';
  riskPeriodDate: string;
  protection: {
    state: 'ACTIVE' | 'NOT_TRIGGERED' | 'UNAVAILABLE';
    unavailabilityReason: string | null;
    measurement: 'LIVE_ALLOCATION_GUARD_GROSS' | 'RISK_ENGINE_NET' | null;
    recordedLossUsd: string;
    capPercent: string | null;
    capBasisUsd: string | null;
    capUsd: string | null;
    thresholdReached: boolean;
    periodStartIso: string;
    periodEndIso: string;
    remainingWaitSeconds: number;
    historicalPnlPreserved: true;
  };
  ownerDecisions: {
    keepProtectionAvailable: boolean;
    liveApprovalRequestAvailable?: boolean;
    resetAndResumeAvailable: boolean;
    resetAndResumeRefusal: string | null;
    liveResetAuthorization:
      | {
          mode: 'FAIL_CLOSED_PENDING_REVIEW';
          available: false;
          outstandingRequirements: string[];
        }
      | {
          mode: 'APPROVED_REVIEW_ACTIVE';
          available: true;
          approvalReference: string;
          additionalRiskBudgetUsd: string;
          expiresAt: string;
          outstandingRequirements: [];
        }
      | null;
    decisionsToday: number;
    lastAcknowledgement: {
      action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
      decisionAt: string;
      remainingWaitSecondsAtDecision: number;
    } | null;
  };
  concurrentPositionAuthority: {
    accountType: 'DEMO' | 'LIVE';
    authority:
      | 'DEMO_CAPITAL_ALLOCATION'
      | 'APPROVED_LIVE_POLICY'
      | 'CERTIFIED_SINGLE_POSITION_FALLBACK'
      | 'UNAVAILABLE';
    effectiveCapacity: number | null;
    capacitySemantics: string;
    openPositionCount: number | null;
    approvedPolicyPresent: boolean | null;
    approvedPolicyStale?: boolean;
    missingApproval: string | null;
    effectiveBlockingCode: string | null;
  };
}

export interface DailyLossProtectionDecisionResult {
  recorded: boolean;
  duplicate: boolean;
  action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
  decisionAt: string;
  resetApplied: boolean;
  reset?: { resetAt: string; resetCount: number; message: string };
  status: DailyLossProtectionStatus;
}
