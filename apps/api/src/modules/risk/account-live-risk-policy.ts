import { createHash } from 'node:crypto';
import { ExactDecimal } from '../../common/utils/exact-decimal';
import type { RiskProfile } from './entities/risk-profile.entity';
import type { BrokerConnection } from '../broker/entities/broker-connection.entity';
import {
  M1_ALIGNED_CURRENCY_REDUCE_PERCENT,
  M1_ALIGNED_CURRENCY_BLOCK_PERCENT,
} from '../ai/m1-tactical-currency-exposure';
import {
  LIVE_CONCURRENT_POSITIONS_CEILING,
  PEPPERSTONE_LIVE_AUTHORIZED_LOT_CEILING,
  PEPPERSTONE_LIVE_PILOT_EQUITY_RISK_PERCENT,
  PEPPERSTONE_LIVE_PILOT_PREFERRED_MIN_LOTS,
} from '../execution/services/pepperstone-live-micro-risk';

export const PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT = '4';

/** Account-local policy proposal. It does not grant order or LIVE execution authority. */
export interface AccountLiveRiskPolicy {
  version: 1;
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
  /** Explicit per-order ceiling above the legacy 1-lot baseline. */
  maxLotsPerOrder?: string;
  /**
   * Authorized LIVE concurrent open/pending/in-flight position capacity.
   * ALWAYS normalized to an integer 1..LIVE_CONCURRENT_POSITIONS_CEILING;
   * absent means the single-position baseline (1). A saved draft never
   * changes the effective capacity without explicit authorization.
   */
  maxConcurrentPositions?: number;
}

export function validateAccountLiveRiskPolicy(input: {
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
  maxLotsPerOrder?: string;
  /** Optional concurrency capacity; absent = baseline single position. */
  maxConcurrentPositions?: number;
}): AccountLiveRiskPolicy {
  const bounded = (value: string, min: string, max: string): ExactDecimal => {
    if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,2})?$/.test(value)) {
      throw new Error('ACCOUNT_RISK_POLICY_INVALID_DECIMAL');
    }
    const n = ExactDecimal.parse(value);
    if (n.lt(ExactDecimal.parse(min)) || n.gt(ExactDecimal.parse(max))) {
      throw new Error('ACCOUNT_RISK_POLICY_OUT_OF_RANGE');
    }
    return n;
  };
  const trade = bounded(input.maxTradeRiskPercent, '0.5', '10');
  const daily = bounded(input.maxDailyLossPercent, '0.5', '20');
  const preferred = bounded(input.preferredLots, '0.01', '1');
  const lotCap =
    input.maxLotsPerOrder === undefined
      ? ExactDecimal.ONE
      : bounded(input.maxLotsPerOrder, '1', PEPPERSTONE_LIVE_AUTHORIZED_LOT_CEILING);
  if (trade.gt(daily)) throw new Error('ACCOUNT_RISK_POLICY_TRADE_EXCEEDS_DAILY');
  if (
    !Number.isInteger(input.maxEffectiveLeverage) ||
    input.maxEffectiveLeverage < 1 ||
    input.maxEffectiveLeverage > 500
  ) {
    throw new Error('ACCOUNT_RISK_POLICY_LEVERAGE_OUT_OF_RANGE');
  }
  const concurrency = input.maxConcurrentPositions ?? 1;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > LIVE_CONCURRENT_POSITIONS_CEILING
  ) {
    throw new Error('ACCOUNT_RISK_POLICY_CONCURRENCY_OUT_OF_RANGE');
  }
  return {
    version: 1,
    maxTradeRiskPercent: trade.toString(),
    maxDailyLossPercent: daily.toString(),
    maxEffectiveLeverage: input.maxEffectiveLeverage,
    preferredLots: preferred.toString(),
    ...(lotCap.gt(ExactDecimal.ONE) ? { maxLotsPerOrder: lotCap.toString() } : {}),
    maxConcurrentPositions: concurrency,
  };
}

export function readAccountLiveRiskPolicy(value: unknown): AccountLiveRiskPolicy | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    row.version !== 1 ||
    typeof row.maxTradeRiskPercent !== 'string' ||
    typeof row.maxDailyLossPercent !== 'string' ||
    typeof row.maxEffectiveLeverage !== 'number' ||
    typeof row.preferredLots !== 'string' ||
    (row.maxLotsPerOrder !== undefined && typeof row.maxLotsPerOrder !== 'string')
  )
    return null;
  // Legacy records predate the concurrency field; absent stays the certified 1.
  if (row.maxConcurrentPositions !== undefined && typeof row.maxConcurrentPositions !== 'number')
    return null;
  try {
    return validateAccountLiveRiskPolicy({
      maxTradeRiskPercent: row.maxTradeRiskPercent,
      maxDailyLossPercent: row.maxDailyLossPercent,
      maxEffectiveLeverage: row.maxEffectiveLeverage,
      preferredLots: row.preferredLots,
      maxLotsPerOrder: row.maxLotsPerOrder,
      ...(row.maxConcurrentPositions !== undefined
        ? { maxConcurrentPositions: row.maxConcurrentPositions }
        : {}),
    });
  } catch {
    return null;
  }
}

/** Current independent ceilings, deliberately not represented as mutable broker limits. */
export function currentLiveRiskPolicy(
  profile: Pick<RiskProfile, 'maxTradeRiskPercent' | 'maxDailyLossPercent' | 'maxLeverageAllowed'>,
): AccountLiveRiskPolicy {
  return {
    version: 1,
    maxTradeRiskPercent: ExactDecimal.min(
      ExactDecimal.parse(profile.maxTradeRiskPercent),
      ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_EQUITY_RISK_PERCENT),
    ).toString(),
    maxDailyLossPercent: ExactDecimal.min(
      ExactDecimal.parse(profile.maxDailyLossPercent),
      ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT),
    ).toString(),
    maxEffectiveLeverage: profile.maxLeverageAllowed,
    preferredLots: ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_PREFERRED_MIN_LOTS).toString(),
    // The baseline IS the certified single-position micro pilot. Widening
    // concurrency is exclusively the independently reviewed policy path.
    maxConcurrentPositions: 1,
  };
}

/** The proposal can be compared with active limits but is never an execution authorization. */
export function accountLiveRiskPolicyView(row: Record<string, unknown>) {
  const trade = ExactDecimal.tryParse(String(row.max_trade_risk_percent ?? ''));
  const daily = ExactDecimal.tryParse(String(row.max_daily_loss_percent ?? ''));
  const leverage = Number(row.max_leverage_allowed);
  if (
    !trade?.isPositive() ||
    !daily?.isPositive() ||
    !Number.isInteger(leverage) ||
    leverage <= 0
  ) {
    throw new Error('ACCOUNT_RISK_PROFILE_UNPROVABLE');
  }
  const reviewable = readReviewableLiveRiskProposal(row.live_risk_policy_proposal);
  const revision = typeof row.profile_revision === 'number' ? row.profile_revision : null;
  const scope =
    typeof row.user_id === 'string' &&
    typeof row.connection_id === 'string' &&
    typeof row.logical_account_key === 'string' &&
    revision !== null
      ? {
          userId: row.user_id,
          connectionId: row.connection_id,
          logicalAccountKey: row.logical_account_key,
          profileRevision: revision,
        }
      : null;
  let approved: ApprovedLiveExecutionPolicy | null = null;
  let approvedPolicyStale = false;
  try {
    approved = scope
      ? resolveApprovedLiveExecutionPolicy(
          {
            userId: scope.userId,
            revision: scope.profileRevision,
            riskAcknowledgementAccepted: row.risk_acknowledgement_accepted === true,
            approvedLiveRiskPolicy: row.approved_live_risk_policy as Record<string, unknown> | null,
          },
          {
            id: scope.connectionId,
            userId: scope.userId,
            logicalAccountKey: scope.logicalAccountKey,
            brokerId: 'pepperstone-ctrader',
            providerBrokerIdentity: 'pepperstone',
            accountType: 'LIVE' as BrokerConnection['accountType'],
            accountCurrency: 'USD',
            accountLeverage: typeof row.account_leverage === 'number' ? row.account_leverage : null,
          },
          'USD',
        )
      : null;
  } catch {
    approvedPolicyStale = true;
  }
  const baseline = currentLiveRiskPolicy({
    maxTradeRiskPercent: trade.toString(),
    maxDailyLossPercent: daily.toString(),
    maxLeverageAllowed: leverage,
  });
  return {
    active: approved ?? baseline,
    ownerAuthorizationLimits: {
      maxTradeRiskPercent: baseline.maxTradeRiskPercent,
      maxDailyLossPercent: baseline.maxDailyLossPercent,
      maxEffectiveLeverage: baseline.maxEffectiveLeverage,
      maxCurrencyExposureReducePercent: M1_ALIGNED_CURRENCY_REDUCE_PERCENT,
      maxCurrencyExposureBlockPercent: M1_ALIGNED_CURRENCY_BLOCK_PERCENT,
      maxConcurrentPositions: LIVE_CONCURRENT_POSITIONS_CEILING,
      maxLotsPerOrder: PEPPERSTONE_LIVE_AUTHORIZED_LOT_CEILING,
    },
    authorizationKind: approved
      ? (row.approved_live_risk_policy as Record<string, unknown> | null)?.authorizationKind ===
        'OWNER_SELF_SERVICE'
        ? 'OWNER_SELF_SERVICE'
        : 'ADMIN_REVIEW'
      : null,
    proposal: reviewable ?? readAccountLiveRiskPolicy(row.live_risk_policy_proposal),
    approvedPolicyActive: approved !== null,
    approvedPolicyStale,
    profileRevision: revision,
    reviewFingerprint: reviewable && scope ? liveRiskProposalFingerprint(scope, reviewable) : null,
    proposalOnly: true as const,
    brokerLeverage:
      typeof row.account_leverage === 'number' &&
      Number.isInteger(row.account_leverage) &&
      row.account_leverage > 0
        ? row.account_leverage
        : null,
    independentLimits: {
      profileDailyLossPercentOfOpeningBalance: approved?.maxDailyLossPercent ?? daily.toString(),
      pilotGrossDailyLossPercentOfCurrentEquity:
        approved?.maxDailyLossPercent ?? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
      currencyExposureReducePercent: String(
        approved?.currencyExposureReducePercent ?? M1_ALIGNED_CURRENCY_REDUCE_PERCENT,
      ),
      currencyExposureBlockPercent: String(
        approved?.currencyExposureBlockPercent ?? M1_ALIGNED_CURRENCY_BLOCK_PERCENT,
      ),
      maxConcurrentPositions: approved?.maxConcurrentPositions ?? 1,
      brokerMarginRequired: true,
      stopLossRequired: true,
    },
  };
}

/**
 * The executable policy is intentionally a separate, revision-bound authority.
 * A saved proposal is NEVER read here. Only a persisted, validated owner authorization
 * or the legacy privileged override can establish the separate execution policy.
 */
export interface ApprovedLiveExecutionPolicy extends AccountLiveRiskPolicy {
  profileRevision: number;
  currencyExposureReducePercent: number;
  currencyExposureBlockPercent: number;
}

export function resolveApprovedLiveExecutionPolicy(
  profile: Pick<
    RiskProfile,
    'userId' | 'revision' | 'riskAcknowledgementAccepted' | 'approvedLiveRiskPolicy'
  >,
  connection: Pick<
    BrokerConnection,
    | 'id'
    | 'userId'
    | 'logicalAccountKey'
    | 'brokerId'
    | 'providerBrokerIdentity'
    | 'accountType'
    | 'accountCurrency'
    | 'accountLeverage'
  >,
  currency: string,
): ApprovedLiveExecutionPolicy | null {
  if (
    connection.userId !== profile.userId ||
    connection.brokerId !== 'pepperstone-ctrader' ||
    connection.providerBrokerIdentity !== 'pepperstone' ||
    connection.accountType !== 'LIVE' ||
    connection.accountCurrency !== 'USD' ||
    currency !== 'USD' ||
    !connection.logicalAccountKey
  )
    return null;
  const record = profile.approvedLiveRiskPolicy;
  if (record == null) return null;
  if (
    record.brokerConnectionId !== connection.id ||
    record.logicalAccountKey !== connection.logicalAccountKey
  )
    return null;
  if (
    record.profileRevision !== profile.revision ||
    !Number.isInteger(profile.revision) ||
    profile.revision <= 0 ||
    profile.riskAcknowledgementAccepted !== true
  ) {
    throw new Error('APPROVED_LIVE_POLICY_STALE_OR_UNACKNOWLEDGED');
  }
  const policy = readAccountLiveRiskPolicy(record.policy);
  const reduce = record.currencyExposureReducePercent;
  const block = record.currencyExposureBlockPercent;
  if (
    !policy ||
    typeof reduce !== 'number' ||
    !Number.isFinite(reduce) ||
    typeof block !== 'number' ||
    !Number.isFinite(block) ||
    reduce <= 0 ||
    block <= reduce ||
    block > 20 ||
    !connection.accountLeverage ||
    !Number.isInteger(connection.accountLeverage) ||
    connection.accountLeverage < 1
  ) {
    throw new Error('APPROVED_LIVE_POLICY_UNPROVABLE');
  }
  return {
    ...policy,
    profileRevision: profile.revision,
    maxEffectiveLeverage: Math.min(policy.maxEffectiveLeverage, connection.accountLeverage),
    currencyExposureReducePercent: reduce,
    currencyExposureBlockPercent: block,
  };
}

/** A reviewable proposal requires independently chosen exposure limits and explicit acknowledgement. */
export interface ReviewableLiveRiskProposal extends AccountLiveRiskPolicy {
  currencyExposureReducePercent: number;
  currencyExposureBlockPercent: number;
  acknowledgeRisk: true;
}

export function readReviewableLiveRiskProposal(value: unknown): ReviewableLiveRiskProposal | null {
  const policy = readAccountLiveRiskPolicy(value);
  if (!policy || typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const reduce = record.currencyExposureReducePercent;
  const block = record.currencyExposureBlockPercent;
  if (
    record.acknowledgeRisk !== true ||
    typeof reduce !== 'number' ||
    !Number.isFinite(reduce) ||
    typeof block !== 'number' ||
    !Number.isFinite(block) ||
    reduce <= 0 ||
    block <= reduce ||
    block > 20
  )
    return null;
  return {
    ...policy,
    currencyExposureReducePercent: reduce,
    currencyExposureBlockPercent: block,
    acknowledgeRisk: true,
  };
}

export function normalizeLiveRiskProposal(
  input: Parameters<typeof validateAccountLiveRiskPolicy>[0] & {
    currencyExposureReducePercent?: number;
    currencyExposureBlockPercent?: number;
    acknowledgeRisk?: boolean;
  },
): AccountLiveRiskPolicy | ReviewableLiveRiskProposal {
  const base = validateAccountLiveRiskPolicy(input);
  if (
    input.currencyExposureReducePercent === undefined &&
    input.currencyExposureBlockPercent === undefined &&
    input.acknowledgeRisk === undefined
  )
    return base;
  const reviewable = readReviewableLiveRiskProposal({
    ...base,
    currencyExposureReducePercent: input.currencyExposureReducePercent,
    currencyExposureBlockPercent: input.currencyExposureBlockPercent,
    acknowledgeRisk: input.acknowledgeRisk,
  });
  if (!reviewable) throw new Error('ACCOUNT_LIVE_POLICY_REVIEW_CONSENT_OR_EXPOSURE_INVALID');
  return reviewable;
}

/** Binds a review to the exact owner, account, durable profile revision and normalized proposal. */
export function liveRiskProposalFingerprint(
  scope: {
    userId: string;
    connectionId: string;
    logicalAccountKey: string;
    profileRevision: number;
  },
  proposal: ReviewableLiveRiskProposal,
): string {
  // FINGERPRINT COMPATIBILITY CONTRACT: a proposal at the certified
  // single-position capacity (absent or 1) hashes with the EXACT legacy v1
  // tuple — every operator-pinned fingerprint stays valid. A reviewed
  // capacity above 1 switches to the v2-concurrency domain and appends the
  // capacity, so it can never collide with any v1 fingerprint.
  const concurrency = proposal.maxConcurrentPositions ?? 1;
  const core = [
    scope.userId,
    scope.connectionId,
    scope.logicalAccountKey,
    scope.profileRevision,
    proposal.maxTradeRiskPercent,
    proposal.maxDailyLossPercent,
    proposal.maxEffectiveLeverage,
    proposal.preferredLots,
    proposal.currencyExposureReducePercent,
    proposal.currencyExposureBlockPercent,
    proposal.acknowledgeRisk,
  ];
  const payload =
    proposal.maxLotsPerOrder !== undefined && proposal.maxLotsPerOrder !== '1'
      ? [
          'account-live-risk-policy-review-v3-lot-cap',
          ...core,
          concurrency,
          proposal.maxLotsPerOrder,
        ]
      : concurrency > 1
        ? ['account-live-risk-policy-review-v2-concurrency', ...core, concurrency]
        : ['account-live-risk-policy-review-v1', ...core];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
