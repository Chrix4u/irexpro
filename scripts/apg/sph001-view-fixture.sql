-- IREX-SPH-001 — deterministic adversarial fixture for the scoped SHADOW
-- ledger views (06-register-shadow-ledger-views.sql) and the owner-scoped
-- incident export (sph001-incident-export.sql). TEST DATA ONLY: fixed UUIDs,
-- disposable representative database, no production rows.
--
-- Positive set (MUST be visible):
--   owner A / CONN_DEMO (DEMO, registered, active, window Dec 1-20)
--     + TRADE_POS_DEMO (CLOSED in window) + f6b/sph ledger rows
--   owner A / CONN_LIVE (LIVE, registered, active, window Dec 1-20)
--     + TRADE_POS_LIVE (CLOSED in window) + f6b/sph/APG rows + M1 candles
--
-- Adversarial set (MUST be invisible through every view):
--   expired registration, revoked registration, missing data window,
--   closed_at before the window, closed_at after the window, OPEN trade,
--   transferred connection owner, soft-deleted connection, foreign user's
--   connection, foreign-user ledger identity, mismatched ledger connection,
--   mismatched ledger account type.
--
-- Idempotent: truncates only fixture-owned rows (fixed trade/user ids in the
-- 1111.../1000.../a000.../b000... ranges) and rebuilds them.

\set ON_ERROR_STOP on

BEGIN;

-- ── users ────────────────────────────────────────────────────────────────
INSERT INTO identity.users (id, password_hash, status, mfa_enabled, session_version, failed_login_attempts)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'x', 'ACTIVE', false, 1, 0),
  ('22222222-2222-4222-8222-222222222222', 'x', 'ACTIVE', false, 1, 0)
ON CONFLICT (id) DO NOTHING;

-- ── broker connections ───────────────────────────────────────────────────
INSERT INTO broker.broker_connections
  (id, user_id, broker_id, broker_name, account_id, account_type, status,
   demo_validated, created_at, updated_at, deleted_at, live_trading_enabled)
VALUES
  ('a0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'ctrader', 'cTrader', 'demo-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false),
  ('a0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'pepperstone-ctrader', 'Pepperstone cTrader', 'live-acct', 'LIVE', 'CONNECTED', true, now(), now(), NULL, true),
  ('a0000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'ctrader', 'cTrader', 'expired-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false),
  ('a0000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 'ctrader', 'cTrader', 'revoked-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false),
  ('a0000000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', 'ctrader', 'cTrader', 'nowindow-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false),
  ('a0000000-0000-4000-8000-000000000006', '22222222-2222-4222-8222-222222222222', 'ctrader', 'cTrader', 'transferred-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false),
  ('a0000000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111', 'ctrader', 'cTrader', 'deleted-acct', 'DEMO', 'CONNECTED', true, now(), now(), now(), false),
  ('b0000000-0000-4000-8000-000000000009', '22222222-2222-4222-8222-222222222222', 'ctrader', 'cTrader', 'foreign-acct', 'DEMO', 'CONNECTED', true, now(), now(), NULL, false)
ON CONFLICT (id) DO UPDATE
  SET user_id = EXCLUDED.user_id, deleted_at = EXCLUDED.deleted_at, updated_at = now();

-- ── export-scope registrations (fixture-owned rows; 01a is the operator
--    path, direct inserts here deliberately include the ILLEGAL states the
--    adversarial battery must catch: missing window, expired, revoked) ────
DELETE FROM trading.apg_research_export_scope WHERE broker_connection_id::text LIKE 'a0000000-%' OR broker_connection_id::text LIKE 'b0000000-%';
INSERT INTO trading.apg_research_export_scope
  (owner_user_id, broker_connection_id, authorized_by, authorized_at, reason, expires_at, revoked_at, data_from, data_to)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fixture', '2026-12-01T00:00:00Z', 'sph001 adversarial fixture', NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'fixture', '2026-12-01T00:00:00Z', 'sph001 adversarial fixture', '2099-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000003', 'fixture', '2019-01-01T00:00:00Z', 'expired registration (authorized long ago, expired since)', '2020-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000004', 'fixture', '2026-12-01T00:00:00Z', 'revoked registration', NULL, '2026-12-05T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000005', 'fixture', '2026-12-01T00:00:00Z', 'missing data window', NULL, NULL, NULL, NULL),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000006', 'fixture', '2026-12-01T00:00:00Z', 'connection later transferred to owner B', NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000007', 'fixture', '2026-12-01T00:00:00Z', 'connection later soft-deleted', NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z');

-- ── trades (positive + adversarial) ─────────────────────────────────────
DELETE FROM trading.trades WHERE id::text LIKE '10000000-0000-4000-8000-%';
INSERT INTO trading.trades
  (id, user_id, broker_connection_id, idempotency_key, instrument, direction,
   lot_size, requested_entry_price, fill_price, stop_loss, take_profit,
   status, exit_price, close_reason, realised_pnl, commission, swap,
   opened_at, closed_at, created_at, updated_at, account_currency,
   max_favorable_pnl, max_adverse_pnl, profit_giveback, path_observation_count)
VALUES
  -- positive: DEMO trade CLOSED in window
  ('10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fx-pos-demo', 'AUDUSD', 'BUY', 0.01, 0.65100, 0.65100, 0.64950, 0.65400, 'CLOSED', 0.64950, 'STOP_LOSS', -0.57, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T09:21:00Z', now(), now(), 'USD', 0.56, -0.05, 1.13, 24),
  -- positive: LIVE trade CLOSED in window (the incident-shaped trade)
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'fx-pos-live', 'EURUSD', 'BUY', 0.01, 1.04300, 1.04300, 1.04150, 1.04600, 'CLOSED', 1.04150, 'STOP_LOSS', -0.51, 0.06, 0, '2026-12-10T10:00:00Z', '2026-12-10T10:18:00Z', now(), now(), 'USD', 0.72, -0.04, 1.23, 22),
  -- positive: second DEMO trade CLOSED in window (identity-mismatch host)
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fx-pos-demo2', 'AUDUSD', 'BUY', 0.01, 0.65100, 0.65100, 0.64950, 0.65400, 'CLOSED', 0.64950, 'STOP_LOSS', -0.40, 0.06, 0, '2026-12-11T09:00:00Z', '2026-12-11T09:15:00Z', now(), now(), 'USD', 0.30, -0.05, 0.70, 15),
  -- adversarial: closed BEFORE the window
  ('10000000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fx-out-before', 'AUDUSD', 'BUY', 0.01, NULL, 0.65100, NULL, NULL, 'CLOSED', 0.64950, 'STOP_LOSS', -0.50, 0.06, 0, '2026-11-29T09:00:00Z', '2026-11-30T09:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: closed AFTER the window
  ('10000000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fx-out-after', 'AUDUSD', 'BUY', 0.01, NULL, 0.65100, NULL, NULL, 'CLOSED', 0.64950, 'STOP_LOSS', -0.50, 0.06, 0, '2026-12-20T09:00:00Z', '2026-12-21T09:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: still OPEN (never CLOSED)
  ('10000000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'fx-open', 'AUDUSD', 'BUY', 0.01, NULL, 0.65100, NULL, NULL, 'OPEN', NULL, NULL, NULL, NULL, NULL, '2026-12-10T09:00:00Z', NULL, now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the EXPIRED registration
  ('10000000-0000-4000-8000-000000000014', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000003', 'fx-expired', 'USDJPY', 'BUY', 0.01, NULL, 151.20, NULL, NULL, 'CLOSED', 151.00, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the REVOKED registration
  ('10000000-0000-4000-8000-000000000015', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000004', 'fx-revoked', 'USDJPY', 'BUY', 0.01, NULL, 151.20, NULL, NULL, 'CLOSED', 151.00, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the MISSING-WINDOW registration
  ('10000000-0000-4000-8000-000000000016', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000005', 'fx-nowindow', 'USDCHF', 'BUY', 0.01, NULL, 0.89200, NULL, NULL, 'CLOSED', 0.89050, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the TRANSFERRED connection (registered to A, now owned by B)
  ('10000000-0000-4000-8000-000000000017', '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000006', 'fx-transferred', 'GBPUSD', 'BUY', 0.01, NULL, 1.26500, NULL, NULL, 'CLOSED', 1.26350, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the SOFT-DELETED connection
  ('10000000-0000-4000-8000-000000000018', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000007', 'fx-deleted', 'GBPUSD', 'BUY', 0.01, NULL, 1.26500, NULL, NULL, 'CLOSED', 1.26350, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL),
  -- adversarial: on the FOREIGN user's unregistered connection
  ('10000000-0000-4000-8000-000000000019', '22222222-2222-4222-8222-222222222222', 'b0000000-0000-4000-8000-000000000009', 'fx-foreign', 'EURUSD', 'BUY', 0.01, NULL, 1.04300, NULL, NULL, 'CLOSED', 1.04150, 'STOP_LOSS', -0.30, 0.06, 0, '2026-12-10T09:00:00Z', '2026-12-10T10:00:00Z', now(), now(), 'USD', NULL, NULL, NULL, NULL);

-- ── F6B SHADOW ledger rows ───────────────────────────────────────────────
DELETE FROM trading.f6b_shadow_evidence WHERE trade_id::text LIKE '10000000-0000-4000-8000-%';
INSERT INTO trading.f6b_shadow_evidence
  (trade_id, user_id, broker_connection_id, account_type, phase, payload, observed_at)
VALUES
  -- positive rows (visible)
  ('10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'F6B', '{"reason":"ATR_TRAIL_CONF_3","mark":null}', '2026-12-10T09:17:00Z'),
  ('10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'C15_REF', '{"reason":"ATR_TRAIL_CONF_1","mark":null}', '2026-12-10T09:15:00Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'LIVE', 'F6B', '{"reason":"ATR_TRAIL_CONF_3","mark":{"netPnl":0.11}}', '2026-12-10T10:17:00Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'LIVE', 'C15_REF', '{"reason":"ATR_TRAIL_CONF_1","mark":{"netPnl":0.46}}', '2026-12-10T10:15:00Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'F6B', '{"reason":"ATR_TRAIL_CONF_2","mark":null}', '2026-12-11T09:12:00Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'C15_REF', '{"reason":"ATR_TRAIL_CONF_1","mark":null}', '2026-12-11T09:10:00Z'),
  -- adversarial: out-of-window / OPEN / expired / revoked / no-window /
  -- transferred / deleted / foreign trades (all must be invisible)
  ('10000000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'F6B', '{"reason":"X"}', '2026-11-30T09:00:00Z'),
  ('10000000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-21T09:00:00Z'),
  ('10000000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:05:00Z'),
  ('10000000-0000-4000-8000-000000000014', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000003', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000015', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000004', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000016', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000005', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000017', '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000006', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000018', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000007', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000019', '22222222-2222-4222-8222-222222222222', 'b0000000-0000-4000-8000-000000000009', 'DEMO', 'F6B', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  -- adversarial: identity/account mismatches on the POSITIVE trades
  ('10000000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'ADMISSION', '{"reason":"FOREIGN_LEDGER_USER"}', '2026-12-10T09:01:00Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'ADMISSION', '{"reason":"MISMATCHED_LEDGER_CONNECTION"}', '2026-12-10T10:02:00Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'LIVE', 'ADMISSION', '{"reason":"ACCOUNT_TYPE_MISMATCH"}', '2026-12-11T09:01:00Z');

-- ── SPH SHADOW ledger rows (same shape as F6B) ───────────────────────────
DELETE FROM trading.sph_shadow_evidence WHERE trade_id::text LIKE '10000000-0000-4000-8000-%';
INSERT INTO trading.sph_shadow_evidence
  (trade_id, user_id, broker_connection_id, account_type, phase, decision_at, payload, observed_at)
VALUES
  ('10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'ADMISSION', '2026-12-10T09:00:30Z', '{"phase":"ADMISSION"}', '2026-12-10T09:00:30Z'),
  ('10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'TERMINAL', '2026-12-10T09:20:30Z', '{"phase":"TERMINAL"}', '2026-12-10T09:20:30Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'LIVE', 'ADMISSION', '2026-12-10T10:00:30Z', '{"phase":"ADMISSION"}', '2026-12-10T10:00:30Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'LIVE', 'TERMINAL', '2026-12-10T10:17:30Z', '{"phase":"TERMINAL"}', '2026-12-10T10:17:30Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'ADMISSION', '2026-12-11T09:00:30Z', '{"phase":"ADMISSION"}', '2026-12-11T09:00:30Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'TERMINAL', '2026-12-11T09:14:30Z', '{"phase":"TERMINAL"}', '2026-12-11T09:14:30Z'),
  -- adversarial mirrors of the F6B set
  ('10000000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'DECISION', '2026-11-30T09:00:00Z', '{"reason":"X"}', '2026-11-30T09:00:00Z'),
  ('10000000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'DECISION', '2026-12-21T09:00:00Z', '{"reason":"X"}', '2026-12-21T09:00:00Z'),
  ('10000000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'DEMO', 'DECISION', '2026-12-10T09:05:00Z', '{"reason":"X"}', '2026-12-10T09:05:00Z'),
  ('10000000-0000-4000-8000-000000000014', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000003', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000015', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000004', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000016', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000005', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000017', '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000006', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000018', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000007', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000019', '22222222-2222-4222-8222-222222222222', 'b0000000-0000-4000-8000-000000000009', 'DEMO', 'DECISION', '2026-12-10T09:50:00Z', '{"reason":"X"}', '2026-12-10T09:50:00Z'),
  ('10000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000002', 'LIVE', 'DECISION', '2026-12-10T10:05:00Z', '{"reason":"FOREIGN_LEDGER_USER"}', '2026-12-10T10:05:00Z'),
  ('10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'LIVE', 'DECISION', '2026-12-10T10:06:00Z', '{"reason":"MISMATCHED_LEDGER_CONNECTION"}', '2026-12-10T10:06:00Z'),
  ('10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'LIVE', 'DECISION', '2026-12-11T09:05:00Z', '{"reason":"ACCOUNT_TYPE_MISMATCH"}', '2026-12-11T09:05:00Z');

-- ── APG decision evidence for the positive LIVE trade (e2e export) ──────
DELETE FROM trading.apg_decision_evidence WHERE trade_id::text LIKE '10000000-0000-4000-8000-%';
INSERT INTO trading.apg_decision_evidence
  (id, decision_id, position_id, trade_id, user_id, account_key, account_type,
   account_currency, broker_id, instrument, feature_schema_version, features,
   lifecycle_state, situation_class, recovery_probabilities, selected_action,
   reason_codes, operating_mode, execution_status, tick_observed_at)
VALUES
  ('20000000-0000-4000-8000-000000000001', 'fx-dec-1', 'fx-pos-1', '10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'fixture:demo', 'LIVE', 'USD', 'pepperstone-ctrader', 'EURUSD', 'v1', '{}'::jsonb, '"HOLDING"'::jsonb, 'GIVEBACK_RISK', '{}'::jsonb, 'CLOSE_EVERYTHING', '["APG4_C15_TRAIL"]', 'SHADOW', 'SHADOW_PROPOSAL', '2026-12-10T10:05:00Z'),
  ('20000000-0000-4000-8000-000000000002', 'fx-dec-2', 'fx-pos-1', '10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'fixture:demo', 'LIVE', 'USD', 'pepperstone-ctrader', 'EURUSD', 'v1', '{}'::jsonb, '"HOLDING"'::jsonb, 'THESIS_INVALIDATION', '{}'::jsonb, 'HOLD', '["THESIS_HOLD"]', 'SHADOW', 'SHADOW_PROPOSAL', '2026-12-10T10:10:00Z');

-- ── M1 candles for the positive LIVE trade (post-entry 240-minute window)
DELETE FROM market_data.provider_quote_candles WHERE connection_id = 'a0000000-0000-4000-8000-000000000002' AND instrument = 'EURUSD' AND timeframe = 'M1';
INSERT INTO market_data.provider_quote_candles
  (connection_id, instrument, timeframe, bucket_time, open, high, low, close,
   bid_close, ask_close, spread_close, sample_count, source,
   first_sample_at, last_sample_at,
   positive_quote_sample_count, last_quote_sample_at,
   last_positive_bid, last_positive_ask, last_positive_spread, last_positive_sample_at)
SELECT
  'a0000000-0000-4000-8000-000000000002', 'EURUSD', 'M1',
  '2026-12-10T10:00:00Z'::timestamptz + (n || ' minutes')::interval,
  1.0430, 1.0435, 1.0428, 1.0432, 1.0431, 1.0433, 0.0002, 30, 'ctrader-broker-native',
  '2026-12-10T10:00:00Z'::timestamptz + (n || ' minutes')::interval,
  '2026-12-10T10:00:00Z'::timestamptz + (n || ' minutes')::interval + interval '50 seconds',
  30,
  '2026-12-10T10:00:00Z'::timestamptz + (n || ' minutes')::interval + interval '50 seconds',
  1.0431, 1.0433, 0.0002,
  '2026-12-10T10:00:00Z'::timestamptz + (n || ' minutes')::interval + interval '50 seconds'
FROM generate_series(1, 30) AS n;

COMMIT;
