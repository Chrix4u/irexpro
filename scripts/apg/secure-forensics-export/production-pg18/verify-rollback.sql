-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — ROLLBACK
-- VERIFY. Asserts every rolled-back object is GONE and the base schema is
-- intact (run after rollback.sql).
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f verify-rollback.sql
\set ON_ERROR_STOP on

DO $$
DECLARE leftover text; base_missing text;
BEGIN
  -- [R1] none of the migrated objects may remain
  SELECT string_agg(r, ', ') INTO leftover
  FROM unnest(ARRAY[
    'trading.apg_decision_evidence',
    'trading.apg_model_registry',
    'trading.ati_decision_evidence',
    'trading.ati_runtime_preferences',
    'trading.apg_research_export_scope',
    'trading.apg_export_trades',
    'trading.apg_export_trade_intents',
    'trading.apg_export_capital_allocations',
    'trading.apg_export_broker_connections',
    'trading.apg_export_post_entry_shadow_observations',
    'trading.apg_export_ensemble_post_entry_shadow_observations',
    'trading.apg_export_apg_decision_evidence',
    'trading.apg_export_ati_decision_evidence',
    'trading.apg_export_scope_report',
    'market_data.apg_export_quote_candles'
  ]) AS r
  WHERE to_regclass(r) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-ROLLBACK-VERIFY: object(s) still present: %', leftover;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'trading'
               AND p.proname IN ('apg_redact_jsonb', 'apg_evidence_append_only',
                                 'ati_evidence_append_only')) THEN
    RAISE EXCEPTION 'PG18-ROLLBACK-VERIFY: migrated function(s) still present';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'apg_research_export') THEN
    RAISE EXCEPTION 'PG18-ROLLBACK-VERIFY: role apg_research_export still present';
  END IF;
  IF EXISTS (SELECT 1 FROM migrations WHERE timestamp IN (1796300000000, 1796400000000)) THEN
    RAISE EXCEPTION 'PG18-ROLLBACK-VERIFY: migrations bookkeeping rows still present';
  END IF;
  RAISE NOTICE 'PG18-ROLLBACK-VERIFY: [R1] all migrated objects removed OK';

  -- [R2] the base production schema must be intact
  SELECT string_agg(r, ', ') INTO base_missing
  FROM unnest(ARRAY[
    'trading.trades',
    'trading.trade_intents',
    'trading.capital_allocations',
    'trading.post_entry_shadow_observations',
    'trading.ensemble_post_entry_shadow_observations',
    'broker.broker_connections',
    'market_data.provider_quote_candles'
  ]) AS r
  WHERE to_regclass(r) IS NULL;
  IF base_missing IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-ROLLBACK-VERIFY: base object(s) missing: %', base_missing;
  END IF;
  RAISE NOTICE 'PG18-ROLLBACK-VERIFY: [R2] base schema intact OK';

  RAISE NOTICE 'PG18-ROLLBACK-VERIFY: ALL CHECKS PASSED';
END $$;
