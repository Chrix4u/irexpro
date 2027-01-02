import { MigrationInterface, QueryRunner } from 'typeorm';

/** Smart Recovery Manager durable state; additive only. */
export class CreateSmartRecoveryStates1799000004000 implements MigrationInterface {
  name = 'CreateSmartRecoveryStates1799000004000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.smart_recovery_states (
      id uuid PRIMARY KEY,
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      engine varchar(24) NOT NULL CHECK (engine IN ('RAPID_SCALPING', 'EXTENDED_SCALPING')),
      instrument varchar(50) NOT NULL,
      state varchar(32) NOT NULL CHECK (state IN (
        'RECOVERY_MONITORING', 'HARVESTED', 'CLOSED_THESIS_INVALID',
        'CLOSED_PROTECTIVE_LIMIT', 'CLOSED_RECOVERY_TIMEOUT', 'CLOSED_RECOVERY_CAPACITY')),
      window_elapsed_at timestamptz NOT NULL,
      decisions integer NOT NULL DEFAULT 0,
      last_rationale text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(
      `CREATE UNIQUE INDEX recovery_state_trade_idx ON trading.smart_recovery_states (trade_id)`,
    );
    await q.query(
      `CREATE INDEX recovery_state_engine_idx ON trading.smart_recovery_states (engine, state)`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS trading.smart_recovery_states`);
  }
}
