import { ConflictException } from '@nestjs/common';

type Query = (sql: string, parameters: unknown[]) => Promise<unknown[]>;
type Scope = {
  userId: string;
  connectionId: string;
  logicalAccountKey: string;
  reviewedRevision: number;
};

/**
 * Must run in the same transaction as approval consumption and audit. Never
 * creates a session, changes its execution mode or resets drawdown/peak equity.
 */
export async function resumeExistingLiveDailyLossSession(
  query: Query,
  scope: Scope,
): Promise<{ sessionId: string; resumed: boolean }> {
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
  if (
    sessions.length !== 1 ||
    !session ||
    !['FULL_AUTO', 'SEMI_AUTO'].includes(session.execution_mode) ||
    !Number.isSafeInteger(scope.reviewedRevision) ||
    scope.reviewedRevision < 1 ||
    session.approved_revision !== String(scope.reviewedRevision)
  ) {
    throw new ConflictException('No existing LIVE session matches the reviewed account policy');
  }
  if (session.status === 'ACTIVE') return { sessionId: session.id, resumed: false };
  if (session.status !== 'SUSPENDED_RISK_LIMIT') {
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
