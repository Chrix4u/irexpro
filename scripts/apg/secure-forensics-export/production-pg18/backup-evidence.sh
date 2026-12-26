#!/usr/bin/env bash
# IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — BACKUP.
# Takes and VERIFIES the pre-migration backup, then performs a full RESTORE
# DRILL into a scratch database and compares object inventories.
#
#   ADMIN_DATABASE_URL=postgresql://...  BACKUP_DIR=/secure/backups \
#     bash backup-evidence.sh [pre-inventory.txt]
#
# Writes into $BACKUP_DIR:
#   pre-migration-<ts>.dump      (pg_dump -Fc, whole database)
#   pre-migration-<ts>.dump.sha256
#   pre-migration-<ts>.toc.txt   (pg_restore --list)
# Inventory comparison: the scratch database restored from the dump must
# contain EXACTLY the object inventory of the live database (pre-migration).
set -euo pipefail

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL must be set}"
BACKUP_DIR="${1:?usage: backup-evidence.sh <backup-dir> [pre-inventory.txt]}"
PRE_INV="${2:-}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
DUMP="$BACKUP_DIR/pre-migration-$TS.dump"

echo "== [B1] pg_dump -Fc (whole database) =="
pg_dump "$ADMIN_DATABASE_URL" -Fc -f "$DUMP"
sha256sum "$DUMP" | tee "$DUMP.sha256"
ls -la "$DUMP"

echo "== [B2] TOC verification (pg_restore --list parses; entry count) =="
pg_restore --list "$DUMP" > "$BACKUP_DIR/pre-migration-$TS.toc.txt"
echo "TOC entries: $(grep -cE '^[0-9]+;' "$BACKUP_DIR/pre-migration-$TS.toc.txt")"
grep -qE 'TABLE DATA (trading|broker|market_data)' "$BACKUP_DIR/pre-migration-$TS.toc.txt" \
  && echo "TOC contains schema data sections: OK"

echo "== [B3] RESTORE DRILL into scratch database =="
SCRATCH="irexpro_backup_drill_$TS"
# createdb/dropdb/pg_restore read PGHOST/PGPORT/PGUSER (not DATABASE_URL) —
# export them from the URL so all restore tooling hits the right instance.
eval "$(python3 - "$ADMIN_DATABASE_URL" <<'PY'
from urllib.parse import urlsplit, parse_qs
import sys
u = urlsplit(sys.argv[1])
q = parse_qs(u.query)
host = q.get('host', [u.hostname or ''])[0]
port = q.get('port', [u.port or 5432])[0]
user = q.get('user', [u.username or ''])[0]
print(f"export PGHOST={host!r} PGPORT={port!r} PGUSER={user!r}")
PY
)"
CLEAN_URL="${ADMIN_DATABASE_URL%%\?*}"
DBNAME_FROM_URL="${CLEAN_URL##*/}"
dropdb --if-exists "$SCRATCH" 2>/dev/null || true
createdb "$SCRATCH"
pg_restore -d "$SCRATCH" --no-owner --no-privileges "$DUMP" 2>"$BACKUP_DIR/restore-drill-$TS.stderr" \
  || { echo "pg_restore reported errors:"; tail -5 "$BACKUP_DIR/restore-drill-$TS.stderr"; exit 1; }
echo "restore drill: OK"

echo "== [B4] inventory comparison (live vs restored) =="
inv() {
  psql "$1" -Atc "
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
inv "$ADMIN_DATABASE_URL" > "$BACKUP_DIR/inventory-live-$TS.txt"
inv "$SCRATCH"             > "$BACKUP_DIR/inventory-restored-$TS.txt"
if cmp -s "$BACKUP_DIR/inventory-live-$TS.txt" "$BACKUP_DIR/inventory-restored-$TS.txt"; then
  echo "inventory match: OK ($(wc -l < "$BACKUP_DIR/inventory-live-$TS.txt") objects)"
else
  echo "inventory MISMATCH:"; diff "$BACKUP_DIR/inventory-live-$TS.txt" "$BACKUP_DIR/inventory-restored-$TS.txt" | head -10
  exit 1
fi

if [ -n "$PRE_INV" ]; then
  echo "== [B5] restored inventory vs PRE-MIGRATION snapshot =="
  if cmp -s "$PRE_INV" "$BACKUP_DIR/inventory-restored-$TS.txt"; then
    echo "restored state == pre-migration snapshot: OK"
  else
    echo "restored state differs from pre-migration snapshot:"; diff "$PRE_INV" "$BACKUP_DIR/inventory-restored-$TS.txt" | head -10
    exit 1
  fi
fi

dropdb --if-exists "$SCRATCH"
echo "== BACKUP EVIDENCE COMPLETE (dump: $DUMP) =="
