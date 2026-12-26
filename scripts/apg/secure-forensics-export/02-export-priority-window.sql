-- IREX-APG-002 §4 — PRIORITY WINDOW EXPORT: 21–22 December 2026 (UTC).
-- ** APG-006 SECURITY CLOSURE (2026-12-26 round 2) — scoped + pseudonymized **
--
-- Exports the trade-lifecycle evidence for positions opened or closed on
-- 21–22 Dec 2026, ALL statuses (OPEN positions are lifecycle evidence too),
-- ANONYMIZED at source:
--   - user_id -> keyed pseudonym (HMAC-SHA256, per-run salt)
--   - trade_id -> keyed pseudonym (HMAC-SHA256, same salt; stable WITHIN the
--     run — position-grouped training still works, raw ids never leave the DB)
--   - broker_connection_id -> omitted (only account_type + broker_id remain)
--   - no credentials, tokens, emails, names or payment data are selected
--
-- SECURITY CLOSURE (SC-1..SC-3):
--   SC-1  reads ONLY the restricted views (scope-filtered through
--         trading.apg_research_export_scope) and REFUSES to run without
--         -v owner_user_ids, with an empty scope, or on an owner mismatch.
--   SC-2  identical scope restrictions as every other export in the family.
--   SC-3  trade_id pseudonymized (64 hex).
--   Fixes carried: trading.trade_intents (was unqualified `trading_trade_intents`)
--   and capital_allocations joins keyed on trade_intent_id (was nonexistent
--   ca.trade_id) — the same RC-3 defect family corrected in the R3 exports.
--
-- Operator usage (session must SET the per-run export salt FIRST — the
-- 04-anonymize-and-package.sh runner does this; see RUNBOOK.md):
--   psql "$EXPORT_DATABASE_URL" -v owner_user_ids="<owner-uuid>" \
--     -f 02-export-priority-window.sql -o apg002-priority-20261221-22-trades.csv
--   psql "$EXPORT_DATABASE_URL" -v owner_user_ids="<owner-uuid>" -v checkpoints=1 \
--     -f 02-export-priority-window.sql -o apg002-priority-20261221-22-checkpoints.csv
-- (-v checkpoints=1 selects the SECOND statement; the default emits only the
--  trade lifecycle rows — two server-side COPY streams must never share one
--  output file)
--
-- NOTE both statements use SERVER-SIDE COPY ... TO STDOUT (streamed through
-- psql to the -o file/stdout). The R2-era multi-line `\copy (` form is not
-- parseable by psql (RC-2) — this file was corrected in the APG-006 security
-- closure together with the join defects (trading.trade_intents /
-- ca.trade_intent_id, the RC-3 family).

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

-- ── Statement 1: trade lifecycle rows (DEFAULT — suppressed by -v checkpoints=1)
\if :{?checkpoints}
\else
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
    AND (
      t.opened_at >= '2026-12-21T00:00:00Z' AND t.opened_at < '2026-12-23T00:00:00Z'
      OR t.closed_at >= '2026-12-21T00:00:00Z' AND t.closed_at < '2026-12-23T00:00:00Z'
    )
  ORDER BY t.opened_at ASC
) TO STDOUT WITH (FORMAT csv, HEADER true);
\endif

-- ── Statement 2: checkpoint lifecycle observations (5/10/15/30/60/120/240m)
-- Selected by -v checkpoints=1 (own output file — never mixed with the
-- trade rows above).
\if :{?checkpoints}
COPY (
  SELECT
    encode(hmac(o.trade_id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
                                                    AS trade_id,
    o.user_pseudonym,
    o.artifact,
    o.checkpoint_minutes,
    o.checkpoint_at,
    o.state,
    o.reason,
    o.probability,
    o.current_r,
    o.eligible_profit_state,
    o.action
  FROM trading.apg_export_post_entry_shadow_observations o
  JOIN trading.apg_export_trades t ON t.id = o.trade_id
  JOIN trading.apg_export_broker_connections ebc ON ebc.id = t.broker_connection_id
  WHERE ebc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.opened_at >= '2026-12-01T00:00:00Z'
  ORDER BY o.trade_id, o.checkpoint_minutes ASC
) TO STDOUT WITH (FORMAT csv, HEADER true);
\endif
