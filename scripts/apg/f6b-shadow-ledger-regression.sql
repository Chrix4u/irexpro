-- Runs only on the disposable hosted PostgreSQL integration service. No customer rows.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE
  t uuid := '00000000-0000-4000-8000-000000000001';
  u uuid := '00000000-0000-4000-8000-000000000002';
  c uuid := '00000000-0000-4000-8000-000000000003';
BEGIN
  INSERT INTO trading.f6b_shadow_evidence (trade_id,user_id,broker_connection_id,account_type,phase,payload,observed_at)
  VALUES (t,u,c,'DEMO','ADMISSION','{}',now()), (t,u,c,'DEMO','F6B','{"mark":null}',now()), (t,u,c,'DEMO','C15_REF','{"mark":null}',now());
  INSERT INTO trading.f6b_shadow_evidence (trade_id,user_id,broker_connection_id,account_type,phase,payload,observed_at)
  VALUES (t,u,c,'DEMO','F6B','{"duplicate":true}',now()) ON CONFLICT (trade_id,phase) DO NOTHING;
  IF (SELECT count(*) FROM trading.f6b_shadow_evidence WHERE trade_id=t) <> 3 THEN
    RAISE EXCEPTION 'F6B uniqueness failed';
  END IF;
  BEGIN
    INSERT INTO trading.f6b_shadow_evidence (trade_id,user_id,broker_connection_id,account_type,phase,operating_mode,payload,observed_at)
    VALUES ('00000000-0000-4000-8000-000000000004',u,c,'LIVE','F6B','LIVE','{}',now());
    RAISE EXCEPTION USING ERRCODE='XX000', MESSAGE='F6B live mode unexpectedly accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE trading.f6b_shadow_evidence SET payload='{}' WHERE trade_id=t;
    RAISE EXCEPTION USING ERRCODE='XX000', MESSAGE='F6B update unexpectedly accepted';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  BEGIN
    DELETE FROM trading.f6b_shadow_evidence WHERE trade_id=t;
    RAISE EXCEPTION USING ERRCODE='XX000', MESSAGE='F6B delete unexpectedly accepted';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  IF (SELECT count(*) FROM trading.f6b_shadow_evidence WHERE trade_id=t) <> 3 THEN
    RAISE EXCEPTION 'F6B ledger mutated';
  END IF;
END $$;
ROLLBACK;
