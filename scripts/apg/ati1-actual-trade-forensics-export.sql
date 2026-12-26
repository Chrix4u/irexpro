-- IREX-ATI-001 (APG-005) §2 — Extended actual-trade forensic export
-- (OPERATOR EXECUTES, READ-ONLY).  ** APG-006 SECURITY CLOSURE (2026-12-26) **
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
-- SECURITY-CLOSURE CHANGES (APG-006 round 2, 2026-12-26):
--   SC-1  MANDATORY OWNER + AUTHORIZED-CONNECTION SCOPING. The export reads
--         ONLY the restricted views created by
--         secure-forensics-export/01-create-readonly-role.sql, which filter
--         every row through trading.apg_research_export_scope (owner-registered
--         broker connections; unregistered / revoked / expired / deleted
--         connections are invisible). The guard below additionally REFUSES to
--         run unless (a) -v owner_user_ids=<uuid[,uuid...]> is provided, and
--         (b) every in-scope connection belongs to one of those owners
--         (checked via salted pseudonyms — raw user ids never leave the DB).
--         An EMPTY scope is a hard refusal, not a silent empty export.
--   SC-2  IDENTICAL SCOPING EVERYWHERE: the stderr summary and the JSONL
--         lifecycle records read the SAME scoped views, so summary counts and
--         exported rows can never disagree about scope.
--   SC-3  TRADE IDENTIFIERS ARE PSEUDONYMIZED: lifecycleId =
--         'actual-' || HMAC-SHA256(trade_id, apg.export_salt) (64 hex chars).
--         Stable within and across runs at the default salt; use
--         -v export_salt=<value> for a per-run salt (then pseudonyms are
--         stable only within that run). Raw trade/user/connection ids are
--         never emitted.
--   Carried from the R3/APG-006 rounds: RC-1..RC-8 corrections (see git
--   history) and the A6-1..A6-4 enrichment (240-minute window parity,
--   bid/ask/spread per candle, M5 history, entry slippage, APG/ATI shadow
--   decision arrays).
--
-- Usage (MODE 1 — recommended: explicit output path; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v owner_user_ids="<owner-uuid>[,<owner2-uuid>...]" \
--     -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
--     -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
--     -f scripts/apg/ati1-actual-trade-forensics-export.sql
--
-- Usage (MODE 2 — stdout redirect; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v owner_user_ids="<owner-uuid>[,<owner2-uuid>...]" \
--     -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
--     -f scripts/apg/ati1-actual-trade-forensics-export.sql \
--     > /tmp/ati1-actual-lifecycles.jsonl
--
-- Prerequisite (once): secure-forensics-export/01-create-readonly-role.sql
-- (role + scope table + restricted views) and 01a-register-export-scope.sql
-- (register the owner's connections to export).
--
-- NOTE  from_date/to_date need the INNER quotes (they are interpolated as SQL
--       literals); out_path and owner_user_ids must NOT have inner quotes
--       (file path / GUC value, not SQL). `-q` suppresses \pset chatter so
--       stdout stays pure JSONL.
--
-- Recommended window: the most recent 100–500 CLOSED trades. The default below
-- targets the last ~30 days; narrow/extend with -v from_date / -v to_date.

\set ON_ERROR_STOP on
\pset pager off

-- SC-3: pseudonym salt — deterministic default (stable lifecycle ids across
-- runs) or a per-run value via -v export_salt.
\if :{?export_salt}
SET apg.export_salt = :'export_salt';
\else
SET apg.export_salt = 'ati1-actual-forensics-export';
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
-- SC-2: reads the SAME scoped views as the JSONL below + reports the active
-- scope so every run documents its own authorization state.
\o |cat >&2
SELECT 'ATI1-EXPORT-SUMMARY' AS section,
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
           WHEN t.exit_price IS NULL OR t.closed_at IS NULL THEN 'NO_CONFIRMED_CLOSE'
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
            AND c.bucket_time <= t.opened_at + interval '240 minutes') AS candle_count,
         (SELECT count(*)
          FROM market_data.apg_export_quote_candles c
          WHERE c.connection_id = t.broker_connection_id
            AND c.instrument = t.instrument
            AND c.timeframe = 'M5'
            AND c.source = 'ctrader-broker-native'
            AND c.bucket_time > t.opened_at
            AND c.bucket_time <= t.opened_at + interval '240 minutes') AS m5_count,
         (SELECT count(*) FROM trading.apg_export_apg_decision_evidence d
          WHERE d.trade_id = t.id) AS apg_shadow,
         (SELECT count(*) FROM trading.apg_export_ati_decision_evidence d
          WHERE d.trade_id = t.id) AS ati_shadow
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
\warn 'ATI1-NOTE: -v out_path not set — JSONL goes to STDOUT (redirect with > file.jsonl)'
\endif
SELECT json_build_object(
    -- SC-3: pseudonymized, salt-stable lifecycle identity (raw trade id
    -- never leaves the database; same trade => same id at the same salt)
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
        FROM market_data.apg_export_quote_candles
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
      FROM trading.apg_export_apg_decision_evidence d WHERE d.trade_id = t.id), '[]'::json),
    'atiShadowDecisions', COALESCE((
      SELECT json_agg(json_build_object(
        'tickObservedAtISO', to_char(d.tick_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'family', d.family,
        'action', d.action,
        'reason', d.reason,
        'operatingMode', d.operating_mode,
        'executionStatus', d.execution_status
      ) ORDER BY d.tick_observed_at)
      FROM trading.apg_export_ati_decision_evidence d WHERE d.trade_id = t.id), '[]'::json)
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
    AND t.exit_price IS NOT NULL
    AND t.closed_at IS NOT NULL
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
\warn 'ATI1-EXPORT-DONE rows written to :out_path'
\endif
