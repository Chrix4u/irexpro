#!/usr/bin/env bash
# IREX-ATI-001 R3 — corrected-export end-to-end validation pipeline.
#
# Re-runs the COMPLETE corrected flow against the representative PostgreSQL
# 18.1 database and writes the evidence log:
#   1. environment + migration-chain proof
#   2. secure read-only role + view creation (corrected 01-create-readonly-role.sql)
#   3. representative fixture (deterministic, ground truth emitted)
#   4. corrected ATI-001 export — MODE 1 (out_path) as the read-only role
#   5. corrected ATI-001 export — MODE 2 (stdout redirect) — byte-identity
#   6. psql 17 client compatibility — byte-identity
#   7. validation harness (trade counts / timestamps / realized P&L /
#      commissions / candle coverage / missing data / DEMO-LIVE / RC-4 guard)
#   8. analyzer ACTUAL-mode run (DEMO/LIVE cohorts, full §2 metric set)
#   9. corrected APG-004 replay export + replay-engine consumability proof
#  10. corrected APG-001 CSV legacy export
#
# Usage: bash scripts/apg/ati1-r3-export-pipeline.sh   (from the repo root)
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source /home/z/my-project/scripts/r3-pg-env.sh
EVDIR="${R3_EVIDENCE_DIR:-/home/z/my-project/scripts/ati1-r3/evidence}"
mkdir -p "$EVDIR"
OUT="$EVDIR/r3-export-run-corrected.log"
WORK=/tmp/ati1-r3-pipeline
mkdir -p "$WORK"

# TEST-ONLY credential: the password below guards the LOCAL representative
# fixture database (synthetic data, throwaway instance) — it is never a
# production secret and exists only so the pipeline exercises the real
# password-auth path of the corrected role script.
export READONLY_URL="postgresql://apg_research_export:r3-test-export-pw@${PGDATABASE}?host=${PGSOCK}&port=${PGPORT}"
# APG-006 security closure: the fixture owner (owner A) — the MANDATORY
# owner allow-list variable for every export (guard refuses without it)
export FIXTURE_OWNER="11111111-1111-4111-8111-111111111111"

run() { echo "+ $*"; "$@"; }

{
echo "== IREX-ATI-001 R3 — corrected export end-to-end validation =="
echo "== date: $(date -u +%Y-%m-%dT%H:%M:%SZ) =="
echo
echo "--------------------------------------------------------------------------------"
echo "[1] environment"
echo "--------------------------------------------------------------------------------"
"$PSQL" --version
"$PGBIN/postgres" --version
r3-pg-start >/dev/null 2>&1 || true
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc \
  "SELECT version(); SELECT count(*) FROM migrations;"
echo "(second count = migrations applied — the full production chain)"
echo
echo "--------------------------------------------------------------------------------"
echo "[2] secure read-only role + broker-identity view (corrected script)"
echo "--------------------------------------------------------------------------------"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" \
  -v export_password="r3-test-export-pw" \
  -f "$REPO/scripts/apg/secure-forensics-export/01-create-readonly-role.sql" 2>&1 | tail -10
echo
echo "--------------------------------------------------------------------------------"
echo "[3] representative fixture (deterministic; seed 20261226)"
echo "--------------------------------------------------------------------------------"
python3 "$REPO/scripts/apg/ati1-export-fixture.py" \
  --socket-dir "$PGSOCK" --port "$PGPORT" --user "$PGSUPER" \
  --database "$PGDATABASE" --ground-truth "$WORK/ground-truth.json"
echo
echo "--------------------------------------------------------------------------------"
echo "[4] corrected ATI-001 export — MODE 1 (out_path), secure read-only role"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/ati1-export.jsonl" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" 2>"$WORK/ati1-export.stderr"
echo "exit=$?"
echo "-- summary (stderr):"
cat "$WORK/ati1-export.stderr"
echo "-- rows: $(grep -c '' "$WORK/ati1-export.jsonl")"
sha256sum "$WORK/ati1-export.jsonl"
echo
echo "--------------------------------------------------------------------------------"
echo "[5] MODE 2 (stdout redirect) — must be byte-identical"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" \
  > "$WORK/ati1-export-mode2.jsonl" 2>/dev/null
echo "exit=$?"
cmp "$WORK/ati1-export.jsonl" "$WORK/ati1-export-mode2.jsonl" && echo "byte-identical: OK"
echo
echo "--------------------------------------------------------------------------------"
echo "[6] psql 17 client compatibility — byte-identical"
echo "--------------------------------------------------------------------------------"
PSQL17="${PSQL17_CLIENT:-}"   # optional second psql client for cross-version byte-identity
if [ -n "$PSQL17" ] && [ -x "$PSQL17" ]; then
"$PSQL17" -q "$READONLY_URL" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/ati1-export-pg17.jsonl" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" 2>/dev/null
echo "exit=$?"
cmp "$WORK/ati1-export.jsonl" "$WORK/ati1-export-pg17.jsonl" && echo "byte-identical: OK (cross-client)"
else
echo "SKIPPED: no second psql client available (set PSQL17_CLIENT to enable)"
fi
echo
echo "--------------------------------------------------------------------------------"
echo "[7] validation harness (ground truth)"
echo "--------------------------------------------------------------------------------"
python3 "$REPO/scripts/apg/ati1-export-validation.py" \
  --export "$WORK/ati1-export.jsonl" \
  --ground-truth "$WORK/ground-truth.json" \
  --summary-log "$WORK/ati1-export.stderr" \
  --compare "$WORK/ati1-export-mode2.jsonl"
echo "validation exit=$?"
echo
echo "--------------------------------------------------------------------------------"
echo "[8] analyzer ACTUAL-mode run (DEMO/LIVE cohorts; full §2 metrics)"
echo "--------------------------------------------------------------------------------"
python3 "$REPO/scripts/apg/ati-actual-trade-forensics.py" \
  --input "$WORK/ati1-export.jsonl" --out-dir "$WORK/forensics"
echo "-- DEMO/LIVE headline:"
grep -E "^## |^- Win rate|initially profitable" "$WORK/forensics/forensics-report.md" | head -10
echo
echo "--------------------------------------------------------------------------------"
echo "[9] corrected APG-004 replay export + engine consumability"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/apg4-export.jsonl" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/apg4-actual-trade-replay-export.sql" 2>"$WORK/apg4-export.stderr"
echo "exit=$? rows=$(grep -c '' "$WORK/apg4-export.jsonl")"
head -3 "$WORK/apg4-export.stderr"
(cd "$REPO" && node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
  -O '{"module":"commonjs"}' apps/api/scripts/apg-replay-v2.ts \
  --input "$WORK/apg4-export.jsonl" --policies A,C15,F6B \
  --dump-outcomes "$WORK/apg4-replay-outcomes.jsonl" \
  --summary "$WORK/apg4-replay-summary.json" 2>&1 | tail -5)
echo "replay exit=$? (engine consumes the corrected export; fixture data is synthetic"
echo "so the numbers are meaningless economically — this proves the BRIDGE only)"
echo
echo "--------------------------------------------------------------------------------"
echo "[10] corrected APG-001 legacy CSV export"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" -v owner_user_ids="$FIXTURE_OWNER" \
  -f "$REPO/scripts/apg/trade-forensics-export.sql" \
  -o "$WORK/apg1-forensics.csv" 2>&1 | head -3
echo "exit=$? rows=$(grep -c '' "$WORK/apg1-forensics.csv") (incl. header)"
head -1 "$WORK/apg1-forensics.csv" | cut -c1-140
echo
echo "== END — all steps above exit 0 unless noted =="
} > "$OUT" 2>&1

echo "written: $OUT"
tail -5 "$OUT"
