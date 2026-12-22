-- IREX-APG-001 Phase 1: historical trade forensics export (PRODUCTION-RUNNABLE)
-- Run against the iRexPro PostgreSQL database (read-only; no writes).
-- Usage: psql "$DATABASE_URL" -f trade-forensics-export.sql -o trade-forensics.csv
--
-- Scope: closed AI trades on cTrader-family connections (DEMO + LIVE) with
-- initial risk, entry lineage and broker-observed path telemetry.
-- BUY positions are liquidated at the BID; the broker's net unrealisedPnL mark
-- already embeds the exit-side price, so no cost is double-counted here.

\copy (
  SELECT
    t.id                                        AS trade_id,
    t.user_id,
    t.broker_connection_id,
    bc.account_type                             AS account_type,
    bc.broker_id                                AS broker_id,
    t.instrument,
    t.direction::text                           AS direction,
    t.lot_size,
    COALESCE(t.fill_price, t.requested_entry_price) AS entry_price,
    t.stop_loss                                 AS original_stop_loss,
    t.take_profit                               AS original_take_profit,
    t.opened_at,
    t.closed_at,
    t.close_reason::text                        AS close_reason,
    t.realised_pnl,
    t.commission,
    t.swap,
    t.account_currency,
    t.max_favorable_pnl                         AS mfe_broker_net,
    t.max_adverse_pnl                           AS mae_broker_net,
    t.profit_giveback                           AS giveback_broker_net,
    t.path_observation_count,
    t.path_peak_observed_at,
    -- Initial risk (R denominator): allocation-authoritative, then intent fallback.
    COALESCE(
      NULLIF(ca.sizing_inputs->>'finalRiskAtStop', '')::numeric,
      NULLIF(ca.sizing_inputs->>'riskAmount', '')::numeric,
      NULLIF(ti.metadata->>'finalRiskAtStop', '')::numeric
    )                                           AS initial_risk_pnl,
    -- Entry lineage (immutable at admission; read-only here).
    COALESCE(
      NULLIF(ti.metadata->>'multimodel_plan_b_route', ''),
      CASE NULLIF(ti.metadata->>'m1_tactical_route', '')
        WHEN 'M1_TREND_CONTINUATION'  THEN 'TREND_CONTINUATION'
        WHEN 'M1_CONFIRMED_REVERSAL'  THEN 'CONFIRMED_REVERSAL'
        WHEN 'M1_EARLY_TRANSITION'    THEN 'EARLY_TRANSITION'
        ELSE NULLIF(ti.metadata->>'m1_tactical_route', '')
      END
    )                                           AS strategy_route,
    (ti.metadata->>'m1_guarded_pullback_continuation' = 'true')
                                                AS guarded_pullback_continuation,
    (ti.metadata->>'signalModelVersion')        AS entry_model_version,
    EXTRACT(EPOCH FROM (t.closed_at - t.opened_at))/60.0
                                                AS hold_minutes
  FROM trading.trades t
  JOIN broker_connections bc ON bc.id = t.broker_connection_id
  LEFT JOIN trading_trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.capital_allocations ca ON ca.trade_id = t.id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    -- 90-day window ending at execution time; shrink for 60/30-day runs.
    AND t.closed_at >= NOW() - interval '90 days'
  ORDER BY t.closed_at ASC
) TO STDOUT WITH CSV HEADER
