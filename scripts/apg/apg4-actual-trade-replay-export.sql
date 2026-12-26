-- IREX-APG-004 §2 — Actual-trade replay export (OPERATOR EXECUTES, READ-ONLY).
-- ** R3 CORRECTED VERSION (2026-12-26) — same defect family as the ATI-001
--    export, found and fixed together; verified against a representative
--    PostgreSQL 18.1 database running the full iRexPro migration chain. **
--
-- Produces replay-engine-compatible lifecycle JSONL for REAL DEMO + LIVE
-- trades: entry facts from trading.trades (allocation-authoritative initial
-- risk, immutable entry lineage) plus up to 240 post-entry M1 candles from
-- the broker-native candle store (market_data.provider_quote_candles), the
-- exact data the runtime APG trail protection consumes.
--
-- Output: one JSON object per line — directly consumable by
-- apps/api/scripts/apg-replay-v2.ts --input ... (engine >= 2.2.0 reads the
-- accountType / accountCurrency fields so DEMO and LIVE replay with correct
-- facts; the qualification wrapper splits them).
--
-- Prereq: the APG-002 read-only export role (scripts/apg/secure-forensics-export/
-- 01-create-readonly-role.sql) or any read-only credential with SELECT on
-- trading.trades, trading.trade_intents, trading.capital_allocations,
-- market_data.provider_quote_candles and the broker-identity view
-- trading.apg_export_broker_connections.
--
-- Usage (MODE 1 — recommended: explicit output path; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-12-21'" -v to_date="'2026-12-25'" \
--     -v out_path=/tmp/apg4-actual-lifecycles.jsonl \
--     -f scripts/apg/apg4-actual-trade-replay-export.sql
--
-- Usage (MODE 2 — stdout redirect; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-12-21'" -v to_date="'2026-12-25'" \
--     -f scripts/apg/apg4-actual-trade-replay-export.sql \
--     > /tmp/apg4-actual-lifecycles.jsonl
--
-- Scope guardrails (unchanged from the APG-002 secure export):
--   * cTrader-family connections only (candle store parity);
--   * CLOSED trades with a provable entry price AND original SL;
--   * trades with >= 1 post-entry broker-native M1 candle (a lifecycle needs
--     a path to replay); shorter paths are NOT skipped — the replay engine
--     runs them censored and flags them (the >= 30-candle wording in earlier
--     revisions described intent, not the implemented filter; aligned here);
--   * 2026-12-21..2026-12-25 default window (the APG-001 priority window),
--     adjustable via -v from_date / -v to_date; extend to 90d with
--     -v from_date="'2026-09-26'".
--
-- R3 corrections (see ati1-actual-trade-forensics-export.sql for details):
--   RC-1  nonexistent `included.id` alias in the summary (hard ERROR).
--   RC-2  multi-line `\copy (` is not parseable by psql (meta-commands end
--         at the first newline). Replaced with a plain SQL SELECT through
--         psql unaligned tuples-only output.
--   RC-3  `capital_allocations ca ON ca.trade_id = t.id` — the column does
--         not exist; the ledger keys on trade_intent_id (UNIQUE).
--   RC-4  COPY/`\copy` text format backslash-escapes values, corrupting any
--         JSON containing quotes/backslashes; psql query output passes the
--         json text through unescaped.
--   RC-5  unqualified `broker_connections` (broker schema; the secure role
--         has no USAGE there) → the allow-listed identity view.
--   RC-6  summary now routed to STDERR; the JSONL file is pure JSONL.
--   RC-7  DEMO/LIVE counts + per-reason skip accounting in the summary.
--   RC-8  candle window TIME-bounded to the first 240 post-entry minutes
--         (was rows-only: later trades' candles leaked into the array).
--
-- APG-006 (2026-12-26): candle objects additionally carry bid/ask/spread
-- (bid_close/ask_close/spread_close; NULL where not recorded). The replay
-- engine maps candle.spread to spreadClose (apg-replay-v2.ts ReplayCandle);
-- unknown keys are ignored, so earlier consumers are unaffected.
--
-- APG-006 SECURITY CLOSURE (2026-12-26 round 2):
--   SC-1  MANDATORY owner + authorized-connection scoping — reads ONLY the
--         restricted views from secure-forensics-export/01-create-readonly-
--         role.sql (scope-filtered through trading.apg_research_export_scope)
--         and REFUSES to run without -v owner_user_ids=<uuid[,uuid...]>, with
--         an empty scope, or when an in-scope connection is owned by a user
--         outside the allow-list (checked via salted pseudonyms).
--   SC-2  the stderr summary and the JSONL read the SAME scoped views and the
--         summary reports the active scope (identical scope restrictions).
--   SC-3  lifecycleId = 'actual-' || HMAC-SHA256(trade_id, apg.export_salt)
--         (64 hex) — raw trade ids never leave the database. Deterministic
--         at the default salt; -v export_salt=<value> for a per-run salt.

\set ON_ERROR_STOP on
\pset pager off

-- SC-3: pseudonym salt — deterministic default or per-run override.
\if :{?export_salt}
SET apg.export_salt = :'export_salt';
\else
SET apg.export_salt = 'apg4-actual-replay-export';
\endif

-- ── SC-1: MANDATORY SCOPE GUARD ───────────────────────────────────────────
-- (byte-identical block in ati1/apg4/02/03 exports; the adversarial battery
--  proves the copies cannot drift)
\if :{?owner_user_ids}
\else
\warn 'APG-EXPORT-FATAL: -v owner_user_ids=<uuid[,uuid...]> is MANDATORY (owner + authorized-connection scoping)'
DO $$ BEGIN RAISE EXCEPTION 'APG-EXPORT-ABORT: owner scope variable missing'; END $$;
\endif
SET apg.owner_user_ids = :'owner_user_ids';
DO $$
DECLARE n int; owners uuid[];
BEGIN
  SELECT count(*) INTO n FROM trading.apg_export_broker_connections;
  IF n = 0 THEN
    RAISE EXCEPTION 'APG-EXPORT-ABORT: export scope is EMPTY — register the authorized broker connections (01a-register-export-scope.sql); unscoped exports are refused';
  END IF;
  owners := ARRAY(SELECT trim(x)::uuid FROM unnest(string_to_array(current_setting('apg.owner_user_ids'), ',')) AS x WHERE trim(x) <> '');
  IF array_length(owners, 1) IS NULL THEN
    RAISE EXCEPTION 'APG-EXPORT-ABORT: owner_user_ids is empty — owner scoping is mandatory';
  END IF;
  SELECT count(*) INTO n
  FROM trading.apg_export_broker_connections bc
  WHERE bc.user_pseudonym <> ALL (
    SELECT encode(hmac(o::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
    FROM unnest(owners) AS o);
  IF n > 0 THEN
    RAISE EXCEPTION 'APG-EXPORT-ABORT: % in-scope broker connection(s) belong to a user outside the owner_user_ids allow-list — refusing', n;
  END IF;
END $$;

-- ── Skipped-trade summary (routed to STDERR; the export file stays pure JSONL) ──
\o |cat >&2
SELECT 'APG4-EXPORT-SUMMARY' AS section,
       :from_date::text     AS window_from,
       :to_date::text       AS window_to,
       (SELECT registered_total      FROM trading.apg_export_scope_report) AS scope_registered_total,
       (SELECT revoked_total         FROM trading.apg_export_scope_report) AS scope_revoked_total,
       (SELECT expired_total         FROM trading.apg_export_scope_report) AS scope_expired_total,
       (SELECT authorized_connections FROM trading.apg_export_scope_report) AS scope_connections,
       (SELECT authorized_demo       FROM trading.apg_export_scope_report) AS scope_demo,
       (SELECT authorized_live       FROM trading.apg_export_scope_report) AS scope_live,
       count(*)                                         AS closed_trades_in_window,
       count(*) FILTER (WHERE included)                 AS exported,
       count(*) FILTER (WHERE included AND account_type = 'DEMO') AS exported_demo,
       count(*) FILTER (WHERE included AND account_type = 'LIVE') AS exported_live,
       count(*) FILTER (WHERE NOT COALESCE(included, false)) AS skipped,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_ORIGINAL_SL')        AS skip_no_original_sl,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_ENTRY_PRICE')        AS skip_no_entry_price,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_POST_ENTRY_CANDLES') AS skip_no_post_entry_candles,
       round(min(candle_count) FILTER (WHERE included))                                AS min_candles,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY candle_count) FILTER (WHERE included)) AS median_candles,
       round(avg(candle_count) FILTER (WHERE included))                                AS mean_candles
FROM (
  SELECT t.id,
         bc.account_type AS account_type,
         (t.stop_loss IS NOT NULL
          AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM market_data.apg_export_quote_candles c
            WHERE c.connection_id = t.broker_connection_id
              AND c.instrument = t.instrument
              AND c.timeframe = 'M1'
              AND c.source = 'ctrader-broker-native'
              AND c.bucket_time > t.opened_at
              AND c.bucket_time <= t.opened_at + interval '240 minutes'
          )) AS included,
         CASE
           WHEN t.stop_loss IS NULL THEN 'NO_ORIGINAL_SL'
           WHEN COALESCE(t.fill_price, t.requested_entry_price) IS NULL THEN 'NO_ENTRY_PRICE'
           ELSE 'NO_POST_ENTRY_CANDLES'
         END AS skipped_reason,
         (SELECT count(*)
          FROM market_data.apg_export_quote_candles c
          WHERE c.connection_id = t.broker_connection_id
            AND c.instrument = t.instrument
            AND c.timeframe = 'M1'
            AND c.source = 'ctrader-broker-native'
            AND c.bucket_time > t.opened_at
            AND c.bucket_time <= t.opened_at + interval '240 minutes') AS candle_count
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.closed_at >= :from_date::timestamptz
    AND t.closed_at <  :to_date::timestamptz
) s;
\o

-- ── The JSONL export (one line per trade; candle arrays are broker-native M1) ──
\pset tuples_only on
\pset format unaligned
\if :{?out_path}
\o :out_path
\else
\warn 'APG4-NOTE: -v out_path not set — JSONL goes to STDOUT (redirect with > file.jsonl)'
\endif
SELECT json_build_object(
    -- SC-3: pseudonymized, salt-stable lifecycle identity
    'lifecycleId', 'actual-' || encode(hmac(t.id::text, current_setting('apg.export_salt'), 'sha256'), 'hex'),
    'instrument', t.instrument,
    'direction', t.direction::text,
    'entryPrice', COALESCE(t.fill_price, t.requested_entry_price)::float8,
    'stopLoss', t.stop_loss::float8,
    'takeProfit', t.take_profit::float8,
    'openedAtISO', to_char(t.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'initialRiskPnl',
      COALESCE(
        NULLIF(ca.sizing_inputs->>'finalRiskAtStop', '')::float8,
        NULLIF(ca.sizing_inputs->>'riskAmount', '')::float8,
        NULLIF(ti.metadata->>'finalRiskAtStop', '')::float8
      ),
    'strategyRoute',
      COALESCE(
        NULLIF(ti.metadata->>'multimodel_plan_b_route', ''),
        CASE NULLIF(ti.metadata->>'m1_tactical_route', '')
          WHEN 'M1_TREND_CONTINUATION' THEN 'TREND_CONTINUATION'
          WHEN 'M1_CONFIRMED_REVERSAL' THEN 'CONFIRMED_REVERSAL'
          WHEN 'M1_EARLY_TRANSITION'   THEN 'EARLY_TRANSITION'
          ELSE NULLIF(ti.metadata->>'m1_tactical_route', '')
        END
      ),
    'accountType', bc.account_type::text,
    'accountCurrency', t.account_currency,
    'candles', (
      SELECT json_agg(json_build_object(
        't', to_char(c.bucket_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'o', c.open::float8, 'h', c.high::float8,
        'l', c.low::float8,  'c', c.close::float8,
        'bid', c.bid_close::float8, 'ask', c.ask_close::float8,
        'spread', c.spread_close::float8
      ) ORDER BY c.bucket_time)
      FROM (
        SELECT bucket_time, open, high, low, close, bid_close, ask_close, spread_close
        FROM market_data.apg_export_quote_candles
        WHERE connection_id = t.broker_connection_id
          AND instrument = t.instrument
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time > t.opened_at
          AND bucket_time <= t.opened_at + interval '240 minutes'
        ORDER BY bucket_time
        LIMIT 240
      ) c
    )
  ) AS lifecycle_json
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  LEFT JOIN trading.apg_export_trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.apg_export_capital_allocations ca ON ca.trade_intent_id = t.trade_intent_id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.closed_at >= :from_date::timestamptz
    AND t.closed_at <  :to_date::timestamptz
    AND t.stop_loss IS NOT NULL
    AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM market_data.apg_export_quote_candles c
      WHERE c.connection_id = t.broker_connection_id
        AND c.instrument = t.instrument
        AND c.timeframe = 'M1'
        AND c.source = 'ctrader-broker-native'
        AND c.bucket_time > t.opened_at
        AND c.bucket_time <= t.opened_at + interval '240 minutes'
    )
  ORDER BY t.opened_at ASC;
\pset format aligned
\pset tuples_only off
\if :{?out_path}
\o
\warn 'APG4-EXPORT-DONE rows written to :out_path'
\endif
