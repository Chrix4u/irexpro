#!/usr/bin/env bash
# IREX-ATI-001 R3 — VPS-side forced-command export wrapper.
#
# Installed at /usr/local/bin/irexpro-export-wrapper (root-owned, 0755) and
# wired as the authorized_keys forced command for the temporary, restricted
# `irexpro_export` SSH account. The account can ONLY run the subcommands
# whitelisted here, against the corrected, read-only export scripts.
#
# Security properties:
#   * no shell escape: SSH_ORIGINAL_COMMAND is tokenized WITHOUT eval and
#     every argument is validated before use (dates by regex, filenames by
#     basename + charset)
#   * read-only database access: psql connects as apg_research_export (the
#     APG-002 allow-list role) over loopback; the password stays in a
#     server-side .pgpass the assignment never receives
#   * all invocations (allowed and rejected) are appended to an audit log
#   * outputs land in a spool directory; `fetch` can only read spool files
#
# Configuration: /etc/irexpro-export.conf  (root-owned, 0644)
#   DB_NAME=irexpro          (production database name)
#   DB_PORT=5432
#   SPOOL=/var/lib/irexpro-export/spool
#   LOG=/var/log/irexpro-export/audit.log
set -euo pipefail

CONF="${IREXPRO_EXPORT_CONF:-/etc/irexpro-export.conf}"
SCRIPTS="${IREXPRO_EXPORT_SCRIPTS:-/usr/local/share/irexpro-export}"
PGUSER=apg_research_export
PGHOST=127.0.0.1

[ -r "$CONF" ] || { echo "ERROR: missing $CONF" >&2; exit 1; }
# shellcheck disable=SC1090
. "$CONF"
: "${DB_NAME:?DB_NAME unset in $CONF}" "${DB_PORT:=5432}"
: "${SPOOL:=/var/lib/irexpro-export/spool}" "${LOG:=/var/log/irexpro-export/audit.log}"
mkdir -p "$SPOOL" 2>/dev/null || true
export PGPASSFILE="${PGPASSFILE:-$HOME/.pgpass}"

DATE_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
NAME_RE='^[A-Za-z0-9._-]+$'

log() {
  printf '%s | %s | %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "${SSH_CLIENT:-local}" "$*" >> "$LOG" 2>/dev/null || true
}

reject() { log "REJECT: $*"; echo "REJECTED: $*" >&2; exit 1; }

usage() {
  cat <<'EOF'
irexpro-export-wrapper — whitelisted read-only iRexPro export commands
  verify                       server identity, PG version, role grants, spool
  export-ati1 <from> <to>      ATI-001 §2 extended forensic export (JSONL)
  export-apg4 <from> <to>      APG-004 replay-lifecycle export (JSONL)
  export-csv90                 APG-001 legacy 90-day CSV export
  summary-ati1 <from> <to>     ATI-001 summary only (stdout, no file)
  list                         spool contents
  sha256 <file>                sha256 of a spool file
  fetch <file>                 cat a spool file (for scp-less retrieval)
Dates are UTC, YYYY-MM-DD, exclusive end. All exports are read-only.
EOF
}

# Tokenize the client-requested command WITHOUT eval.
read -r -a ARGS <<< "${SSH_ORIGINAL_COMMAND:-help}"
CMD="${ARGS[0]:-help}"

run_psql() {  # run_psql <sql-file> [extra args...]
  local f="$1"; shift
  psql -q -h "$PGHOST" -p "$DB_PORT" -U "$PGUSER" "$DB_NAME" "$@" -f "$f"
}

case "$CMD" in
  help|--help)
    usage
    log "help"
    ;;

  verify)
    log "verify"
    echo "wrapper:  irexpro-export-wrapper (IREX-ATI-001 R3)"
    echo "server:   $(uname -sr) @ $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    psql -q -h "$PGHOST" -p "$DB_PORT" -U "$PGUSER" "$DB_NAME" -At \
      -c "SELECT 'postgres: ' || version();" \
      -c "SELECT count(*) || ' relations granted to ' || current_user FROM information_schema.role_table_grants WHERE grantee = current_user;"
    echo "scripts:  $(ls -1 "$SCRIPTS" 2>/dev/null | tr '\n' ' ')"
    echo "spool:    $SPOOL"
    ;;

  export-ati1)
    [ "${#ARGS[@]}" -eq 3 ] || reject "export-ati1 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    [[ "$FROM" =~ $DATE_RE ]] && [[ "$TO" =~ $DATE_RE ]] || reject "bad date format"
    OUT="$SPOOL/ati1-actual-${FROM}_${TO}.jsonl"
    log "export-ati1 $FROM $TO -> $OUT"
    run_psql "$SCRIPTS/ati1-actual-trade-forensics-export.sql" \
      -v from_date="'$FROM'" -v to_date="'$TO'" -v out_path="$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT")"
    ;;

  export-apg4)
    [ "${#ARGS[@]}" -eq 3 ] || reject "export-apg4 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    [[ "$FROM" =~ $DATE_RE ]] && [[ "$TO" =~ $DATE_RE ]] || reject "bad date format"
    OUT="$SPOOL/apg4-actual-${FROM}_${TO}.jsonl"
    log "export-apg4 $FROM $TO -> $OUT"
    run_psql "$SCRIPTS/apg4-actual-trade-replay-export.sql" \
      -v from_date="'$FROM'" -v to_date="'$TO'" -v out_path="$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT")"
    ;;

  export-csv90)
    [ "${#ARGS[@]}" -eq 1 ] || reject "export-csv90 takes no arguments"
    OUT="$SPOOL/apg1-forensics-90d-$(date -u +%Y%m%dT%H%M%SZ).csv"
    log "export-csv90 -> $OUT"
    run_psql "$SCRIPTS/trade-forensics-export.sql" -o "$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT") (incl. header)"
    ;;

  summary-ati1)
    [ "${#ARGS[@]}" -eq 3 ] || reject "summary-ati1 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    [[ "$FROM" =~ $DATE_RE ]] && [[ "$TO" =~ $DATE_RE ]] || reject "bad date format"
    log "summary-ati1 $FROM $TO (summary only)"
    # data goes to a throwaway spool file; only the stderr summary is shown
    run_psql "$SCRIPTS/ati1-actual-trade-forensics-export.sql" \
      -v from_date="'$FROM'" -v to_date="'$TO'" \
      -v out_path="$SPOOL/.summary-throwaway.jsonl" 2>&1
    rm -f "$SPOOL/.summary-throwaway.jsonl"
    ;;

  list)
    [ "${#ARGS[@]}" -eq 1 ] || reject "list takes no arguments"
    log "list"
    ls -la "$SPOOL"
    ;;

  sha256)
    [ "${#ARGS[@]}" -eq 2 ] || reject "sha256 needs <file>"
    F="$(basename "${ARGS[1]}")"
    [[ "$F" =~ $NAME_RE ]] || reject "bad filename"
    [ -f "$SPOOL/$F" ] || reject "no such spool file"
    log "sha256 $F"
    sha256sum "$SPOOL/$F"
    ;;

  fetch)
    [ "${#ARGS[@]}" -eq 2 ] || reject "fetch needs <file>"
    F="$(basename "${ARGS[1]}")"
    [[ "$F" =~ $NAME_RE ]] || reject "bad filename"
    [ -f "$SPOOL/$F" ] || reject "no such spool file"
    log "fetch $F"
    cat "$SPOOL/$F"
    ;;

  *)
    reject "unknown command: $CMD"
    ;;
esac
