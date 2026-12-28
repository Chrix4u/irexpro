#!/usr/bin/env bash
# IREX-APG-006 SECURITY CLOSURE — adversarial scope proof battery.
#
# Proves, against the representative database (full production migration
# chain) with the deterministic fixture built (ati1-export-fixture.py —
# including the four adversarial out-of-scope trades), that unauthorized
# accounts CANNOT appear in any export:
#
#   A1  the read-only role CANNOT read ANY base research table (permission
#       denied) — the broad grants are gone (least privilege has teeth)
#   A2  the role CANNOT read the scope registration table or the broker
#       schema either
#   A3  the role CAN read exactly the 10 restricted views
#   A4  the OTHER USER's connection/trades/candles are invisible through
#       EVERY view (count == 0)
#   A5  revoked / expired / soft-deleted registrations are invisible
#   A6  every export REFUSES to run without -v owner_user_ids (exit != 0)
#   A7  every export REFUSES to run when an in-scope connection is owned by
#       a user outside the allow-list (wrong owner)
#   A8  every export REFUSES to run when the scope is empty (all active
#       registrations revoked) — then the scope is restored
#   A9  the MANDATORY SCOPE GUARD is byte-identical in all five export
#       scripts (no drift between copies)
#   A10 the legacy APG-001 CSV export is scoped + pseudonymized too
#
# Usage: bash scripts/apg/apg006s-adversarial-scope-proof.sh   (repo root;
# requires the representative PostgreSQL from scripts/r3-pg-env.sh and the
# fixture + role already built by the regression pipeline)
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "${APG_PG_ENV_FILE:-/home/z/my-project/scripts/r3-pg-env.sh}"
WORK=/tmp/apg006s-adversarial
mkdir -p "$WORK"
GT="${1:-$WORK/ground-truth.json}"

OWNER="11111111-1111-4111-8111-111111111111"     # fixture owner A
OTHER="22222222-2222-4222-8222-222222222222"     # adversarial owner B

if [ ! -f "$GT" ]; then
  echo "ground truth not found at $GT — run the fixture first" >&2
  exit 2
fi
CONN_OTHER="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-other']['id'])")"
CONN_REVOKED="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-revoked']['id'])")"
CONN_EXPIRED="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-expired']['id'])")"
CONN_DELETED="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-deleted']['id'])")"

export READONLY_URL="postgresql://apg_research_export@/${PGDATABASE}?host=${PGSOCK}&port=${PGPORT}"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  [PASS] $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  [FAIL] $1"; }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got '$2' want '$3'"; fi }

role_psql() { "$PSQL" -q "$READONLY_URL" -At "$@"; }
admin_psql(){ "$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -At "$@"; }

echo "== A1: base research tables are NOT readable by the export role =="
for rel in trading.trades trading.trade_intents trading.capital_allocations \
           trading.post_entry_shadow_observations \
           trading.ensemble_post_entry_shadow_observations \
           trading.apg_decision_evidence trading.ati_decision_evidence \
           market_data.provider_quote_candles; do
  ERR="$(role_psql -c "SELECT count(*) FROM $rel" 2>&1 >/dev/null)"
  case "$ERR" in *"permission denied"*) ok "$rel -> permission denied";; *)
    bad "$rel readable by role: $ERR";; esac
done

echo "== A2: scope table + broker schema are NOT readable by the export role =="
for rel in trading.apg_research_export_scope broker.broker_connections; do
  ERR="$(role_psql -c "SELECT count(*) FROM $rel" 2>&1 >/dev/null)"
  case "$ERR" in *"permission denied"*) ok "$rel -> permission denied";; *)
    bad "$rel readable by role: $ERR";; esac
done

echo "== A3: the 10 restricted views ARE readable =="
VIEWS="trading.apg_export_scope_report trading.apg_export_broker_connections trading.apg_export_trades trading.apg_export_trade_intents trading.apg_export_capital_allocations trading.apg_export_post_entry_shadow_observations trading.apg_export_ensemble_post_entry_shadow_observations trading.apg_export_apg_decision_evidence trading.apg_export_ati_decision_evidence market_data.apg_export_quote_candles"
N_VIEWS=0
for v in $VIEWS; do
  if role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM $v" >/dev/null 2>&1; then
    N_VIEWS=$((N_VIEWS+1))
  else
    bad "view $v NOT readable"
  fi
done
check "readable restricted views" "$N_VIEWS" "10"

echo "== A4: the OTHER USER's rows are invisible through every view =="
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections WHERE id='$CONN_OTHER'")"
check "other-user connection in broker view" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM market_data.apg_export_quote_candles WHERE connection_id='$CONN_OTHER'")"
check "other-user candles in candle view" "$C" "0"
# every trade in the trades view belongs to an in-scope connection: the count
# must equal the owner-A trades on conn-demo/conn-live (closed lifecycles per ground truth)
WANT="$(python3 -c "
import json
gt = json.load(open('$GT'))
in_scope_conns = {gt['connections'][k]['id'] for k in ('conn-demo', 'conn-live')}
# conn id per trade is not in gt; use accountType + tradeKey exclusion instead:
# owner-A trades NOT on conn-mt5 and not adversarial
n = 0
for tid, t in gt['trades'].items():
    if t.get('skipReason') in ('OUT_OF_SCOPE', 'NOT_CLOSED'): continue
    if t['tradeKey'] == 's-mt5': continue
    n += 1
print(n)")"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trades")"
check "trades-view row count == owner-A in-scope trades" "$C" "$WANT"

echo "== A5: revoked / expired / soft-deleted registrations are invisible =="
for pair in "conn-revoked:$CONN_REVOKED" "conn-expired:$CONN_EXPIRED" "conn-deleted:$CONN_DELETED"; do
  NAME="${pair%%:*}"; CID="${pair#*:}"
  C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections WHERE id='$CID'")"
  check "$NAME invisible in broker view" "$C" "0"
done

EXPORTS=("$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql"
        "$REPO/scripts/apg/apg4-actual-trade-replay-export.sql")
EXPORT_LABELS=("ati1" "apg4")

echo "== A6: exports REFUSE to run without -v owner_user_ids =="
for i in "${!EXPORTS[@]}"; do
  sql="${EXPORTS[$i]}"; label="${EXPORT_LABELS[$i]}"
  rm -f "$WORK/a6-$label.jsonl"
  role_psql -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
    -v out_path="$WORK/a6-$label.jsonl" -f "$sql" >/dev/null 2>"$WORK/a6-$label.err"
  RC=$?
  if [ $RC -ne 0 ] && grep -q "owner scope variable missing" "$WORK/a6-$label.err" && [ ! -s "$WORK/a6-$label.jsonl" ]; then
    ok "$label refuses without owner scope (exit $RC, no file written)"
  else
    bad "$label ran without owner scope (exit $RC)"
  fi
done
# 02/03 need a session salt; without owner var they must also refuse
for sql in "$REPO/scripts/apg/secure-forensics-export/02-export-priority-window.sql" \
           "$REPO/scripts/apg/secure-forensics-export/03-export-extended-window.sql"; do
  label="$(basename "$sql" | cut -c1-2)"
  { echo "SET apg.export_salt='adversarial-proof';"; cat "$sql"; } \
    | role_psql -v days=30 -f - >/dev/null 2>"$WORK/a6-$label.err"
  RC=$?
  if [ $RC -ne 0 ] && grep -q "owner scope variable missing" "$WORK/a6-$label.err"; then
    ok "$label refuses without owner scope (exit $RC)"
  else
    bad "$label ran without owner scope (exit $RC)"
  fi
done

echo "== A7: exports REFUSE with a WRONG owner allow-list =="
for i in "${!EXPORTS[@]}"; do
  sql="${EXPORTS[$i]}"; label="${EXPORT_LABELS[$i]}"
  rm -f "$WORK/a7-$label.jsonl"
  role_psql -v owner_user_ids="$OTHER" -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
    -v out_path="$WORK/a7-$label.jsonl" -f "$sql" >/dev/null 2>"$WORK/a7-$label.err"
  RC=$?
  if [ $RC -ne 0 ] && grep -q "outside the owner_user_ids allow-list" "$WORK/a7-$label.err" && [ ! -s "$WORK/a7-$label.jsonl" ]; then
    ok "$label refuses on owner mismatch (exit $RC)"
  else
    bad "$label ran with wrong owner (exit $RC)"
  fi
done

echo "== A8: exports REFUSE when the scope is EMPTY (then restore) =="
admin_psql -c "UPDATE trading.apg_research_export_scope SET revoked_at = now() WHERE revoked_at IS NULL" >/dev/null
for i in "${!EXPORTS[@]}"; do
  sql="${EXPORTS[$i]}"; label="${EXPORT_LABELS[$i]}"
  rm -f "$WORK/a8-$label.jsonl"
  role_psql -v owner_user_ids="$OWNER" -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
    -v out_path="$WORK/a8-$label.jsonl" -f "$sql" >/dev/null 2>"$WORK/a8-$label.err"
  RC=$?
  if [ $RC -ne 0 ] && grep -q "export scope is EMPTY" "$WORK/a8-$label.err" && [ ! -s "$WORK/a8-$label.jsonl" ]; then
    ok "$label refuses on empty scope (exit $RC)"
  else
    bad "$label ran with empty scope (exit $RC)"
  fi
done
# restore the EXACT fixture scope state, per connection id:
#   conn-demo / conn-live   active again (revoked_at = NULL, no expiry)
#   conn-revoked            stays revoked (the A8 sweep's now() is equivalent)
#   conn-expired            revoked_at = NULL with its past expires_at
#   conn-deleted            revoked_at = NULL (its registration is active in
#                           the fixture; the connection stays inert through
#                           the bc.deleted_at exclusion in every view)
CONN_DEMO="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-demo']['id'])")"
CONN_LIVE="$(python3 -c "import json;print(json.load(open('$GT'))['connections']['conn-live']['id'])")"
admin_psql -c "UPDATE trading.apg_research_export_scope SET revoked_at = NULL
                WHERE broker_connection_id IN ('$CONN_DEMO','$CONN_LIVE','$CONN_EXPIRED','$CONN_DELETED')" >/dev/null
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections")"
check "scope restored (authorized connections)" "$C" "2"

echo "== A9: the MANDATORY SCOPE GUARD is byte-identical in all five exports =="
GUARD_HASHES=""
for f in "${EXPORTS[@]}" \
         "$REPO/scripts/apg/secure-forensics-export/02-export-priority-window.sql" \
         "$REPO/scripts/apg/secure-forensics-export/03-export-extended-window.sql" \
         "$REPO/scripts/apg/trade-forensics-export.sql"; do
  H="$(awk '/^\\if :\{\?owner_user_ids\}/{flag=1} flag{print} /^END \$\$;$/{if(flag){exit}}' "$f" | sha256sum | cut -d' ' -f1)"
  GUARD_HASHES="$GUARD_HASHES $H"
done
N_UNIQ="$(echo $GUARD_HASHES | tr ' ' '\n' | sort -u | wc -l)"
check "distinct guard hashes across 5 scripts" "$N_UNIQ" "1"

echo "== A10: legacy APG-001 CSV export is scoped + pseudonymized =="
role_psql -v owner_user_ids="$OWNER" -f "$REPO/scripts/apg/trade-forensics-export.sql" \
  > "$WORK/a10-legacy.csv" 2>"$WORK/a10-legacy.err"
RC=$?
if [ $RC -ne 0 ]; then
  bad "legacy CSV export failed: $(tail -2 "$WORK/a10-legacy.err")"
else
  N_UUID="$(grep -cE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' "$WORK/a10-legacy.csv" || true)"
  check "legacy CSV: raw uuid-shaped tokens" "$N_UUID" "0"
  # legacy window is NOW()-90d; the fixture's Nov trade may appear — adversarial
  # trades must not. Verify by pseudonym absence.
  LEAK="$(python3 - "$GT" "$WORK/a10-legacy.csv" <<'PYEOF'
import csv, hmac, hashlib, json, sys
gt = json.load(open(sys.argv[1]))
rows = list(csv.DictReader(open(sys.argv[2])))
salt = b'apg1-trade-forensics-export'
adv = {tid for tid, t in gt['trades'].items() if t.get('skipReason') == 'OUT_OF_SCOPE'}
csv_ids = {r['trade_id'] for r in rows}
leak = [hmac.new(salt, t.encode(), hashlib.sha256).hexdigest() for t in adv
        if hmac.new(salt, t.encode(), hashlib.sha256).hexdigest() in csv_ids]
print(len(leak))
PYEOF
)"
  check "legacy CSV: adversarial trades present" "$LEAK" "0"
fi

echo "== B1: ownership transfer AFTER registration → invisible in EVERY view =="
# SC-4: registration is bound to the (owner, connection) pair. Simulate a
# post-registration ownership change on conn-demo; every view must hide the
# connection and all its rows AT QUERY TIME, with no operator action.
admin_psql -c "UPDATE broker.broker_connections SET user_id='$OTHER' WHERE id='$CONN_DEMO'" >/dev/null
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections WHERE id='$CONN_DEMO'")"
check "B1 broker view hides transferred connection" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trades WHERE broker_connection_id='$CONN_DEMO'")"
check "B1 trades view hides transferred connection's trades" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM market_data.apg_export_quote_candles WHERE connection_id='$CONN_DEMO'")"
check "B1 candle view hides transferred connection's candles" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_capital_allocations WHERE broker_connection_id='$CONN_DEMO'")"
check "B1 allocations view hides transferred connection" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trade_intents WHERE id IN (SELECT trade_intent_id FROM trading.apg_export_trades WHERE broker_connection_id='$CONN_DEMO' AND trade_intent_id IS NOT NULL)")"
check "B1 intents view hides transferred connection's intents" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT authorized_connections FROM trading.apg_export_scope_report")"
check "B1 scope report drops transferred connection" "$C" "1"
# documented remediation: 01a re-register under the NEW owner re-authorizes
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -1 \
  -v conn_id="$CONN_DEMO" -v owner_user_id="$OTHER" -v reason="B1 re-register under new owner" \
  -v data_from="2026-11-01T00:00:00Z" -v data_to="2027-01-01T00:00:00Z" \
  -f "$REPO/scripts/apg/secure-forensics-export/01a-register-export-scope.sql" >/dev/null 2>&1
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections WHERE id='$CONN_DEMO'")"
check "B1 01a re-register under new owner re-authorizes" "$C" "1"
# Re-registration must NOT authorize the previous owner's historical trades.
for rel in trading.apg_export_trades trading.apg_export_capital_allocations; do
  C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM $rel WHERE broker_connection_id='$CONN_DEMO'")"
  check "B1 historical rows remain hidden after re-register: $rel" "$C" "0"
done
C="$(role_psql -c "SELECT count(*) FROM market_data.apg_export_quote_candles WHERE connection_id='$CONN_DEMO'")"
check "B1 historical candles remain hidden after re-register" "$C" "0"
# ownership drift on the OTHER connection now: exports must refuse — the only
# visible connection belongs to a user outside the allow-list
admin_psql -c "UPDATE broker.broker_connections SET user_id='$OTHER' WHERE id='$CONN_LIVE'" >/dev/null
rm -f "$WORK/b1.jsonl"
role_psql -v owner_user_ids="$OWNER" -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/b1.jsonl" -f "${EXPORTS[0]}" >/dev/null 2>"$WORK/b1.err"
RC=$?
if [ $RC -ne 0 ] && grep -q "outside the owner_user_ids allow-list" "$WORK/b1.err" && [ ! -s "$WORK/b1.jsonl" ]; then
  ok "B1 export refuses when the visible connection changed owner (exit $RC)"
else
  bad "B1 export ran on drifted ownership (exit $RC)"
fi
# restore the exact fixture state: ownership back to A + registration to A
admin_psql -c "UPDATE broker.broker_connections SET user_id='$OWNER' WHERE id IN ('$CONN_DEMO','$CONN_LIVE')" >/dev/null
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -1 \
  -v conn_id="$CONN_DEMO" -v owner_user_id="$OWNER" -v reason="B1 restore owner A" \
  -v data_from="2026-11-01T00:00:00Z" -v data_to="2027-01-01T00:00:00Z" \
  -f "$REPO/scripts/apg/secure-forensics-export/01a-register-export-scope.sql" >/dev/null 2>&1
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT authorized_connections FROM trading.apg_export_scope_report")"
check "B1 fixture scope fully restored" "$C" "2"

echo "== B2: strict half-open date window [from, to) on closed_at =="
TB_FROM="33333333-3333-4333-8333-333333330001"   # closed exactly AT from_date
TB_TO="33333333-3333-4333-8333-333333330002"     # closed exactly AT to_date (must be excluded)
PSQL_ADMIN_ARGS=("$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE")
count_window() {  # $1=from $2=to -> closed_trades_in_window from the scoped summary
  role_psql -v owner_user_ids="$OWNER" -v from_date="'$1'" -v to_date="'$2'" \
    -f "${EXPORTS[0]}" >/dev/null 2>"$WORK/b2-summary.err"
  awk -F'|' '/ATI1-EXPORT-SUMMARY/{print $10}' "$WORK/b2-summary.err" | tr -d ' '
}
C_PRE="$(count_window 2026-12-01 2026-12-20)"    # clean baseline before the boundary trades
"${PSQL_ADMIN_ARGS[@]}" -q <<SQL >/dev/null
INSERT INTO trading.trades (id, user_id, broker_connection_id, idempotency_key, instrument,
  direction, lot_size, requested_entry_price, fill_price, stop_loss, take_profit, status,
  exit_price, realised_pnl, close_reason, account_currency, opened_at, closed_at)
VALUES
 ('$TB_FROM','$OWNER','$CONN_DEMO','b2-from','EURUSD','BUY',0.01,1.0800,1.0800,1.0750,1.0900,'CLOSED',1.0850,5.0,'TAKE_PROFIT_HIT','USD',
  '2026-11-30T23:50:00Z','2026-12-01T00:00:00Z'),
 ('$TB_TO','$OWNER','$CONN_DEMO','b2-to','EURUSD','BUY',0.01,1.0800,1.0800,1.0750,1.0900,'CLOSED',1.0850,5.0,'TAKE_PROFIT_HIT','USD',
  '2026-12-19T23:50:00Z','2026-12-20T00:00:00Z');
SQL
C0="$(count_window 2026-12-01 2026-12-20)"
check "B2 from_date inclusive: trade closed exactly AT from_date admitted" "$(python3 -c "print($C0-$C_PRE)")" "1"
C1="$(count_window 2026-12-01 2026-12-20)"
check "B2 baseline window stable across runs" "$C1" "$C0"
C2="$(count_window 2026-12-01 2026-12-21)"
check "B2 to_date exclusive: +1 day admits the boundary trade" "$(python3 -c "print($C2-$C0)")" "1"
C3="$(count_window 2026-12-02 2026-12-21)"
check "B2 from_date strict: -1 day drops the boundary trade" "$(python3 -c "print($C3-$C2+1)")" "0"
C4="$(count_window 2026-12-02 2026-12-20)"
check "B2 interior window equals the clean baseline" "$C4" "$C_PRE"
# The registration itself, not a client-selected WHERE clause, imposes bounds.
admin_psql -c "UPDATE trading.apg_research_export_scope SET data_from='2026-12-01T00:00:00Z',data_to='2026-12-20T00:00:00Z' WHERE broker_connection_id='$CONN_DEMO'" >/dev/null
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trades WHERE id='$TB_FROM'")"
check "B2 view authorizes exact data_from inclusive" "$C" "1"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trades WHERE id='$TB_TO'")"
check "B2 view denies exact data_to exclusive" "$C" "0"
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trades WHERE broker_connection_id='$CONN_DEMO' AND (closed_at<'2026-12-01T00:00:00Z' OR closed_at>='2026-12-20T00:00:00Z')")"
check "B2 direct role query cannot broaden authorization" "$C" "0"
admin_psql -c "UPDATE trading.apg_research_export_scope SET data_from=NULL,data_to=NULL WHERE broker_connection_id='$CONN_DEMO'" >/dev/null
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_broker_connections WHERE id='$CONN_DEMO'")"
check "B2 old unbounded registration is inert" "$C" "0"
admin_psql -c "UPDATE trading.apg_research_export_scope SET data_from='2026-11-01T00:00:00Z',data_to='2027-01-01T00:00:00Z' WHERE broker_connection_id='$CONN_DEMO'" >/dev/null
"${PSQL_ADMIN_ARGS[@]}" -q -c "DELETE FROM trading.trades WHERE id IN ('$TB_FROM','$TB_TO')" >/dev/null
C5="$(count_window 2026-12-01 2026-12-21)"
check "B2 boundary trades removed (window back to baseline)" "$C5" "$C_PRE"

echo "== B3: role privilege surface (inherited permissions) =="
M="$(role_psql -Atc "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON m.member = r.oid WHERE r.rolname = 'apg_research_export'")"
check "B3 role holds no role memberships" "$M" "0"
M="$(role_psql -Atc "SELECT count(*) FROM pg_roles WHERE rolname = 'apg_research_export' AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolcanlogin = false)")"
check "B3 role has no privileged attributes" "$M" "0"
ERR="$(role_psql -c "INSERT INTO trading.apg_export_trades DEFAULT VALUES" 2>&1 >/dev/null)"
case "$ERR" in *"permission denied"*|*"cannot insert into view"*) ok "B3 INSERT into view denied";; *) bad "B3 INSERT into view: $ERR";; esac
ERR="$(role_psql -c "UPDATE trading.apg_export_broker_connections SET account_type='LIVE'" 2>&1 >/dev/null)"
case "$ERR" in *"permission denied"*|*"cannot update view"*) ok "B3 UPDATE via view denied";; *) bad "B3 UPDATE via view: $ERR";; esac
ERR="$(role_psql -c "DELETE FROM trading.apg_export_trades" 2>&1 >/dev/null)"
case "$ERR" in *"permission denied"*|*"cannot delete from view"*) ok "B3 DELETE via view denied";; *) bad "B3 DELETE via view: $ERR";; esac
ERR="$(role_psql -c "INSERT INTO trading.apg_research_export_scope (owner_user_id, broker_connection_id, reason) VALUES ('$OWNER','$CONN_DEMO','forged')" 2>&1 >/dev/null)"
case "$ERR" in *"permission denied"*) ok "B3 scope-table write denied";; *) bad "B3 scope-table write: $ERR";; esac
ERR="$(role_psql -c "SET ROLE $PGSUPER" 2>&1 >/dev/null)"
case "$ERR" in *"permission denied"*|*"not a member"*|*"does not exist"*) ok "B3 SET ROLE escalation denied";; *) bad "B3 SET ROLE: $ERR";; esac
M="$(role_psql -Atc "SELECT has_function_privilege('apg_research_export', 'trading.apg_redact_jsonb(jsonb)', 'EXECUTE')::int, has_function_privilege('public', 'trading.apg_redact_jsonb(jsonb)', 'EXECUTE')::int")"
check "B3 redactor: role granted, PUBLIC revoked (1|0)" "$M" "1|0"

echo "== B4: SC-5 metadata minimization inside the views =="
B4_INTENT="44444444-4444-4444-8444-444444440001"
B4_ALLOC="44444444-4444-4444-8444-444444440002"
# link the hostile intent to an arbitrary in-scope trade (restored afterwards)
B4_TRADE="$(role_psql -Atc "SET apg.export_salt='adversarial-proof'; SELECT id FROM trading.apg_export_trades WHERE broker_connection_id='$CONN_DEMO' LIMIT 1")"
B4_ORIG="$(admin_psql -Atc "SELECT COALESCE(trade_intent_id::text,'NULL') FROM trading.trades WHERE id='$B4_TRADE'")"
"${PSQL_ADMIN_ARGS[@]}" -q <<SQL >/dev/null
INSERT INTO trading.trade_intents
  (id, user_id, intent_key, signal_id, signal_generated_at, broker_connection_id,
   instrument, direction, requested_lot_size, expires_at, authority_generation,
   metadata, status)
VALUES ('$B4_INTENT','$OWNER','b4-intent','sig-b4', now() - interval '30 seconds',
   '$CONN_DEMO','EURUSD','BUY',0.01, now() + interval '5 minutes', 1,
   '{"runId":"55555555-5555-4555-8555-555555555555","contact":"leak@example.org",
     "api_key":"sk-hostile-key","password":"hunter2","finalRiskAtStop":123.45,
     "nested":{"secret":"drop-me","note":"contains 55555555-5555-4555-8555-555555555556 uuid"},
     "routes":["PLAN_B_SLEEVE_1","also-leak@example.net"]}'::jsonb, 'EXECUTED');
INSERT INTO trading.capital_allocations
  (id, user_id, trade_intent_id, broker_connection_id, logical_account_key,
   account_currency, instrument, direction, allocated_lots, allocated_capital,
   sizing_inputs, status)
VALUES ('$B4_ALLOC','$OWNER','$B4_INTENT','$CONN_DEMO','b4-account','USD','EURUSD','BUY',
   0.01, 1000.0,
   '{"finalRiskAtStop":88.5,"sessionToken":"tok-55555555-5555-4555-8555-555555555557",
     "analyst":"dev@example.io"}'::jsonb, 'RELEASED');
UPDATE trading.trades SET trade_intent_id='$B4_INTENT' WHERE id='$B4_TRADE';
SQL
META="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT metadata::text FROM trading.apg_export_trade_intents WHERE id='$B4_INTENT'")"
if echo "$META" | grep -qE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'; then
  bad "B4 intent metadata leaks a raw uuid"
else ok "B4 intent metadata: 0 raw uuids"; fi
if echo "$META" | grep -qE '@'; then
  bad "B4 intent metadata leaks an email-like token"
else ok "B4 intent metadata: 0 email tokens"; fi
N_REDACTED="$(python3 -c "import json; m=json.loads('''$META'''); print(json.dumps(m).count('[REDACTED]'))" 2>/dev/null)"
check "B4 uuid/email string values redacted" "$N_REDACTED" "4"
KEEP="$(python3 -c "import json; m=json.loads('''$META'''); print(int(m.get('finalRiskAtStop')==123.45), int('api_key' in m), int('password' in m), int(m.get('routes',[''])[0]=='PLAN_B_SLEEVE_1'), int('secret' in m.get('nested',{})))" 2>/dev/null)"
check "B4 benign keys survive / credential keys dropped (1 0 0 1 0)" "$KEEP" "1 0 0 1 0"
SI="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT sizing_inputs::text FROM trading.apg_export_capital_allocations WHERE id='$B4_ALLOC'")"
if echo "$SI" | grep -qE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'; then
  bad "B4 sizing_inputs leaks a raw uuid"
else ok "B4 sizing_inputs: 0 raw uuids"; fi
SI_KEEP="$(python3 -c "import json; s=json.loads('''$SI'''); print(int(s.get('finalRiskAtStop')==88.5), int('sessionToken' in s), int(s.get('analyst')=='[REDACTED]'))" 2>/dev/null)"
check "B4 sizing_inputs redaction (1 0 1)" "$SI_KEEP" "1 0 1"
# restore: unlink + remove the hostile rows
if [ "$B4_ORIG" = "NULL" ]; then
  "${PSQL_ADMIN_ARGS[@]}" -q -c "UPDATE trading.trades SET trade_intent_id=NULL WHERE id='$B4_TRADE'" >/dev/null
else
  "${PSQL_ADMIN_ARGS[@]}" -q -c "UPDATE trading.trades SET trade_intent_id='$B4_ORIG' WHERE id='$B4_TRADE'" >/dev/null
fi
"${PSQL_ADMIN_ARGS[@]}" -q -c "DELETE FROM trading.capital_allocations WHERE id='$B4_ALLOC'; DELETE FROM trading.trade_intents WHERE id='$B4_INTENT';" >/dev/null
C="$(role_psql -c "SET apg.export_salt='adversarial-proof'; SELECT count(*) FROM trading.apg_export_trade_intents WHERE id='$B4_INTENT'")"
check "B4 hostile rows removed" "$C" "0"

echo
echo "== adversarial scope proof: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
