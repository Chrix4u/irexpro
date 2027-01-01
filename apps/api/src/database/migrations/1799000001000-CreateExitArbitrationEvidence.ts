import { MigrationInterface, QueryRunner } from 'typeorm';

/** Append-only exit-arbitration ledger; no existing table is changed. */
export class CreateExitArbitrationEvidence1799000001000 implements MigrationInterface {
  name = 'CreateExitArbitrationEvidence1799000001000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.exit_arbitration_decisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      decision_id varchar(128) NOT NULL,
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      engine_code varchar(24) NOT NULL,
      winner_source varchar(32) NOT NULL,
      suppressed_sources jsonb NOT NULL CHECK (jsonb_typeof(suppressed_sources) = 'array'),
      net_profit_basis jsonb NOT NULL CHECK (jsonb_typeof(net_profit_basis) = 'object'),
      decided_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX exit_arb_decision_id_idx
      ON trading.exit_arbitration_decisions (decision_id)`);
    await q.query(`CREATE INDEX exit_arb_owner_scope_idx
      ON trading.exit_arbitration_decisions (user_id, account_type, engine_code)`);
    await q.query(`CREATE FUNCTION trading.exit_arb_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'exit_arbitration_decisions is append-only (% attempted)', TG_OP;
      END;
      $$`);
    await q.query(`CREATE TRIGGER trg_exit_arb_append_only
      BEFORE UPDATE OR DELETE ON trading.exit_arbitration_decisions
      FOR EACH ROW EXECUTE FUNCTION trading.exit_arb_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS trg_exit_arb_append_only ON trading.exit_arbitration_decisions`,
    );
    await q.query(`DROP TABLE IF EXISTS trading.exit_arbitration_decisions`);
    await q.query(`DROP FUNCTION IF EXISTS trading.exit_arb_append_only()`);
  }
}
