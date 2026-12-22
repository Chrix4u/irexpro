export type ReviewedLiveResetLedgerStatus =
  | 'NO_RECORD'
  | 'REVIEW_RECORDED'
  | 'RECEIPT_RECORDED'
  | 'REVOKED'
  | 'OUTSIDE_REVIEW_WINDOW'
  | 'UNVERIFIED';

/** An authenticated read projection; a record is not proof of execution authority. */
export async function readReviewedLiveResetLedgerStatus(
  query: (sql: string, parameters: string[]) => Promise<unknown>,
  scope: { ownerUserId: string; logicalAccountKey: string; currency: string; day: string },
): Promise<ReviewedLiveResetLedgerStatus> {
  if (
    !scope.ownerUserId ||
    !scope.logicalAccountKey ||
    scope.currency !== 'USD' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(scope.day)
  ) {
    return 'UNVERIFIED';
  }
  try {
    const rows = await query(
      `WITH observed AS (SELECT statement_timestamp() AS at)
       SELECT CASE
         WHEN v.approval_id IS NOT NULL THEN 'REVOKED'
         WHEN r.approval_id IS NOT NULL THEN 'RECEIPT_RECORDED'
         WHEN $4::date <> observed.at::date OR observed.at < a.period_start
           OR observed.at < a.approved_at OR observed.at >= a.expires_at
           THEN 'OUTSIDE_REVIEW_WINDOW'
         ELSE 'REVIEW_RECORDED'
       END AS state
       FROM trading.reviewed_live_reset_approvals a CROSS JOIN observed
       LEFT JOIN trading.reviewed_live_reset_receipts r ON r.approval_id = a.id
       LEFT JOIN trading.reviewed_live_reset_revocations v ON v.approval_id = a.id
       WHERE a.owner_user_id = $1 AND a.logical_account_key = $2
         AND a.currency = $3 AND a.risk_period_date = $4::date`,
      [scope.ownerUserId, scope.logicalAccountKey, scope.currency, scope.day],
    );
    if (!Array.isArray(rows) || rows.length > 1) return 'UNVERIFIED';
    if (rows.length === 0) return 'NO_RECORD';
    const state: unknown = rows[0]?.state;
    switch (state) {
      case 'REVIEW_RECORDED':
      case 'RECEIPT_RECORDED':
      case 'REVOKED':
      case 'OUTSIDE_REVIEW_WINDOW':
        return state;
      default:
        return 'UNVERIFIED';
    }
  } catch {
    // A missing migration or unreachable ledger must never make a reset available.
    return 'UNVERIFIED';
  }
}
