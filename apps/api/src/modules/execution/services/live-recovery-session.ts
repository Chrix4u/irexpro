import { ConflictException } from '@nestjs/common';

type Query = (sql: string, parameters: unknown[]) => Promise<unknown[]>;
type Scope = {
  userId: string;
  connectionId: string;
  logicalAccountKey: string;
  reviewedRevision: number | null;
  accountType?: 'DEMO' | 'LIVE';
};

/**
 * Must run in the same transaction as the owner decision and audit. Never
 * creates a session, changes its execution mode or resets drawdown/peak equity.
 */
export async function resumeExistingOwnerDailyLossSession(
  query: Query,
  scope: Scope,
): Promise<{ sessionId: string | null; resumed: boolean }> {
  const sessions = (await query(
    `SELECT id, status::text, execution_mode, authority_generation,
            risk_profile_snapshot->>'approvedLivePolicyRevision' AS approved_revision
       FROM trading.trading_sessions
      WHERE user_id=$1 AND broker_connection_id=$2 AND logical_account_key=$3 AND status<>'ENDED'
      FOR UPDATE`,
    [scope.userId, scope.connectionId, scope.logicalAccountKey],
  )) as Array<{
    id: string;
    status: string;
    execution_mode: string;
    authority_generation: number;
    approved_revision: string | null;
  }>;
  const session = sessions[0];
  if (!session) return { sessionId: null, resumed: false };
  const live = scope.accountType !== 'DEMO';
  const policyMatches =
    scope.reviewedRevision === null
      ? session.approved_revision == null
      : Number.isSafeInteger(scope.reviewedRevision) &&
        scope.reviewedRevision > 0 &&
        session.approved_revision === String(scope.reviewedRevision);
  if (sessions.length !== 1 || (live && !policyMatches)) {
    throw new ConflictException('The existing session does not match verified account authority.');
  }
  if (session.status === 'ACTIVE') return { sessionId: session.id, resumed: false };
  if (
    session.status !== 'SUSPENDED_RISK_LIMIT' ||
    !['FULL_AUTO', 'SEMI_AUTO'].includes(session.execution_mode)
  ) {
    throw new ConflictException('Only a daily-loss suspension can be resumed here');
  }
  const proof = (await query(
    `SELECT metadata->>'reason' AS reason FROM audit.audit_logs
      WHERE actor_user_id=$1 AND resource_type='TradingSession' AND resource_id=$2
        AND action='RISK_SESSION_SUSPENDED' AND metadata->>'newGeneration'=$3
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [scope.userId, session.id, String(session.authority_generation)],
  )) as Array<{ reason: string | null }>;
  if (proof[0]?.reason !== 'DAILY_LOSS_LIMIT_REACHED') {
    throw new ConflictException(
      'This session is paused for a different risk reason or its reason cannot be verified',
    );
  }
  const resumed = await query(
    `WITH changed AS (
      UPDATE trading.trading_sessions
      SET status='ACTIVE', authority_generation=authority_generation+1, updated_at=clock_timestamp()
      WHERE id=$1 AND user_id=$2 AND broker_connection_id=$3 AND logical_account_key=$4
        AND status='SUSPENDED_RISK_LIMIT' AND execution_mode=$5
        AND authority_generation=$6
      RETURNING id
    ) SELECT id FROM changed`,
    [
      session.id,
      scope.userId,
      scope.connectionId,
      scope.logicalAccountKey,
      session.execution_mode,
      session.authority_generation,
    ],
  );
  if (resumed.length !== 1)
    throw new ConflictException('The session changed before resume. Refresh status.');
  return { sessionId: session.id, resumed: true };
}

/** Compatibility for callers requiring an existing, approved LIVE session. */
export async function resumeExistingLiveDailyLossSession(
  query: Query,
  scope: Omit<Scope, 'reviewedRevision' | 'accountType'> & { reviewedRevision: number },
): Promise<{ sessionId: string; resumed: boolean }> {
  if (!Number.isSafeInteger(scope.reviewedRevision) || scope.reviewedRevision < 1) {
    throw new ConflictException('No existing LIVE session matches the reviewed account policy');
  }
  const result = await resumeExistingOwnerDailyLossSession(query, {
    ...scope,
    accountType: 'LIVE',
  });
  if (result.sessionId === null) {
    throw new ConflictException('No existing LIVE session matches the reviewed account policy');
  }
  return { sessionId: result.sessionId, resumed: result.resumed };
}
