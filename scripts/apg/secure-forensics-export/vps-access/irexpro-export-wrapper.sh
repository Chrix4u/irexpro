#!/usr/bin/env bash
# IREX-APG-006 — VPS-side forced-command export wrapper.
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
# APG-006 §4 additions (expiring authorization + resource limits):
#   * EXPIRY_ENFORCED: the authorization self-expires at EXPIRY_UTC (config,
#     root-owned). After expiry EVERY command is refused and logged — even
#     if the authorized_keys line is still present. Pair with the systemd
#     timer in the README which removes the key line at the same instant.
#   * one session at a time (flock), CPU + file-size ulimits, nice/ionice
#     for the psql child, a hard spool cap (SPOOL_MAX_MB) and a maximum
#     export window span (MAX_WINDOW_DAYS) so a single request can neither
#     fill the disk nor hammer the production database.
#
# Configuration: /etc/irexpro-export.conf  (root-owned, 0644)
#   DB_NAME=irexpro          (production database name)
#   DB_PORT=5432
#   OWNER_USER_IDS=<uuid>[,<uuid>...]   (MANDATORY — the owner user(s) whose
#         registered connections may be exported; the export guard refuses
#         to run without it, matching the operator-local path)
#   SPOOL=/var/lib/irexpro-export/spool
#   LOG=/var/log/irexpro-export/audit.log
#   EXPIRY_UTC=2027-01-09T23:59:59Z   (mandatory — self-expiring authorization)
#   SPOOL_MAX_MB=512                   (refuse new exports beyond this)
#   MAX_WINDOW_DAYS=45                 (max from→to span per export)
set -euo pipefail

CONF="${IREXPRO_EXPORT_CONF:-/etc/irexpro-export.conf}"
SCRIPTS="${IREXPRO_EXPORT_SCRIPTS:-/usr/local/share/irexpro-export}"
PGUSER=apg_research_export
PGHOST="${PGHOST:-127.0.0.1}"   # overridable via the root-owned conf (e.g. a socket dir)

[ -r "$CONF" ] || { echo "ERROR: missing $CONF" >&2; exit 1; }
# shellcheck disable=SC1090
. "$CONF"
: "${DB_NAME:?DB_NAME unset in $CONF}" "${DB_PORT:=5432}"
: "${SPOOL:=/var/lib/irexpro-export/spool}" "${LOG:=/var/log/irexpro-export/audit.log}"
: "${EXPIRY_UTC:?EXPIRY_UTC unset in $CONF — set the authorization expiry (UTC)}"
: "${OWNER_USER_IDS:?OWNER_USER_IDS unset in $CONF — set the owner user uuid(s) whose registered connections may be exported (mandatory owner scoping)}"
: "${SPOOL_MAX_MB:=512}" "${MAX_WINDOW_DAYS:=45}"
UUID_LIST_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(,[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})*$'
[[ "$OWNER_USER_IDS" =~ $UUID_LIST_RE ]] || { echo "ERROR: OWNER_USER_IDS malformed in $CONF (comma-separated uuids expected)" >&2; exit 1; }
mkdir -p "$SPOOL" 2>/dev/null || true
export PGPASSFILE="${PGPASSFILE:-$HOME/.pgpass}"

DATE_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
NAME_RE='^[A-Za-z0-9._-]+$'
EXPIRY_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'

# ── APG-006: self-expiring authorization ────────────────────────────────
# The expiry lives in the ROOT-OWNED config; the wrapper refuses everything
# after it. Compared as epoch seconds so no locale/timezone is involved.
[[ "$EXPIRY_UTC" =~ $EXPIRY_RE ]] || { echo "ERROR: EXPIRY_UTC malformed in $CONF" >&2; exit 1; }
NOW_EPOCH="$(date -u +%s)"
EXPIRY_EPOCH="$(date -u -d "$EXPIRY_UTC" +%s)"

log() {
  printf '%s | %s | %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "${SSH_CLIENT:-local}" "$*" >> "$LOG" 2>/dev/null || true
}

reject() { log "REJECT: $*"; echo "REJECTED: $*" >&2; exit 1; }

usage() {
  cat <<'EOF'
irexpro-export-wrapper — whitelisted read-only iRexPro export commands
  verify                       server identity, PG version, role grants, spool,
                               authorization expiry, resource limits
  export-ati1 <from> <to>      ATI-001 §2 extended forensic export (JSONL)
  export-apg4 <from> <to>      APG-004 replay-lifecycle export (JSONL)
  export-csv90                 APG-001 legacy 90-day CSV export
  summary-ati1 <from> <to>     ATI-001 summary only (stdout, no file)
  list                         spool contents
  sha256 <file>                sha256 of a spool file
  fetch <file>                 cat a spool file (for scp-less retrieval)
Dates are UTC, YYYY-MM-DD, exclusive end, max span ${MAX_WINDOW_DAYS} days.
All exports are read-only. Authorization self-expires at ${EXPIRY_UTC}.
EOF
}

# Tokenize the client-requested command WITHOUT eval.
read -r -a ARGS <<< "${SSH_ORIGINAL_COMMAND:-help}"
CMD="${ARGS[0]:-help}"

# ── APG-006: refuse EVERYTHING once expired (even before logging the cmd) ─
if [ "$NOW_EPOCH" -ge "$EXPIRY_EPOCH" ]; then
  log "REJECT: authorization EXPIRED at $EXPIRY_UTC (cmd: ${SSH_ORIGINAL_COMMAND:-<none>})"
  echo "REJECTED: authorization expired at $EXPIRY_UTC — ask the operator to "\
       "remove the authorized_keys entry if this is unexpected." >&2
  exit 1
fi

# ── APG-006: resource limits for this forced-command session ────────────
ulimit -f $(( 64 * 1024 * 1024 / 512 ))   # max file write ~64 MB per process
ulimit -t 300                             # max 300 CPU seconds per process

spool_usage_mb() {
  du -sm "$SPOOL" 2>/dev/null | awk '{print int($1)}' || echo 0
}

check_window() {  # check_window <from> <to> — DATE_RE + max span
  local from="$1" to="$2"
  [[ "$from" =~ $DATE_RE ]] && [[ "$to" =~ $DATE_RE ]] || reject "bad date format"
  local span=$(( ($(date -u -d "$to" +%s) - $(date -u -d "$from" +%s)) / 86400 ))
  [ "$span" -ge 0 ] && [ "$span" -le "$MAX_WINDOW_DAYS" ] \
    || reject "window span ${span}d exceeds MAX_WINDOW_DAYS=${MAX_WINDOW_DAYS}"
}

run_psql() {  # run_psql <sql-file> [extra args...] — nice + single session
  local f="$1"; shift
  flock -n 9 || reject "another export session is already running"
  nice -n 10 ionice -c2 -n7 psql -q -h "$PGHOST" -p "$DB_PORT" \
    -U "$PGUSER" "$DB_NAME" "$@" -f "$f"
}
exec 9>"/run/lock/irexpro-export.lock" 2>/dev/null || exec 9>/tmp/irexpro-export.lock

case "$CMD" in
  help|--help)
    usage
    log "help"
    ;;

  verify)
    log "verify"
    echo "wrapper:  irexpro-export-wrapper (IREX-APG-006 security closure)"
    echo "server:   $(uname -sr) @ $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "expires:  $EXPIRY_UTC (in $(( (EXPIRY_EPOCH - NOW_EPOCH) / 3600 ))h \
$(( (EXPIRY_EPOCH - NOW_EPOCH) % 3600 / 60 ))m)"
    echo "limits:   spool<=${SPOOL_MAX_MB}MB (now $(spool_usage_mb)MB), \
window<=${MAX_WINDOW_DAYS}d, 1 session, 300 CPU-s, 64MB/file"
    echo "scope:    owner allow-list of $(echo "$OWNER_USER_IDS" | tr ',' '\n' | wc -l) user(s); \
server-side registration + restricted views enforce the connection scope"
    psql -q -h "$PGHOST" -p "$DB_PORT" -U "$PGUSER" "$DB_NAME" -At \
      -v owner_user_ids="$OWNER_USER_IDS" \
      -c "SELECT 'postgres: ' || version();" \
      -c "SELECT count(*) || ' view grants for ' || current_user FROM information_schema.role_table_grants WHERE grantee = current_user AND table_name LIKE 'apg\_export\_%';" \
      -c "SET apg.export_salt='wrapper-verify'; SELECT 'authorized connections: ' || authorized_connections || ' (demo ' || authorized_demo || ' / live ' || authorized_live || ')' FROM trading.apg_export_scope_report;"
    echo "scripts:  $(ls -1 "$SCRIPTS" 2>/dev/null | tr '\n' ' ')"
    echo "spool:    $SPOOL"
    ;;

  export-ati1)
    [ "${#ARGS[@]}" -eq 3 ] || reject "export-ati1 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    check_window "$FROM" "$TO"
    [ "$(spool_usage_mb)" -lt "$SPOOL_MAX_MB" ] \
      || reject "spool at ${SPOOL_MAX_MB}MB cap — ask the operator to clear it"
    OUT="$SPOOL/ati1-actual-${FROM}_${TO}.jsonl"
    log "export-ati1 $FROM $TO -> $OUT (owner-scoped)"
    run_psql "$SCRIPTS/ati1-actual-trade-forensics-export.sql" \
      -v owner_user_ids="$OWNER_USER_IDS" \
      -v from_date="'$FROM'" -v to_date="'$TO'" -v out_path="$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT")"
    ;;

  export-apg4)
    [ "${#ARGS[@]}" -eq 3 ] || reject "export-apg4 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    check_window "$FROM" "$TO"
    [ "$(spool_usage_mb)" -lt "$SPOOL_MAX_MB" ] \
      || reject "spool at ${SPOOL_MAX_MB}MB cap — ask the operator to clear it"
    OUT="$SPOOL/apg4-actual-${FROM}_${TO}.jsonl"
    log "export-apg4 $FROM $TO -> $OUT (owner-scoped)"
    run_psql "$SCRIPTS/apg4-actual-trade-replay-export.sql" \
      -v owner_user_ids="$OWNER_USER_IDS" \
      -v from_date="'$FROM'" -v to_date="'$TO'" -v out_path="$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT")"
    ;;

  export-csv90)
    [ "${#ARGS[@]}" -eq 1 ] || reject "export-csv90 takes no arguments"
    OUT="$SPOOL/apg1-forensics-90d-$(date -u +%Y%m%dT%H%M%SZ).csv"
    log "export-csv90 -> $OUT (owner-scoped, pseudonymized)"
    run_psql "$SCRIPTS/trade-forensics-export.sql" -v owner_user_ids="$OWNER_USER_IDS" -o "$OUT"
    sha256sum "$OUT"
    echo "rows: $(grep -c '' "$OUT") (incl. header)"
    ;;

  summary-ati1)
    [ "${#ARGS[@]}" -eq 3 ] || reject "summary-ati1 needs <from> <to>"
    FROM="${ARGS[1]}" TO="${ARGS[2]}"
    check_window "$FROM" "$TO"
    log "summary-ati1 $FROM $TO (summary only, owner-scoped)"
    # data goes to a throwaway spool file; only the stderr summary is shown
    run_psql "$SCRIPTS/ati1-actual-trade-forensics-export.sql" \
      -v owner_user_ids="$OWNER_USER_IDS" \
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
