#!/usr/bin/env bash
# IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — MASTER DRILL.
# Runs the COMPLETE evidence sequence against a representative PostgreSQL
# 18.1 instance that already carries the FULL production migration chain
# MINUS the two evidence migrations and WITHOUT the export registry (i.e.
# production's current state per the 2026-12-26 instruction):
#
#   [0] environment + version recording (must be 18.1)
#   [1] pre-migration inventory snapshot
#   [2] backup evidence: pg_dump -Fc + TOC + sha256 + full restore drill
#       with inventory comparison (backup-evidence.sh)
#   [3] 00-preflight.sql
#   [4] 10-apg-evidence-stores.sql + 20-ati-stores.sql (exact TypeORM
#       mirrors) + TypeORM bookkeeping rows
#   [5] 30-export-registry-and-views.sh (runs the CANONICAL operator script)
#   [6] verify-migration.sql
#   [7] rollback.sql + verify-rollback.sql + inventory == pre-snapshot
#   [8] re-apply 10 + 20 + 30 + verify-migration.sql (final state = migrated)
#
# Usage (representative 18.1 cluster):
#   export ADMIN_DATABASE_URL='postgresql://<superuser>@<host>:<port>/<db>'
#   export BACKUP_DIR=/secure/backups/evidence
#   bash run-evidence.sh
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL must be set}"
: "${BACKUP_DIR:?BACKUP_DIR must be set}"
export EXPORT_ROLE_PASSWORD="${EXPORT_ROLE_PASSWORD:-drill-only-password-rotate}"
mkdir -p "$BACKUP_DIR"
LOG="$BACKUP_DIR/pg18-migration-drill.log"
RC=0

step() { echo; echo "────────────────────────────────────────────────────────────"; echo "[$1] $2"; echo "────────────────────────────────────────────────────────────"; }
inv() {
  psql "$ADMIN_DATABASE_URL" -Atc "
    SELECT 'table:'||s.nspname||'.'||c.relname FROM pg_class c
      JOIN pg_namespace s ON s.oid = c.relnamespace
      WHERE s.nspname IN ('trading','market_data','broker') AND c.relkind IN ('r','p')
    UNION ALL
    SELECT 'view:'||s.nspname||'.'||c.relname FROM pg_class c
      JOIN pg_namespace s ON s.oid = c.relnamespace
      WHERE s.nspname IN ('trading','market_data','broker') AND c.relkind IN ('v','m')
    UNION ALL
    SELECT 'func:'||p.oid::regprocedure::text FROM pg_proc p
      JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname IN ('trading','market_data','broker')
    ORDER BY 1;"
}

{
echo "== IREX-APG-006 PRODUCTION MIGRATION EVIDENCE DRILL — PostgreSQL 18.1 =="
echo "== date: $(date -u +%Y-%m-%dT%H:%M:%SZ) =="

step 0 "environment"
psql "$ADMIN_DATABASE_URL" -Atc "SELECT version();"
psql "$ADMIN_DATABASE_URL" -Atc "SELECT count(*) || ' migrations recorded' FROM migrations;"

step 1 "pre-migration inventory snapshot"
inv > "$BACKUP_DIR/inventory-pre-migration.txt"
echo "objects (tables/views/functions in trading+market_data+broker): $(wc -l < "$BACKUP_DIR/inventory-pre-migration.txt")"

step 2 "backup evidence + restore drill"
bash "$DIR/backup-evidence.sh" "$BACKUP_DIR" "$BACKUP_DIR/inventory-pre-migration.txt" || RC=1

step 3 "preflight"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/00-preflight.sql" 2>&1 || RC=1

step 4 "evidence migrations (exact TypeORM mirrors) + bookkeeping"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/10-apg-evidence-stores.sql" 2>&1 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/20-ati-stores.sql" 2>&1 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -c "
  INSERT INTO migrations (timestamp, name) VALUES
    (1796300000000, 'CreateApgDecisionEvidence1796300000000'),
    (1796400000000, 'CreateAtiStores1796400000000');" || RC=1

step 5 "export registry + restricted views (canonical operator script)"
bash "$DIR/30-export-registry-and-views.sh" 2>&1 | tail -4 || RC=1

step 6 "verify-migration"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/verify-migration.sql" 2>&1 || RC=1

step 7 "rollback drill (exact reverse + verification + inventory parity)"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/rollback.sql" 2>&1 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/verify-rollback.sql" 2>&1 || RC=1
inv > "$BACKUP_DIR/inventory-post-rollback.txt"
if cmp -s "$BACKUP_DIR/inventory-pre-migration.txt" "$BACKUP_DIR/inventory-post-rollback.txt"; then
  echo "post-rollback inventory == pre-migration snapshot: OK"
else
  echo "POST-ROLLBACK INVENTORY MISMATCH:"; diff "$BACKUP_DIR/inventory-pre-migration.txt" "$BACKUP_DIR/inventory-post-rollback.txt" | head -10; RC=1
fi

step 8 "re-apply (final state = migrated) + verify"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/10-apg-evidence-stores.sql" 2>&1 | tail -1 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/20-ati-stores.sql" 2>&1 | tail -1 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -c "
  INSERT INTO migrations (timestamp, name) VALUES
    (1796300000000, 'CreateApgDecisionEvidence1796300000000'),
    (1796400000000, 'CreateAtiStores1796400000000');" || RC=1
bash "$DIR/30-export-registry-and-views.sh" 2>&1 | tail -2 || RC=1
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$DIR/verify-migration.sql" 2>&1 || RC=1

echo
echo "== END — drill exit code $RC (0 = every step passed) =="
} > "$LOG" 2>&1

echo "written: $LOG"
tail -4 "$LOG"
exit "$RC"
