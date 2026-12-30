#!/usr/bin/env bash
# IREX-SPH-001 — direct-view adversarial scope proof battery for the scoped
# SHADOW ledger views and the owner-scoped incident export (PR #1104 review
# findings 3 + 4). Runs against the disposable representative PostgreSQL
# (full 100-migration chain) with the deterministic fixture
# scripts/apg/sph001-view-fixture.sql applied. NO production rows, ever.
#
# Proves, as the RESTRICTED export role (apg_research_export):
#   V1  the role CANNOT read the raw ledgers (permission denied)
#   V2  the role CAN read the two ledger views
#   V3  exactly the positive ledger rows are visible (6 f6b + 6 sph)
#   V4  EVERY adversarial case is invisible through BOTH views:
#       expired registration, revoked registration, missing data window,
#       closed_at before the window, closed_at after the window, OPEN trade,
#       transferred connection owner, soft-deleted connection, foreign
#       user's connection, foreign-user ledger identity, mismatched ledger
#       connection, mismatched ledger account type
#   V5  the views expose NO raw user ids (pseudonymized column only)
#   E1  the incident export runs end-to-end under the restricted role and
#       returns both incident trades with the minimized contract
#   E2  the export refuses: missing incident trade id, malformed uuid list,
#       duplicate ids, foreign-owner allow-list, empty owner list
#
# Usage (after 01-create-readonly-role.sql + the fixture):
#   bash scripts/apg/sph001-view-adversarial-proof.sh
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "${APG_PG_ENV_FILE:-/home/z/my-project/scripts/r3-pg-env.sh}"

ADMIN_URL="postgresql://${PGSUPER}@/${PGDATABASE}?host=${PGHOST}&port=${PGPORT}"
ROLE_URL="postgresql://apg_research_export@/${PGDATABASE}?host=${PGHOST}&port=${PGPORT}"
ROLE_PW="${APG_EXPORT_PASSWORD:-export-proof-password}"
EXPORT="scripts/apg/secure-forensics-export/sph001-incident-export.sql"

OWNER_A="11111111-1111-4111-8111-111111111111"
OWNER_B="22222222-2222-4222-8222-222222222222"
T1="10000000-0000-4000-8000-000000000001"
T2="10000000-0000-4000-8000-000000000002"
T3="10000000-0000-4000-8000-000000000003"

export PGPASSWORD="${PGPASSWORD:-postgres}"
admin_psql() { "$PSQL" -q "$ADMIN_URL" -At "$@"; }
# The role connects with its own password (rotated by 01; set here for the
# disposable proof database only). Every role query runs with the per-proof
# export salt in the SAME command batch (custom GUCs are session-local).
SALT="sph001-adversarial-proof"
role_psql()  { PGPASSWORD="$ROLE_PW" "$PSQL" -q "$ROLE_URL" -At -c "SET apg.export_salt='$SALT'; $1"; }

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  [PASS] $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  [FAIL] $1"; }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got '$2' want '$3'"; fi; }

# The export role password on the disposable proof database (operator would
# rotate; this is a fixture-only password for the deterministic run).
admin_psql -c "ALTER ROLE apg_research_export PASSWORD '$ROLE_PW'" >/dev/null

echo "== V1: the raw SHADOW ledgers are NOT readable by the export role =="
for rel in trading.f6b_shadow_evidence trading.sph_shadow_evidence; do
  ERR="$(role_psql "SELECT count(*) FROM $rel" 2>&1 >/dev/null)"
  case "$ERR" in *"permission denied"*) ok "$rel -> permission denied";; *)
    bad "$rel readable by role: $ERR";; esac
done

echo "== V2: the two scoped ledger views ARE readable =="
for v in trading.apg_export_f6b_shadow_evidence trading.apg_export_sph_shadow_evidence; do
  C="$(role_psql "SELECT count(*) FROM $v" 2>&1)"
  check "$v readable" "$(echo "$C" | grep -cE '^[0-9]+$')" "1"
done

echo "== V3: exactly the positive rows are visible =="
C="$(role_psql "SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence")"
check "f6b visible rows" "$C" "6"
C="$(role_psql "SELECT count(*) FROM trading.apg_export_sph_shadow_evidence")"
check "sph visible rows" "$C" "6"
C="$(role_psql "SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence WHERE trade_id IN ('$T1','$T2','$T3') AND phase IN ('F6B','C15_REF')")"
check "f6b positive phases" "$C" "6"
C="$(role_psql "SELECT count(*) FROM trading.apg_export_sph_shadow_evidence WHERE phase IN ('ADMISSION','TERMINAL')")"
check "sph positive phases" "$C" "6"

echo "== V4: every adversarial case is invisible through BOTH views =="
ADVERSARIAL="expired:14 revoked:15 no-window:16 out-before:11 out-after:12 open:13 transferred:17 deleted:18 foreign-conn:19"
for case in $ADVERSARIAL; do
  name="${case%%:*}"; num="${case##*:}"
  tid="10000000-0000-4000-8000-0000000000${num}"
  C="$(role_psql "SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence WHERE trade_id='$tid'")"
  check "f6b $name invisible" "$C" "0"
  C="$(role_psql "SELECT count(*) FROM trading.apg_export_sph_shadow_evidence WHERE trade_id='$tid'")"
  check "sph $name invisible" "$C" "0"
done
C="$(role_psql "SELECT count(*) FROM trading.apg_export_f6b_shadow_evidence WHERE payload->>'reason' IN ('FOREIGN_LEDGER_USER','MISMATCHED_LEDGER_CONNECTION','ACCOUNT_TYPE_MISMATCH')")"
check "f6b identity-mismatch rows invisible" "$C" "0"
C="$(role_psql "SELECT count(*) FROM trading.apg_export_sph_shadow_evidence WHERE payload->>'reason' IN ('FOREIGN_LEDGER_USER','MISMATCHED_LEDGER_CONNECTION','ACCOUNT_TYPE_MISMATCH')")"
check "sph identity-mismatch rows invisible" "$C" "0"

echo "== V5: no raw user ids — pseudonymized column only =="
C="$(role_psql "SELECT count(*) FROM information_schema.columns WHERE table_name IN ('apg_export_f6b_shadow_evidence','apg_export_sph_shadow_evidence') AND column_name='user_id'")"
check "no raw user_id column" "$C" "0"
C="$(role_psql "SELECT count(*) FROM information_schema.columns WHERE table_name IN ('apg_export_f6b_shadow_evidence','apg_export_sph_shadow_evidence') AND column_name='user_pseudonym'")"
check "user_pseudonym present" "$C" "2"

echo "== E1: incident export end-to-end under the restricted role =="
OUT="/tmp/sph001-incident-export-proof.jsonl"
rm -f "$OUT"
PGPASSWORD="$ROLE_PW" "$PSQL" -q "$ROLE_URL" \
  -v export_salt="$SALT" \
  -v owner_user_ids="$OWNER_A" \
  -v trade_ids="$T1,$T2" \
  -v out_path="$OUT" \
  -f "$REPO/$EXPORT" 2>/tmp/sph001-export-summary.txt
RC=$?
check "export exit code" "$RC" "0"
if [ -f "$OUT" ]; then
  N="$(grep -c 'SPH001_INCIDENT_EXPORT' "$OUT")"
  check "exported incident rows" "$N" "2"
  N="$(grep -c '"instrument": "EURUSD"' "$OUT")"
  check "LIVE incident trade exported" "$N" "1"
  N="$(grep -c 'situationClass' "$OUT")"
  check "APG evidence uses the real view contract" "$N" "1"
  N="$(grep -c 'sampleCount' "$OUT" || true)"
  check "no nonexistent sampleCount field" "${N:-0}" "0"
  N="$(grep -c 'spreadClose' "$OUT")"
  check "candles exported with spread" "$N" "1"
  if grep -q "$OWNER_A" "$OUT" || grep -q "$OWNER_B" "$OUT"; then
    bad "raw owner uuid leaked into export"
  else
    ok "no raw owner uuid in export"
  fi
  if grep -qE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' "$OUT"; then
    bad "raw uuid-shaped identifier leaked into export"
  else
    ok "no raw uuid-shaped identifiers in export"
  fi
else
  bad "export output file missing"
fi

echo "== E2: fail-closed negative paths =="
run_export() { PGPASSWORD="$ROLE_PW" "$PSQL" -q "$ROLE_URL" -v ON_ERROR_STOP=1 -v export_salt="$SALT" "$@" -f "$REPO/$EXPORT" >/dev/null 2>/tmp/sph001-neg.txt; echo $?; }
RC="$(run_export -v owner_user_ids="$OWNER_A" -v trade_ids="$T1,10000000-0000-4000-8000-00000000dead")"
check "missing incident trade aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
grep -q "SPH001-EXPORT-ABORT: 1 of 2 requested incident trade" /tmp/sph001-neg.txt && ok "abort names the missing count" || bad "abort message unexpected"
RC="$(run_export -v owner_user_ids="$OWNER_A" -v trade_ids="not-a-uuid")"
check "malformed uuid list aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
RC="$(run_export -v owner_user_ids="$OWNER_A" -v trade_ids="$T1,$T1")"
check "duplicate ids abort (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
RC="$(run_export -v owner_user_ids="$OWNER_B" -v trade_ids="$T1")"
check "foreign owner allow-list aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
RC="$(run_export -v owner_user_ids=" " -v trade_ids="$T1")"
check "empty owner list aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
RC="$(run_export -v trade_ids="$T1")"
check "missing owner_user_ids aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"
RC="$(run_export -v owner_user_ids="$OWNER_A")"
check "missing trade_ids aborts (nonzero)" "$([ "$RC" != 0 ] && echo 1 || echo 0)" "1"

echo
echo "sph001 adversarial proof: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
