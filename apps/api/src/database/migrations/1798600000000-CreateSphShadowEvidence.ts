import { MigrationInterface, QueryRunner } from 'typeorm';

/** Separate append-only SPH-001 research ledger; no existing table changes. */
export class CreateSphShadowEvidence1798600000000 implements MigrationInterface {
  name = 'CreateSphShadowEvidence1798600000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.sph_shadow_evidence (
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      broker_connection_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      phase varchar(12) NOT NULL CHECK (phase IN ('ADMISSION', 'DECISION', 'TERMINAL')),
      decision_at timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z'::timestamptz,
      operating_mode varchar(8) NOT NULL DEFAULT 'SHADOW' CHECK (operating_mode = 'SHADOW'),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      observed_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (trade_id, phase, decision_at)
    )`);
    await q.query(`CREATE INDEX sph_shadow_owner_scope_idx
      ON trading.sph_shadow_evidence (user_id, broker_connection_id, account_type, phase)`);
    await q.query(`CREATE FUNCTION trading.sph_shadow_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'sph_shadow_evidence is append-only (% attempted)', TG_OP;
      END;
      $$`);
    await q.query(`CREATE TRIGGER trg_sph_shadow_append_only
      BEFORE UPDATE OR DELETE ON trading.sph_shadow_evidence
      FOR EACH ROW EXECUTE FUNCTION trading.sph_shadow_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS trg_sph_shadow_append_only ON trading.sph_shadow_evidence`,
    );
    await q.query(`DROP TABLE IF EXISTS trading.sph_shadow_evidence`);
    await q.query(`DROP FUNCTION IF EXISTS trading.sph_shadow_append_only()`);
  }
}
