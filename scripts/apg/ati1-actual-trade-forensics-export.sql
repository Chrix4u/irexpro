-- IREX-ATI-001 (APG-005) §2 — Extended actual-trade forensic export
-- (OPERATOR EXECUTES, READ-ONLY).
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
-- Usage (operator, read-only credential as per APG-002 secure export role):
--   psql "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
--     -f scripts/apg/ati1-actual-trade-forensics-export.sql \
--     -o /tmp/ati1-actual-lifecycles.jsonl
--
-- Recommended window: the most recent 100–500 CLOSED trades. The default below
-- targets the last ~30 days; narrow/extend with -v from_date / -v to_date.

\set ON_ERROR_STOP on

-- Skipped-trade summary first (visible in psql stdout before the JSONL):
SELECT 'ATI1-EXPORT-SUMMARY' AS section,
       count(*) AS closed_trades_in_window,
       count(*) FILTER (WHERE included.id IS NULL) AS skipped,
       min(skipped_reason) AS first_skip_reason
FROM (
  SELECT t.id,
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
          )) AS included,
         CASE
           WHEN t.stop_loss IS NULL THEN 'NO_ORIGINAL_SL'
           WHEN t.exit_price IS NULL OR t.closed_at IS NULL THEN 'NO_CONFIRMED_CLOSE'
           WHEN COALESCE(t.fill_price, t.requested_entry_price) IS NULL THEN 'NO_ENTRY_PRICE'
           ELSE 'NO_POST_ENTRY_CANDLES'
         END AS skipped_reason
  FROM trading.trades t
  JOIN broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.closed_at >= :from_date::timestamptz
    AND t.closed_at <  :to_date::timestamptz
) s;

-- The JSONL export (one line per trade; candle arrays are broker-native M1):
\copy (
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
    'candles', (
      SELECT json_agg(json_build_object(
        't', to_char(c.bucket_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'o', c.open::float8, 'h', c.high::float8,
        'l', c.low::float8,  'c', c.close::float8
      ) ORDER BY c.bucket_time)
      FROM (
        SELECT bucket_time, open, high, low, close
        FROM market_data.provider_quote_candles
        WHERE connection_id = t.broker_connection_id
          AND instrument = t.instrument
          AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND bucket_time > t.opened_at
        ORDER BY bucket_time
        LIMIT 240
      ) c
    )
  ) AS lifecycle_json
  FROM trading.trades t
  JOIN broker_connections bc ON bc.id = t.broker_connection_id
  LEFT JOIN trading.trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.capital_allocations ca ON ca.trade_id = t.id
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
    )
  ORDER BY t.opened_at ASC
) TO STDOUT
