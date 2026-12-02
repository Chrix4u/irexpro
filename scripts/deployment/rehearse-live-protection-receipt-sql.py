#!/usr/bin/env python3
"""Emit a transaction-only SQL fixture for the exact receipt DDL/writer/reader.
No real accounts, credentials, application startup or provider operations.
Run only on the named isolated PostgreSQL rehearsal/CI databases.
"""
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parents[2] / "apps/api/src"
migration = (root / "database/migrations/1796245200000-CreateLiveRelativeProtectionReceipts.ts").read_text()
up = migration.split("async down(")[0]
ddl = re.findall(r"await q\.query\(\s*`(.*?)`\s*,?\s*\);", up, re.S)
assert len(ddl) == 3
writer = re.search(r"`(INSERT INTO trading\.live_relative_protection_receipts.*?)`", (root / "modules/execution/orders/order.service.ts").read_text(), re.S).group(1)
reader = re.search(r"`(SELECT r\.receipt,r\.risk_snapshot.*?)`", (root / "modules/execution/reconciliation/live-demo-profit-protection.service.ts").read_text(), re.S).group(1)

def fixture(sql):
    return sql.replace("trading.", "receipt_fixture_trading.").replace("broker.", "receipt_fixture_broker.")

def lit(value):
    return "'" + str(value).replace("'", "''") + "'"

u, c, t, o, a, i = ["00000000-0000-4000-8000-%012d" % n for n in range(1, 7)]
receipt = dict(accountId="1234", symbolId="101", symbolDigits=5, instrument="EURUSD", direction="BUY",
               lotSize="0.1", quote="1.10000", quoteObservedAt="2026-12-02T21:00:00.000Z",
               requestObservedAt="2026-12-02T21:00:00.100Z", modelStopLoss="1.099",
               modelTakeProfit="1.102", relativeStopPoints="100", relativeTargetPoints="200",
               nativeOrderId="301", nativePositionId="401", nativeDealId="201",
               fillPrice="1.1002", filledAt="2026-12-02T21:00:00.200Z", nativeStopLoss="1.0992", nativeTakeProfit="1.1022")
sizing = dict(stopLossDistance="0.001", finalRiskAtStop="10", riskReferenceEntryPrice="1.1",
              contractSize="100000", riskCurrencyConversionRate=None)
write = [o, u, c, 3, "301", "401", "201", json.dumps(receipt), "1234", "EURUSD", "BUY", "0.1", "1.1002", "1.099", "1.102"]
read = [t, u, c, 3, "401", "1234", i, "EURUSD", "BUY", "0.1", "1.1002", "1.099", "1.102"]

print("""BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='15s';
DO $$ BEGIN
 IF current_database() NOT IN ('irexpro_owner_rehearsal','irexpro_risk_concurrency')
 OR (current_database()='irexpro_owner_rehearsal' AND (inet_server_addr() IS NOT NULL OR current_setting('port')<>'55483'))
 THEN RAISE EXCEPTION 'isolated database required'; END IF;
END $$;
CREATE SCHEMA receipt_fixture_trading;
CREATE SCHEMA receipt_fixture_broker;
CREATE TABLE receipt_fixture_broker.broker_connections(
 id uuid PRIMARY KEY,user_id uuid,credential_generation integer,account_id text,account_type text,broker_id text,
 provider_broker_identity text,account_currency text,deleted_at timestamptz,credential_status text,authorization_status text,status text);
CREATE TABLE receipt_fixture_trading.trades(
 id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,trade_intent_id uuid,external_position_id text,external_order_id text,
 instrument text,direction text,lot_size numeric(10,4),fill_price numeric(18,8),stop_loss numeric(18,8),take_profit numeric(18,8),account_currency text,status text);
CREATE TABLE receipt_fixture_trading.orders(
 id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,trade_id uuid,status text,order_kind text,provider_order_id text,provider_position_id text,
 instrument text,direction text,requested_quantity numeric(10,4),filled_quantity numeric(10,4),avg_fill_price numeric(18,8),submitted_at timestamptz);
CREATE TABLE receipt_fixture_trading.capital_allocations(
 id uuid PRIMARY KEY,trade_intent_id uuid UNIQUE,user_id uuid,broker_connection_id uuid,status text,account_currency text,
 allocated_lots numeric(10,4),instrument text,direction text,created_at timestamptz,sizing_inputs jsonb);
""")
for q in ddl:
    print(fixture(q) + ";")
print("INSERT INTO receipt_fixture_broker.broker_connections VALUES (" + ",".join(map(lit,[c,u,3,"1234","LIVE","pepperstone-ctrader","pepperstone","USD"])) + ",NULL,'VERIFIED','ACTIVE','CONNECTED');")
print("INSERT INTO receipt_fixture_trading.trades VALUES (" + ",".join(map(lit,[t,u,c,i,"401","301","EURUSD","BUY","0.1","1.1002","1.099","1.102","USD","OPEN"])) + ");")
print("INSERT INTO receipt_fixture_trading.orders VALUES (" + ",".join(map(lit,[o,u,c,t,"FILLED","MARKET","301","401","EURUSD","BUY","0.1","0.1","1.1002","2026-12-02T21:00:00Z"])) + ");")
print("INSERT INTO receipt_fixture_trading.capital_allocations VALUES (" + ",".join(map(lit,[a,i,u,c,"ACTIVE","USD","0.1","EURUSD","BUY","2026-12-02T20:59:00Z",json.dumps(sizing)])) + ");")
print("PREPARE receipt_writer AS " + fixture(writer) + ";")
print("PREPARE receipt_reader AS " + fixture(reader) + ";")

def execute(name, args):
    return "EXECUTE " + name + "(" + ",".join(map(lit,args)) + ")"

def check(name,args,n,label):
    print("DO $$ DECLARE n bigint; BEGIN EXECUTE " + lit(execute(name,args)) + "; GET DIAGNOSTICS n=ROW_COUNT; IF n<>" + str(n) + " THEN RAISE EXCEPTION " + lit(label+" expected "+str(n)) + "; END IF; RAISE NOTICE " + lit("PASS "+label) + "; END $$;")

for index, wrong, label in [(1,c,"foreign writer owner"),(3,4,"wrong writer generation"),(8,"9876","wrong writer native account"),(11,"0.2","wrong writer quantity"),(12,"1.1003","wrong writer fill")]:
    args = write.copy(); args[index] = wrong
    check("receipt_writer", args, 0, label)
check("receipt_writer",write,1,"exact full fill persisted")
check("receipt_writer",write,0,"duplicate replay refused")
check("receipt_reader",read,1,"exact receipt read")
for index, wrong, label in [(1,c,"foreign reader owner"),(3,4,"wrong reader generation"),(4,"402","foreign position"),(5,"9876","wrong reader account"),(9,"0.2","wrong reader quantity")]:
    args=read.copy(); args[index]=wrong
    check("receipt_reader",args,0,label)
print("""DO $$ BEGIN
 BEGIN
   UPDATE receipt_fixture_trading.live_relative_protection_receipts SET receipt='{}';
   RAISE EXCEPTION 'unexpected update accepted' USING ERRCODE='P0002';
 EXCEPTION WHEN SQLSTATE 'P0001' THEN NULL; END;
 BEGIN
   DELETE FROM receipt_fixture_trading.live_relative_protection_receipts;
   RAISE EXCEPTION 'unexpected delete accepted' USING ERRCODE='P0002';
 EXCEPTION WHEN SQLSTATE 'P0001' THEN NULL; END;
 RAISE NOTICE 'PASS immutable receipt update and delete refused';
END $$;
UPDATE receipt_fixture_trading.capital_allocations SET sizing_inputs=jsonb_set(sizing_inputs,'{finalRiskAtStop}','"11"');
""")
check("receipt_reader",read,0,"changed risk snapshot refused")
print("UPDATE receipt_fixture_trading.capital_allocations SET sizing_inputs=" + lit(json.dumps(sizing)) + ";")
check("receipt_reader",read,1,"unchanged sizing restored")
print("UPDATE receipt_fixture_broker.broker_connections SET credential_generation=4;")
check("receipt_reader",read,0,"rotated credential refused")
print("ROLLBACK;")
print("SELECT to_regnamespace('receipt_fixture_trading') IS NULL AND to_regnamespace('receipt_fixture_broker') IS NULL AS fixture_rollback_verified;")
