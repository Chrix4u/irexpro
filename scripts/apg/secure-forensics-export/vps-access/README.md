# IREX-APG-006 — Controlled VPS Access Package (read-only diagnostics + trade exports)

**Owner:** Lightworld Technologies Limited · **Assignment:** iRexPro APG-006 / ATI-002 §4 · **Date:** 2026-12-26 · **Posture:** least-privilege, temporary, self-expiring, auditable, revocable in one command

## 0. Security-model review status (APG-006 §4)

The previously supplied package is **not installed unchanged** — this revision
completes the §4 checklist (findings against each requirement):

| §4 requirement | Status in this package |
| --- | --- |
| Dedicated unprivileged research account | `irexpro_export` — locked password, no sudo, own group (§3.1) |
| Read-only database permissions | `apg_research_export` role: SELECT on 9 allow-listed relations only; evidence tables additionally append-only by trigger |
| Restricted account, owner and date scope | date scope regex-validated per command; window span capped at `MAX_WINDOW_DAYS` (default 45); owner scope: the broker-identity view pseudonymizes user identity and exposes no credential columns |
| **Expiring SSH authorization** | **NEW (APG-006)** — mandatory `EXPIRY_UTC` in the root-owned config; the wrapper refuses every command at/after expiry (self-enforcing), and a systemd timer removes the authorized_keys line at the same instant (§3.8). Default recommendation: 14 days. |
| Forced-command restrictions | `restrict,command=...` authorized_keys line; wrapper whitelists subcommands, no eval, argument validation |
| No unrestricted interactive shell | `restrict` (no PTY/X11/forwarding/agent) + forced command |
| No access to production secrets | role sees no credential/token/PII columns; .pgpass is account-owned 0600 and never transmitted; the export scripts select no secret columns |
| No database mutation privileges | SELECT-only grants; append-only triggers on evidence tables; wrapper runs no arbitrary SQL |
| Auditable access and immediate revocation | every invocation (allowed and rejected) appended to audit.log with source IP; sshd log independent; one-command revocation (§6) |
| **Disk-space and resource limits** | **NEW (APG-006)** — spool cap (`SPOOL_MAX_MB`, default 512 MB, new exports refused beyond it), `ulimit -f` ~64 MB per written file, `ulimit -t` 300 CPU-s, single concurrent session (flock), `nice -n 10 ionice -c2 -n7` on psql, window-span cap |

Preferred path (per the assignment): the **operator-local export** (§7) needs
no VPS access at all. The package below applies only if direct access is
genuinely necessary, and every command is independently reviewable before
installation.

## 0.1 Environment capability finding (carried from R3)

The assignment environment **supports outbound SSH** (OpenSSH 10.0p2 client;
verified by a completed SSH transport handshake to an external port-22
endpoint — authentication was declined as expected since no key was
registered, which proves full TCP + SSH protocol reachability). Direct
outbound SSH is therefore available if needed; the operator-executable
export script remains the recommended default (§7) and ships in the same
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
| Database | The iRexPro production PostgreSQL instance, with the APG-006 security-closure `scripts/apg/secure-forensics-export/01-create-readonly-role.sql` executed (creates the `apg_research_export` role + scope table + TEN restricted views; base-table grants are revoked — least privilege) AND `01a-register-export-scope.sql` used to register the owner's connections (mandatory scope; the R2-era version fails on a real schema, see doc 17 §3) |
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

# ── 3.5 configuration (root-owned; set DB_NAME + EXPIRY_UTC + OWNER_USER_IDS)
cat > /etc/irexpro-export.conf <<'EOF'
DB_NAME=irexpro            # <- EDIT: production database name
DB_PORT=5432
PGHOST=127.0.0.1
OWNER_USER_IDS=<owner-uuid> # <- EDIT (MANDATORY, APG-006 security closure):
                             #    the owner user uuid(s), comma-separated, whose
                             #    REGISTERED connections may be exported. The
                             #    export guard refuses to run without it.
SPOOL=/var/lib/irexpro-export/spool
LOG=/var/log/irexpro-export/audit.log
EXPIRY_UTC=2027-01-09T23:59:59Z   # <- EDIT: authorization expiry (UTC).
                                   #    The wrapper refuses EVERYTHING at/after
                                   #    this instant (self-expiring authorization)
SPOOL_MAX_MB=512                   # refuse new exports beyond this spool usage
MAX_WINDOW_DAYS=45                 # max from→to span per export request
EOF
chown root:root /etc/irexpro-export.conf && chmod 0644 /etc/irexpro-export.conf

# ── 3.6 read-only DB role (R3-corrected script) + VPS-local password ───────
#     The password is generated ON THE VPS and stored ONLY in the account's
#     .pgpass — the assignment never receives it.
psql -U postgres -d irexpro \
  -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql
# register the owner's connections (APG-006 security closure — MANDATORY;
# without a registration the views return nothing and the exports refuse):
psql -U postgres -d irexpro -1 \
  -v conn_id=<broker-connection-uuid> -v owner_user_id=<owner-uuid> \
  -v reason="VPS export authorization <date>" \
  -f scripts/apg/secure-forensics-export/01a-register-export-scope.sql
# set the role password explicitly (it is only ever used VPS-side):
NEWPW="$(openssl rand -hex 24)"
psql -U postgres -c "ALTER ROLE apg_research_export PASSWORD '$NEWPW';"
umask 077
printf '127.0.0.1:5432:*:apg_research_export:%s\n' "$NEWPW" \
  > /home/irexpro_export/.pgpass
chown irexpro_export:irexpro_export /home/irexpro_export/.pgpass
chmod 0600 /home/irexpro_export/.pgpass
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

```bash
# ── 3.8 EXPIRING AUTHORIZATION — systemd timer removes the key at EXPIRY_UTC ─
# Belt and braces with the wrapper's built-in self-expiry: even if the
# wrapper were replaced or bypassed, the key line disappears at expiry.
# EDIT the OnCalendar date to match EXPIRY_UTC (UTC time = OnCalendar + UTC).
cat > /etc/systemd/system/irexpro-export-expire.service <<'EOF'
[Unit]
Description=Remove the iRexPro export SSH authorization (expiry)
[Service]
Type=oneshot
ExecStart=/usr/bin/sed -i '\#irexpro-ati001-r3-readonly-export@zai-sandbox#d' /home/irexpro_export/.ssh/authorized_keys
EOF
cat > /etc/systemd/system/irexpro-export-expire.timer <<'EOF'
[Unit]
Description=Expire the iRexPro export SSH authorization
[Timer]
OnCalendar=2027-01-09 23:59:59 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now irexpro-export-expire.timer
systemctl list-timers irexpro-export-expire.timer   # confirm the scheduled instant
```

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
#   expires:  2027-01-09T23:59:59Z (in ...h ...m)     <- APG-006: self-expiry
#   limits:   spool<=512MB (now 0MB), window<=45d, 1 session, 300 CPU-s, 64MB/file
#   postgres: PostgreSQL 1x.x ...
#   9 relations granted to apg_research_export         <- 7 + the 2 evidence tables
#   scripts:  apg4-... ati1-... trade-forensics-export.sql
#   spool:    /var/lib/irexpro-export/spool

# expiry self-enforcement proof (operator may move EXPIRY_UTC to the past
# temporarily and observe): EVERY command, including verify, is refused with
# 'REJECTED: authorization expired' and the attempt is audited.

# round-trip integrity test (small window first):
ssh -i <key> irexpro_export@<VPS> -p <PORT> export-ati1 2026-12-20 2026-12-21
ssh -i <key> irexpro_export@<VPS> -p <PORT> sha256 ati1-actual-2026-12-20_2026-12-21.jsonl
ssh -i <key> irexpro_export@<VPS> -p <PORT> fetch ati1-actual-2026-12-20_2026-12-21.jsonl \
  > ati1-actual-2026-12-20_2026-12-21.jsonl
sha256sum ati1-actual-2026-12-20_2026-12-21.jsonl   # must match the server-side value

# resource-limit proofs (operator):
#   a 46-day window request -> REJECTED: window span 46d exceeds MAX_WINDOW_DAYS=45
#   a second concurrent export while one runs -> REJECTED: another export session is already running
#   fill the spool past SPOOL_MAX_MB (test with SPOOL_MAX_MB=1) -> new exports refused

# ── VPS side (operator) ─────────────────────────────────────────────────────
tail /var/log/irexpro-export/audit.log              # every command, with source IP
journalctl -u ssh -n 50                             # sshd session log
psql -U postgres -c "\du+ apg_research_export"      # role posture unchanged
systemctl list-timers irexpro-export-expire.timer   # the scheduled key removal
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
systemctl disable --now irexpro-export-expire.timer   # APG-006: the expiry timer
rm -rf /usr/local/share/irexpro-export /usr/local/bin/irexpro-export-wrapper \
       /var/lib/irexpro-export /var/log/irexpro-export /etc/irexpro-export.conf \
       /etc/systemd/system/irexpro-export-expire.service \
       /etc/systemd/system/irexpro-export-expire.timer
systemctl daemon-reload
# keep the read-only role if other exports use it; otherwise remove it:
psql -U postgres -c "ALTER ROLE apg_research_export PASSWORD NULL;" \
                    -c "DROP ROLE IF EXISTS apg_research_export;"
# firewall: close the 47.57.232.232 allowlist entry if one was added

# ── verification of revocation ─────────────────────────────────────────────
ssh -i <key> irexpro_export@<VPS> verify            # must now FAIL (Permission denied)
getent passwd irexpro_export                        # must return nothing
```

## 7. Preferred: operator-local export (no VPS access needed)

Per the assignment this is the PREFERRED mechanism - the corrected scripts
are operator-runnable with any read-only credential and produce the same
outputs as the wrapper channel (byte-identical, verified in R3):

```bash
# 1. create the read-only role once (root):
psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql

# 2. run the enriched ATI-001 export (the recommended 30-day window; adjust):
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql
sha256sum /tmp/ati1-actual-lifecycles.jsonl

# 3. (optional) split DEMO and LIVE datasets for independent analysis
#    (python3 split-demo-live.py ati1-actual-lifecycles.jsonl — ships in
#     scripts/apg/ati1-split-demo-live.py):
python3 scripts/apg/ati1-split-demo-live.py /tmp/ati1-actual-lifecycles.jsonl
#    -> /tmp/ati1-actual-demo.jsonl + /tmp/ati1-actual-live.jsonl

# 4. transfer the file(s) plus their sha256 to the assignment by any agreed
#    channel.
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
