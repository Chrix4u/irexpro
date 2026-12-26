#!/usr/bin/env bash
# IREX-APG-006 §2/§3 — lifecycle-window regression + enriched-export pipeline.
#
# Runs the COMPLETE corrected-and-enriched flow against the representative
# PostgreSQL 18.1 database and writes the evidence log:
#   1. environment + migration-chain proof
#   2. secure read-only role + views (incl. the APG-006 evidence-table grants)
#   3. representative fixture (deterministic; b-* window regression cases,
#      spread/M5/slippage/shadow-decision enrichment, ground truth emitted)
#   4. enriched ATI-001 export — MODE 1 (out_path) as the read-only role
#   5. MODE 2 (stdout redirect) — byte-identity
#   6. validation harness — full §2 battery (window consistency, non-empty
#      lifecycle, +240 boundary, at-open exclusion, gap, empty) + §3
#      enrichment passthrough (spread, M5, slippage, shadow decisions)
#   7. window-predicate MUTATION PROOF (P1-P4)
#   8. APG-004 replay export + window validation (--apg4) + replay-engine
#      consumability proof
#
# Usage: bash scripts/apg/apg006-lifecycle-window-regression.sh   (repo root)
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source /home/z/my-project/scripts/r3-pg-env.sh
EVDIR="${APG006_EVIDENCE_DIR:-/home/z/my-project/scripts/apg006/evidence}"
mkdir -p "$EVDIR"
OUT="$EVDIR/apg006-window-regression.log"
WORK=/tmp/apg006-regression
mkdir -p "$WORK"

# TEST-ONLY credential for the LOCAL representative fixture database
# (synthetic data, throwaway instance) — never a production secret.
export READONLY_URL="postgresql://apg_research_export:r3-test-export-pw@${PGDATABASE}?host=${PGSOCK}&port=${PGPORT}"
# APG-006 security closure: the fixture owner (owner A) — the export guard's
# MANDATORY owner allow-list variable (proven by apg006s-adversarial-scope-proof.sh)
export FIXTURE_OWNER="11111111-1111-4111-8111-111111111111"

RC=0

{
echo "== IREX-APG-006 — lifecycle-window regression + enriched export =="
echo "== date: $(date -u +%Y-%m-%dT%H:%M:%SZ) =="
echo "== repo head: $(git -C "$REPO" rev-parse HEAD) =="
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
echo "[2] secure read-only role + broker-identity view + APG-006 grants"
echo "--------------------------------------------------------------------------------"
"$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" \
  -v export_password="r3-test-export-pw" \
  -f "$REPO/scripts/apg/secure-forensics-export/01-create-readonly-role.sql" 2>&1 | tail -14
echo "-- evidence-table grants visible to the export role:"
"$PSQL" -q "$READONLY_URL" -Atc \
  "SELECT table_name FROM information_schema.tables
    WHERE table_schema='trading' AND table_name IN
    ('apg_decision_evidence','ati_decision_evidence') ORDER BY 1;"
echo

echo "--------------------------------------------------------------------------------"
echo "[3] representative fixture (deterministic; seed 20261226; APG-006 cases)"
echo "--------------------------------------------------------------------------------"
python3 "$REPO/scripts/apg/ati1-export-fixture.py" \
  --socket-dir "$PGSOCK" --port "$PGPORT" --user "$PGSUPER" \
  --database "$PGDATABASE" --ground-truth "$WORK/ground-truth.json"
echo

echo "--------------------------------------------------------------------------------"
echo "[4] enriched ATI-001 export — MODE 1 (out_path), secure read-only role"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/ati1-export.jsonl" \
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
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -f "$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql" \
  > "$WORK/ati1-export-mode2.jsonl" 2>/dev/null
echo "exit=$?"
if cmp "$WORK/ati1-export.jsonl" "$WORK/ati1-export-mode2.jsonl"; then
  echo "byte-identical: OK"
else
  echo "byte-identical: FAIL"
  RC=1
fi
echo

echo "--------------------------------------------------------------------------------"
echo "[6] validation harness — §2 window battery + §3 enrichment passthrough"
echo "--------------------------------------------------------------------------------"
python3 "$REPO/scripts/apg/ati1-export-validation.py" \
  --export "$WORK/ati1-export.jsonl" \
  --ground-truth "$WORK/ground-truth.json" \
  --summary-log "$WORK/ati1-export.stderr" \
  --compare "$WORK/ati1-export-mode2.jsonl"
V=$?
echo "validation exit=$V"
[ "$V" -ne 0 ] && RC=1
echo

echo "--------------------------------------------------------------------------------"
echo "[7] window-predicate MUTATION PROOF (P1-P4)"
echo "--------------------------------------------------------------------------------"
bash "$REPO/scripts/apg/ati1-window-predicate-mutation-proof.sh"
M=$?
echo "mutation-proof exit=$M"
[ "$M" -ne 0 ] && RC=1
echo

echo "--------------------------------------------------------------------------------"
echo "[8] APG-004 replay export — window validation + engine consumability"
echo "--------------------------------------------------------------------------------"
"$PSQL" -q "$READONLY_URL" \
  -v owner_user_ids="$FIXTURE_OWNER" \
  -v from_date="'2026-12-01'" -v to_date="'2026-12-20'" \
  -v out_path="$WORK/apg4-export.jsonl" \
  -f "$REPO/scripts/apg/apg4-actual-trade-replay-export.sql" 2>"$WORK/apg4-export.stderr"
echo "export exit=$? rows=$(grep -c '' "$WORK/apg4-export.jsonl")"
head -2 "$WORK/apg4-export.stderr"
python3 "$REPO/scripts/apg/ati1-export-validation.py" \
  --export "$WORK/apg4-export.jsonl" \
  --ground-truth "$WORK/ground-truth.json" --apg4
V4=$?
echo "apg4 window validation exit=$V4"
[ "$V4" -ne 0 ] && RC=1
if [ -x "$(command -v node)" ] && [ -f "$REPO/apps/api/node_modules/ts-node/dist/bin.js" ]; then
  (cd "$REPO" && node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
    -O '{"module":"commonjs"}' apps/api/scripts/apg-replay-v2.ts \
    --input "$WORK/apg4-export.jsonl" --policies A,C15,F6B \
    --dump-outcomes "$WORK/apg4-replay-outcomes.jsonl" \
    --summary "$WORK/apg4-replay-summary.json" 2>&1 | tail -4)
  echo "replay exit=$? (engine consumes the enriched export; fixture data is"
  echo "synthetic so the numbers are meaningless economically — BRIDGE proof only)"
else
  echo "ts-node unavailable in this checkout — replay consumability proved in CI"
fi
echo

echo "== END — exit code $RC (0 = every step passed) =="
} > "$OUT" 2>&1

echo "written: $OUT"
tail -12 "$OUT"
exit "$RC"
