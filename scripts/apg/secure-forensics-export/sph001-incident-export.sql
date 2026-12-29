-- IREX-SPH-001 assignment 2 — owner-scoped LIVE incident export (OPERATOR
-- EXECUTES, READ-ONLY). Reproduces the 2026-12-29 verified LIVE incidents
-- (AUDUSD position 691279015 / trade 7a98bd28-bfd4-47f0-a5f7-d226dc6b21cf and
-- EURUSD position 691363058 / trade 668f08ee-6982-4bcb-806f-01759cf58eca)
-- from the authorized export scope: trade admission + realized exit + path
-- telemetry, the complete APG/ATI shadow decision evidence for the trade,
-- the F6B forward-shadow ledger rows (after 06-register-shadow-ledger-views),
-- and the broker-native M1 candle coverage over the incident window.
--
-- SECURITY POSTURE (identical to ati1-actual-trade-forensics-export.sql):
--   * reads ONLY the restricted views created by 01-create-readonly-role.sql
--     (+ this package's 06-register-shadow-ledger-views.sql for the F6B/SPH
--     research ledgers); every row is filtered through
--     trading.apg_research_export_scope (owner-registered connections);
--   * MANDATORY -v owner_user_ids=<uuid[,uuid...]>; every in-scope
--     connection must belong to one of those owners (salted pseudonyms);
--     empty scope or a foreign-owner connection is a hard refusal;
--   * the export is keyed to the two incident TRADE UUIDS, passed via
--     -v trade_ids — no broad window scan;
--   * read-only: no writes, no settings, no orders; evidence ledgers are
--     append-only and are only read here.
--
-- Usage (MODE 1 — explicit output path; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v owner_user_ids="<owner-uuid>" \
--     -v trade_ids="'7a98bd28-bfd4-47f0-a5f7-d226dc6b21cf','668f08ee-6982-4bcb-806f-01759cf58eca'" \
--     -v out_path=/tmp/sph001-incident-export.jsonl \
--     -f scripts/apg/secure-forensics-export/sph001-incident-export.sql
--
-- MODE 2: omit out_path and redirect stdout (> file). Summary always → stderr.
-- NOTE trade_ids need the INNER quotes (interpolated as SQL literals).

\set ON_ERROR_STOP on

\if :{?owner_user_ids}
\else
\warn 'SPH001-EXPORT-FATAL: -v owner_user_ids=<uuid[,uuid...]> is MANDATORY'
DO $$ BEGIN RAISE EXCEPTION 'SPH001-EXPORT-ABORT: owner scope variable missing'; END $$;
\endif
SET apg.owner_user_ids = :'owner_user_ids';

DO $$
DECLARE n int; owners uuid[];
BEGIN
  SELECT count(*) INTO n FROM trading.apg_export_broker_connections;
  IF n = 0 THEN
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: export scope is EMPTY — register the authorized broker connections (01a-register-export-scope.sql)';
  END IF;
  owners := ARRAY(SELECT trim(x)::uuid FROM unnest(string_to_array(current_setting('apg.owner_user_ids'), ',')) AS x WHERE trim(x) <> '');
  IF array_length(owners, 1) IS NULL THEN
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: owner_user_ids is empty — owner scoping is mandatory';
  END IF;
  SELECT count(*) INTO n
  FROM trading.apg_export_broker_connections bc
  WHERE bc.user_pseudonym <> ALL (
    SELECT encode(hmac(o::text, current_setting('apg.export_salt'), 'sha256'), 'hex')
    FROM unnest(owners) AS o);
  IF n > 0 THEN
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: % in-scope broker connection(s) belong to a user outside the owner allow-list — refusing', n;
  END IF;
END $$;

\o |cat >&2
SELECT 'SPH001-INCIDENT-EXPORT-SUMMARY' AS section,
       now()                            AS exported_at,
       (SELECT authorized_connections FROM trading.apg_export_scope_report) AS scope_connections,
       (SELECT authorized_live         FROM trading.apg_export_scope_report) AS scope_live,
       count(*)                         AS incident_trades_found,
       count(*) FILTER (WHERE account_type = 'LIVE') AS incident_trades_live,
       count(*) FILTER (WHERE apg_evidence_count > 0) AS with_apg_evidence,
       count(*) FILTER (WHERE ati_evidence_count = 0) AS with_zero_ati_evidence,
       count(*) FILTER (WHERE f6b_evidence_count > 0) AS with_f6b_evidence
FROM (
  SELECT t.id, bc.account_type,
         (SELECT count(*) FROM trading.apg_export_apg_decision_evidence d WHERE d.trade_id = t.id) AS apg_evidence_count,
         (SELECT count(*) FROM trading.apg_export_ati_decision_evidence d WHERE d.trade_id = t.id) AS ati_evidence_count,
         (SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence f WHERE f.trade_id = t.id)  AS f6b_evidence_count
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.id = ANY (ARRAY[:trade_ids]::uuid[])
) s;
\o

\if :{?out_path}
\o :out_path
\else
\o
\endif
SELECT jsonb_build_object(
  'source', 'SPH001_INCIDENT_EXPORT',
  'lifecycleId', 'actual-' || encode(hmac(t.id::text, current_setting('apg.export_salt'), 'sha256'), 'hex'),
  'instrument', t.instrument,
  'direction', t.direction,
  'lotSize', t.lot_size,
  'accountType', bc.account_type,
  'accountCurrency', t.account_currency,
  'entryPrice', t.fill_price,
  'requestedEntryPrice', t.requested_entry_price,
  'stopLoss', t.stop_loss,
  'takeProfit', t.take_profit,
  'openedAtISO', to_char(t.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'actualClosePrice', t.exit_price,
  'actualClosedAtISO', to_char(t.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'actualRealizedPnl', t.realised_pnl,
  'actualCommission', t.commission,
  'actualSwap', t.swap,
  'closeReason', t.close_reason,
  'telemetryMfePnl', t.max_favorable_pnl,
  'telemetryMaePnl', t.max_adverse_pnl,
  'telemetryGiveback', t.profit_giveback,
  'pathObservationCount', t.path_observation_count,
  'pathPeakObservedAtISO', to_char(t.path_peak_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'apgShadowEvidence', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
        'tickObservedAt', to_char(d.tick_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'mode', d.operating_mode,
        'action', d.action,
        'reason', d.reason,
        'payload', trading.apg_redact_jsonb(d.decision)
      ) ORDER BY d.tick_observed_at)
    FROM trading.apg_export_apg_decision_evidence d WHERE d.trade_id = t.id), '[]'::jsonb),
  'atiEvidenceCount', (SELECT count(*) FROM trading.apg_export_ati_decision_evidence d WHERE d.trade_id = t.id),
  'f6bShadowEvidence', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
        'phase', f.phase,
        'observedAt', to_char(f.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'payload', trading.apg_redact_jsonb(f.payload)
      ) ORDER BY f.observed_at)
    FROM trading.apg_export_f6b_shadow_evidence f WHERE f.trade_id = t.id), '[]'::jsonb),
  'candles', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
        't', to_char(c.bucket_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'o', c.open, 'h', c.high, 'l', c.low, 'c', c.close,
        'spreadClose', c.spread_close, 'sampleCount', c.sample_count
      ) ORDER BY c.bucket_time)
    FROM market_data.apg_export_quote_candles c
    WHERE c.connection_id = t.broker_connection_id
      AND c.instrument = t.instrument
      AND c.timeframe = 'M1'
      AND c.source = 'ctrader-broker-native'
      AND c.bucket_time >= t.opened_at
      AND c.bucket_time < t.opened_at + interval '240 minutes'), '[]'::jsonb)
) AS incident
FROM trading.apg_export_trades t
JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
WHERE t.id = ANY (ARRAY[:trade_ids]::uuid[]);
\o
