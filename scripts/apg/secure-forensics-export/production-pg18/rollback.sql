-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — ROLLBACK.
-- EXACT reverse of 10 + 20 + 30 (and the two TypeORM bookkeeping rows),
-- restoring the pre-migration state object-for-object. Run only after the
-- pre-migration backup has been verified (see backup-evidence.sh).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f rollback.sql
\set ON_ERROR_STOP on

-- part 3 (operator path): views + redactor + registry + role
DROP VIEW IF EXISTS market_data.apg_export_quote_candles;
DROP VIEW IF EXISTS trading.apg_export_scope_report;
DROP VIEW IF EXISTS trading.apg_export_ati_decision_evidence;
DROP VIEW IF EXISTS trading.apg_export_apg_decision_evidence;
DROP VIEW IF EXISTS trading.apg_export_ensemble_post_entry_shadow_observations;
DROP VIEW IF EXISTS trading.apg_export_post_entry_shadow_observations;
DROP VIEW IF EXISTS trading.apg_export_capital_allocations;
DROP VIEW IF EXISTS trading.apg_export_trade_intents;
DROP VIEW IF EXISTS trading.apg_export_trades;
DROP VIEW IF EXISTS trading.apg_export_broker_connections;
DROP FUNCTION IF EXISTS trading.apg_redact_jsonb(jsonb);
DROP TABLE IF EXISTS trading.apg_research_export_scope;
REVOKE USAGE ON SCHEMA trading FROM apg_research_export;
REVOKE USAGE ON SCHEMA market_data FROM apg_research_export;
DROP ROLE IF EXISTS apg_research_export;

-- part 2 (ATI stores) — exact down() of 1796400000000
DROP TABLE IF EXISTS trading.ati_runtime_preferences;
DROP TRIGGER IF EXISTS trg_ati_evidence_append_only ON trading.ati_decision_evidence;
DROP FUNCTION IF EXISTS trading.ati_evidence_append_only();
DROP TABLE IF EXISTS trading.ati_decision_evidence;

-- part 1 (APG stores) — exact down() of 1796300000000
DROP TABLE IF EXISTS trading.apg_model_registry;
DROP TRIGGER IF EXISTS trg_apg_evidence_append_only ON trading.apg_decision_evidence;
DROP FUNCTION IF EXISTS trading.apg_evidence_append_only();
DROP TABLE IF EXISTS trading.apg_decision_evidence;

-- TypeORM bookkeeping: remove the two evidence rows so a subsequent
-- `migration:run` (or re-apply) sees the same starting point as production.
DELETE FROM migrations WHERE timestamp IN (1796300000000, 1796400000000);

SELECT 'PG18-ROLLBACK: applied — pre-migration state restored' AS step;
