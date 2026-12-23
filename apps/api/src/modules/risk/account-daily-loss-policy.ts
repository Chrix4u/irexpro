import { ExactDecimal } from '../../common/utils/exact-decimal';

export type DailyLossMode = 'AUTOMATIC_PROTECTION' | 'OWNER_DECISION' | 'DISABLED';
export type DailyLossScope = {
  userId: string;
  brokerConnectionId: string;
  logicalAccountKey: string;
  currency: string;
  accountType: string;
};
type ReadQuery = (sql: string, params: any[]) => Promise<unknown>;

export interface AccountDailyLossPolicy {
  mode: DailyLossMode;
  configuredPercent: string | null;
  configuredUsd: string | null;
  resetAt: Date | null;
  persisted: boolean;
  updatedAt: Date | null;
}

export async function readAccountDailyLossPolicy(
  query: ReadQuery,
  scope: DailyLossScope,
): Promise<AccountDailyLossPolicy> {
  const fallback: AccountDailyLossPolicy = {
    mode: scope.accountType === 'LIVE' ? 'AUTOMATIC_PROTECTION' : 'OWNER_DECISION',
    configuredPercent: null,
    configuredUsd: null,
    resetAt: null,
    persisted: false,
    updatedAt: null,
  };
  if (scope.accountType !== 'LIVE' && scope.accountType !== 'DEMO') return fallback;
  if (
    !scope.userId ||
    !scope.brokerConnectionId ||
    !scope.logicalAccountKey.trim() ||
    !/^[A-Z]{3}$/.test(scope.currency.toUpperCase())
  ) {
    throw new Error('Unprovable daily loss account scope');
  }
  const result = await query(
    `WITH selected AS (
      SELECT mode, configured_daily_loss_percent::text AS pct, configured_daily_loss_usd::text AS usd, updated_at
      FROM trading.daily_loss_protection_settings
      WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3
          AND account_currency=$4 AND account_type=$5
    ) SELECT s.mode, s.pct, s.usd, s.updated_at, (
      SELECT d.decision_at FROM trading.daily_loss_protection_decisions d
      WHERE d.user_id=$1 AND d.broker_connection_id=$2 AND d.logical_account_key=$3
          AND d.account_currency=$4 AND d.account_type=$5 AND d.action='RESET_AND_RESUME'
          AND d.reset_applied AND d.protection_state='ACTIVE' AND d.decision_at<=clock_timestamp()
          AND d.decision_at >= COALESCE(s.updated_at, '-infinity'::timestamptz)
          AND d.risk_period_date=CASE WHEN $5='LIVE' THEN CURRENT_DATE ELSE (NOW() AT TIME ZONE 'UTC')::date END
      ORDER BY d.decision_at DESC LIMIT 1
    ) AS reset_at FROM (SELECT 1) seed LEFT JOIN selected s ON true`,
    [
      scope.userId,
      scope.brokerConnectionId,
      scope.logicalAccountKey,
      scope.currency.toUpperCase(),
      scope.accountType,
    ],
  );
  if (!Array.isArray(result)) throw new Error('Invalid daily-loss policy result');
  const row = result[0] as
    | {
        mode?: string | null;
        pct?: string | null;
        usd?: string | null;
        reset_at?: string | Date | null;
        updated_at?: string | Date | null;
      }
    | undefined;
  const mode = row?.mode ?? fallback.mode;
  if (mode !== 'AUTOMATIC_PROTECTION' && mode !== 'OWNER_DECISION' && mode !== 'DISABLED') {
    throw new Error('Invalid daily-loss protection mode');
  }
  const positive = (value: string | null | undefined): string | null => {
    if (value == null) return null;
    const exact = ExactDecimal.tryParse(value);
    if (!exact || !exact.isPositive()) throw new Error('Invalid configured daily-loss limit');
    return exact.toString();
  };
  const resetAt = mode === 'OWNER_DECISION' && row?.reset_at ? new Date(row.reset_at) : null;
  if (resetAt && !Number.isFinite(resetAt.getTime()))
    throw new Error('Invalid daily-loss reset date');
  const updatedAt = row?.updated_at ? new Date(row.updated_at) : null;
  if (updatedAt && !Number.isFinite(updatedAt.getTime()))
    throw new Error('Invalid daily-loss settings timestamp');
  return {
    mode,
    configuredPercent: positive(row?.pct),
    configuredUsd: positive(row?.usd),
    resetAt,
    persisted: row?.mode != null,
    updatedAt,
  };
}

export function accountDailyLossCap(
  policy: AccountDailyLossPolicy,
  baseline: ExactDecimal,
  fallbackPercent: string | number,
  currency: string,
): ExactDecimal {
  if (policy.configuredUsd !== null && currency.toUpperCase() !== 'USD') {
    // Never treat money in another currency as the same quantity of USD.
    throw new Error('USD daily-loss limits require a verified USD account');
  }
  const percent =
    policy.configuredPercent !== null
      ? ExactDecimal.percentOf(policy.configuredPercent, baseline.toString())
      : policy.configuredUsd === null
        ? ExactDecimal.percentOf(fallbackPercent, baseline.toString())
        : null;
  const absolute = policy.configuredUsd === null ? null : ExactDecimal.parse(policy.configuredUsd);
  return percent && absolute ? ExactDecimal.min(percent, absolute) : (percent ?? absolute)!;
}

export async function readScopedLossAfterReset(
  query: ReadQuery,
  scope: DailyLossScope,
  resetAt: Date | null,
) {
  const rows = (await query(
    `WITH protection_window AS (
      SELECT GREATEST($5::timestamptz, CASE WHEN $6='LIVE' THEN date_trunc('day', NOW())
        ELSE date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END) AS cutoff
    )
    SELECT CASE WHEN $6='LIVE'
       THEN (-COALESCE(SUM(GREATEST(0, -(COALESCE(realised_pnl,0)+COALESCE(commission,0)+COALESCE(swap,0)))),0))::text
       ELSE LEAST(COALESCE(SUM(realised_pnl),0),0)::text END AS total,
      NOT EXISTS (SELECT 1 FROM trading.trades old
        WHERE old.user_id=$1 AND old.broker_connection_id=$2 AND old.status='CLOSED'
          AND old.closed_at >= (SELECT cutoff FROM protection_window)
          AND (COALESCE(old.realised_pnl,0) <> 0 OR ($6='LIVE' AND (COALESCE(old.commission,0) <> 0 OR COALESCE(old.swap,0) <> 0)))
          AND (old.logical_account_key IS NULL OR old.account_currency IS NULL)) AS complete
     FROM trading.trades WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3
        AND account_currency=$4 AND status='CLOSED' AND closed_at >= (SELECT cutoff FROM protection_window)`,
    [
      scope.userId,
      scope.brokerConnectionId,
      scope.logicalAccountKey,
      scope.currency.toUpperCase(),
      resetAt?.toISOString() ?? null,
      scope.accountType,
    ],
  )) as Array<{ total: string; complete: boolean }>;
  return rows[0];
}

/** Same 45-second local broker-account evidence used by the LIVE status projection. */
export async function readLiveDailyLossEquity(
  query: ReadQuery,
  scope: DailyLossScope,
): Promise<ExactDecimal> {
  const rows = (await query(
    `SELECT equity::text AS equity, currency FROM broker.broker_accounts
     WHERE broker_connection_id=$1 AND synced_at <= clock_timestamp()
       AND synced_at >= clock_timestamp() - interval '45 seconds' LIMIT 2`,
    [scope.brokerConnectionId],
  )) as Array<{ equity: string; currency: string }>;
  const equity = ExactDecimal.tryParse(rows[0]?.equity ?? '');
  if (
    rows.length !== 1 ||
    rows[0].currency?.toUpperCase() !== scope.currency.toUpperCase() ||
    !equity?.isPositive()
  ) {
    throw new Error('LIVE daily-loss equity is unprovable');
  }
  return equity;
}
