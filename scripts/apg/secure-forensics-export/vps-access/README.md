# IREX-ATI-001 R3 — Controlled VPS Access Package (read-only diagnostics + trade exports)

**Owner:** Lightworld Technologies Limited · **Assignment:** iRexPro ATI-001 R3 §3 · **Date:** 2026-12-26 · **Posture:** least-privilege, temporary, auditable, revocable in one command

## 0. Environment capability finding

The assignment environment **supports outbound SSH** (OpenSSH 10.0p2 client;
verified by a completed SSH transport handshake to an external port-22
endpoint — authentication was declined as expected since no key was
registered, which proves full TCP + SSH protocol reachability). Direct
outbound SSH is therefore the recommended path; the operator-executable
export script remains available as a fallback (§7) and ships in the same
delivery.

Outbound restrictions that shape this package (stated for completeness): the
environment does not install persistent remote-access agents and does not
create reverse tunnels — consistent with the constraints in the assignment.
All connectivity here is **outbound, client-initiated, forced-command only**.

## 1. Dedicated SSH key (generated for this assignment only)

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID1IZTE4Wpl+Upumax04jc00WhNgegz1xsKm36zXUOTk irexpro-ati001-r3-readonly-export@zai-sandbox
```

* Type Ed25519, 200-round passphrase KDF, generated 2026-12-26, **no reuse**
  of any existing key and no passphrase shared with the owner (the private
  half never leaves the assignment environment; it is NOT part of the
  delivery ZIP).
* Fingerprint for operator verification:
  `SHA256:EPrvLGe9tMoWtG+jBUsWIuv9ypG9aZ2CfsSe6y1fiSI`
* The matching file in this package: `irexpro_export_ed25519.pub`.

## 2. Connection requirements (what Lightworld provides)

| Item | Requirement |
| --- | --- |
| Endpoint | VPS hostname or IP + SSH port (22 or custom) |
| Source IP allowlisting | The assignment environment egress is **47.57.232.232 (AS45102, Hong Kong)**. If a firewall allowlist is used, open the SSH port to this IP for the scheduled window only. (Egress IP is re-stated at scheduling time in case of change.) |
| Scheduling | A named window (date/time UTC) and an operator contact reachable during the session |
| Software on the VPS | OpenSSH server (7.8+ for the `restrict` key option; 9.x recommended), `psql` client 12+ (15/17/18 all validated for the export scripts), `openssl` |
| Database | The iRexPro production PostgreSQL instance, with the corrected `scripts/apg/secure-forensics-export/01-create-readonly-role.sql` executed (creates the `apg_research_export` role + broker-identity view — R3-corrected version; the r2 version fails on a real schema, see doc 17 §3) |
| Not provided (by design) | No root credentials, no production database superuser passwords, no broker credentials, no existing private SSH keys are requested or accepted. The read-only role password is generated ON THE VPS and never transmitted to the assignment. |

## 3. Exact VPS-side setup commands (operator, root, once)

```bash
# ── 3.1 temporary restricted account ────────────────────────────────────────
useradd --create-home --shell /bin/bash --user-group irexpro_export
passwd --lock irexpro_export                     # no password login, ever
# no sudo membership; verify:
id irexpro_export                                # groups must NOT include sudo/wheel

# ── 3.2 install the export scripts (root-owned, account cannot modify) ─────
install -d -o root -g root -m 0755 /usr/local/share/irexpro-export
install -m 0644 \
  scripts/apg/ati1-actual-trade-forensics-export.sql \
  scripts/apg/apg4-actual-trade-replay-export.sql \
  scripts/apg/trade-forensics-export.sql \
  /usr/local/share/irexpro-export/

# ── 3.3 install the forced-command wrapper ─────────────────────────────────
install -o root -g root -m 0755 \
  scripts/apg/secure-forensics-export/vps-access/irexpro-export-wrapper.sh \
  /usr/local/bin/irexpro-export-wrapper

# ── 3.4 spool + audit locations (account-writable, root-owned parents) ─────
install -d -o root  -g root  -m 0755 /var/lib/irexpro-export /var/log/irexpro-export
install -d -o irexpro_export -g irexpro_export -m 0700 /var/lib/irexpro-export/spool
touch /var/log/irexpro-export/audit.log
chown irexpro_export:irexpro_export /var/log/irexpro-export/audit.log
chmod 0600 /var/log/irexpro-export/audit.log

# ── 3.5 configuration (root-owned; set DB_NAME to the production database) ─
cat > /etc/irexpro-export.conf <<'EOF'
DB_NAME=irexpro            # <- EDIT: production database name
DB_PORT=5432
PGHOST=127.0.0.1
SPOOL=/var/lib/irexpro-export/spool
LOG=/var/log/irexpro-export/audit.log
EOF
chown root:root /etc/irexpro-export.conf && chmod 0644 /etc/irexpro-export.conf

# ── 3.6 read-only DB role (R3-corrected script) + VPS-local password ───────
#     The password is generated ON THE VPS and stored ONLY in the account's
#     .pgpass — the assignment never receives it.
psql -U postgres -d irexpro \
  -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql
# set the role password explicitly (it is only ever used VPS-side):
NEWPW="$(openssl rand -hex 24)"
psql -U postgres -c "ALTER ROLE apg_research_export PASSWORD '$NEWPW';"
install -d -o irexpro_export -g irexpro_export -m 0700 /var/lib/irexpro-export
printf '127.0.0.1:5432:*:apg_research_export:%s\n' "$NEWPW" \
  > /var/lib/irexpro-export/.pgpass
chown irexpro_export:irexpro_export /var/lib/irexpro-export/.pgpass
chmod 0600 /var/lib/irexpro-export/.pgpass
unset NEWPW
# loopback password auth must exist in pg_hba.conf (Debian/Ubuntu default):
#   host all all 127.0.0.1/32 scram-sha-256

# ── 3.7 authorize the assignment key (forced command, all extras disabled) ─
install -d -o irexpro_export -g irexpro_export -m 0700 /home/irexpro_export/.ssh
cat > /home/irexpro_export/.ssh/authorized_keys <<'EOF'
restrict,command="/usr/local/bin/irexpro-export-wrapper" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID1IZTE4Wpl+Upumax04jc00WhNgegz1xsKm36zXUOTk irexpro-ati001-r3-readonly-export@zai-sandbox
EOF
chown irexpro_export:irexpro_export /home/irexpro_export/.ssh/authorized_keys
chmod 0600 /home/irexpro_export/.ssh/authorized_keys
```

`restrict` disables PTY allocation, X11, agent and port forwarding, and
anything but running the forced command. The wrapper additionally whitelists
subcommands and validates every argument (no eval; dates by regex; filenames
by basename+charset).

## 4. Read-only access policy (what the assignment may and may not do)

**Authorized (exactly these wrapper subcommands):**

| Command | Purpose |
| --- | --- |
| `verify` | server identity, PostgreSQL version, role grant count, script inventory, spool path |
| `export-ati1 <from> <to>` | ATI-001 §2 extended actual-trade forensic export (JSONL) — the R3-corrected script, read-only |
| `export-apg4 <from> <to>` | APG-004 replay-lifecycle export (JSONL) |
| `export-csv90` | APG-001 legacy 90-day CSV export |
| `summary-ati1 <from> <to>` | the export summary only (counts, skip reasons, DEMO/LIVE split, candle coverage) |
| `list` / `sha256 <file>` / `fetch <file>` | spool inventory, checksums, retrieval of spool files only |

**Explicitly not authorized / technically impossible through this channel:**
any SQL other than the three fixed read-only export scripts; writes of any
kind (the DB role has SELECT only, on 7 allow-listed relations, and the
append-only trigger protects evidence tables); reading files outside the
spool; interactive shells (`restrict` + forced command); port forwarding,
tunnels, agents (disabled); credentials of any kind (never transmitted).
Every invocation — allowed or rejected — is appended to
`/var/log/irexpro-export/audit.log` (client IP, timestamp, command), and the
sshd log independently records every session.

**Data scope:** DEMO and LIVE closed cTrader-family trades in the requested
window with broker-native M1 candles; the export is anonymized at source for
user identity (the broker-identity view exposes only pseudonym, account type,
broker id — no credentials, tokens, or payment data are selectable by the
role).

## 5. Connection verification (both sides, after setup)

```bash
# ── assignment side (after the operator confirms the window is open) ───────
ssh -i <assignment-private-key> -o IdentitiesOnly=yes -o BatchMode=yes \
    irexpro_export@<VPS-HOST> -p <PORT> verify
# expected output ends with:
#   postgres: PostgreSQL 1x.x ...
#   7 relations granted to apg_research_export
#   scripts:  apg4-... ati1-... trade-forensics-export.sql
#   spool:    /var/lib/irexpro-export/spool

# round-trip integrity test (small window first):
ssh -i <key> irexpro_export@<VPS> -p <PORT> export-ati1 2026-12-20 2026-12-21
ssh -i <key> irexpro_export@<VPS> -p <PORT> sha256 ati1-actual-2026-12-20_2026-12-21.jsonl
ssh -i <key> irexpro_export@<VPS> -p <PORT> fetch ati1-actual-2026-12-20_2026-12-21.jsonl \
  > ati1-actual-2026-12-20_2026-12-21.jsonl
sha256sum ati1-actual-2026-12-20_2026-12-21.jsonl   # must match the server-side value

# ── VPS side (operator) ─────────────────────────────────────────────────────
tail /var/log/irexpro-export/audit.log              # every command, with source IP
journalctl -u ssh -n 50                             # sshd session log
psql -U postgres -c "\du+ apg_research_export"      # role posture unchanged
```

## 6. Revocation and cleanup (operator, root)

```bash
# ── immediate revocation (kills the key; active sessions continue until ended) ──
sed -i '\#irexpro-ati001-r3-readonly-export@zai-sandbox#d' /home/irexpro_export/.ssh/authorized_keys
# end any live session now:
pkill -u irexpro_export

# ── full cleanup (after the audit log is reviewed and archived) ────────────
tar czf /root/irexpro-export-audit-$(date -u +%Y%m%d).tgz \
  /var/log/irexpro-export/audit.log /var/lib/irexpro-export/spool
userdel -r irexpro_export
rm -rf /usr/local/share/irexpro-export /usr/local/bin/irexpro-export-wrapper \
       /var/lib/irexpro-export /var/log/irexpro-export /etc/irexpro-export.conf
# keep the read-only role if other exports use it; otherwise remove it:
psql -U postgres -c "ALTER ROLE apg_research_export PASSWORD NULL;" \
                    -c "DROP ROLE IF EXISTS apg_research_export;"
# firewall: close the 47.57.232.232 allowlist entry if one was added

# ── verification of revocation ─────────────────────────────────────────────
ssh -i <key> irexpro_export@<VPS> verify            # must now FAIL (Permission denied)
getent passwd irexpro_export                        # must return nothing
```

## 7. Fallback: operator-executable export (no VPS access needed)

If controlled SSH is declined, the same outputs are produced by the operator
directly (the corrected scripts are operator-runnable with any read-only
credential):

```bash
# 1. create the read-only role once (root):
psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql

# 2. run the export (the recommended 30-day window; adjust dates as directed):
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql
sha256sum /tmp/ati1-actual-lifecycles.jsonl

# 3. transfer the file plus its sha256 to the assignment by any agreed channel.
```

## 8. Provenance

* The wrapper was functionally validated against a representative PostgreSQL
  18.1 database (full migration chain + deterministic fixture): `verify`,
  `export-ati1` (24 rows, sha256 `6a25b5ff…c31fe9`, byte-identical to the
  direct pipeline run), `sha256`/`fetch` round-trip, rejection of malformed
  dates and non-whitelisted commands, audit-log entries for allowed and
  rejected invocations (`evidence/r3-vps-wrapper-test.log`).
* The three export scripts are the R3-corrected, representative-database
  validated versions (doc 17): 3,138-check validation, 0 failures.
* The key fingerprint above matches the public key in this directory
  (`irexpro_export_ed25519.pub`); verify before installing:
  `ssh-keygen -lf irexpro_export_ed25519.pub`.
