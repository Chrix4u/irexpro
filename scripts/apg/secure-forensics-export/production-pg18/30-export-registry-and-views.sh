#!/usr/bin/env bash
# IREX-APG-006 PRODUCTION MIGRATION EVIDENCE (PostgreSQL 18.1) — part 3/3.
# Applies the EXPORT REGISTRY + restricted views by running the CANONICAL
# operator script ../01-create-readonly-role.sql — the single source of
# truth, so this package can never drift from the audited DDL (SC-1..SC-5).
# The role password comes from the environment; rotate after use (see 01's
# header) or drop the role at the end of the evidence window.
#
#   EXPORT_ROLE_PASSWORD="$(openssl rand -hex 24)" ADMIN_DATABASE_URL=... \
#     bash 30-export-registry-and-views.sh
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL must be set (superuser/schema owner)}"
: "${EXPORT_ROLE_PASSWORD:?EXPORT_ROLE_PASSWORD must be set (role password; rotate after use)}"
exec psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v export_password="$EXPORT_ROLE_PASSWORD" \
  -f "$DIR/../01-create-readonly-role.sql"
