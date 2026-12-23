import { ExactDecimal } from '../../../common/utils/exact-decimal';

type Query = (sql: string, parameters: unknown[]) => Promise<unknown[]>;
type Scope = {
  userId: string;
  brokerConnectionId: string;
  logicalAccountKey: string;
  currency: string;
  profileRevision: number;
  credentialGeneration: number;
};
export type LiveRecoveryAuthority = {
  grossLossUsd: string;
  baselineUsd: string;
  additionalUsd: string;
  totalLimitUsd: string;
};

/** Read-only eligibility gate; allocation must still prove each projected trade cost. */
export async function readLiveRecoveryAuthority(
  query: Query,
  scope: Scope,
  enabled: boolean,
): Promise<LiveRecoveryAuthority | null> {
  if (
    !enabled ||
    !scope.userId ||
    !scope.brokerConnectionId ||
    !scope.logicalAccountKey ||
    scope.currency !== 'USD' ||
    !Number.isSafeInteger(scope.profileRevision) ||
    scope.profileRevision < 1 ||
    !Number.isSafeInteger(scope.credentialGeneration) ||
    scope.credentialGeneration < 0
  )
    return null;
  const rows = await query(
    `SELECT a.post_auth_baseline_loss_usd::text AS "baselineUsd",
            a.additional_risk_budget_usd::text AS "additionalUsd",
            a.daily_loss_limit_usd::text AS "totalLimitUsd",
            (SELECT COALESCE(SUM(GREATEST(0, -(
              COALESCE(t.realised_pnl,0)+COALESCE(t.commission,0)+COALESCE(t.swap,0)
            ))),0)::text FROM trading.trades t
              WHERE t.broker_connection_id=$2 AND t.status='CLOSED'
                AND t.closed_at>=date_trunc('day',NOW())) AS "grossLossUsd"
       FROM trading.live_daily_loss_recovery_approvals a
      WHERE a.user_id=$1 AND a.broker_connection_id=$2 AND a.logical_account_key=$3
        AND a.account_currency=$4 AND a.risk_profile_revision=$5 AND a.broker_credential_generation=$6
        AND a.account_type='LIVE' AND a.risk_period_date=CURRENT_DATE
        AND a.status = 'CONSUMED' AND a.revoked_at IS NULL AND a.expires_at>NOW()
        AND a.consumed_at IS NOT NULL AND a.reconciliation_verified_at IS NOT NULL
        AND a.allocation_guard_reviewed_at IS NOT NULL
      LIMIT 2`,
    [
      scope.userId,
      scope.brokerConnectionId,
      scope.logicalAccountKey,
      scope.currency,
      scope.profileRevision,
      scope.credentialGeneration,
    ],
  );
  if (rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') return null;
  const row = rows[0] as Partial<LiveRecoveryAuthority>;
  const read = (value: unknown) =>
    typeof value === 'string' ? ExactDecimal.tryParse(value) : null;
  const loss = read(row.grossLossUsd),
    baseline = read(row.baselineUsd);
  const additional = read(row.additionalUsd),
    limit = read(row.totalLimitUsd);
  if (
    !loss ||
    !baseline ||
    !additional ||
    !limit ||
    baseline.lt(ExactDecimal.ZERO) ||
    !additional.isPositive() ||
    !baseline.add(additional).eq(limit) ||
    loss.lt(baseline) ||
    loss.gte(limit)
  )
    return null;
  return row as LiveRecoveryAuthority;
}
