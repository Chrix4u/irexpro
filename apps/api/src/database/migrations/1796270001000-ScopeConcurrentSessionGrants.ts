import { MigrationInterface, QueryRunner } from 'typeorm';

/** Separate pending authority slots per exact account/session. Retain terminal history. */
export class ScopeConcurrentSessionGrants1796270001000 implements MigrationInterface {
  name = 'ScopeConcurrentSessionGrants1796270001000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE UNIQUE INDEX uq_risk_grants_one_active_per_account_session_signal
      ON trading.risk_grants (user_id, broker_connection_id, session_id, signal_id)
      WHERE status = 'ACTIVE'
    `);
    await q.query(`
      CREATE UNIQUE INDEX uq_execution_confirmations_one_pending_per_account_session_signal
      ON trading.execution_confirmations (user_id, broker_connection_id, session_id, signal_id)
      WHERE status = 'PENDING'
    `);
    await q.query('DROP INDEX trading.uq_risk_grants_one_active_per_user_signal');
    await q.query('DROP INDEX trading.uq_execution_confirmations_one_pending_per_user_signal');
  }

  async down(q: QueryRunner): Promise<void> {
    // Re-create the stronger old indexes FIRST. PostgreSQL refuses rollback
    // when any parallel authority slots would violate the predecessor premise.
    await q.query(`
      CREATE UNIQUE INDEX uq_risk_grants_one_active_per_user_signal
      ON trading.risk_grants (user_id, signal_id) WHERE status = 'ACTIVE'
    `);
    await q.query(`
      CREATE UNIQUE INDEX uq_execution_confirmations_one_pending_per_user_signal
      ON trading.execution_confirmations (user_id, signal_id) WHERE status = 'PENDING'
    `);
    await q.query('DROP INDEX trading.uq_risk_grants_one_active_per_account_session_signal');
    await q.query(
      'DROP INDEX trading.uq_execution_confirmations_one_pending_per_account_session_signal',
    );
  }
}
