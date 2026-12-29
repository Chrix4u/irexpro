import { MigrationInterface, QueryRunner } from 'typeorm';

/** Separate append-only forward research ledger; no existing table is changed. */
export class CreateF6bShadowEvidence1798500000000 implements MigrationInterface {
  name = 'CreateF6bShadowEvidence1798500000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.f6b_shadow_evidence (
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      broker_connection_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      phase varchar(12) NOT NULL CHECK (phase IN ('ADMISSION', 'F6B', 'C15_REF')),
      operating_mode varchar(8) NOT NULL DEFAULT 'SHADOW' CHECK (operating_mode = 'SHADOW'),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      observed_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (trade_id, phase)
    )`);
    await q.query(`CREATE INDEX f6b_shadow_owner_scope_idx
      ON trading.f6b_shadow_evidence (user_id, broker_connection_id, account_type, phase)`);
    await q.query(`CREATE FUNCTION trading.f6b_shadow_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'f6b_shadow_evidence is append-only (% attempted)', TG_OP;
      END;
      $$`);
    await q.query(`CREATE TRIGGER trg_f6b_shadow_append_only
      BEFORE UPDATE OR DELETE ON trading.f6b_shadow_evidence
      FOR EACH ROW EXECUTE FUNCTION trading.f6b_shadow_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS trg_f6b_shadow_append_only ON trading.f6b_shadow_evidence`,
    );
    await q.query(`DROP TABLE IF EXISTS trading.f6b_shadow_evidence`);
    await q.query(`DROP FUNCTION IF EXISTS trading.f6b_shadow_append_only()`);
  }
}
