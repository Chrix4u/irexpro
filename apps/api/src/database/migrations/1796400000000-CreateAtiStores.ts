import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IREX-ATI-001 — Adaptive Trading Intelligence stores (§8, §9).
 *
 * Additive only: two new tables in the trading schema.
 *  - trading.ati_decision_evidence: append-only decision ledger (PG trigger
 *    rejects UPDATE/DELETE — same discipline as apg_decision_evidence).
 *  - trading.ati_runtime_preferences: per-user §9 strategy preference,
 *    INDEPENDENT per account type (demo/live columns).
 * No existing table, constraint or behavior changes; rollback drops only
 * these two objects (plus the trigger/function).
 */
export class CreateAtiStores1796400000000 implements MigrationInterface {
  name = 'CreateAtiStores1796400000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE SCHEMA IF NOT EXISTS trading`);

    await q.query(`
      CREATE TABLE trading.ati_decision_evidence (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        decision_id varchar(96) NOT NULL,
        position_id varchar(128) NOT NULL,
        trade_id uuid NOT NULL,
        instrument varchar(24) NOT NULL,
        account_type varchar(8) NOT NULL,
        lifecycle_state jsonb NOT NULL,
        family varchar(8) NOT NULL,
        action varchar(24) NOT NULL,
        reason varchar(64) NOT NULL,
        explanation text NOT NULL,
        selection jsonb,
        counter_evaluation jsonb,
        forecast_summary jsonb,
        operating_mode varchar(24) NOT NULL,
        execution_status varchar(32) NOT NULL,
        execution_detail jsonb,
        tick_observed_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE INDEX ati_evidence_position_time_idx
        ON trading.ati_decision_evidence (position_id, tick_observed_at DESC)
    `);
    await q.query(`
      CREATE INDEX ati_evidence_mode_idx ON trading.ati_decision_evidence (operating_mode)
    `);

    await q.query(`
      CREATE FUNCTION trading.ati_evidence_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'ati_decision_evidence is append-only (% attempted)', TG_OP;
      END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_ati_evidence_append_only
        BEFORE UPDATE OR DELETE ON trading.ati_decision_evidence
        FOR EACH ROW EXECUTE FUNCTION trading.ati_evidence_append_only()
    `);

    await q.query(`
      CREATE TABLE trading.ati_runtime_preferences (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL UNIQUE,
        demo_strategy_mode varchar(32) NOT NULL DEFAULT 'INTELLIGENT_AUTOMATIC',
        live_strategy_mode varchar(32) NOT NULL DEFAULT 'INTELLIGENT_AUTOMATIC',
        ui_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
        revision integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      CREATE INDEX ati_prefs_user_idx ON trading.ati_runtime_preferences (user_id)
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS trading.ati_runtime_preferences`);
    await q.query(
      `DROP TRIGGER IF EXISTS trg_ati_evidence_append_only ON trading.ati_decision_evidence`,
    );
    await q.query(`DROP FUNCTION IF EXISTS trading.ati_evidence_append_only()`);
    await q.query(`DROP TABLE IF EXISTS trading.ati_decision_evidence`);
  }
}
