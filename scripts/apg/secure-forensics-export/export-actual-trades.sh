#!/usr/bin/env bash
# IREX-APG-006 SECURITY CLOSURE — Secure OPERATOR-LOCAL actual-trade export.
#
# The preferred data path (no VPS access, no interactive shell anywhere): the
# operator runs this ON THE HOST that already holds the read-only export role
# and transfers only the resulting pseudonymized files.
#
# What it does (in order, fail-closed at every step):
#   0. requires READONLY_DATABASE_URL (apg_research_export role) and
#      OWNER_USER_IDS (the owner user uuids whose connections may be exported)
#   1. scope self-check — prints the server-side authorization state and
#      REFUSES to continue if the scope is empty or an in-scope connection is
#      owned by a user outside OWNER_USER_IDS
#   2. the enriched ATI-001 forensic export (JSONL; per-trade M1+M5 history,
#      costs, slippage, APG/ATI shadow decisions) — mandatory guard inside
#   3. the APG-004 replay export (JSONL, replay-engine compatible)  [--apg4]
#   4. DEMO/LIVE dataset split with checksums
#   5. local scans: no raw uuid-shaped identifier, no email-like token, no
#      credential-named token in ANY produced file
#   6. SHA256SUMS + MANIFEST (scope report, row counts, salts, dates)
#
# Usage:
#   export READONLY_DATABASE_URL='postgresql://apg_research_export:<pw>@<host>:5432/<db>'
#   export OWNER_USER_IDS='<owner-uuid>[,<owner2-uuid>...]'
#   bash export-actual-trades.sh /secure-exports/actual-$(date -u +%Y%m%d) \
#     --from 2026-11-26 --to 2026-12-27 [--apg4] [--salt <per-run-salt>]
#
# Prereq (once, superuser):
#   psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
#     -f 01-create-readonly-role.sql
#   psql "$ADMIN_DATABASE_URL" -v conn_id=<uuid> -v owner_user_id=<uuid> \
#     -v data_from="2026-11-26T00:00:00Z" -v data_to="2026-12-27T00:00:00Z" \
#     -v reason="actual-trade export <date>" -f 01a-register-export-scope.sql
set -euo pipefail

OUT_DIR="${1:?usage: export-actual-trades.sh <output-dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--apg4] [--salt <salt>]}"
shift || true
FROM="2026-11-26"; TO="2026-12-27"; WITH_APG4=0; SALT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="$2"; shift 2 ;;
    --to)   TO="$2";   shift 2 ;;
    --apg4) WITH_APG4=1; shift ;;
    --salt) SALT="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

: "${READONLY_DATABASE_URL:?READONLY_DATABASE_URL must be set (apg_research_export role, created by 01-create-readonly-role.sql)}"
: "${OWNER_USER_IDS:?OWNER_USER_IDS must be set (comma-separated owner user uuids — the export guard refuses to run without it)}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATE_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
[[ "$FROM" =~ $DATE_RE ]] && [[ "$TO" =~ $DATE_RE ]] || { echo "bad --from/--to date" >&2; exit 2; }

# Reject invalid/reversed/oversized date ranges before writing an artifact.
python3 - "$FROM" "$TO" <<'PY'
from datetime import date
import sys
try:
    span = (date.fromisoformat(sys.argv[2]) - date.fromisoformat(sys.argv[1])).days
except ValueError:
    sys.exit("REFUSED: invalid calendar date")
if not 0 < span <= 45:
    sys.exit("REFUSED: export window must be 1–45 days")
PY
# A new private directory prevents stale or partially exported files from
# being confused with a verified evidence package. Resolve relative paths.
umask 077
mkdir -- "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
cd "$OUT_DIR"
# Use a fresh salt unless an operator supplies one for a deliberate repeat.
if [ -z "$SALT" ]; then SALT="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"; fi
SALT_ARGS=(-v export_salt="$SALT")

echo "== [1] scope self-check (server-side registration + owner allow-list) =="
{ echo "SET apg.export_salt = 'scope-self-check';"
  echo "SELECT * FROM trading.apg_export_scope_report;"
  echo "SELECT bc.broker_id, bc.account_type, bc.user_pseudonym AS owner_pseudonym FROM trading.apg_export_broker_connections bc ORDER BY 1, 2;"
} | psql "$READONLY_DATABASE_URL" -q -v ON_ERROR_STOP=1 -v owner_user_ids="$OWNER_USER_IDS" -f - 2>&1
SCOPE_N="$(psql "$READONLY_DATABASE_URL" -q -At -v owner_user_ids="$OWNER_USER_IDS" \
  -c "SET apg.export_salt='scope-self-check'; SELECT count(*) FROM trading.apg_export_broker_connections;")"
[ "$SCOPE_N" -gt 0 ] || { echo "REFUSED: export scope is EMPTY (register connections with 01a-register-export-scope.sql)" >&2; exit 1; }
echo "authorized connections: $SCOPE_N"
# Do not silently deliver a truncated interval when one registered connection
# does not authorize the requested dates. Direct view access is bounded too.
OUTSIDE_N="$(psql "$READONLY_DATABASE_URL" -q -At -v ON_ERROR_STOP=1 \
  -v requested_from="$FROM" -v requested_to="$TO" <<'SQL'
SET TIME ZONE 'UTC';
SET apg.export_salt='scope-self-check';
SELECT count(*) FROM trading.apg_export_broker_connections
WHERE authorized_from > :'requested_from'::timestamptz
   OR authorized_to < :'requested_to'::timestamptz;
SQL
)"
[ "$OUTSIDE_N" = "0" ] || { echo "REFUSED: requested date window exceeds registered authorization" >&2; exit 1; }

echo "== [2] ATI-001 enriched actual-trade export ($FROM .. $TO) =="
psql "$READONLY_DATABASE_URL" -q -v ON_ERROR_STOP=1 \
  -v owner_user_ids="$OWNER_USER_IDS" "${SALT_ARGS[@]}" \
  -v from_date="'$FROM'" -v to_date="'$TO'" \
  -v out_path="$OUT_DIR/ati1-actual-lifecycles.jsonl" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" 2> "$OUT_DIR/ati1-export-summary.stderr"
echo "rows: $(grep -c '' "$OUT_DIR/ati1-actual-lifecycles.jsonl")"
sed -n '3p' "$OUT_DIR/ati1-export-summary.stderr"

if [ "$WITH_APG4" = "1" ]; then
  echo "== [3] APG-004 replay-lifecycle export =="
  psql "$READONLY_DATABASE_URL" -q -v ON_ERROR_STOP=1 \
    -v owner_user_ids="$OWNER_USER_IDS" "${SALT_ARGS[@]}" \
    -v from_date="'$FROM'" -v to_date="'$TO'" \
    -v out_path="$OUT_DIR/apg4-actual-lifecycles.jsonl" \
    -f "$REPO/scripts/apg/apg4-actual-trade-replay-export.sql" 2> "$OUT_DIR/apg4-export-summary.stderr"
  echo "rows: $(grep -c '' "$OUT_DIR/apg4-actual-lifecycles.jsonl")"
fi

echo "== [4] DEMO/LIVE split =="
python3 "$REPO/scripts/apg/ati1-split-demo-live.py" "$OUT_DIR/ati1-actual-lifecycles.jsonl"
# Unknown account types cannot silently disappear in the separate cohorts.
python3 - "$OUT_DIR/ati1-actual-lifecycles.jsonl" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    for line in source:
        if line.strip() and json.loads(line).get("accountType") not in ("DEMO", "LIVE"):
            sys.exit("REFUSED: unexpected accountType in export")
PY

echo "== [5] local leak scans (raw uuid / email / credential tokens) =="
UUID_RE='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
for f in "$OUT_DIR"/*.jsonl "$OUT_DIR"/*.csv; do
  [ -f "$f" ] || continue
  if grep -qE "$UUID_RE" "$f"; then
    echo "REFUSED: raw uuid-shaped identifier found in $f — pseudonymization broken" >&2
    exit 1
  fi
  if grep -qE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$f"; then
    echo "REFUSED: email-like token found in $f" >&2; exit 1
  fi
  if grep -qEi 'access_token|refresh_token|api_key|password|secret' "$f"; then
    echo "REFUSED: credential-named token found in $f" >&2; exit 1
  fi
done
echo "scans clean"

echo "== [6] checksums + manifest =="
files=(ati1-actual-lifecycles.jsonl ati1-actual-lifecycles-demo.jsonl ati1-actual-lifecycles-live.jsonl)
if [ "$WITH_APG4" = "1" ]; then files+=(apg4-actual-lifecycles.jsonl); fi
sha256sum "${files[@]}" > SHA256SUMS
sha256sum -c SHA256SUMS
{
  echo "IREX-APG-006 secure operator-local actual-trade export"
  echo "generated_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host: $(hostname)"
  echo "role: apg_research_export (restricted views, SELECT-only)"
  echo "owner_scoping: OWNER_USER_IDS mandatory guard (passed)"
  echo "scope: server-side trading.apg_research_export_scope ($SCOPE_N authorized connection(s))"
  echo "window_utc: $FROM .. $TO (exclusive end)"
  echo "pseudonyms: lifecycleId = actual- + HMAC-SHA256(trade_id, apg.export_salt); user ids HMAC-pseudonymized"
  echo "salt_mode: per-run (operator-supplied or securely generated)"
  echo "rows:"
  for f in ati1-actual-lifecycles.jsonl ati1-actual-lifecycles-demo.jsonl \
           ati1-actual-lifecycles-live.jsonl apg4-actual-lifecycles.jsonl; do
    [ -f "$OUT_DIR/$f" ] && echo "  $f: $(grep -c '' "$OUT_DIR/$f")"
  done
  echo "summary:"
  cat "$OUT_DIR/ati1-export-summary.stderr"
} > MANIFEST.txt

echo "DONE -> $OUT_DIR"
cat SHA256SUMS
