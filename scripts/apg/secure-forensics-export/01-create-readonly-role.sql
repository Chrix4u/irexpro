-- IREX-APG-002 §4 — Secure read-only export role (OPERATOR EXECUTES ONCE).
-- ** R3 CORRECTED VERSION (2026-12-26) — verified against a representative
--    PostgreSQL 18.1 database running the full iRexPro migration chain. **
--
-- Creates a dedicated role with SELECT grants on EXACTLY the research tables.
-- No INSERT/UPDATE/DELETE, no schema DDL, no access to auth tokens, broker
-- credentials, payment profiles or user PII tables.
--
-- Usage (superuser or role-owner):
--   psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
--     -f 01-create-readonly-role.sql
--
-- The role password is passed via the psql variable (never a shell history
-- argument list beyond this one command; rotate after the export completes:
-- ALTER ROLE apg_research_export PASSWORD NULL; / DROP ROLE ...).
-- NOTE: no inner quotes on -v export_password — the :'export_password' form
-- below adds the SQL quoting itself.
--
-- R3 corrections:
--   RC-1  the original CREATE ROLE lived inside a DO $$ ... $$ block, where
--         psql does NOT substitute :'export_password' (dollar-quoted bodies
--         are opaque to psql) — the role was silently never created and every
--         subsequent GRANT failed (`syntax error at or near ":"`). The
--         password now travels through a session GUC read via current_setting
--         inside the DO block, and is RESET immediately after.
--   RC-2  the view read unqualified `broker_connections`, which resolves to
--         the `broker` schema only via search_path; it failed with
--         `relation "broker_connections" does not exist` on a default
--         search_path. Now schema-qualified: broker.broker_connections.
--   RC-3  ON_ERROR_STOP is now set so the script fails loudly instead of
--         cascading past a failed step.

\set ON_ERROR_STOP on

-- Session-local password carrier (RESET below; never logged by the server).
SET apg.role_password = :'export_password';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'apg_research_export') THEN
    EXECUTE format('CREATE ROLE apg_research_export LOGIN PASSWORD %L',
                   current_setting('apg.role_password'));
  ELSE
    RAISE NOTICE 'role apg_research_export already exists — password NOT changed';
  END IF;
END $$;
RESET apg.role_password;

-- Research tables (allow-list — nothing else is granted).
GRANT USAGE ON SCHEMA trading TO apg_research_export;
GRANT USAGE ON SCHEMA market_data TO apg_research_export;
GRANT SELECT ON trading.trades TO apg_research_export;
GRANT SELECT ON trading.trade_intents TO apg_research_export;
GRANT SELECT ON trading.capital_allocations TO apg_research_export;
GRANT SELECT ON trading.post_entry_shadow_observations TO apg_research_export;
GRANT SELECT ON trading.ensemble_post_entry_shadow_observations TO apg_research_export;
GRANT SELECT ON market_data.provider_quote_candles TO apg_research_export;

-- APG-006 §3 (2026-12-26): the actual-trade export now carries APG/ATI shadow
-- decision evidence where available. Both tables are decision-diagnostic only
-- (no credentials, no PII, no order authority); grants are idempotent.
GRANT SELECT ON trading.apg_decision_evidence TO apg_research_export;
GRANT SELECT ON trading.ati_decision_evidence TO apg_research_export;

-- broker_connections: only the identity columns research needs. A view
-- exposes account_type/broker_id WITHOUT any token/credential columns.
-- (Requires the per-run export salt: SET apg.export_salt = '...'; by the
-- operator in the session that runs 02/03 — see RUNBOOK.md step 3.)
CREATE OR REPLACE VIEW trading.apg_export_broker_connections AS
  SELECT
    bc.id,
    encode(hmac(bc.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    bc.account_type,
    bc.broker_id
  FROM broker.broker_connections bc;
GRANT SELECT ON trading.apg_export_broker_connections TO apg_research_export;
REVOKE ALL ON trading.apg_export_broker_connections FROM PUBLIC;

-- Verify: no write privileges anywhere.
SELECT grantee, table_schema, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'apg_research_export'
ORDER BY table_schema, table_name;
