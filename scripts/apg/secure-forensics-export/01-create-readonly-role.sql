-- IREX-APG-006 SECURITY CLOSURE — Secure read-only export role + MANDATORY
-- owner/authorized-connection scoping (OPERATOR EXECUTES ONCE, superuser).
-- ** 2026-12-26 security-closure rewrite — verified against a representative
--    PostgreSQL 17.12 database running the FULL 98-migration production
--    chain (docker-compose deploys postgres:15-alpine; every construct used
--    here is PG 14+ compatible). **
--
-- WHAT CHANGED VS THE APG-002/R3 VERSION (review round APG-006 security
-- closure, items 1-3):
--   SC-1  MANDATORY SCOPE. A new registration table
--         trading.apg_research_export_scope is the single source of truth for
--         which broker connections may EVER be exported (per owner user).
--         Every export view defined here joins it; with an empty/expired/
--         revoked scope the views return ZERO rows and the export scripts
--         REFUSE to run (APG-EXPORT-ABORT). There is no unscoped path.
--   SC-2  BASE-TABLE GRANTS ARE REPLACED BY RESTRICTED VIEWS. The previous
--         script granted SELECT on the raw research tables (trading.trades,
--         trading.trade_intents, ... — every user's rows). Those grants are
--         REVOKED; the role now sees ONLY the scope-filtered, column-minimal
--         views below. Raw user ids are never exposed (HMAC pseudonyms via
--         the per-session apg.export_salt GUC, as before).
--   SC-3  Views are intentionally NOT security_invoker: they execute with
--         this script owner's privileges, so the role cannot bypass the
--         scope predicate baked into the view definitions.
--   SC-4  OWNER-CONSISTENCY AT QUERY TIME (2026-12-26 round 2, review item
--         2): every view ALSO requires broker_connections.user_id =
--         apg_research_export_scope.owner_user_id. A connection whose
--         ownership changes AFTER registration becomes invisible in every
--         view immediately, until the operator re-registers it under the
--         new owner via 01a (upsert). Registration is bound to the
--         (owner, connection) pair.
--   SC-5  SENSITIVE METADATA MINIMIZATION (round 2, review item 3): the
--         free-form jsonb columns (trade_intents.metadata,
--         capital_allocations.sizing_inputs) are exported through
--         trading.apg_redact_jsonb(): credential-named keys are dropped,
--         and any string value containing a uuid-shaped or email-like
--         token is replaced by "[REDACTED]". Diagnostic keys the research
--         exports actually read (finalRiskAtStop, riskAmount,
--         multimodel_plan_b_route, m1_tactical_route, signalModelVersion)
--         survive unchanged.
--
-- Usage (superuser or schema owner):
--   psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
--     -f 01-create-readonly-role.sql
--
-- After this script: register the authorized connections with
-- 01a-register-export-scope.sql (per owner user), then run the exports.
--
-- The role password is passed via the psql variable (rotate after use:
-- ALTER ROLE apg_research_export PASSWORD NULL; / DROP ROLE ...).
-- NOTE: no inner quotes on -v export_password — :'export_password' below
-- adds the SQL quoting itself.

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

-- ── SC-1: the export-scope registration table ─────────────────────────────
-- One row = ONE broker connection the owner explicitly authorized for
-- research export. Revocation = revoked_at; time-boxing = expires_at.
-- Managed ONLY through 01a-register-export-scope.sql (which enforces that
-- owner_user_id really owns the connection). Not readable by the export role
-- directly (views expose only aggregate, salted reporting).
CREATE TABLE IF NOT EXISTS trading.apg_research_export_scope (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id        uuid NOT NULL,
  broker_connection_id uuid NOT NULL UNIQUE
                         REFERENCES broker.broker_connections (id) ON DELETE CASCADE,
  authorized_by        varchar(100) NOT NULL DEFAULT current_user,
  authorized_at        timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz,
  revoked_at           timestamptz,
  reason               text NOT NULL,
  CHECK (expires_at IS NULL OR expires_at > authorized_at)
);
-- Existing registrations deliberately become inert until an operator supplies
-- explicit finite, half-open data dates. Never infer authorization from the
-- previous unbounded registration. Keep both columns nullable for this upgrade.
ALTER TABLE trading.apg_research_export_scope
  ADD COLUMN IF NOT EXISTS data_from timestamptz,
  ADD COLUMN IF NOT EXISTS data_to timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'trading.apg_research_export_scope'::regclass
      AND conname = 'apg_scope_data_window_check'
  ) THEN
    ALTER TABLE trading.apg_research_export_scope
      ADD CONSTRAINT apg_scope_data_window_check CHECK (
        (data_from IS NULL AND data_to IS NULL) OR
        (data_from IS NOT NULL AND data_to IS NOT NULL
         AND isfinite(data_from) AND isfinite(data_to)
         AND data_from < data_to)
      );
  END IF;
END $$;
REVOKE ALL ON trading.apg_research_export_scope FROM PUBLIC;

-- ── SC-5: jsonb metadata minimizer ────────────────────────────────────────
-- Pure, IMMUTABLE, recursion-bounded by the jsonb tree itself. Drops keys
-- whose NAME looks credential-bearing; redacts string VALUES that contain a
-- raw uuid-shaped or email-like token. Everything else passes through.
-- Inert by design (no IO, no side effects). EXECUTE is revoked from PUBLIC
-- and granted to the export role explicitly: PostgreSQL checks function
-- EXECUTE against the QUERYING user (even inside non-security_invoker
-- views), so without the grant the restricted views are unqueryable.
CREATE OR REPLACE FUNCTION trading.apg_redact_jsonb(j jsonb)
RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE STRICT
AS $redact$
DECLARE
  k   text;
  v   jsonb;
  acc jsonb;
  t   text;
BEGIN
  CASE jsonb_typeof(j)
    WHEN 'object' THEN
      acc := '{}'::jsonb;
      FOR k, v IN SELECT jsonb_each.* FROM jsonb_each(j) AS jsonb_each(key, value) LOOP
        IF k ~* '(password|secret|token|api_?key|credential|authorization|cookie)'
           OR k ~ '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
           OR k ~* '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' THEN
          CONTINUE;  -- credential-named keys are dropped entirely
        END IF;
        acc := acc || jsonb_build_object(k, trading.apg_redact_jsonb(v));
      END LOOP;
      RETURN acc;
    WHEN 'array' THEN
      acc := '[]'::jsonb;
      FOR v IN SELECT jsonb_array_elements(j) AS e LOOP
        acc := acc || to_jsonb(trading.apg_redact_jsonb(v));
      END LOOP;
      RETURN acc;
    WHEN 'string' THEN
      t := j #>> '{}';
      IF t ~ '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
         OR t ~* '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' THEN
        RETURN to_jsonb('[REDACTED]'::text);
      END IF;
      RETURN j;
    ELSE
      RETURN j;
  END CASE;
END;
$redact$;
COMMENT ON FUNCTION trading.apg_redact_jsonb(jsonb) IS
  'APG-006 SC-5: jsonb metadata minimizer for research export views (pure).';
REVOKE ALL ON FUNCTION trading.apg_redact_jsonb(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trading.apg_redact_jsonb(jsonb) TO apg_research_export;

-- SC-6: grants are connection-, historical-owner- and close-date-bound.
-- Linked lifecycle evidence follows the authorized trade; quote samples are
-- limited to the already-defined 240-minute post-entry evidence window.
-- ── SC-2: restricted views (the ONLY relations the role can read) ─────────
-- Drop-and-recreate so this script is idempotent and supersedes any earlier
-- shape (grants are re-issued below).
DROP VIEW IF EXISTS trading.apg_export_scope_report;
DROP VIEW IF EXISTS trading.apg_export_broker_connections;
DROP VIEW IF EXISTS trading.apg_export_trades;
DROP VIEW IF EXISTS trading.apg_export_trade_intents;
DROP VIEW IF EXISTS trading.apg_export_capital_allocations;
DROP VIEW IF EXISTS trading.apg_export_post_entry_shadow_observations;
DROP VIEW IF EXISTS trading.apg_export_ensemble_post_entry_shadow_observations;
DROP VIEW IF EXISTS trading.apg_export_apg_decision_evidence;
DROP VIEW IF EXISTS trading.apg_export_ati_decision_evidence;
DROP VIEW IF EXISTS market_data.apg_export_quote_candles;

-- Active-scope helper predicate (inline everywhere; NOT a view):
--   JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = <bc.id>
--   WHERE sc.revoked_at IS NULL AND (sc.expires_at IS NULL OR sc.expires_at > now())
--     AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
--     AND bc.deleted_at IS NULL

-- Broker identity, scoped; includes approved data bounds (not credentials).
CREATE VIEW trading.apg_export_broker_connections WITH (security_barrier = true) AS
  SELECT
    bc.id,
    sc.data_from AS authorized_from,
    sc.data_to AS authorized_to,
    encode(hmac(bc.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    bc.account_type,
    bc.broker_id
  FROM broker.broker_connections bc
  JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = bc.id
  WHERE sc.revoked_at IS NULL
    AND (sc.expires_at IS NULL OR sc.expires_at > now())
    AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
    AND bc.deleted_at IS NULL
    AND bc.user_id = sc.owner_user_id;  -- SC-4: ownership consistency at query time

-- Trades on authorized connections only. Column set = exactly what the
-- export family (ati1 / apg4 / apg002 02-03 / apg001 legacy) reads; raw
-- user_id is replaced by the salted pseudonym; broker-side identifiers
-- (external_order_id, external_position_id, idempotency_key, signal_id,
-- session/grant ids) are deliberately NOT exposed.
-- The scope predicate includes the soft-deleted-connection exclusion
-- (adversarial case x-deleted): a live registration on a connection whose
-- broker_connections row is soft-deleted authorizes NOTHING.
CREATE VIEW trading.apg_export_trades WITH (security_barrier = true) AS
  SELECT
    t.id,
    encode(hmac(t.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    t.broker_connection_id,
    t.instrument, t.direction, t.lot_size,
    t.requested_entry_price, t.fill_price, t.stop_loss, t.take_profit,
    t.status, t.exit_price, t.realised_pnl, t.commission, t.swap,
    t.close_reason, t.account_currency,
    t.opened_at, t.closed_at,
    t.max_favorable_pnl, t.max_adverse_pnl, t.profit_giveback,
    t.path_observation_count, t.path_peak_observed_at,
    t.trade_intent_id
  FROM trading.trades t
  JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = t.broker_connection_id
  JOIN broker.broker_connections bcx ON bcx.id = t.broker_connection_id AND bcx.deleted_at IS NULL
  WHERE sc.revoked_at IS NULL
    AND (sc.expires_at IS NULL OR sc.expires_at > now())
    AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
    AND bcx.user_id = sc.owner_user_id
    AND t.user_id = sc.owner_user_id
    AND t.status = 'CLOSED'
    AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to;  -- historical trade owner + half-open closed_at authorization

-- Trade intents referenced by in-scope trades (id + lineage metadata only).
-- metadata is passed through SC-5 minimization before exposure.
CREATE VIEW trading.apg_export_trade_intents WITH (security_barrier = true) AS
  SELECT
    ti.id,
    encode(hmac(ti.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    ti.instrument, ti.direction, ti.status, ti.created_at,
    trading.apg_redact_jsonb(ti.metadata) AS metadata  -- SC-5 minimization
  FROM trading.trade_intents ti
  WHERE ti.id IN (
    SELECT t.trade_intent_id FROM trading.trades t
    JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = t.broker_connection_id
    JOIN broker.broker_connections bcx ON bcx.id = t.broker_connection_id AND bcx.deleted_at IS NULL
    WHERE sc.revoked_at IS NULL
      AND (sc.expires_at IS NULL OR sc.expires_at > now())
      AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
      AND bcx.user_id = sc.owner_user_id
      AND t.user_id = sc.owner_user_id
      AND t.status = 'CLOSED'
      AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to
      AND ti.user_id = t.user_id
      AND ti.broker_connection_id = t.broker_connection_id
      AND t.trade_intent_id IS NOT NULL);

-- Capital allocations for in-scope trades' intents (sizing lineage only).
-- Scoped directly by connection (same full predicate incl. soft-delete).
CREATE VIEW trading.apg_export_capital_allocations WITH (security_barrier = true) AS
  SELECT
    ca.id,
    encode(hmac(ca.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    ca.trade_intent_id, ca.broker_connection_id,
    ca.account_currency, ca.instrument, ca.direction,
    ca.allocated_lots, ca.allocated_capital, ca.status,
    trading.apg_redact_jsonb(ca.sizing_inputs) AS sizing_inputs  -- SC-5 minimization
  FROM trading.capital_allocations ca
  JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = ca.broker_connection_id
  JOIN broker.broker_connections bcx ON bcx.id = ca.broker_connection_id AND bcx.deleted_at IS NULL
  WHERE sc.revoked_at IS NULL
    AND (sc.expires_at IS NULL OR sc.expires_at > now())
    AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
    AND bcx.user_id = sc.owner_user_id
    AND ca.user_id = sc.owner_user_id
    AND EXISTS (
      SELECT 1 FROM trading.trades t
      WHERE t.trade_intent_id = ca.trade_intent_id
        AND t.broker_connection_id = ca.broker_connection_id
        AND t.user_id = sc.owner_user_id
        AND t.status = 'CLOSED'
        AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to
    );

-- Quote candles are only the 240-minute post-entry support of a visible,
-- explicitly authorized closed lifecycle. They need not fall inside its
-- closed_at grant dates (a trade can open before the lower boundary).
-- No unlinked candle history can be read after a connection transfer.
CREATE VIEW market_data.apg_export_quote_candles WITH (security_barrier = true) AS
  SELECT
    c.connection_id, c.instrument, c.timeframe, c.source, c.bucket_time,
    c.open, c.high, c.low, c.close,
    c.bid_close, c.ask_close, c.spread_close
  FROM market_data.provider_quote_candles c
  JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = c.connection_id
  JOIN broker.broker_connections bc ON bc.id = c.connection_id
  WHERE sc.revoked_at IS NULL
    AND (sc.expires_at IS NULL OR sc.expires_at > now())
    AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
    AND bc.deleted_at IS NULL
    AND bc.user_id = sc.owner_user_id
    AND EXISTS (
      SELECT 1 FROM trading.trades t
      WHERE t.broker_connection_id = c.connection_id AND t.instrument = c.instrument
        AND t.user_id = sc.owner_user_id
        AND t.status = 'CLOSED'
        AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to
        AND c.bucket_time > t.opened_at
        AND c.bucket_time <= t.opened_at + interval '240 minutes'
    );

-- Checkpoint shadow observations for in-scope trades (APG-002 priority run).
CREATE VIEW trading.apg_export_post_entry_shadow_observations WITH (security_barrier = true) AS
  SELECT
    o.id,
    encode(hmac(o.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    o.trade_id, o.artifact, o.checkpoint_minutes, o.checkpoint_at,
    o.state, o.reason, o.probability, o.current_r,
    o.eligible_profit_state, o.action
  FROM trading.post_entry_shadow_observations o
  WHERE o.trade_id IN (
    SELECT t.id FROM trading.trades t
    JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = t.broker_connection_id
    JOIN broker.broker_connections bcx ON bcx.id = t.broker_connection_id AND bcx.deleted_at IS NULL
    WHERE sc.revoked_at IS NULL
      AND (sc.expires_at IS NULL OR sc.expires_at > now())
      AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
      AND bcx.user_id = sc.owner_user_id
      AND t.user_id = sc.owner_user_id
      AND t.status = 'CLOSED'
      AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to
      AND o.user_id = t.user_id
      AND o.execution_broker_connection_id = t.broker_connection_id);

-- Ensemble observations have no verifiable connection/trade linkage. A
-- connection-specific authorization cannot grant owner-wide access. Retain
-- the compatible view shape but disclose no rows until lineage is available.
CREATE VIEW trading.apg_export_ensemble_post_entry_shadow_observations WITH (security_barrier = true) AS
  SELECT
    o.id,
    encode(hmac(o.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
      AS user_pseudonym,
    o.artifact, o.checkpoint_minutes, o.checkpoint_at,
    o.state, o.reason, o.probability, o.current_r,
    o.eligible_profit_state, o.action
  FROM trading.ensemble_post_entry_shadow_observations o
  WHERE false;

-- APG/ATI shadow decision evidence for in-scope trades (ATI-001/APG-006
-- enrichment). Decision-diagnostic columns only.
CREATE VIEW trading.apg_export_apg_decision_evidence WITH (security_barrier = true) AS
  SELECT
    d.trade_id, d.tick_observed_at, d.situation_class, d.selected_action,
    d.reason_codes, d.operating_mode, d.execution_status
  FROM trading.apg_decision_evidence d
  WHERE d.trade_id IN (
    SELECT t.id FROM trading.trades t
    JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = t.broker_connection_id
    JOIN broker.broker_connections bcx ON bcx.id = t.broker_connection_id AND bcx.deleted_at IS NULL
    WHERE sc.revoked_at IS NULL
      AND (sc.expires_at IS NULL OR sc.expires_at > now())
      AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
      AND bcx.user_id = sc.owner_user_id
      AND t.user_id = sc.owner_user_id
      AND t.status = 'CLOSED'
      AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to
      AND d.user_id = t.user_id);

CREATE VIEW trading.apg_export_ati_decision_evidence WITH (security_barrier = true) AS
  SELECT
    d.trade_id, d.tick_observed_at, d.family, d.action, d.reason,
    d.operating_mode, d.execution_status
  FROM trading.ati_decision_evidence d
  WHERE d.trade_id IN (
    SELECT t.id FROM trading.trades t
    JOIN trading.apg_research_export_scope sc ON sc.broker_connection_id = t.broker_connection_id
    JOIN broker.broker_connections bcx ON bcx.id = t.broker_connection_id AND bcx.deleted_at IS NULL
    WHERE sc.revoked_at IS NULL
      AND (sc.expires_at IS NULL OR sc.expires_at > now())
      AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
      AND bcx.user_id = sc.owner_user_id
      AND t.user_id = sc.owner_user_id
      AND t.status = 'CLOSED'
      AND t.closed_at >= sc.data_from AND t.closed_at < sc.data_to);

-- Aggregate scope report (what the export summaries print; no raw ids).
CREATE VIEW trading.apg_export_scope_report WITH (security_barrier = true) AS
  SELECT
    (SELECT count(*) FROM trading.apg_research_export_scope)              AS registered_total,
    (SELECT count(*) FROM trading.apg_research_export_scope
      WHERE revoked_at IS NOT NULL)                                       AS revoked_total,
    (SELECT count(*) FROM trading.apg_research_export_scope
      WHERE revoked_at IS NULL AND expires_at IS NOT NULL
        AND expires_at <= now())                                          AS expired_total,
    (SELECT count(*) FROM trading.apg_export_broker_connections)          AS authorized_connections,
    (SELECT count(*) FROM trading.apg_export_broker_connections
      WHERE account_type = 'DEMO')                                        AS authorized_demo,
    (SELECT count(*) FROM trading.apg_export_broker_connections
      WHERE account_type = 'LIVE')                                        AS authorized_live,
    (SELECT min(expires_at) FROM trading.apg_research_export_scope
      WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at > now())
                                                                          AS next_expiry_utc,
    (SELECT array_agg(DISTINCT encode(hmac(sc.owner_user_id::text,
                current_setting('apg.export_salt'), 'sha256'), 'hex'))
     FROM trading.apg_research_export_scope sc
     JOIN broker.broker_connections bc ON bc.id = sc.broker_connection_id
     WHERE sc.revoked_at IS NULL
       AND (sc.expires_at IS NULL OR sc.expires_at > now())
       AND sc.data_from IS NOT NULL AND sc.data_to IS NOT NULL
       AND bc.deleted_at IS NULL
       AND bc.user_id = sc.owner_user_id)                                 AS owner_pseudonyms;  -- SC-4

-- ── Grants: schemas + views ONLY ──────────────────────────────────────────
GRANT USAGE ON SCHEMA trading TO apg_research_export;
GRANT USAGE ON SCHEMA market_data TO apg_research_export;

-- SC-2 upgrade path: revoke the previous broad base-table grants (no-op on
-- fresh installs; REQUIRED on deployments that ran the APG-002/R3 script).
REVOKE SELECT ON trading.trades FROM apg_research_export;
REVOKE SELECT ON trading.trade_intents FROM apg_research_export;
REVOKE SELECT ON trading.capital_allocations FROM apg_research_export;
REVOKE SELECT ON trading.post_entry_shadow_observations FROM apg_research_export;
REVOKE SELECT ON trading.ensemble_post_entry_shadow_observations FROM apg_research_export;
REVOKE SELECT ON market_data.provider_quote_candles FROM apg_research_export;
REVOKE SELECT ON trading.apg_decision_evidence FROM apg_research_export;
REVOKE SELECT ON trading.ati_decision_evidence FROM apg_research_export;

GRANT SELECT ON trading.apg_export_scope_report TO apg_research_export;
GRANT SELECT ON trading.apg_export_broker_connections TO apg_research_export;
GRANT SELECT ON trading.apg_export_trades TO apg_research_export;
GRANT SELECT ON trading.apg_export_trade_intents TO apg_research_export;
GRANT SELECT ON trading.apg_export_capital_allocations TO apg_research_export;
GRANT SELECT ON trading.apg_export_post_entry_shadow_observations TO apg_research_export;
GRANT SELECT ON trading.apg_export_ensemble_post_entry_shadow_observations TO apg_research_export;
GRANT SELECT ON trading.apg_export_apg_decision_evidence TO apg_research_export;
GRANT SELECT ON trading.apg_export_ati_decision_evidence TO apg_research_export;
GRANT SELECT ON market_data.apg_export_quote_candles TO apg_research_export;
REVOKE ALL ON trading.apg_export_scope_report,
              trading.apg_export_broker_connections,
              trading.apg_export_trades,
              trading.apg_export_trade_intents,
              trading.apg_export_capital_allocations,
              trading.apg_export_post_entry_shadow_observations,
              trading.apg_export_ensemble_post_entry_shadow_observations,
              trading.apg_export_apg_decision_evidence,
              trading.apg_export_ati_decision_evidence,
              market_data.apg_export_quote_candles
  FROM PUBLIC;

-- ── Self-verification: views only, SELECT only, base tables ABSENT ────────
DO $$
DECLARE base_grants int;
BEGIN
  SELECT count(*) INTO base_grants
  FROM information_schema.role_table_grants g
  WHERE g.grantee = 'apg_research_export'
    AND g.privilege_type = 'SELECT'
    AND g.table_schema IN ('trading', 'market_data', 'broker')
    AND g.table_name NOT LIKE 'apg\_export\_%' ESCAPE '\';
  IF base_grants > 0 THEN
    RAISE EXCEPTION 'apg_research_export still holds % non-view SELECT grant(s) — the least-privilege replacement is incomplete', base_grants;
  END IF;
END $$;

SELECT grantee, table_schema, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'apg_research_export'
ORDER BY table_schema, table_name;
