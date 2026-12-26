#!/usr/bin/env bash
# IREX-APG-002 §4 — Anonymize-at-source export runner + packaging + checksums.
#
# OPERATOR EXECUTES ON THE PRODUCTION HOST (or bastion with DB reachability).
# Requires: psql (PG 14+ for hmac/pgcrypto), openssl, sha256sum, gzip.
#
# What this script does:
#   1. Generates a per-run export salt (never reused; destroys linkage between
#      export runs while keeping user linkage consistent WITHIN one run).
#   2. Runs the priority (21–22 Dec 2026) and extended (30/60/90-day) exports
#      with the read-only role, anonymized at source (HMAC user pseudonyms,
#      no credential/token/PII columns ever selected).
#   3. Packages everything with SHA256SUMS and a signed-style manifest.
#
# Usage:
#   export EXPORT_DATABASE_URL='postgresql://apg_research_export:...@host:5432/irexpro'
#   bash 04-anonymize-and-package.sh /secure-exports/apg002-$(date -u +%Y%m%d)
set -euo pipefail

OUT_DIR="${1:?usage: 04-anonymize-and-package.sh <output-dir>}"
SQL_DIR="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT_DIR"
cd "$OUT_DIR"

# 1) Per-run salt: 32 bytes hex, stored NEXT TO the export (needed to verify
#    HMAC linkage within the run; useless for identity recovery by itself).
SALT_FILE="$OUT_DIR/export-salt.txt"
openssl rand -hex 32 > "$SALT_FILE"
SALT="$(cat "$SALT_FILE")"

run_export () {
  local sql="$1"; local out="$2"; shift 2
  # apg.export_salt is a session GUC consumed by the anonymization view/queries.
  PGSERVICEARGS=() # placeholder for future service args
  psql "$EXPORT_DATABASE_URL" \
    -v ON_ERROR_STOP=1 \
    -c "SET apg.export_salt = '$SALT';" \
    -f "$sql" "$@" > "$out"
  echo "exported $out ($(wc -l < "$out") lines)"
}

# The salt must be visible to the anonymization view; psql -f runs statements
# in ONE session when fed on stdin, so concatenate SET + file.
run_export_session () {
  local sql="$1"; local out="$2"; shift 2
  { echo "SET apg.export_salt = '$SALT';"; cat "$sql"; } \
    | psql "$EXPORT_DATABASE_URL" -v ON_ERROR_STOP=1 "$@" > "$out"
  echo "exported $out ($(wc -l < "$out") lines)"
}

echo "== priority window: 21-22 Dec 2026 =="
run_export_session "$SQL_DIR/02-export-priority-window.sql" \
  "apg002-priority-20261221-22.csv"

echo "== extended windows =="
for days in 30 60 90; do
  { echo "SET apg.export_salt = '$SALT';"; cat "$SQL_DIR/03-export-extended-window.sql"; } \
    | psql "$EXPORT_DATABASE_URL" -v ON_ERROR_STOP=1 -v days="$days" \
      > "apg002-extended-${days}d.csv"
  echo "exported apg002-extended-${days}d.csv ($(wc -l < "apg002-extended-${days}d.csv") lines)"
done

# 2) Sanity: refuse to ship anything containing raw UUID user ids from the
#    users table pattern is impossible here (never selected), but verify the
#    pseudonym column exists and no email-like tokens leaked in.
for f in apg002-*.csv; do
  head -1 "$f" | grep -q 'user_pseudonym' || { echo "MISSING pseudonym column in $f"; exit 1; }
  if grep -qE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$f"; then
    echo "POSSIBLE PII (email-like token) in $f — ABORTING"; exit 1
  fi
done

# 3) Package + checksums.
gzip -9 apg002-*.csv
sha256sum export-salt.txt apg002-*.csv.gz > SHA256SUMS
{
  echo "IREX-APG-002 secure research export"
  echo "generated_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host: $(hostname)"
  echo "role: apg_research_export (SELECT-only allow-list)"
  echo "priority_window: 2026-12-21T00:00:00Z..2026-12-23T00:00:00Z"
  echo "extended_windows_days: 30,60,90"
  echo "anonymization: HMAC-SHA256(user_id, per-run salt); no credentials/PII selected"
  echo "rows:"
  for f in apg002-*.csv.gz; do echo "  $f: $(zcat "$f" | wc -l) lines"; done
} > MANIFEST.txt

echo "DONE -> $OUT_DIR"
cat SHA256SUMS
