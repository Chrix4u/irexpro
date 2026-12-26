-- IREX-APG-001 Phase 1: historical trade forensics export (PRODUCTION-RUNNABLE)
-- ** APG-006 SECURITY CLOSURE (2026-12-26 round 2) — scoped + pseudonymized; **
-- ** supersedes the R3-corrected version (which exported raw user_id/trade_id **
-- ** and ran unscoped). Verified against a representative PostgreSQL 17.12 **
-- ** database running the full 98-migration production chain. **
-- Run against the iRexPro PostgreSQL database (read-only; no writes), as the
-- apg_research_export role created by secure-forensics-export/01-create-
-- readonly-role.sql:
--   psql -q "$READONLY_DATABASE_URL" \
--     -v owner_user_ids="<owner-uuid>[,<owner2-uuid>...]" \
--     -f scripts/apg/trade-forensics-export.sql -o trade-forensics.csv
--
-- Scope: closed AI trades on AUTHORIZED cTrader-family connections (DEMO +
-- LIVE) with initial risk, entry lineage and broker-observed path telemetry.
-- BUY positions are liquidated at the BID; the broker's net unrealisedPnL mark
-- already embeds the exit-side price, so no cost is double-counted here.
-- SECURITY CLOSURE (SC-1..SC-3): restricted scope-filtered views only;
-- mandatory owner_user_ids guard (identical to the ati1/apg4/02/03 exports);
-- trade_id and user_id are HMAC-pseudonymized (64 hex) with the session salt —
-- this legacy export no longer emits ANY raw identifier.
--
-- R3 corrections (same family as the ATI-001/APG-004 exports):
--   RC-1  multi-line `\copy (` is not parseable by psql (meta-commands end at
--         the first newline) — replaced with the equivalent SQL COPY, which
--         spans lines natively. CSV quoting is RFC-4180-safe (no JSON-escaping
--         concern; that defect class applies to the JSONL exports).
--   RC-2  `broker_connections` is in the `broker` schema — now qualified via
--         the allow-listed identity view trading.apg_export_broker_connections
--         (created by scripts/apg/secure-forensics-export/01-create-readonly-role.sql).
--   RC-3  `trading_trade_intents` — no such table; the real table is
--         trading.trade_intents.
--   RC-4  `capital_allocations ca ON ca.trade_id = t.id` — the column does not
--         exist; the ledger keys on trade_intent_id (UNIQUE).
--   RC-5  ON_ERROR_STOP now set (fail loudly instead of cascading).

\set ON_ERROR_STOP on

-- Session GUC for the pseudonyms (per-run value via -v export_salt if set).
\if :{?export_salt}
SET apg.export_salt = :'export_salt';
\else
SET apg.export_salt = 'apg1-trade-forensics-export';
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

COPY (
  SELECT
    -- SC-3: pseudonymized identifiers (raw ids never leave the database)
    encode(hmac(t.id::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
                                                    AS trade_id,
    t.user_pseudonym,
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
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  LEFT JOIN trading.apg_export_trade_intents ti ON ti.id = t.trade_intent_id
  LEFT JOIN trading.apg_export_capital_allocations ca ON ca.trade_intent_id = t.trade_intent_id
  WHERE t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    -- 90-day window ending at execution time; shrink for 60/30-day runs.
    AND t.closed_at >= NOW() - interval '90 days'
  ORDER BY t.closed_at ASC
) TO STDOUT WITH (FORMAT csv, HEADER true);
