-- IREX-SPH-001 — register scoped, security-barrier views over the two
-- append-only SHADOW research ledgers (trading.f6b_shadow_evidence, created
-- by migration 1798500000000 / PR #1102, and trading.sph_shadow_evidence,
-- created by migration 1798600000000 / SPH-001). OPERATOR EXECUTES ONCE
-- (superuser), exactly like 01-create-readonly-role.sql.
--
-- Posture identical to every other export view:
--   * security_barrier views filtered through trading.apg_research_export_scope
--     (owner-registered broker connections only);
--   * owner-consistency at query time (JOIN on the scope view), so a
--     connection whose ownership changed after registration exports nothing;
--   * metadata minimization (trading.apg_redact_jsonb on payloads);
--   * read-only grants to apg_research_export; the ledgers themselves stay
--     append-only and untouched.

BEGIN;

CREATE OR REPLACE VIEW trading.apg_export_f6b_shadow_evidence WITH (security_barrier = true) AS
SELECT
  f.trade_id,
  f.user_id,
  f.broker_connection_id,
  f.account_type,
  f.phase,
  f.operating_mode,
  trading.apg_redact_jsonb(f.payload) AS payload,
  f.observed_at
FROM trading.f6b_shadow_evidence f
JOIN trading.apg_research_export_scope s
  ON s.broker_connection_id = f.broker_connection_id
 AND s.revoked_at IS NULL
 AND (s.expires_at IS NULL OR s.expires_at > now())
JOIN broker.broker_connections bc
  ON bc.id = f.broker_connection_id
 AND bc.user_id = f.user_id
 AND bc.deleted_at IS NULL;

CREATE OR REPLACE VIEW trading.apg_export_sph_shadow_evidence WITH (security_barrier = true) AS
SELECT
  e.trade_id,
  e.user_id,
  e.broker_connection_id,
  e.account_type,
  e.phase,
  e.decision_at,
  e.operating_mode,
  trading.apg_redact_jsonb(e.payload) AS payload,
  e.observed_at
FROM trading.sph_shadow_evidence e
JOIN trading.apg_research_export_scope s
  ON s.broker_connection_id = e.broker_connection_id
 AND s.revoked_at IS NULL
 AND (s.expires_at IS NULL OR s.expires_at > now())
JOIN broker.broker_connections bc
  ON bc.id = e.broker_connection_id
 AND bc.user_id = e.user_id
 AND bc.deleted_at IS NULL;

GRANT SELECT ON trading.apg_export_f6b_shadow_evidence TO apg_research_export;
GRANT SELECT ON trading.apg_export_sph_shadow_evidence TO apg_research_export;

COMMIT;

-- Rollback (operator, if the views are no longer needed):
-- DROP VIEW IF EXISTS trading.apg_export_f6b_shadow_evidence;
-- DROP VIEW IF EXISTS trading.apg_export_sph_shadow_evidence;
