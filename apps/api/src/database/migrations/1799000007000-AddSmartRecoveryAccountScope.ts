import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Smart Recovery Manager account scope (architect re-review P0 "recovery
 * facts"): recovery states carry the account scope they belong to so the
 * B2 capacity bound counts THIS user's account + engine, never every user
 * and engine globally. The state CHECK also gains the reconciliation state
 * CLOSED_EXTERNAL: a position closed by any path outside the recovery
 * manager (broker stop, manual close, Standard pipeline) converges to a
 * terminal state instead of lingering in RECOVERY_MONITORING forever.
 */
export class AddSmartRecoveryAccountScope1799000007000 implements MigrationInterface {
  name = 'AddSmartRecoveryAccountScope1799000007000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE trading.smart_recovery_states
      ADD COLUMN IF NOT EXISTS account_type varchar(8) NOT NULL DEFAULT 'DEMO'
        CHECK (account_type IN ('DEMO', 'LIVE')),
      ADD COLUMN IF NOT EXISTS logical_account_key varchar(255) NULL,
      ADD COLUMN IF NOT EXISTS pending_terminal_state varchar(32) NULL`);
    await q.query(
      `COMMENT ON COLUMN trading.smart_recovery_states.pending_terminal_state IS 'The terminal recovery state the manager decided and dispatched; applied only once the trade is broker-confirmed CLOSED (reconciliation / trade.closed). NULL = no pending close.'`,
    );
    await q.query(
      `COMMENT ON COLUMN trading.smart_recovery_states.account_type IS 'Account scope of the recovered position (engines are DEMO-scoped, I5).'`,
    );
    await q.query(
      `COMMENT ON COLUMN trading.smart_recovery_states.logical_account_key IS 'Logical broker-account identity at handoff; NULL = legacy rows before the scope existed.'`,
    );
    await q.query(`ALTER TABLE trading.smart_recovery_states
      DROP CONSTRAINT IF EXISTS smart_recovery_states_state_check`);
    await q.query(`ALTER TABLE trading.smart_recovery_states
      ADD CONSTRAINT smart_recovery_states_state_check CHECK (state IN (
        'RECOVERY_MONITORING', 'HARVESTED', 'CLOSED_THESIS_INVALID',
        'CLOSED_PROTECTIVE_LIMIT', 'CLOSED_RECOVERY_TIMEOUT', 'CLOSED_RECOVERY_CAPACITY',
        'CLOSED_EXTERNAL'))`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS recovery_state_scope_idx
         ON trading.smart_recovery_states (user_id, account_type, engine, state)`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS trading.recovery_state_scope_idx`);
    await q.query(`DELETE FROM trading.smart_recovery_states WHERE state = 'CLOSED_EXTERNAL'`);
    await q.query(`ALTER TABLE trading.smart_recovery_states
      DROP CONSTRAINT IF EXISTS smart_recovery_states_state_check`);
    await q.query(`ALTER TABLE trading.smart_recovery_states
      ADD CONSTRAINT smart_recovery_states_state_check CHECK (state IN (
        'RECOVERY_MONITORING', 'HARVESTED', 'CLOSED_THESIS_INVALID',
        'CLOSED_PROTECTIVE_LIMIT', 'CLOSED_RECOVERY_TIMEOUT', 'CLOSED_RECOVERY_CAPACITY'))`);
    await q.query(`ALTER TABLE trading.smart_recovery_states
      DROP COLUMN IF EXISTS pending_terminal_state,
      DROP COLUMN IF EXISTS logical_account_key,
      DROP COLUMN IF EXISTS account_type`);
  }
}
