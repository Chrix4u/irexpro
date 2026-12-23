import { resumeExistingOwnerDailyLossSession } from '../execution/services/live-recovery-session';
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
import {
  accountDailyLossCap,
  readAccountDailyLossPolicy,
  readLiveDailyLossEquity,
  readScopedLossAfterReset,
} from '../risk/account-daily-loss-policy';

type ProtectionScope = {
  connection: BrokerConnection;
  logicalAccountKey: string;
  accountCurrency: string;
};
type OwnerVerification = 'OWNER_PASSWORD' | 'OWNER_PASSWORD_AND_MFA';

function scopedPolicyInput(scope: ProtectionScope) {
  return {
    userId: scope.connection.userId,
    brokerConnectionId: scope.connection.id,
    logicalAccountKey: scope.logicalAccountKey,
    currency: scope.accountCurrency,
    accountType: scope.connection.accountType === 'LIVE' ? ('LIVE' as const) : ('DEMO' as const),
  };
}

function verifiedOwner(method?: string): method is OwnerVerification {
  return method === 'OWNER_PASSWORD' || method === 'OWNER_PASSWORD_AND_MFA';
}

/**
 * Persists account-specific protection settings and append-only owner decisions.
 * The same reset measurement window is read at risk evaluation and allocation.
 * A reset never modifies trade P&L, risk limits unrelated to daily loss, peak
 * equity or broker execution authority, and never creates a trading session.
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
    _legacyTradingService: TradingService,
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
      verificationMethod?: string;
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

    if (input.action === 'RESET_AND_RESUME' && !verifiedOwner(input.verificationMethod)) {
      throw new ForbiddenException(
        'Current owner authentication is required for a daily-loss reset.',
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
    input: {
      action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
      requestId: string;
      verificationMethod?: string;
    },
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

    if (!verifiedOwner(input.verificationMethod)) {
      throw new ForbiddenException(
        'Current owner authentication is required for a daily-loss reset.',
      );
    }
    return this.resetOwnerWindow(userId, input.requestId, input.verificationMethod, scope, before);
  }

  private async resetOwnerWindow(
    userId: string,
    requestId: string,
    verificationMethod: OwnerVerification,
    scope: ProtectionScope,
    before: DailyLossProtectionStatus,
  ): Promise<DailyLossProtectionDecisionResult> {
    if (!before.ownerDecisions.resetAndResumeAvailable) {
      throw new ForbiddenException(
        'An active daily-loss pause in Owner Decision mode is required.',
      );
    }
    const live = scope.connection.accountType === 'LIVE';
    const evidence = live
      ? await verifyFlatLiveBrokerExposure(scope.connection, (id, owner) =>
          this.brokerService.readLivePolicyNativeExposure(id, owner),
        )
      : null;
    const decision = await this.dataSource.transaction(async (em) => {
      await this.takeAccountLock(em, scope);
      const current = await this.lockCurrentConnection(em, scope);
      if (live) {
        const age = evidence ? Date.now() - evidence.verifiedAt.getTime() : Infinity;
        if (
          current.brokerId !== 'pepperstone-ctrader' ||
          current.providerBrokerIdentity !== 'pepperstone' ||
          !current.liveTradingEnabled ||
          !this.brokerService.isConnectionExecutable(current) ||
          age < 0 ||
          age > 10_000
        ) {
          throw new ConflictException('The LIVE account or reconciliation evidence changed.');
        }
      }
      const currentStatus = await this.projectStatus({ ...scope, connection: current }, new Date());
      if (
        !currentStatus.ownerDecisions.resetAndResumeAvailable ||
        currentStatus.riskPeriodDate !== before.riskPeriodDate
      ) {
        throw new ConflictException(
          'Daily-loss status or mode changed. Refresh and confirm again.',
        );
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
      if (local.length) {
        throw new ConflictException('Settle all open and in-flight exposure before resetting.');
      }
      const now = new Date();
      if (evidence && now.getTime() - evidence.verifiedAt.getTime() > 10_000) {
        throw new ConflictException('LIVE exposure evidence expired before commit.');
      }
      if (now.getTime() >= Date.parse(currentStatus.protection.periodEndIso)) {
        throw new ConflictException('The daily risk period changed before confirmation.');
      }
      const profile = live
        ? await em.getRepository(RiskProfile).findOne({ where: { userId } })
        : null;
      if (live && !profile) throw new ConflictException('LIVE risk profile could not be verified.');
      const approvedPolicy = profile
        ? resolveApprovedLiveExecutionPolicy(profile, current, scope.accountCurrency)
        : null;
      const resumed = await resumeExistingOwnerDailyLossSession(
        (sql, args) => em.query(sql, args),
        {
          userId,
          connectionId: current.id,
          logicalAccountKey: scope.logicalAccountKey,
          accountType: live ? 'LIVE' : 'DEMO',
          reviewedRevision: approvedPolicy?.profileRevision ?? null,
        },
      );
      const at = await this.insertDecisionRow(
        scope,
        {
          action: 'RESET_AND_RESUME',
          riskPeriodDate: currentStatus.riskPeriodDate,
          protectionState: 'ACTIVE',
          recordedLossUsd: currentStatus.protection.recordedLossUsd,
          remainingWaitSeconds: currentStatus.protection.remainingWaitSeconds,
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
          severity: AuditSeverity.WARNING,
          resourceType: 'BrokerConnection',
          resourceId: current.id,
          metadata: {
            accountType: current.accountType,
            riskPeriodDate: currentStatus.riskPeriodDate,
            requestId,
            verificationMethod,
            historicalPnlPreserved: true,
            sessionStarted: false,
            reconciliationVerifiedAt: evidence?.verifiedAt.toISOString() ?? null,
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
          ? 'Daily-loss window reset. The existing session resumed; other risk checks still apply.'
          : decision.sessionId
            ? 'Daily-loss window reset for the existing active session. Other risk checks still apply.'
            : 'Daily-loss window reset. There is no existing session to resume.',
      },
      status: await this.projectStatus(scope, new Date()),
    };
  }

  private async takeAccountLock(em: EntityManager, scope: ProtectionScope): Promise<void> {
    const lock = await em.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', [
      allocationAccountLockKey(scope.connection.userId, scope.logicalAccountKey),
    ]);
    if (lock[0]?.acquired !== true)
      throw new ConflictException('Account allocation is busy. Refresh and retry.');
  }

  private async lockCurrentConnection(
    em: EntityManager,
    scope: ProtectionScope,
  ): Promise<BrokerConnection> {
    const c = await em.getRepository(BrokerConnection).findOne({
      where: { id: scope.connection.id, userId: scope.connection.userId },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !c ||
      c.deletedAt ||
      c.accountType !== scope.connection.accountType ||
      c.logicalAccountKey !== scope.logicalAccountKey ||
      c.accountCurrency !== scope.accountCurrency ||
      c.credentialGeneration !== scope.connection.credentialGeneration
    ) {
      throw new ConflictException('The broker connection changed. Refresh and confirm again.');
    }
    return c;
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

  protected readEffectivePolicy(scope: ProtectionScope) {
    return readAccountDailyLossPolicy(
      (sql, params) => this.dataSource.query(sql, params),
      scopedPolicyInput(scope),
    );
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
    const policy = await this.readEffectivePolicy(scope);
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

    if (isLive && !supportedLive) {
      unavailabilityReason =
        'No certified daily-loss diagnostic for this LIVE broker/account scope.';
    } else if (supportedLive) {
      // LIVE: the gross realised loss the allocation guard charges, against
      // the snapshot-equity cap (identical to the deployed notice + gate).
      measurement = 'LIVE_ALLOCATION_GUARD_GROSS';
      let gross: string | null = null;
      let equity: ExactDecimal | null = null;
      if (policy.persisted || policy.resetAt) {
        const query = (sql: string, params: unknown[]) => this.dataSource.query(sql, params);
        const policyScope = scopedPolicyInput(scope);
        try {
          const measured = await readScopedLossAfterReset(query, policyScope, policy.resetAt);
          const loss = measured?.complete ? ExactDecimal.tryParse(measured.total) : null;
          gross = loss?.abs().toString() ?? null;
          equity = await readLiveDailyLossEquity(query, policyScope);
        } catch {
          // Display an unavailable measurement; do not imply reset authority.
          gross = null;
          equity = null;
        }
      } else {
        gross = await this.getLiveGrossDailyLoss(scope.connection.id, period.start);
        equity = await this.getLiveSnapshotEquity(scope.connection.id, now);
      }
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
      } catch {
        approvedPolicyUnprovable = true;
      }
      capPercentRaw = approvedCap ?? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT;
      if (gross !== null && equity?.isPositive() && profile && !approvedPolicyUnprovable) {
        recordedLossUsd = gross;
        capBasisUsd = equity.toString();
        capPercent = policy.configuredPercent ?? capPercentRaw;
        capUsd = accountDailyLossCap(
          policy,
          equity,
          capPercentRaw,
          scope.accountCurrency,
        ).toString();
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
        ...(policy.resetAt || policy.persisted ? { ownerResetAt: policy.resetAt } : {}),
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
        capPercent = policy.configuredPercent ?? profile.maxDailyLossPercent;
        capBasisUsd = openingBalance;
        capUsd = accountDailyLossCap(
          policy,
          ExactDecimal.parse(openingBalance),
          profile.maxDailyLossPercent,
          scope.accountCurrency,
        ).toString();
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
    if (policy.mode === 'DISABLED') {
      state = 'NOT_TRIGGERED';
    } else if (recordedLossUsd === null || !lossExact || !capExact) {
      state = 'UNAVAILABLE';
    } else if (lossExact.gte(capExact)) {
      state = 'ACTIVE';
    } else {
      state = 'NOT_TRIGGERED';
    }

    const decisionsToday = await this.countDecisionsToday(scope, riskPeriodDate);
    const lastAcknowledgement = await this.getLatestAcknowledgement(scope, riskPeriodDate);

    const resetAvailable = state === 'ACTIVE' && policy.mode === 'OWNER_DECISION';

    return {
      supported: true,
      brokerConnectionId: scope.connection.id,
      logicalAccountKey: scope.logicalAccountKey,
      accountCurrency: scope.accountCurrency,
      accountType: isLive ? ('LIVE' as const) : ('DEMO' as const),
      riskPeriodDate,
      protection: {
        mode: policy.mode,
        state,
        unavailabilityReason: state === 'UNAVAILABLE' ? unavailabilityReason : null,
        measurement,
        recordedLossUsd: recordedLossUsd ?? '0',
        capPercent: policy.mode === 'DISABLED' ? null : capPercent,
        capBasisUsd: capBasisUsd ?? null,
        capUsd: policy.mode === 'DISABLED' ? null : capUsd,
        thresholdReached: state === 'ACTIVE',
        periodStartIso: period.start.toISOString(),
        periodEndIso: periodEnd.toISOString(),
        remainingWaitSeconds: isLive && !supportedLive ? 0 : remainingWaitSeconds,
        historicalPnlPreserved: true as const,
      },
      ownerDecisions: {
        keepProtectionAvailable: state === 'ACTIVE',
        liveApprovalRequestAvailable: false,
        resetAndResumeAvailable: resetAvailable,
        resetAndResumeRefusal: resetAvailable
          ? null
          : policy.mode !== 'OWNER_DECISION'
            ? 'OWNER_DECISION_MODE_REQUIRED'
            : 'PROTECTION_NOT_TRIGGERED',
        liveResetAuthorization: null,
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
        mode: scope.connection.accountType === 'LIVE' ? 'AUTOMATIC_PROTECTION' : 'OWNER_DECISION',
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
    if (!verifiedOwner(input.verificationMethod))
      throw new ForbiddenException('Current owner authentication is required.');
    const scope = await this.resolveScope(userId, input.brokerConnectionId);
    const parseLimit = (value: unknown, label: string, max: string) => {
      if (value == null) return null;
      const dec =
        typeof value === 'string' && /^\d+(?:\.\d{1,4})?$/.test(value)
          ? ExactDecimal.tryParse(value)
          : null;
      if (!dec?.isPositive() || dec.gt(ExactDecimal.parse(max))) {
        throw new BadRequestException(
          `${label} must be positive, at most ${max}, with up to four decimals.`,
        );
      }
      return dec.toString();
    };
    const editedPercent = parseLimit(input.configuredDailyLossPercent, 'Daily-loss percent', '100');
    const editedUsd = parseLimit(input.configuredDailyLossUsd, 'Daily-loss USD', '99999999999999');
    if (editedUsd !== null && scope.accountCurrency !== 'USD')
      throw new BadRequestException('A fixed USD limit requires a USD account.');
    const key = [
      userId,
      scope.connection.id,
      scope.logicalAccountKey,
      scope.accountCurrency,
      scope.connection.accountType,
    ];
    return this.dataSource.transaction(async (em) => {
      await this.takeAccountLock(em, scope);
      await this.lockCurrentConnection(em, scope);
      const previous = (
        await em.query(
          `SELECT mode, configured_daily_loss_percent::text, configured_daily_loss_usd::text, updated_at
         FROM trading.daily_loss_protection_settings
         WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3
           AND account_currency=$4 AND account_type=$5 FOR UPDATE`,
          key,
        )
      )[0];
      const pct =
        input.configuredDailyLossPercent === undefined
          ? (previous?.configured_daily_loss_percent ?? null)
          : editedPercent;
      const usd =
        input.configuredDailyLossUsd === undefined
          ? (previous?.configured_daily_loss_usd ?? null)
          : editedUsd;
      if (
        previous?.mode === input.mode &&
        previous.configured_daily_loss_percent === pct &&
        previous.configured_daily_loss_usd === usd
      )
        return previous;
      const [setting] = await em.query(
        `INSERT INTO trading.daily_loss_protection_settings
           (user_id, broker_connection_id, logical_account_key, account_currency, account_type,
            mode, configured_daily_loss_percent, configured_daily_loss_usd, acknowledged, verification_method, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,clock_timestamp())
         ON CONFLICT (user_id, broker_connection_id, logical_account_key, account_currency, account_type)
         DO UPDATE SET mode=EXCLUDED.mode, configured_daily_loss_percent=EXCLUDED.configured_daily_loss_percent,
           configured_daily_loss_usd=EXCLUDED.configured_daily_loss_usd, acknowledged=true,
           verification_method=EXCLUDED.verification_method, updated_at=EXCLUDED.updated_at
         RETURNING mode, configured_daily_loss_percent::text, configured_daily_loss_usd::text, updated_at`,
        [...key, input.mode, pct, usd, input.verificationMethod],
      );
      await em.query(
        `INSERT INTO trading.daily_loss_protection_settings_audit
          (user_id, broker_connection_id, logical_account_key, account_currency, account_type,
           previous_mode, new_mode, configured_daily_loss_percent, configured_daily_loss_usd, acknowledged, verification_method)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)`,
        [...key, previous?.mode ?? null, input.mode, pct, usd, input.verificationMethod],
      );
      return setting;
    });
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
    mode?: 'AUTOMATIC_PROTECTION' | 'OWNER_DECISION' | 'DISABLED';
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
