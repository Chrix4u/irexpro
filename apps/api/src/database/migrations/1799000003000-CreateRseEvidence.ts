import { MigrationInterface, QueryRunner } from 'typeorm';

/** RSE decision evidence (append-only); additive only. */
export class CreateRseEvidence1799000003000 implements MigrationInterface {
  name = 'CreateRseEvidence1799000003000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.rse_decision_evidence (
      id uuid PRIMARY KEY,
      decision_id varchar(128) NOT NULL,
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      operating_mode varchar(12) NOT NULL CHECK (operating_mode IN ('DISABLED', 'SHADOW', 'DEMO_ACTIVE')),
      instrument varchar(50) NOT NULL,
      kind varchar(24) NOT NULL CHECK (kind IN ('ENTRY_QUALIFIED', 'ENTRY_DISPATCHED', 'ENTRY_REJECTED', 'HARVEST', 'HANDOFF_RECOVERY', 'CONTAINED_ERROR')),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX rse_evidence_decision_id_idx
      ON trading.rse_decision_evidence (decision_id)`);
    await q.query(`CREATE INDEX rse_evidence_owner_scope_idx
      ON trading.rse_decision_evidence (user_id, account_type, instrument)`);
    await q.query(`CREATE FUNCTION trading.rse_evidence_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'rse_decision_evidence is append-only (% attempted)', TG_OP;
      END;
      $$`);
    await q.query(`CREATE TRIGGER trg_rse_evidence_append_only
      BEFORE UPDATE OR DELETE ON trading.rse_decision_evidence
      FOR EACH ROW EXECUTE FUNCTION trading.rse_evidence_append_only()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS trg_rse_evidence_append_only ON trading.rse_decision_evidence`,
    );
    await q.query(`DROP TABLE IF EXISTS trading.rse_decision_evidence`);
    await q.query(`DROP FUNCTION IF EXISTS trading.rse_evidence_append_only()`);
  }
}
