-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — VERIFY.
-- Runs after 10 + 20 + 30. Asserts the exact post-migration state and the
-- behavioral properties (append-only ledgers, minimizer, grants).
-- The append-only probes roll back their own INSERT via the exception
-- subtransaction — the verification leaves NO data trace.
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f verify-migration.sql
\set ON_ERROR_STOP on

DO $$
DECLARE
  missing text; attempts int;
BEGIN
  -- [V1] every object of the three missing groups exists
  SELECT string_agg(r, ', ') INTO missing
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
  WHERE to_regclass(r) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-VERIFY: missing object(s): %', missing;
  END IF;
  RAISE NOTICE 'PG18-VERIFY: [V1] all 15 objects present OK';

  -- [V2a] APG decision-evidence ledger is append-only: UPDATE must be
  --       rejected; the probe row is rolled back automatically by the
  --       exception subtransaction (no trace left).
  BEGIN
    INSERT INTO trading.apg_decision_evidence
      (decision_id, position_id, trade_id, user_id, account_key, account_type,
       account_currency, broker_id, instrument, feature_schema_version,
       features, lifecycle_state, situation_class, recovery_probabilities,
       selected_action, reason_codes, operating_mode, execution_status,
       tick_observed_at)
    VALUES ('drill-decision-' || gen_random_uuid()::text, 'drill-position',
            gen_random_uuid(), gen_random_uuid(), 'drill-account', 'DEMO',
            'USD', 'drill-broker', 'EURUSD', 'drill-v1', '{"drill": true}'::jsonb,
            '{"drill": true}'::jsonb, 'DRILL', '{"p": [0.1, 0.1]}'::jsonb,
            'HOLD', '["drill"]'::jsonb, 'SHADOW', 'RECORD_ONLY', now());
    UPDATE trading.apg_decision_evidence SET selected_action = 'X'
     WHERE decision_id LIKE 'drill-decision-%';
    RAISE EXCEPTION 'PG18-VERIFY: [V2a] apg_decision_evidence accepted an UPDATE';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM LIKE 'PG18-VERIFY: [V2a]%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE '%append-only%' THEN RAISE; END IF;
  END;
  -- [V2b] DELETE must be rejected the same way
  BEGIN
    INSERT INTO trading.apg_decision_evidence
      (decision_id, position_id, trade_id, user_id, account_key, account_type,
       account_currency, broker_id, instrument, feature_schema_version,
       features, lifecycle_state, situation_class, recovery_probabilities,
       selected_action, reason_codes, operating_mode, execution_status,
       tick_observed_at)
    VALUES ('drill-decision-' || gen_random_uuid()::text, 'drill-position',
            gen_random_uuid(), gen_random_uuid(), 'drill-account', 'DEMO',
            'USD', 'drill-broker', 'EURUSD', 'drill-v1', '{"drill": true}'::jsonb,
            '{"drill": true}'::jsonb, 'DRILL', '{"p": [0.1, 0.1]}'::jsonb,
            'HOLD', '["drill"]'::jsonb, 'SHADOW', 'RECORD_ONLY', now());
    DELETE FROM trading.apg_decision_evidence WHERE decision_id LIKE 'drill-decision-%';
    RAISE EXCEPTION 'PG18-VERIFY: [V2b] apg_decision_evidence accepted a DELETE';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM LIKE 'PG18-VERIFY: [V2b]%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE '%append-only%' THEN RAISE; END IF;
  END;
  -- [V2c] ATI ledger is append-only as well
  BEGIN
    INSERT INTO trading.ati_decision_evidence
      (decision_id, position_id, trade_id, instrument, account_type,
       lifecycle_state, family, action, reason, explanation,
       operating_mode, execution_status, tick_observed_at)
    VALUES ('drill-decision-' || gen_random_uuid()::text, 'drill-position',
            gen_random_uuid(), 'EURUSD', 'DEMO', '{"drill": true}'::jsonb,
            'APG', 'HOLD', 'drill', 'drill probe row', 'SHADOW',
            'RECORD_ONLY', now());
    UPDATE trading.ati_decision_evidence SET reason = 'tampered'
     WHERE decision_id LIKE 'drill-decision-%';
    RAISE EXCEPTION 'PG18-VERIFY: [V2c] ati_decision_evidence accepted an UPDATE';
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM LIKE 'PG18-VERIFY: [V2c]%' THEN RAISE; END IF;
      IF SQLERRM NOT LIKE '%append-only%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'PG18-VERIFY: [V2] append-only ledgers reject UPDATE/DELETE OK (no probe rows left)';

  -- [V3] SC-5 redactor: credential keys dropped, uuid strings redacted,
  --      benign values pass
  IF trading.apg_redact_jsonb(
       '{"runId":"55555555-5555-4555-8555-555555555555","password":"hunter2",
         "finalRiskAtStop":123.45,"nested":{"secret":"x"}}'::jsonb)
     <> '{"finalRiskAtStop": 123.45, "nested": {}, "runId": "[REDACTED]"}'::jsonb THEN
    RAISE EXCEPTION 'PG18-VERIFY: [V3] apg_redact_jsonb semantics drifted';
  END IF;
  RAISE NOTICE 'PG18-VERIFY: [V3] SC-5 redactor semantics OK';

  -- [V4] grants: the export role sees exactly the 10 restricted views
  SELECT count(*) INTO attempts FROM information_schema.role_table_grants
  WHERE grantee = 'apg_research_export' AND privilege_type = 'SELECT'
    AND table_name LIKE 'apg\_export\_%' ESCAPE '\';
  IF attempts <> 10 THEN
    RAISE EXCEPTION 'PG18-VERIFY: [V4] expected 10 restricted-view grants, found %', attempts;
  END IF;
  SELECT count(*) INTO attempts FROM information_schema.role_table_grants
  WHERE grantee = 'apg_research_export' AND privilege_type = 'SELECT'
    AND table_schema IN ('trading','market_data','broker')
    AND table_name NOT LIKE 'apg\_export\_%' ESCAPE '\';
  IF attempts > 0 THEN
    RAISE EXCEPTION 'PG18-VERIFY: [V4] role holds % non-view SELECT grant(s)', attempts;
  END IF;
  RAISE NOTICE 'PG18-VERIFY: [V4] least-privilege grant surface OK';

  -- [V5] TypeORM bookkeeping rows for the two evidence migrations
  IF (SELECT count(*) FROM migrations WHERE timestamp IN (1796300000000, 1796400000000)) <> 2 THEN
    RAISE EXCEPTION 'PG18-VERIFY: [V5] migrations table missing the two evidence rows';
  END IF;
  RAISE NOTICE 'PG18-VERIFY: [V5] migration bookkeeping OK';

  RAISE NOTICE 'PG18-VERIFY: ALL CHECKS PASSED';
END $$;
