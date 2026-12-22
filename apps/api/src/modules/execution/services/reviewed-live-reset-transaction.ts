import { accountAllocationLockKey } from './account-allocation-lock';
import { checkLiveResetBudget, type LiveResetBudgetEvidence, type LiveResetBudgetResult } from './live-reset-budget';

export type ReviewedResetScope = Readonly<{
  ownerUserId: string;
  logicalAccountKey: string;
  currency: string;
  day: string;
  brokerConnectionId: string;
  releaseSha: string;
  policyFingerprint: string;
}>;

type Query = (sql: string, parameters: (string | number)[]) => Promise<unknown>;
type ResetCheck = 'ACTIVE_AND_CLEAR' | 'UNVERIFIED';
type ResetResult = {status: 'RESET_RECORDED'; resetAt: string} | {status: 'RESET_REFUSED'};
type Approval = {id: string; dayLimit: string};
type Receipt = {request_id: string; broker_connection_id: string; reset_at: string};

function valid(scope: ReviewedResetScope): boolean {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  return uuid.test(scope.ownerUserId) && uuid.test(scope.brokerConnectionId)
    && scope.logicalAccountKey.length > 0 && scope.logicalAccountKey.length <= 200
    && scope.currency === 'USD' && /^\d{4}-\d{2}-\d{2}$/.test(scope.day)
    && /^[a-f0-9]{40}$/.test(scope.releaseSha) && /^[a-f0-9]{64}$/.test(scope.policyFingerprint);
}

async function lock(query: Query, scope: ReviewedResetScope): Promise<void> {
  await query('SELECT pg_advisory_xact_lock($1)', [
    accountAllocationLockKey(scope.ownerUserId, scope.logicalAccountKey),
  ]);
}

async function currentApproval(query: Query, scope: ReviewedResetScope): Promise<Approval | null> {
  // Lock the approval before checking revocation in a separate statement.
  // The revocation insert uses the same row lock; callers use READ COMMITTED.
  const rows = await query(
    `SELECT id, approved_whole_day_limit_usd::text AS "dayLimit"
     FROM trading.reviewed_live_reset_approvals
     WHERE owner_user_id=$1 AND logical_account_key=$2 AND currency=$3
       AND risk_period_date=$4::date AND release_sha=$5 AND policy_fingerprint=$6
       AND risk_period_date=statement_timestamp()::date
       AND period_start=date_trunc('day', statement_timestamp())
       AND period_end=period_start+interval '1 day'
       AND approved_at<=statement_timestamp() AND expires_at>statement_timestamp()
     FOR UPDATE`,
    [scope.ownerUserId, scope.logicalAccountKey, scope.currency, scope.day,
      scope.releaseSha, scope.policyFingerprint],
  );
  if (!Array.isArray(rows) || rows.length !== 1
    || typeof rows[0]?.id !== 'string' || typeof rows[0]?.dayLimit !== 'string') return null;
  const approval: Approval = rows[0];
  const revoked = await query(
    'SELECT 1 FROM trading.reviewed_live_reset_revocations WHERE approval_id=$1',
    [approval.id],
  );
  if (!Array.isArray(revoked) || revoked.length !== 0) return null;
  return approval;
}

async function knownReceipt(query: Query, approvalId: string): Promise<Receipt | null> {
  const rows = await query(
    `SELECT request_id, broker_connection_id, reset_at::text
     FROM trading.reviewed_live_reset_receipts WHERE approval_id=$1`,
    [approvalId],
  );
  if (!Array.isArray(rows) || rows.length > 1) throw new Error('Reset receipt query unverified');
  if (rows.length === 0) return null;
  const row = rows[0];
  if (typeof row?.reset_at !== 'string' || typeof row?.request_id !== 'string'
    || typeof row?.broker_connection_id !== 'string') throw new Error('Reset receipt malformed');
  return row;
}

/**
 * Candidate integration only. The caller supplies an already-open READ COMMITTED
 * transaction, verified server-derived scope and fresh zero-exposure/active-stop
 * evidence. No trading-session or broker APIs are accessed. Not an HTTP handler.
 */
export async function recordReviewedLiveReset(
  query: Query,
  scope: ReviewedResetScope,
  requestId: string,
  verifyUnderLock: () => Promise<ResetCheck>,
): Promise<ResetResult> {
  if (!valid(scope) || !/^[A-Za-z0-9._:-]{1,200}$/.test(requestId))
    return {status:'RESET_REFUSED'};
  await lock(query, scope);
  const approval = await currentApproval(query, scope);
  if (!approval) return {status:'RESET_REFUSED'};
  const previous = await knownReceipt(query, approval.id);
  if (previous) {
    return previous.request_id === requestId && previous.broker_connection_id === scope.brokerConnectionId
      ? {status:'RESET_RECORDED', resetAt:previous.reset_at}
      : {status:'RESET_REFUSED'};
  }
  if ((await verifyUnderLock()) !== 'ACTIVE_AND_CLEAR') return {status:'RESET_REFUSED'};
  const rows = await query(
    `INSERT INTO trading.reviewed_live_reset_receipts
      (approval_id, broker_connection_id, request_id, release_sha, policy_fingerprint)
     VALUES ($1,$2,$3,$4,$5) RETURNING reset_at::text`,
    [approval.id, scope.brokerConnectionId, requestId, scope.releaseSha, scope.policyFingerprint],
  );
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0]?.reset_at !== 'string')
    throw new Error('Reset receipt insert unverified');
  return {status:'RESET_RECORDED', resetAt:rows[0].reset_at};
}

/** Not a trade grant. Only a verified reset and both budgets can clear this one check. */
export async function checkReviewedLiveReset(
  query: Query,
  scope: ReviewedResetScope,
  readLossesUnderLock: (
    cutoff: string,
  ) => Promise<Omit<LiveResetBudgetEvidence, 'approvedFullDayGrossLossLimit'>>,
): Promise<LiveResetBudgetResult | 'NO_VALID_RESET'> {
  if (!valid(scope)) return 'NO_VALID_RESET';
  await lock(query, scope);
  const approval = await currentApproval(query, scope);
  if (!approval) return 'NO_VALID_RESET';
  const receipt = await knownReceipt(query, approval.id);
  if (!receipt || receipt.broker_connection_id !== scope.brokerConnectionId) return 'NO_VALID_RESET';
  const losses = await readLossesUnderLock(receipt.reset_at);
  const confirmed = await currentApproval(query, scope);
  if (!confirmed || confirmed.id !== approval.id) return 'NO_VALID_RESET';
  return checkLiveResetBudget({...losses, approvedFullDayGrossLossLimit:approval.dayLimit});
}
