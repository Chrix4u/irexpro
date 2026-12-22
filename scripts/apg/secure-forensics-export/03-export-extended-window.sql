-- IREX-APG-002 §4 — EXTENDED WINDOW EXPORT (30 / 60 / 90 days, parameterized).
--
-- Same anonymization contract as 02-export-priority-window.sql. The window
-- length is a psql variable so the SAME reviewed SQL serves all periods:
--
--   psql "$EXPORT_DATABASE_URL" -v days=90 \
--     -f 03-export-extended-window.sql -o apg002-extended-90d-trades.csv
--
-- (days=30 / days=60 for the shorter periods; the runbook runs all three.)

\copy (
  SELECT
    t.id                                            AS trade_id,
    encode(hmac(t.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
                                                    AS user_pseudonym,
    ebc.account_type                                AS account_type,
    ebc.broker_id                                   AS broker_id,
    t.instrument,
    t.direction::text                               AS direction,
    t.lot_size,
    COALESCE(t.fill_price, t.requested_entry_price) AS entry_price,
    t.stop_loss                                     AS original_stop_loss,
    t.take_profit                                   AS original_take_profit,
    t.opened_at,
    t.closed_at,
    t.status::text                                  AS trade_status,
    t.close_reason::text                            AS close_reason,
    t.realised_pnl,
    t.commission,
    t.swap,
    t.account_currency,
    t.max_favorable_pnl                             AS mfe_broker_net,
    t.max_adverse_pnl                               AS mae_broker_net,
    t.profit_giveback                               AS giveback_broker_net,
    t.path_observation_count,
    t.path_peak_observed_at,
    COALESCE(
      NULLIF(ca.sizing_inputs->>'finalRiskAtStop', '')::numeric,
      NULLIF(ca.sizing_inputs->>'riskAmount', '')::numeric,
      NULLIF(ti.metadata->>'finalRiskAtStop', '')::numeric
    )                                               AS initial_risk_pnl,
    COALESCE(
      NULLIF(ti.metadata->>'multimodel_plan_b_route', ''),
      CASE NULLIF(ti.metadata->>'m1_tactical_route', '')
        WHEN 'M1_TREND_CONTINUATION'  THEN 'TREND_CONTINUATION'
        WHEN 'M1_CONFIRMED_REVERSAL'  THEN 'CONFIRMED_REVERSAL'
        WHEN 'M1_EARLY_TRANSITION'    THEN 'EARLY_TRANSITION'
        ELSE NULLIF(ti.metadata->>'m1_tactical_route', '')
      END
    )                                               AS strategy_route,
    (ti.metadata->>'signalModelVersion')            AS entry_model_version,
    EXTRACT(EPOCH FROM (t.closed_at - t.opened_at))/60.0
                                                    AS hold_minutes
  FROM trading.trades t
  JOIN trading.apg_export_broker_connections ebc ON ebc.id = t.broker_connection_id
  LEFT JOIN trading_trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.capital_allocations ca ON ca.trade_id = t.id
  WHERE ebc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.status = 'CLOSED'
    AND t.closed_at >= NOW() - (:'days' || ' days')::interval
  ORDER BY t.closed_at ASC
) TO STDOUT WITH CSV HEADER
