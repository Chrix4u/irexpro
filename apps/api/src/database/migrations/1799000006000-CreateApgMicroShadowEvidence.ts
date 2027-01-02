import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Micro-horizon APG shadow evidence (§6.2) — append-only, SHADOW-only.
 * The CHECK constraint makes an executing record structurally impossible.
 */
export class CreateApgMicroShadowEvidence1799000006000 implements MigrationInterface {
  name = 'CreateApgMicroShadowEvidence1799000006000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.apg_micro_shadow_evidence (
      id uuid PRIMARY KEY,
      decision_id varchar(128) NOT NULL,
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      instrument varchar(50) NOT NULL,
      operating_mode varchar(8) NOT NULL DEFAULT 'SHADOW' CHECK (operating_mode = 'SHADOW'),
      action varchar(20) NOT NULL CHECK (action IN ('MICRO_HOLD', 'MICRO_LOCK', 'MICRO_HARVEST_NOW')),
      policy_version varchar(32) NOT NULL,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      observed_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX apg_micro_ev_decision_id_idx
      ON trading.apg_micro_shadow_evidence (decision_id)`);
    await q.query(`CREATE INDEX apg_micro_ev_owner_scope_idx
      ON trading.apg_micro_shadow_evidence (user_id, instrument)`);
    await q.query(`CREATE FUNCTION trading.apg_micro_evidence_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'apg_micro_shadow_evidence is append-only (% attempted)', TG_OP;
      END;
      $$`);
    await q.query(`CREATE TRIGGER trg_apg_micro_evidence_append_only
      BEFORE UPDATE OR DELETE ON trading.apg_micro_shadow_evidence
      FOR EACH ROW EXECUTE FUNCTION trading.apg_micro_evidence_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS trg_apg_micro_evidence_append_only ON trading.apg_micro_shadow_evidence`,
    );
    await q.query(`DROP TABLE IF EXISTS trading.apg_micro_shadow_evidence`);
    await q.query(`DROP FUNCTION IF EXISTS trading.apg_micro_evidence_append_only()`);
  }
}
