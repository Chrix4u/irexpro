import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IREX-APG-001 — Adaptive Profit Guardian stores (Phase 15).
 *
 * Additive only: two new tables in the trading schema. Decision evidence is
 * APPEND-ONLY (PG trigger rejects UPDATE/DELETE — same ledger discipline as
 * the PR #1074 daily-loss decisions table). No existing table, constraint or
 * behavior changes; rollback drops only these two tables.
 */
export class CreateApgDecisionEvidence1796300000000 implements MigrationInterface {
  name = 'CreateApgDecisionEvidence1796300000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE SCHEMA IF NOT EXISTS trading`);

    await q.query(`
      CREATE TABLE trading.apg_decision_evidence (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        decision_id varchar(96) NOT NULL,
        position_id varchar(128) NOT NULL,
        trade_id uuid NOT NULL,
        user_id uuid NOT NULL,
        account_key varchar(128) NOT NULL,
        account_type varchar(8) NOT NULL,
        account_currency varchar(8) NOT NULL,
        broker_id varchar(48) NOT NULL,
        instrument varchar(24) NOT NULL,
        feature_schema_version varchar(32) NOT NULL,
        features jsonb NOT NULL,
        lifecycle_state jsonb NOT NULL,
        situation_class varchar(32) NOT NULL,
        detector_confidence numeric(6,4),
        recovery_probabilities jsonb NOT NULL,
        expected_exit_value jsonb,
        giveback_floor_r numeric(10,4),
        selected_action varchar(16) NOT NULL,
        reason_codes jsonb NOT NULL,
        operating_mode varchar(24) NOT NULL,
        execution_status varchar(32) NOT NULL,
        execution_detail jsonb,
        tick_observed_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE INDEX apg_evidence_position_time_idx
        ON trading.apg_decision_evidence (position_id, tick_observed_at DESC)
    `);
    await q.query(`
      CREATE INDEX apg_evidence_trade_idx ON trading.apg_decision_evidence (trade_id)
    `);
    await q.query(`
      CREATE INDEX apg_evidence_mode_idx ON trading.apg_decision_evidence (operating_mode)
    `);

    await q.query(`
      CREATE FUNCTION trading.apg_evidence_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'apg_decision_evidence is append-only (% attempted)', TG_OP;
      END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_apg_evidence_append_only
        BEFORE UPDATE OR DELETE ON trading.apg_decision_evidence
        FOR EACH ROW EXECUTE FUNCTION trading.apg_evidence_append_only()
    `);

    await q.query(`
      CREATE TABLE trading.apg_model_registry (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        model_kind varchar(48) NOT NULL,
        version varchar(64) NOT NULL,
        artifact_sha256 varchar(64) NOT NULL,
        qualification varchar(16) NOT NULL,
        training_window varchar(64) NOT NULL,
        metrics jsonb NOT NULL,
        registered_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (model_kind, version)
      )
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS trading.apg_model_registry`);
    await q.query(
      `DROP TRIGGER IF EXISTS trg_apg_evidence_append_only ON trading.apg_decision_evidence`,
    );
    await q.query(`DROP FUNCTION IF EXISTS trading.apg_evidence_append_only()`);
    await q.query(`DROP TABLE IF EXISTS trading.apg_decision_evidence`);
  }
}
