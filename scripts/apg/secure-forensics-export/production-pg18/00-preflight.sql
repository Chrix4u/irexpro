-- IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — PREFLIGHT.
-- MUST run before 10/20. Fails loudly (ON_ERROR_STOP) on any unmet
-- precondition so nothing is half-applied.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f 00-preflight.sql
\set ON_ERROR_STOP on

-- [P1] the server MUST be PostgreSQL 18.x (production target: 18.1).
DO $$
DECLARE v int;
BEGIN
  v := current_setting('server_version_num')::int;
  IF v < 180000 OR v >= 190000 THEN
    RAISE EXCEPTION 'PG18-PREFLIGHT: server version % is outside the 18.x series', v;
  END IF;
  RAISE NOTICE 'PG18-PREFLIGHT: server version % (major 18) OK', current_setting('server_version');
END $$;

-- [P2] required extensions installed (uuid-ossp + pgcrypto; production init.sql).
DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO missing
  FROM unnest(ARRAY['uuid-ossp','pgcrypto']) AS name
  WHERE NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = name);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-PREFLIGHT: missing extension(s): %', missing;
  END IF;
  RAISE NOTICE 'PG18-PREFLIGHT: extensions uuid-ossp + pgcrypto OK';
END $$;

-- [P3] base production objects the evidence tables/views depend on.
DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(r, ', ') INTO missing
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
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-PREFLIGHT: missing base object(s): %', missing;
  END IF;
  RAISE NOTICE 'PG18-PREFLIGHT: base objects OK';
END $$;

-- [P4] the objects the evidence migrations will create MUST NOT already
--      exist (exact TypeORM-mirror DDL is not idempotent by design; a
--      re-run on a partially-migrated database stops loudly, exactly like
--      `pnpm migration:run` would). The export registry + restricted views
--      (operator path, 01-create-readonly-role.sql) may legitimately exist
--      already — they are idempotent.
DO $$
DECLARE present text;
BEGIN
  SELECT string_agg(r, ', ') INTO present
  FROM unnest(ARRAY[
    'trading.apg_decision_evidence',
    'trading.apg_model_registry',
    'trading.ati_decision_evidence',
    'trading.ati_runtime_preferences'
  ]) AS r
  WHERE to_regclass(r) IS NOT NULL;
  IF present IS NOT NULL THEN
    RAISE EXCEPTION 'PG18-PREFLIGHT: target table(s) already exist — migration already applied or in a partially-migrated state: %', present;
  END IF;
  RAISE NOTICE 'PG18-PREFLIGHT: target tables absent (clean) OK';
END $$;

SELECT 'PG18-PREFLIGHT: ALL CHECKS PASSED' AS preflight;
