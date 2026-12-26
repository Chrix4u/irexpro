-- IREX-APG-006 SECURITY CLOSURE — Export-scope registration (OPERATOR).
-- Registers / revokes / lists the broker connections authorized for research
-- export. Run AFTER 01-create-readonly-role.sql (which creates the table).
--
-- Modes (psql variables; no inner quotes on uuids — :'var' quotes itself):
--   LIST (default, read-only):
--     psql "$ADMIN_DATABASE_URL" -f 01a-register-export-scope.sql
--   REGISTER / RE-AUTHORIZE (upsert; un-revokes):
--     psql "$ADMIN_DATABASE_URL" -v conn_id=<uuid> -v owner_user_id=<uuid> \
--          -v reason="APG-006 actual-trade export" \
--          [-v expires_at="2027-01-31T00:00:00Z"] \
--          -f 01a-register-export-scope.sql
--   REVOKE:
--     psql "$ADMIN_DATABASE_URL" -v conn_id=<uuid> -v revoke=1 \
--          -f 01a-register-export-scope.sql
--
-- Safety: registration REFUSES if owner_user_id does not actually own the
-- broker connection (owner consistency enforced at write time; the export
-- guard re-checks it at read time against the salted pseudonyms).
-- Run SINGLE-TRANSACTION (-1) so a failed owner-consistency check rolls the
-- registration back atomically:
--   psql ... -1 -v conn_id=... -v owner_user_id=... -f 01a-register-export-scope.sql

\set ON_ERROR_STOP on

-- optional -v expires_at; default to '' (no expiry) when not provided
\if :{?expires_at}
\else
\set expires_at ''
\endif

\if :{?conn_id}
  \if :{?revoke}
    -- ── REVOKE: close this connection's export authorization ─────────────
    UPDATE trading.apg_research_export_scope
       SET revoked_at = now()
     WHERE broker_connection_id = :'conn_id'::uuid
       AND revoked_at IS NULL;
    \echo 'revoked (or already revoked):' :'conn_id'
  \else
    -- ── REGISTER / RE-AUTHORIZE (upsert) ─────────────────────────────────
    \if :{?owner_user_id}
    \else
      \warn 'APG-SCOPE-ABORT: registration requires -v owner_user_id=<uuid> (the user who owns the connection) and -v reason=<text>'
      DO $$ BEGIN RAISE EXCEPTION 'APG-SCOPE-ABORT: owner_user_id missing'; END $$;
    \endif
    \if :{?reason}
    \else
      \warn 'APG-SCOPE-ABORT: registration requires -v reason=<text> (audit trail)'
      DO $$ BEGIN RAISE EXCEPTION 'APG-SCOPE-ABORT: reason missing'; END $$;
    \endif
    INSERT INTO trading.apg_research_export_scope
      (owner_user_id, broker_connection_id, authorized_by, reason, expires_at)
    VALUES
      (:'owner_user_id'::uuid, :'conn_id'::uuid, current_user, :'reason',
       NULLIF(:'expires_at', '')::timestamptz)
    ON CONFLICT (broker_connection_id) DO UPDATE SET
      owner_user_id   = EXCLUDED.owner_user_id,
      authorized_by   = EXCLUDED.authorized_by,
      authorized_at   = now(),
      expires_at      = EXCLUDED.expires_at,
      revoked_at      = NULL,
      reason          = EXCLUDED.reason;
    \echo 'registered:' :'conn_id' 'for owner' :'owner_user_id'
  \endif
\else
  -- ── LIST: the full scope state (audit view) ────────────────────────────
  SELECT s.broker_connection_id,
         s.owner_user_id,
         bc.account_type,
         bc.broker_id,
         bc.status,
         s.authorized_by,
         s.authorized_at,
         s.expires_at,
         s.revoked_at,
         (s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
          AND bc.deleted_at IS NULL) AS currently_active,
         s.reason
  FROM trading.apg_research_export_scope s
  JOIN broker.broker_connections bc ON bc.id = s.broker_connection_id
  ORDER BY s.revoked_at NULLS LAST, s.authorized_at;
\endif

-- Owner-consistency gate: every ACTIVE registration must declare the real
-- owner of its connection (fail loudly at registration time, not export time).
DO $$
DECLARE bad int;
BEGIN
  SELECT count(*) INTO bad
  FROM trading.apg_research_export_scope s
  JOIN broker.broker_connections bc ON bc.id = s.broker_connection_id
  WHERE bc.user_id <> s.owner_user_id;
  IF bad > 0 THEN
    RAISE EXCEPTION 'APG-SCOPE-ABORT: % registration(s) declare an owner_user_id that does not own the broker connection', bad;
  END IF;
END $$;
