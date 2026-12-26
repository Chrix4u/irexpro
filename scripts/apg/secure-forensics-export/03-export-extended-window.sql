-- IREX-APG-002 §4 — EXTENDED WINDOW EXPORT (30 / 60 / 90 days, parameterized).
-- ** APG-006 SECURITY CLOSURE (2026-12-26 round 2) — scoped + pseudonymized **
--
-- Same anonymization + scoping contract as 02-export-priority-window.sql
-- (per-run salt; HMAC-pseudonymized trade_id and user_pseudonym; restricted
-- scope-filtered views only; mandatory owner_user_ids guard). The window
-- length is a psql variable so the SAME reviewed SQL serves all periods:
--
--   psql "$EXPORT_DATABASE_URL" -v owner_user_ids="<owner-uuid>" -v days=90 \
--     -f 03-export-extended-window.sql -o apg002-extended-90d-trades.csv
--
-- (days=30 / days=60 for the shorter periods; the runbook runs all three.)
-- SERVER-SIDE COPY (RC-2 fix, see 02-export-priority-window.sql).

\set ON_ERROR_STOP on

-- per-run salt must be set by the runner (fail closed with a clear reason)
DO $$
BEGIN
  IF current_setting('apg.export_salt', true) IS NULL THEN
    RAISE EXCEPTION 'APG-EXPORT-ABORT: apg.export_salt is not set — run through 04-anonymize-and-package.sh or SET it in this session first';
  END IF;
END $$;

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

COPY (
  SELECT
    encode(hmac(t.id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
                                                    AS trade_id,
    t.user_pseudonym,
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
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections ebc ON ebc.id = t.broker_connection_id
  LEFT JOIN trading.apg_export_trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.apg_export_capital_allocations ca ON ca.trade_intent_id = t.trade_intent_id
  WHERE ebc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.status = 'CLOSED'
    AND t.closed_at >= NOW() - (:'days' || ' days')::interval
  ORDER BY t.closed_at ASC
) TO STDOUT WITH (FORMAT csv, HEADER true);
