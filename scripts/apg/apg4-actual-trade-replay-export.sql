-- IREX-APG-004 §2 — Actual-trade replay export (OPERATOR EXECUTES, READ-ONLY).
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
-- market_data.provider_quote_candles, broker_connections.
--
-- Usage (operator, on the VPS or any read-only replica):
--   psql "$READONLY_DATABASE_URL" \
--     -v from_date="'2026-12-21'" -v to_date="'2026-12-25'" \
--     -f scripts/apg/apg4-actual-trade-replay-export.sql \
--     -o /tmp/apg4-actual-lifecycles.jsonl
--
-- Scope guardrails (unchanged from the APG-002 secure export):
--   * cTrader-family connections only (candle store parity);
--   * CLOSED trades with a provable entry price AND original SL;
--   * trades whose connection has >= 30 post-entry M1 candles (a lifecycle
--     needs a path to replay); trades with shorter paths are counted in the
--     skipped summary instead of silently dropped;
--   * 2026-12-21..2026-12-25 default window (the APG-001 priority window),
--     adjustable via -v from_date / -v to_date; extend to 90d with
--     -v from_date="'2026-09-26'".

\set ON_ERROR_STOP on

-- Skipped-trade summary first (visible in psql stdout before the JSONL):
SELECT 'APG4-EXPORT-SUMMARY' AS section,
       count(*) AS closed_trades_in_window,
       count(*) FILTER (WHERE included.id IS NULL) AS skipped,
       min(skipped_reason) AS first_skip_reason
FROM (
  SELECT t.id,
         (t.stop_loss IS NOT NULL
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
