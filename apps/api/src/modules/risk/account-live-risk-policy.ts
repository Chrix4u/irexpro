import { ExactDecimal } from '../../common/utils/exact-decimal';
import type { RiskProfile } from './entities/risk-profile.entity';
import type { BrokerConnection } from '../broker/entities/broker-connection.entity';
import {
  M1_ALIGNED_CURRENCY_REDUCE_PERCENT,
  M1_ALIGNED_CURRENCY_BLOCK_PERCENT,
} from '../ai/m1-tactical-currency-exposure';
import {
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
}

export function validateAccountLiveRiskPolicy(input: {
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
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
  if (trade.gt(daily)) throw new Error('ACCOUNT_RISK_POLICY_TRADE_EXCEEDS_DAILY');
  if (
    !Number.isInteger(input.maxEffectiveLeverage) ||
    input.maxEffectiveLeverage < 1 ||
    input.maxEffectiveLeverage > 500
  ) {
    throw new Error('ACCOUNT_RISK_POLICY_LEVERAGE_OUT_OF_RANGE');
  }
  return {
    version: 1,
    maxTradeRiskPercent: trade.toString(),
    maxDailyLossPercent: daily.toString(),
    maxEffectiveLeverage: input.maxEffectiveLeverage,
    preferredLots: preferred.toString(),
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
    typeof row.preferredLots !== 'string'
  )
    return null;
  try {
    return validateAccountLiveRiskPolicy({
      maxTradeRiskPercent: row.maxTradeRiskPercent,
      maxDailyLossPercent: row.maxDailyLossPercent,
      maxEffectiveLeverage: row.maxEffectiveLeverage,
      preferredLots: row.preferredLots,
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
  return {
    active: currentLiveRiskPolicy({
      maxTradeRiskPercent: trade.toString(),
      maxDailyLossPercent: daily.toString(),
      maxLeverageAllowed: leverage,
    }),
    proposal: readAccountLiveRiskPolicy(row.live_risk_policy_proposal),
    proposalOnly: true as const,
    brokerLeverage:
      typeof row.account_leverage === 'number' &&
      Number.isInteger(row.account_leverage) &&
      row.account_leverage > 0
        ? row.account_leverage
        : null,
    independentLimits: {
      profileDailyLossPercentOfOpeningBalance: daily.toString(),
      pilotGrossDailyLossPercentOfCurrentEquity: PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
      currencyExposureReducePercent: String(M1_ALIGNED_CURRENCY_REDUCE_PERCENT),
      currencyExposureBlockPercent: String(M1_ALIGNED_CURRENCY_BLOCK_PERCENT),
      brokerMarginRequired: true,
      stopLossRequired: true,
    },
  };
}

/**
 * The executable policy is intentionally a separate, revision-bound authority.
 * A saved proposal is NEVER read here. No HTTP route writes this authority.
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
