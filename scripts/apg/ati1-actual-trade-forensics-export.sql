-- IREX-ATI-001 (APG-005) §2 — Extended actual-trade forensic export
-- (OPERATOR EXECUTES, READ-ONLY).  ** R3 CORRECTED VERSION (2026-12-26) **
--
-- Superset of the APG-004 replay export (scripts/apg/apg4-actual-trade-replay-export.sql):
-- identical scope guardrails and candle semantics, plus the ACTUAL exit facts the
-- ATI-001 forensic analyzer needs (§2: profit surrendered before closure,
-- realized outcome attribution, immediate counter-position evaluation at the
-- true production exit):
--   actualClosePrice    trading.trades.exit_price (broker-confirmed close)
--   actualClosedAtISO   trading.trades.closed_at
--   actualRealizedPnl   trading.trades.realised_pnl (account currency, raw)
--   actualCommission    trading.trades.commission
--   actualSwap          trading.trades.swap
--   closeReason         trading.trades.close_reason
--   lotSize             trading.trades.lot_size
--   telemetryMfePnl / telemetryMaePnl / telemetryGiveback  (production path
--     telemetry — cross-validates the analyzer's candle-derived MFE/MAE)
--
-- The extra fields are ignored by the replay engine (unknown JSON keys are
-- skipped) and consumed by scripts/apg/ati-actual-trade-forensics.py, which
-- switches to sourceLabel=ACTUAL when actualClosePrice is present.
--
-- R3 CORRECTIONS (review findings + representative-database test results):
--   RC-1  summary used a nonexistent `included.id` alias → `missing
--         FROM-clause entry` ERROR. Fixed (boolean column `included`).
--   RC-2  the export used a multi-line `\copy (` — psql meta-commands cannot
--         span lines → `\copy: parse error at end of line`. Replaced with a
--         plain SQL SELECT rendered through psql unaligned tuples-only output
--         (see RC-4 for why SQL COPY is NOT used).
--   RC-3  `LEFT JOIN trading.capital_allocations ca ON ca.trade_id = t.id`
--         referenced a nonexistent column (the ledger keys on
--         trade_intent_id, UNIQUE). Fixed join: ca.trade_intent_id =
--         t.trade_intent_id.
--   RC-4  COPY/`\copy` text format backslash-escapes values (`\"` → `\\"`),
--         which would silently corrupt any exported JSON containing a quote
--         or backslash. Verified empirically on psql 18.7 / PG 18.1. The
--         psql unaligned query output passes JSON text through unescaped —
--         json text can never contain a raw newline, so one row = one line.
--   RC-5  `broker_connections` was referenced unqualified; the table lives in
--         the `broker` schema and the APG-002 secure export role has no USAGE
--         on it. The export now joins the allow-listed view
--         trading.apg_export_broker_connections (id / account_type / broker_id
--         — exactly what this export needs; zero credential exposure),
--         created by scripts/apg/secure-forensics-export/01-create-readonly-role.sql.
--   RC-6  the summary previously landed in the same stream as the JSONL when
--         `-o` was used (and `\o` restoration breaks `-o` routing). The
--         summary is now routed to STDERR and the JSONL to -v out_path (or
--         stdout), so the export file is pure JSONL in both modes.
--   RC-7  DEMO/LIVE distinguishability + missing-data accounting: the summary
--         now reports exported/skipped counts per account type and per skip
--         reason (was: a single min(skipped_reason)).
--   RC-8  the candle subquery was bounded by ROWS only (LIMIT 240) — candles
--         from LATER trades on the same connection+instrument (days later)
--         leaked into earlier trades' exports, silently corrupting the
--         analyzer's minute-index mapping. The window is now TIME-bounded to
--         the first 240 post-entry MINUTES (bucket_time <= opened_at + 240m,
--         LIMIT retained as a safety net); found by the representative-DB
--         validation harness (ati1-export-fixture.py + ati1-export-validation.py).
--
-- APG-006 EXTENSION (2026-12-26) — §2 window regression + §3 enrichment:
--   A6-1  eligibility and aggregation now provably share the SAME 240-minute
--         time predicate (regression battery: ati1-export-fixture.py b-cases,
--         mutation proof ati1-window-predicate-mutation-proof.sh).
--   A6-2  every candle object additionally carries bid/ask/spread (from
--         bid_close/ask_close/spread_close; NULL where the collector did not
--         record them — never fabricated).
--   A6-3  new fields: entryRequestedPrice / entryFillPrice /
--         entrySlippageSigned ((fill - requested) * direction sign),
--         candlesM5 (broker-native M5 history, same 240-minute window),
--         apgShadowDecisions / atiShadowDecisions (§3 shadow evidence rows
--         keyed by trade_id; EMPTY ARRAYS where none exist — explicitly
--         missing, not fabricated).
--   A6-4  the stderr summary now also reports M5 coverage and shadow-evidence
--         coverage so missing data is visible without parsing the JSONL.
--
-- Usage (MODE 1 — recommended: explicit output path; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
--     -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
--     -f scripts/apg/ati1-actual-trade-forensics-export.sql
--
-- Usage (MODE 2 — stdout redirect; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
--     -f scripts/apg/ati1-actual-trade-forensics-export.sql \
--     > /tmp/ati1-actual-lifecycles.jsonl
--
-- NOTE  from_date/to_date need the INNER quotes (they are interpolated as SQL
--       literals); out_path must NOT have inner quotes (it is a file path, not
--       SQL). `-q` suppresses \pset chatter so stdout stays pure JSONL.
--
-- Recommended window: the most recent 100–500 CLOSED trades. The default below
-- targets the last ~30 days; narrow/extend with -v from_date / -v to_date.
-- Prerequisite (once): scripts/apg/secure-forensics-export/01-create-readonly-role.sql
-- (creates the apg_research_export role and the broker-identity view).

\set ON_ERROR_STOP on
\pset pager off

-- The secure view's user_pseudonym column reads this GUC. This export never
-- selects that column, but SET keeps the view total and the session uniform
-- with the APG-002 runbook (no side effects; session-local).
SET apg.export_salt = 'ati1-actual-forensics-export';

-- ── Skipped-trade summary (routed to STDERR; the export file stays pure JSONL) ──
\o |cat >&2
SELECT 'ATI1-EXPORT-SUMMARY' AS section,
       :from_date::text     AS window_from,
       :to_date::text       AS window_to,
       count(*)                                         AS closed_trades_in_window,
       count(*) FILTER (WHERE included)                 AS exported,
       count(*) FILTER (WHERE included AND account_type = 'DEMO') AS exported_demo,
       count(*) FILTER (WHERE included AND account_type = 'LIVE') AS exported_live,
       count(*) FILTER (WHERE NOT COALESCE(included, false)) AS skipped,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_ORIGINAL_SL')       AS skip_no_original_sl,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_CONFIRMED_CLOSE')   AS skip_no_confirmed_close,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_ENTRY_PRICE')       AS skip_no_entry_price,
       count(*) FILTER (WHERE NOT COALESCE(included, false) AND skipped_reason = 'NO_POST_ENTRY_CANDLES') AS skip_no_post_entry_candles,
       round(min(candle_count) FILTER (WHERE included))                       AS min_candles,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY candle_count) FILTER (WHERE included)) AS median_candles,
       round(avg(candle_count) FILTER (WHERE included))                       AS mean_candles,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY m5_count) FILTER (WHERE included))    AS median_m5,
       round(avg(m5_count) FILTER (WHERE included))                           AS mean_m5,
       count(*) FILTER (WHERE included AND apg_shadow > 0)                    AS trades_with_apg_shadow,
       count(*) FILTER (WHERE included AND ati_shadow > 0)                    AS trades_with_ati_shadow
FROM (
  SELECT t.id,
         bc.account_type AS account_type,
         (t.stop_loss IS NOT NULL
          AND t.exit_price IS NOT NULL
          AND t.closed_at IS NOT NULL
          AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM market_data.provider_quote_candles c
            WHERE c.connection_id = t.broker_connection_id
              AND c.instrument = t.instrument
              AND c.timeframe = 'M1'
              AND c.source = 'ctrader-broker-native'
              AND c.bucket_time > t.opened_at
              AND c.bucket_time <= t.opened_at + interval '240 minutes'
          )) AS included,
         CASE
           WHEN t.stop_loss IS NULL THEN 'NO_ORIGINAL_SL'
           WHEN t.exit_price IS NULL OR t.closed_at IS NULL THEN 'NO_CONFIRMED_CLOSE'
           WHEN COALESCE(t.fill_price, t.requested_entry_price) IS NULL THEN 'NO_ENTRY_PRICE'
           ELSE 'NO_POST_ENTRY_CANDLES'
         END AS skipped_reason,
         (SELECT count(*)
          FROM market_data.provider_quote_candles c
          WHERE c.connection_id = t.broker_connection_id
            AND c.instrument = t.instrument
            AND c.timeframe = 'M1'
            AND c.source = 'ctrader-broker-native'
            AND c.bucket_time > t.opened_at
            AND c.bucket_time <= t.opened_at + interval '240 minutes') AS candle_count,
         (SELECT count(*)
          FROM market_data.provider_quote_candles c
          WHERE c.connection_id = t.broker_connection_id
            AND c.instrument = t.instrument
            AND c.timeframe = 'M5'
            AND c.source = 'ctrader-broker-native'
            AND c.bucket_time > t.opened_at
            AND c.bucket_time <= t.opened_at + interval '240 minutes') AS m5_count,
         (SELECT count(*) FROM trading.apg_decision_evidence d
          WHERE d.trade_id = t.id) AS apg_shadow,
         (SELECT count(*) FROM trading.ati_decision_evidence d
          WHERE d.trade_id = t.id) AS ati_shadow
  FROM trading.trades t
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
\warn 'ATI1-NOTE: -v out_path not set — JSONL goes to STDOUT (redirect with > file.jsonl)'
\endif
SELECT json_build_object(
    'lifecycleId', 'actual-' || t.id::text,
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
    -- ATI-001 §2 actual exit facts (absent from the APG-004 replay export):
    'actualClosePrice', t.exit_price::float8,
    'actualClosedAtISO', to_char(t.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'actualRealizedPnl', t.realised_pnl::float8,
    'actualCommission', t.commission::float8,
    'actualSwap', t.swap::float8,
    'actualLotSize', t.lot_size::float8,
    'closeReason', t.close_reason::text,
    'telemetryMfePnl', t.max_favorable_pnl::float8,
    'telemetryMaePnl', t.max_adverse_pnl::float8,
    'telemetryGiveback', t.profit_giveback::float8,
    -- APG-006 §3: entry slippage (signed adverse-positive; NULL when either
    -- price is unknown — never fabricated)
    'entryRequestedPrice', t.requested_entry_price::float8,
    'entryFillPrice', t.fill_price::float8,
    'entrySlippageSigned',
      CASE WHEN t.fill_price IS NOT NULL
                AND t.requested_entry_price IS NOT NULL
           THEN (t.fill_price - t.requested_entry_price)
                * CASE WHEN t.direction::text = 'BUY' THEN 1 ELSE -1 END
           ELSE NULL END::float8,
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
        FROM market_data.provider_quote_candles
        WHERE connection_id = t.broker_connection_id
          AND instrument = t.instrument
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time > t.opened_at
          AND bucket_time <= t.opened_at + interval '240 minutes'
        ORDER BY bucket_time
        LIMIT 240
      ) c
    ),
    -- APG-006 §3: broker-native M5 history, same 240-minute window
    'candlesM5', (
      SELECT json_agg(json_build_object(
        't', to_char(c.bucket_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'o', c.open::float8, 'h', c.high::float8,
        'l', c.low::float8,  'c', c.close::float8,
        'bid', c.bid_close::float8, 'ask', c.ask_close::float8,
        'spread', c.spread_close::float8
      ) ORDER BY c.bucket_time)
      FROM (
        SELECT bucket_time, open, high, low, close, bid_close, ask_close, spread_close
        FROM market_data.provider_quote_candles
        WHERE connection_id = t.broker_connection_id
          AND instrument = t.instrument
          AND timeframe = 'M5'
          AND source = 'ctrader-broker-native'
          AND bucket_time > t.opened_at
          AND bucket_time <= t.opened_at + interval '240 minutes'
        ORDER BY bucket_time
        LIMIT 48
      ) c
    ),
    -- APG-006 §3: APG/ATI shadow decision evidence (EMPTY ARRAY = none exist)
    'apgShadowDecisions', COALESCE((
      SELECT json_agg(json_build_object(
        'tickObservedAtISO', to_char(d.tick_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'situationClass', d.situation_class,
        'selectedAction', d.selected_action,
        'reasonCodes', d.reason_codes,
        'operatingMode', d.operating_mode,
        'executionStatus', d.execution_status
      ) ORDER BY d.tick_observed_at)
      FROM trading.apg_decision_evidence d WHERE d.trade_id = t.id), '[]'::json),
    'atiShadowDecisions', COALESCE((
      SELECT json_agg(json_build_object(
        'tickObservedAtISO', to_char(d.tick_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'family', d.family,
        'action', d.action,
        'reason', d.reason,
        'operatingMode', d.operating_mode,
        'executionStatus', d.execution_status
      ) ORDER BY d.tick_observed_at)
      FROM trading.ati_decision_evidence d WHERE d.trade_id = t.id), '[]'::json)
  ) AS lifecycle_json
  FROM trading.trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  LEFT JOIN trading.trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.capital_allocations ca ON ca.trade_intent_id = t.trade_intent_id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.closed_at >= :from_date::timestamptz
    AND t.closed_at <  :to_date::timestamptz
    AND t.stop_loss IS NOT NULL
    AND t.exit_price IS NOT NULL
    AND t.closed_at IS NOT NULL
    AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM market_data.provider_quote_candles c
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
\warn 'ATI1-EXPORT-DONE rows written to :out_path'
\endif
