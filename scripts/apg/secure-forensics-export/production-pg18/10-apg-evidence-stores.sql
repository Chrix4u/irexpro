-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — part 1/3.
-- EXACT mirror of the production TypeORM migration
--   apps/api/src/database/migrations/1796300000000-CreateApgDecisionEvidence.ts
-- (column-for-column, index-for-index, trigger-for-trigger). Production
-- applies this via `pnpm migration:run`; this file exists for the
-- PostgreSQL 18.1 compatibility evidence drill and as a documented manual
-- fallback. NOT idempotent — preflight (00) guarantees a clean state.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f 10-apg-evidence-stores.sql
\set ON_ERROR_STOP on

CREATE SCHEMA IF NOT EXISTS trading;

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
);
CREATE INDEX apg_evidence_position_time_idx
  ON trading.apg_decision_evidence (position_id, tick_observed_at DESC);
CREATE INDEX apg_evidence_trade_idx ON trading.apg_decision_evidence (trade_id);
CREATE INDEX apg_evidence_mode_idx ON trading.apg_decision_evidence (operating_mode);

CREATE FUNCTION trading.apg_evidence_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'apg_decision_evidence is append-only (% attempted)', TG_OP;
END;
$$;
CREATE TRIGGER trg_apg_evidence_append_only
  BEFORE UPDATE OR DELETE ON trading.apg_decision_evidence
  FOR EACH ROW EXECUTE FUNCTION trading.apg_evidence_append_only();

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
);

SELECT 'PG18-MIGRATION: 10-apg-evidence-stores applied' AS step;
