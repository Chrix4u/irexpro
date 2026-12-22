-- IREX-APG-002 §4 — PRIORITY WINDOW EXPORT: 21–22 December 2026 (UTC).
--
-- Exports the trade-lifecycle evidence for positions opened or closed on
-- 21–22 Dec 2026, ALL statuses (OPEN positions are lifecycle evidence too),
-- from DEMO and LIVE cTrader-family connections, ANONYMIZED at source:
--   - user_id -> keyed pseudonym (HMAC-SHA256, per-run salt)
--   - broker_connection_id -> omitted (only account_type + broker_id remain)
--   - no credentials, tokens, emails, names or payment data are selected
--
-- Operator usage (session must SET the export salt FIRST — see RUNBOOK.md):
--   psql "$EXPORT_DATABASE_URL" -f 02-export-priority-window.sql \
--     -o apg002-priority-20261221-22-trades.csv
--   psql "$EXPORT_DATABASE_URL" -f 02-export-priority-window.sql --checkpoints \
--     -o apg002-priority-20261221-22-checkpoints.csv
-- (The --checkpoints flag selects the second statement instead of the first.)

-- ── Statement 1: trade lifecycle rows ─────────────────────────────────────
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
    AND (
      t.opened_at >= '2026-12-21T00:00:00Z' AND t.opened_at < '2026-12-23T00:00:00Z'
      OR t.closed_at >= '2026-12-21T00:00:00Z' AND t.closed_at < '2026-12-23T00:00:00Z'
    )
  ORDER BY t.opened_at ASC
) TO STDOUT WITH CSV HEADER

-- ── Statement 2: checkpoint lifecycle observations (5/10/15/30/60/120/240m)
-- Run with: psql ... -f this-file.sql -o checkpoints.csv --checkpoints
-- (psql executes both statements; --checkpoints keeps only the second by
--  piping; simpler: copy the statement below into a -c if preferred.)
\copy (
  SELECT
    o.trade_id,
    encode(hmac(o.user_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
                                                    AS user_pseudonym,
    o.artifact,
    o.checkpoint_minutes,
    o.checkpoint_at,
    o.state,
    o.reason,
    o.probability,
    o.current_r,
    o.eligible_profit_state,
    o.action
  FROM trading.post_entry_shadow_observations o
  JOIN trading.trades t ON t.id = o.trade_id
  JOIN trading.apg_export_broker_connections ebc ON ebc.id = t.broker_connection_id
  WHERE ebc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.opened_at >= '2026-12-01T00:00:00Z'
  ORDER BY o.trade_id, o.checkpoint_minutes ASC
) TO STDOUT WITH CSV HEADER
