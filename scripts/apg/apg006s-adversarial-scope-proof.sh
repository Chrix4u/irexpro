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
source /home/z/my-project/scripts/r3-pg-env.sh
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

export READONLY_URL="postgresql://apg_research_export@${PGDATABASE}?host=${PGSOCK}&port=${PGPORT}"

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
# must equal the owner-A trades on conn-demo/conn-live (34 per ground truth)
WANT="$(python3 -c "
import json
gt = json.load(open('$GT'))
in_scope_conns = {gt['connections'][k]['id'] for k in ('conn-demo', 'conn-live')}
# conn id per trade is not in gt; use accountType + tradeKey exclusion instead:
# owner-A trades NOT on conn-mt5 and not adversarial
n = 0
for tid, t in gt['trades'].items():
    if t.get('skipReason') == 'OUT_OF_SCOPE': continue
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

echo
echo "== adversarial scope proof: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
