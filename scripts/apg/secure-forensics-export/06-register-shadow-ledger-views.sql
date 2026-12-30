-- IREX-SPH-001 — register scoped, security-barrier views over the two
-- append-only SHADOW research ledgers (trading.f6b_shadow_evidence, created
-- by migration 1798500000000 / PR #1102, and trading.sph_shadow_evidence,
-- created by migration 1798800000000 / SPH-001). OPERATOR EXECUTES ONCE
-- (superuser), exactly like 01-create-readonly-role.sql.
--
-- REVIEW-REMEDIATED (PR #1104 architect review finding 3). The earlier draft
-- of this file joined only the scope registration and the live
-- broker_connections row; that regressed the owner/date scoping already
-- enforced by 01-create-readonly-role.sql. This version restores the FULL
-- posture by using the already-scoped views as the authoritative join:
--
--   * trading.apg_export_trades IS the authority: a ledger row is exported
--     only when its trade_id resolves to a CLOSED trade of the registered
--     owner on the registered connection, inside the FINITE HALF-OPEN
--     registered data window (closed_at >= data_from AND closed_at <
--     data_to), with the connection live (not soft-deleted) and still owned
--     by the registering user (SC-4) — all inherited from the trades view,
--     never restated here (no drift possible);
--   * ledger/trade identity consistency: the ledger row's own user_id must
--     match the scoped trade's owner (compared through the salted pseudonym,
--     so no raw user id is ever exposed) and its broker_connection_id must
--     match the scoped trade's connection;
--   * account consistency: trading.apg_export_broker_connections (itself
--     scope-filtered) must expose the SAME connection with the SAME
--     account_type the ledger row claims — a ledger row asserting LIVE on a
--     DEMO-registered connection (or vice versa) exports nothing;
--   * metadata minimization: trading.apg_redact_jsonb on payloads; raw
--     user_id is replaced by the salted pseudonym (HMAC via the per-session
--     apg.export_salt GUC), exactly like every other export view;
--   * read-only grants to apg_research_export; the ledgers themselves stay
--     append-only and untouched.
--
-- Adversarial cases covered by scripts/apg/sph001-view-adversarial-proof.sh:
-- expired, revoked, missing data window, closed_at outside the window,
-- transferred owner, stale/mismatched ledger identity (foreign user or
-- connection in the ledger row), deleted connection, foreign account type.

BEGIN;

CREATE OR REPLACE VIEW trading.apg_export_f6b_shadow_evidence WITH (security_barrier = true) AS
SELECT
  f.trade_id,
  encode(hmac(f.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
    AS user_pseudonym,
  f.broker_connection_id,
  f.account_type,
  f.phase,
  f.operating_mode,
  trading.apg_redact_jsonb(f.payload) AS payload,
  f.observed_at
FROM trading.f6b_shadow_evidence f
JOIN trading.apg_export_trades t
  ON t.id = f.trade_id
 AND t.broker_connection_id = f.broker_connection_id
JOIN trading.apg_export_broker_connections bc
  ON bc.id = f.broker_connection_id
 AND bc.account_type = f.account_type
WHERE encode(hmac(f.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      = t.user_pseudonym;

CREATE OR REPLACE VIEW trading.apg_export_sph_shadow_evidence WITH (security_barrier = true) AS
SELECT
  e.trade_id,
  encode(hmac(e.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
    AS user_pseudonym,
  e.broker_connection_id,
  e.account_type,
  e.phase,
  e.decision_at,
  e.operating_mode,
  trading.apg_redact_jsonb(e.payload) AS payload,
  e.observed_at
FROM trading.sph_shadow_evidence e
JOIN trading.apg_export_trades t
  ON t.id = e.trade_id
 AND t.broker_connection_id = e.broker_connection_id
JOIN trading.apg_export_broker_connections bc
  ON bc.id = e.broker_connection_id
 AND bc.account_type = e.account_type
WHERE encode(hmac(e.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      = t.user_pseudonym;

GRANT SELECT ON trading.apg_export_f6b_shadow_evidence TO apg_research_export;
GRANT SELECT ON trading.apg_export_sph_shadow_evidence TO apg_research_export;

REVOKE ALL ON trading.apg_export_f6b_shadow_evidence,
              trading.apg_export_sph_shadow_evidence
  FROM PUBLIC;

COMMIT;

-- Rollback (operator, if the views are no longer needed):
-- DROP VIEW IF EXISTS trading.apg_export_f6b_shadow_evidence;
-- DROP VIEW IF EXISTS trading.apg_export_sph_shadow_evidence;
