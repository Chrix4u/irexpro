-- IREX-SPH-001 assignment 2 — owner-scoped LIVE incident export (OPERATOR
-- EXECUTES, READ-ONLY). Reproduces the 2026-12-29 verified LIVE incidents
-- from the authorized export scope: trade admission + realized exit + path
-- telemetry, the APG shadow decision evidence for the trade, the F6B/SPH
-- forward-shadow ledger rows (after 06-register-shadow-ledger-views), and
-- the broker-native M1 candle coverage over the incident window.
--
-- REVIEW-REMEDIATED (PR #1104 architect review findings 4 + 5):
--   * the APG evidence block now reads the ACTUAL restricted-view contract
--     (situation_class / selected_action / reason_codes / operating_mode /
--     execution_status) instead of the nonexistent action/reason/decision
--     columns; the quote-candle block no longer references the nonexistent
--     sample_count column (the candle view is column-minimal by design);
--   * the incident trade ids arrive as a RAW comma-separated list through
--     the apg.trade_ids GUC and are parsed + validated as uuid[] inside a
--     fail-closed DO block (no SQL literal interpolation, no inner quotes);
--   * the export fails closed when any requested incident trade is missing
--     from the authorized scope (or duplicated) — a partial incident export
--     is never silently produced;
--   * NO production trade/position identifiers are tracked in this file:
--     the operator supplies the two incident trade UUIDs from the authorized
--     private evidence (the repository never stores them).
--
-- SECURITY POSTURE (identical to ati1-actual-trade-forensics-export.sql):
--   * reads ONLY the restricted views created by 01-create-readonly-role.sql
--     (+ this package's 06-register-shadow-ledger-views.sql for the F6B/SPH
--     research ledgers); every row is filtered through
--     trading.apg_research_export_scope (owner-registered connections);
--   * MANDATORY -v owner_user_ids=<uuid[,uuid...]>; every in-scope
--     connection must belong to one of those owners (salted pseudonyms);
--     empty scope or a foreign-owner connection is a hard refusal;
--   * the export is keyed to the incident TRADE UUIDS supplied by the
--     operator via -v trade_ids (raw comma-separated, NO inner quotes);
--     no broad window scan;
--   * read-only: no writes, no settings, no orders; evidence ledgers are
--     append-only and are only read here.
--
-- Usage (MODE 1 — explicit output path; summary → stderr):
--   psql -q "$READONLY_DATABASE_URL" \
--     -v owner_user_ids="<owner-uuid>" \
--     -v trade_ids="<incident-trade-uuid-1>,<incident-trade-uuid-2>" \
--     -v out_path=/tmp/sph001-incident-export.jsonl \
--     -f scripts/apg/secure-forensics-export/sph001-incident-export.sql
--
-- MODE 2: omit out_path and redirect stdout (> file). Summary always → stderr.

\set ON_ERROR_STOP on
\pset pager off

-- SC-3: pseudonym salt — per-run value via -v export_salt (recommended) or
-- the deterministic default (stable lifecycle ids across runs).
\if :{?export_salt}
SET apg.export_salt = :'export_salt';
\else
SET apg.export_salt = 'sph001-incident-export';
\endif

\if :{?owner_user_ids}
\else
\warn 'SPH001-EXPORT-FATAL: -v owner_user_ids=<uuid[,uuid...]> is MANDATORY'
DO $$ BEGIN RAISE EXCEPTION 'SPH001-EXPORT-ABORT: owner scope variable missing'; END $$;
\endif
SET apg.owner_user_ids = :'owner_user_ids';

\if :{?trade_ids}
\else
\warn 'SPH001-EXPORT-FATAL: -v trade_ids=<uuid[,uuid...]> is MANDATORY (raw comma-separated, no inner quotes)'
DO $$ BEGIN RAISE EXCEPTION 'SPH001-EXPORT-ABORT: incident trade ids variable missing'; END $$;
\endif
-- Raw string carrier only: parsing/validation happens in the DO blocks
-- below (fail closed on anything that is not a well-formed uuid list).
SET apg.trade_ids = :'trade_ids';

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

-- Parse + validate the incident trade id list, then fail closed unless the
-- authorized scope resolves EVERY requested incident trade exactly once.
DO $$
DECLARE
  raw     text   := current_setting('apg.trade_ids');
  ids     uuid[];
  n_req   int;
  n_found int;
  missing text;
BEGIN
  ids := ARRAY(SELECT trim(x) FROM unnest(string_to_array(raw, ',')) AS x WHERE trim(x) <> '');
  IF array_length(ids, 1) IS NULL THEN
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: trade_ids is empty — incident scoping is mandatory';
  END IF;
  -- Cast-validated uuid list (any malformed entry raises here, fail closed).
  ids := ARRAY(SELECT x::uuid FROM unnest(ids) AS x);
  n_req := array_length(ids, 1);
  IF (SELECT count(DISTINCT u) FROM unnest(ids) AS u) <> n_req THEN
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: duplicate entry in trade_ids — refusing';
  END IF;
  SELECT count(*) INTO n_found
  FROM trading.apg_export_trades t
  WHERE t.id = ANY (ids);
  IF n_found <> n_req THEN
    SELECT string_agg(u::text, ',') INTO missing
    FROM unnest(ids) AS u
    WHERE NOT EXISTS (SELECT 1 FROM trading.apg_export_trades t WHERE t.id = u);
    RAISE EXCEPTION 'SPH001-EXPORT-ABORT: % of % requested incident trade(s) are missing from the authorized export scope (missing: %) — register the owner connections/data window or re-check the ids; partial incident exports are refused', n_req - n_found, n_req, COALESCE(missing, 'n/a');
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
       count(*) FILTER (WHERE f6b_evidence_count > 0) AS with_f6b_evidence,
       count(*) FILTER (WHERE sph_evidence_count > 0) AS with_sph_evidence
FROM (
  SELECT t.id, bc.account_type,
         (SELECT count(*) FROM trading.apg_export_apg_decision_evidence d WHERE d.trade_id = t.id) AS apg_evidence_count,
         (SELECT count(*) FROM trading.apg_export_ati_decision_evidence d WHERE d.trade_id = t.id) AS ati_evidence_count,
         (SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence f WHERE f.trade_id = t.id)  AS f6b_evidence_count,
         (SELECT count(*) FROM trading.apg_export_sph_shadow_evidence e WHERE e.trade_id = t.id) AS sph_evidence_count
  FROM trading.apg_export_trades t
  JOIN trading.apg_export_broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.id = ANY (ARRAY(SELECT x::uuid FROM unnest(string_to_array(current_setting('apg.trade_ids'), ',')) AS s(x) WHERE trim(s.x) <> ''))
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
        'situationClass', d.situation_class,
        'selectedAction', d.selected_action,
        'reasonCodes', d.reason_codes,
        'operatingMode', d.operating_mode,
        'executionStatus', d.execution_status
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
  'sphShadowEvidence', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
        'phase', e.phase,
        'decisionAt', to_char(e.decision_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'payload', trading.apg_redact_jsonb(e.payload)
      ) ORDER BY e.decision_at)
    FROM trading.apg_export_sph_shadow_evidence e WHERE e.trade_id = t.id), '[]'::jsonb),
  'candles', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
        't', to_char(c.bucket_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'o', c.open, 'h', c.high, 'l', c.low, 'c', c.close,
        'spreadClose', c.spread_close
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
WHERE t.id = ANY (ARRAY(SELECT x::uuid FROM unnest(string_to_array(current_setting('apg.trade_ids'), ',')) AS s(x) WHERE trim(s.x) <> ''));
\o
