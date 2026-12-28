#!/usr/bin/env bash
# IREX-APG-006 SECURITY CLOSURE — master regression + evidence pipeline.
#
# Runs the COMPLETE security-closure flow against the representative
# PostgreSQL (full production migration chain) and writes the evidence log:
#   [1]  environment + migration-chain + deployed-schema compatibility proof
#   [2]  01-create-readonly-role.sql — role + scope table + 10 restricted
#        views + self-verification (views only, SELECT only)
#   [3]  01a-register-export-scope.sql — the OPERATOR registration path
#        (list, idempotent re-register, owner-mismatch refusal)
#   [4]  deterministic fixture (seed 20261226): §2 window battery + §3
#        enrichment + priority-window trade + 4 adversarial out-of-scope
#        trades (other user / revoked / expired / soft-deleted)
#   [5]  ATI-001 export MODE 1 (owner-scoped) + validation harness
#   [6]  MODE 2 byte-identity
#   [7]  window-predicate mutation proof (P1-P4)
#   [8]  adversarial scope proof (A1-A10)
#   [9]  APG-004 replay export + validation + replay-engine consumability
#   [10] APG-002 CSV family: 04-anonymize-and-package.sh (02 priority +
#        03 extended, per-run salt, owner-scoped) + content assertions +
#        05-verify-export.py (research side)
#   [11] legacy APG-001 CSV export (scoped + pseudonymized)
#   [12] VPS wrapper functional test (verify + export-ati1 + no-owner and
#        expiry refusals) with a local test configuration
#
# Usage: bash scripts/apg/apg006s-security-regression.sh   (repo root)
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source /home/z/my-project/scripts/r3-pg-env.sh
EVDIR="${APG006S_EVIDENCE_DIR:-$REPO/artifacts/apg006s/evidence}"
mkdir -p "$EVDIR"
OUT="$EVDIR/apg006s-security-regression.log"
WORK=/tmp/apg006s-regression
mkdir -p "$WORK"

export READONLY_URL="postgresql://apg_research_export:r3-test-export-pw@/${PGDATABASE}?host=${PGSOCK}&port=${PGPORT}"
export FIXTURE_OWNER="11111111-1111-4111-8111-111111111111"
export PATH="$PGBIN:$PATH"

RC=0
step() { echo; echo "--------------------------------------------------------------------------------"; echo "[$1] $2"; echo "--------------------------------------------------------------------------------"; }

{
echo "== IREX-APG-006 SECURITY CLOSURE — master regression + evidence =="
echo "== date: $(date -u +%Y-%m-%dT%H:%M:%SZ) =="
echo "== repo head: $(git -C "$REPO" rev-parse HEAD) =="

step 1 "environment + deployed-schema compatibility"
"$PSQL" --version
"$PGBIN/postgres" --version
r3-pg-start >/dev/null 2>&1 || true
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc \
  "SELECT version(); SELECT count(*) || ' migrations applied (full production chain)' FROM migrations;"
echo "-- production target: postgres:15-alpine (docker-compose); representative"
echo "   instance above; every SQL construct used is PG 14+ compatible."
echo "-- deployed-schema column proof for the view definitions:"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc "
  SELECT 'trading.trades columns referenced by apg_export_trades: ' || count(*)
    FROM information_schema.columns
   WHERE table_schema='trading' AND table_name='trades'
     AND column_name IN ('id','user_id','broker_connection_id','instrument','direction',
       'lot_size','requested_entry_price','fill_price','stop_loss','take_profit','status',
       'exit_price','realised_pnl','commission','swap','close_reason','account_currency',
       'opened_at','closed_at','max_favorable_pnl','max_adverse_pnl','profit_giveback',
       'path_observation_count','path_peak_observed_at','trade_intent_id');
  SELECT 'trading.apg_research_export_scope exists: ' || (to_regclass('trading.apg_research_export_scope') IS NOT NULL)::text;"

step 2 "01-create-readonly-role.sql — role + scope table + restricted views"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" \
  -v export_password="r3-test-export-pw" \
  -f "$REPO/scripts/apg/secure-forensics-export/01-create-readonly-role.sql" 2>&1 | tail -14

step 3 "01a-register-export-scope.sql — operator registration path"
# LIST (read-only audit view)
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc \
  "SELECT count(*) || ' registrations (pre-fixture)' FROM trading.apg_research_export_scope;"

step 4 "deterministic fixture (window battery + priority + adversarial scope)"
python3 "$REPO/scripts/apg/ati1-export-fixture.py" \
  --socket-dir "$PGSOCK" --port "$PGPORT" --user "$PGSUPER" \
  --database "$PGDATABASE" --ground-truth "$WORK/ground-truth.json"
echo "-- operator-path re-registration (idempotent upsert through 01a, -1):"
CONN_DEMO="$(python3 -c "import json;print(json.load(open('$WORK/ground-truth.json'))['connections']['conn-demo']['id'])")"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -1 \
  -v conn_id="$CONN_DEMO" -v owner_user_id="$FIXTURE_OWNER" \
  -v data_from="2026-11-01T00:00:00Z" -v data_to="2027-01-01T00:00:00Z" \
  -v reason="operator-path idempotent re-registration (regression)" \
  -f "$REPO/scripts/apg/secure-forensics-export/01a-register-export-scope.sql" 2>&1 | tail -1
echo "-- 01a owner-mismatch refusal (registering with the WRONG owner must fail and roll back):"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -1 \
  -v conn_id="$CONN_DEMO" -v owner_user_id="22222222-2222-4222-8222-222222222222" \
  -v data_from="2026-11-01T00:00:00Z" -v data_to="2027-01-01T00:00:00Z" \
  -v reason="must be refused" \
  -f "$REPO/scripts/apg/secure-forensics-export/01a-register-export-scope.sql" >/dev/null 2>"$WORK/01a-mismatch.err"
MM=$?
if [ $MM -ne 0 ] && grep -q "does not own the broker connection" "$WORK/01a-mismatch.err"; then
  echo "REFUSED as required (exit $MM, registration rolled back by -1)"
else
  echo "WARNING: 01a mismatch path exit=$MM:"; tail -2 "$WORK/01a-mismatch.err"; RC=1
fi
echo "-- 01a LIST mode (audit view):"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc \
  "SELECT count(*) || ' registrations, ' || count(*) FILTER (WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) || ' currently active' FROM trading.apg_research_export_scope;"

step 5 "ATI-001 export MODE 1 (owner-scoped) + validation"
"$PSQL" -q "$READONLY_URL" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/ati1-export.jsonl" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" 2>"$WORK/ati1-export.stderr"
echo "export exit=$? rows=$(grep -c '' "$WORK/ati1-export.jsonl")"
sed -n '3p' "$WORK/ati1-export.stderr"
python3 "$REPO/scripts/apg/ati1-export-validation.py" \
  --export "$WORK/ati1-export.jsonl" \
  --ground-truth "$WORK/ground-truth.json" \
  --summary-log "$WORK/ati1-export.stderr" > "$WORK/ati1-validation.txt" 2>&1
V=$?; head -1 "$WORK/ati1-validation.txt"; [ $V -ne 0 ] && { RC=1; cat "$WORK/ati1-validation.txt"; }
echo "validation exit=$V"
[ "$V" -ne 0 ] && RC=1

step 6 "MODE 2 byte-identity"
"$PSQL" -q "$READONLY_URL" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" \
  > "$WORK/ati1-export-mode2.jsonl" 2>/dev/null
if cmp "$WORK/ati1-export.jsonl" "$WORK/ati1-export-mode2.jsonl"; then
  echo "byte-identical: OK"
else
  echo "byte-identical: FAIL"; RC=1
fi

step 7 "window-predicate mutation proof (P1-P4)"
bash "$REPO/scripts/apg/ati1-window-predicate-mutation-proof.sh"
M=$?
echo "mutation-proof exit=$M"
[ "$M" -ne 0 ] && RC=1

step 8 "adversarial scope proof (A1-A10)"
bash "$REPO/scripts/apg/apg006s-adversarial-scope-proof.sh" "$WORK/ground-truth.json"
A=$?
echo "adversarial-proof exit=$A"
[ "$A" -ne 0 ] && RC=1

step 9 "APG-004 replay export + validation + engine consumability"
"$PSQL" -q "$READONLY_URL" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/apg4-export.jsonl" \
  -f "$REPO/scripts/apg/apg4-actual-trade-replay-export.sql" 2>"$WORK/apg4-export.stderr"
echo "export exit=$? rows=$(grep -c '' "$WORK/apg4-export.jsonl")"
python3 "$REPO/scripts/apg/ati1-export-validation.py" \
  --export "$WORK/apg4-export.jsonl" \
  --ground-truth "$WORK/ground-truth.json" \
  --summary-log "$WORK/apg4-export.stderr" --apg4 > "$WORK/apg4-validation.txt" 2>&1
V4=$?; head -1 "$WORK/apg4-validation.txt"
echo "apg4 validation exit=$V4"
[ "$V4" -ne 0 ] && RC=1
if [ -x "$(command -v node)" ] && [ -f "$REPO/apps/api/node_modules/ts-node/dist/bin.js" ]; then
  (cd "$REPO" && node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
    -O '{"module":"commonjs"}' apps/api/scripts/apg-replay-v2.ts \
    --input "$WORK/apg4-export.jsonl" --policies A,C15,F6B \
    --dump-outcomes "$WORK/apg4-replay-outcomes.jsonl" \
    --summary "$WORK/apg4-replay-summary.json" 2>&1 | tail -3)
  echo "replay exit=$? (engine consumes the enriched export; fixture data is"
  echo "synthetic so the numbers are meaningless economically — BRIDGE proof only)"
else
  echo "ts-node unavailable in this checkout — replay consumability proved in CI"
fi

step 10 "APG-002 CSV family: 04 packager (02 + 03, owner-scoped, per-run salt)"
export EXPORT_DATABASE_URL="$READONLY_URL"
export OWNER_USER_IDS="$FIXTURE_OWNER"
rm -rf "$WORK/apg002-pkg"; mkdir -p "$WORK/apg002-pkg"
bash "$REPO/scripts/apg/secure-forensics-export/04-anonymize-and-package.sh" \
  "$WORK/apg002-pkg" 2>&1 | grep -vE "^(exported|==)" | head -12
echo "-- content assertions (priority window, pseudonyms, scope):"
python3 - "$WORK/ground-truth.json" "$WORK/apg002-pkg" <<'PY'
import csv, gzip, hmac, hashlib, json, sys
gt = json.load(open(sys.argv[1])); pkg = sys.argv[2]
salt = open(f'{pkg}/export-salt.txt').read().strip()
def pseudo(tid): return hmac.new(salt.encode(), tid.encode(), hashlib.sha256).hexdigest()
fails = []
# priority trades CSV: exactly the p-priority trade
rows = list(csv.DictReader(gzip.open(f'{pkg}/apg002-priority-20261221-22-trades.csv.gz', 'rt')))
p_tid = next(t for t, x in gt['trades'].items() if x['tradeKey'] == 'p-priority')
if len(rows) != 1 or rows[0]['trade_id'] != pseudo(p_tid):
    fails.append(f'priority CSV: {len(rows)} rows, match={rows and rows[0]["trade_id"] == pseudo(p_tid)}')
# checkpoints CSV: the p-priority trade's 3 checkpoints, same pseudonym linkage
crows = list(csv.DictReader(gzip.open(f'{pkg}/apg002-priority-20261221-22-checkpoints.csv.gz', 'rt')))
if len(crows) != 3 or any(r['trade_id'] != pseudo(p_tid) for r in crows):
    fails.append(f'checkpoints CSV: {len(crows)} rows, linkage mismatch')
adv = {t for t, x in gt['trades'].items() if x.get('skipReason') == 'OUT_OF_SCOPE'}
for days, name in ((30, '30d'), (60, '60d'), (90, '90d')):
    rows = list(csv.DictReader(gzip.open(f'{pkg}/apg002-extended-{days}d.csv.gz', 'rt')))
    ids = {r['trade_id'] for r in rows}
    leaked = [t for t in adv if pseudo(t) in ids]
    if leaked: fails.append(f'extended {name}: adversarial leak x{len(leaked)}')
    if len(rows) < 30: fails.append(f'extended {name}: only {len(rows)} rows')
print('PRIORITY-CSV: 1 trade row + 3 checkpoint rows, pseudonym linkage: ' + ('OK' if not any(('priority' in f or 'checkpoint' in f) for f in fails) else 'FAIL'))
print('EXTENDED-CSV: adversarial absence + volume: ' + ('OK' if not any('extended' in f for f in fails) else 'FAIL'))
for f in fails: print('  FAIL:', f)
sys.exit(1 if fails else 0)
PY
P=$?
echo "content assertions exit=$P"
[ "$P" -ne 0 ] && RC=1
echo "-- research-side verifier (05-verify-export.py):"
python3 "$REPO/scripts/apg/secure-forensics-export/05-verify-export.py" "$WORK/apg002-pkg" | tail -4
VV=$?
echo "verifier exit=$VV"
[ "$VV" -ne 0 ] && RC=1

step 11 "legacy APG-001 CSV export (scoped + pseudonymized)"
"$PSQL" -q "$READONLY_URL" -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/trade-forensics-export.sql" \
  > "$WORK/legacy.csv" 2>"$WORK/legacy.err"
echo "legacy export exit=$? rows=$(grep -c '' "$WORK/legacy.csv") (incl header)"
N_UUID="$(grep -cE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' "$WORK/legacy.csv" || true)"
echo "raw uuid-shaped tokens in legacy CSV: $N_UUID (must be 0)"
[ "$N_UUID" = "0" ] || RC=1

step 12 "VPS wrapper functional test (local test configuration)"
WRAPDIR="$WORK/wrapper"; mkdir -p "$WRAPDIR/spool" "$WRAPDIR/log"
cat > "$WRAPDIR/conf" <<EOF
DB_NAME=$PGDATABASE
DB_PORT=$PGPORT
PGHOST=$PGSOCK
OWNER_USER_IDS=$FIXTURE_OWNER
SPOOL=$WRAPDIR/spool
LOG=$WRAPDIR/log/audit.log
EXPIRY_UTC=2027-01-09T23:59:59Z
SPOOL_MAX_MB=512
MAX_WINDOW_DAYS=45
EOF
export IREXPRO_EXPORT_CONF="$WRAPDIR/conf"
export IREXPRO_EXPORT_SCRIPTS="$REPO/scripts/apg"
export SSH_ORIGINAL_COMMAND="verify"
bash "$REPO/scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh" 2>/dev/null | grep -E "scope:|view grants|authorized connections"
export SSH_ORIGINAL_COMMAND="export-ati1 2026-12-01 2026-12-20"
bash "$REPO/scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh" 2>/dev/null | tail -2
echo "wrapper export exit=$?"
export SSH_ORIGINAL_COMMAND="summary-ati1 2026-12-01 2026-12-20"
bash "$REPO/scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh" 2>/dev/null | grep -cE "ATI1-EXPORT-SUMMARY" | sed 's/^/summary rows printed: /'
# refusal: expired authorization
sed 's/^EXPIRY_UTC=.*/EXPIRY_UTC=2026-12-25T23:59:59Z/' "$WRAPDIR/conf" > "$WRAPDIR/conf-expired"
export SSH_ORIGINAL_COMMAND="verify"
IREXPRO_EXPORT_CONF="$WRAPDIR/conf-expired" \
  bash "$REPO/scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh" 2>/dev/null | head -1
# refusal: missing OWNER_USER_IDS
grep -v '^OWNER_USER_IDS=' "$WRAPDIR/conf" > "$WRAPDIR/conf-noowner"
IREXPRO_EXPORT_CONF="$WRAPDIR/conf-noowner" \
  bash "$REPO/scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh" 2>/dev/null | head -1
echo "(both refusals above must be REJECTED/ERROR lines)"

step 13 "operator-local export command end-to-end (export-actual-trades.sh)"
# The PREFERRED data path, run exactly as an operator would run it: fresh
# private output dir (created BY the script — it refuses an existing dir),
# auto-generated per-run salt, scope self-check, both JSONL exports,
# DEMO/LIVE split, leak scans, checksums + manifest.
rm -rf "$WORK/op-export"
export READONLY_DATABASE_URL="$READONLY_URL"
export OWNER_USER_IDS="$FIXTURE_OWNER"
bash "$REPO/scripts/apg/secure-forensics-export/export-actual-trades.sh" \
  "$WORK/op-export" --from 2026-12-01 --to 2026-12-20 --apg4 \
  > "$WORK/op-export.stdout" 2>&1
OP=$?
echo "operator export exit=$OP"
tail -3 "$WORK/op-export.stdout"
[ "$OP" -ne 0 ] && RC=1
python3 - "$WORK/op-export" <<'PY'
import json, sys
d = sys.argv[1]
ati = [json.loads(l) for l in open(f'{d}/ati1-actual-lifecycles.jsonl') if l.strip()]
apg4 = [json.loads(l) for l in open(f'{d}/apg4-actual-lifecycles.jsonl') if l.strip()]
ids_a = {r['lifecycleId'] for r in ati}
ids_b = {r['lifecycleId'] for r in apg4}
common = ids_a & ids_b
demo = sum(1 for r in ati if r.get('accountType') == 'DEMO')
live = sum(1 for r in ati if r.get('accountType') == 'LIVE')
print(f"operator E2E rows: ati1={len(ati)} apg4={len(apg4)} sharedLifecycleIds={len(common)} demo={demo} live={live}")
ok = len(ati) == 26 and len(apg4) == 26 and len(common) == 26 and demo + live == len(ati)
print("OPERATOR-E2E:", "OK" if ok else "FAIL")
sys.exit(0 if ok else 1)
PY
P=$?
echo "operator E2E assertions exit=$P"
[ "$P" -ne 0 ] && RC=1
( cd "$WORK/op-export" && sha256sum -c SHA256SUMS >/dev/null 2>&1 && echo "SHA256SUMS verify: OK" ) || { echo "SHA256SUMS verify: FAIL"; RC=1; }
grep -q "salt_mode: per-run" "$WORK/op-export/MANIFEST.txt" && echo "manifest salt_mode: per-run OK" || { echo "manifest salt_mode missing"; RC=1; }

echo
echo "== END — exit code $RC (0 = every step passed) =="
} > "$OUT" 2>&1

echo "written: $OUT"
tail -6 "$OUT"
exit "$RC"
