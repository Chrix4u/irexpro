-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — part 2/3.
-- EXACT mirror of the production TypeORM migration
--   apps/api/src/database/migrations/1796400000000-CreateAtiStores.ts
-- (column-for-column, index-for-index, trigger-for-trigger). Production
-- applies this via `pnpm migration:run`. NOT idempotent — preflight (00)
-- guarantees a clean state.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f 20-ati-stores.sql
\set ON_ERROR_STOP on

CREATE SCHEMA IF NOT EXISTS trading;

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
);
CREATE INDEX ati_evidence_position_time_idx
  ON trading.ati_decision_evidence (position_id, tick_observed_at DESC);
CREATE INDEX ati_evidence_mode_idx ON trading.ati_decision_evidence (operating_mode);

CREATE FUNCTION trading.ati_evidence_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ati_decision_evidence is append-only (% attempted)', TG_OP;
END;
$$;
CREATE TRIGGER trg_ati_evidence_append_only
  BEFORE UPDATE OR DELETE ON trading.ati_decision_evidence
  FOR EACH ROW EXECUTE FUNCTION trading.ati_evidence_append_only();

CREATE TABLE trading.ati_runtime_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE,
  demo_strategy_mode varchar(32) NOT NULL DEFAULT 'INTELLIGENT_AUTOMATIC',
  live_strategy_mode varchar(32) NOT NULL DEFAULT 'INTELLIGENT_AUTOMATIC',
  ui_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ati_prefs_user_idx ON trading.ati_runtime_preferences (user_id);

SELECT 'PG18-MIGRATION: 20-ati-stores applied' AS step;
