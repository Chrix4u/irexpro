# IREX-ATI-001 (APG-005) R3 — Controlled VPS Access Package

**Study:** ATI-001 R3 §3 · **Date:** 2026-12-26 · **Package:** `scripts/apg/secure-forensics-export/vps-access/` (README + wrapper + public key) · **Status:** environment capability confirmed; package validated; awaiting owner scheduling

## 1. Environment capability finding

The assignment environment **supports outbound SSH** — an OpenSSH 10.0p2
client completed a full SSH transport handshake to an external port-22
endpoint (authentication declined as expected with no registered key, proving
TCP + protocol reachability). The package therefore uses direct,
client-initiated, forced-command SSH — no agents, no reverse tunnels, no
persistent software installed anywhere.

## 2. What ships in the package

| Artifact | Purpose |
| --- | --- |
| `vps-access/README.md` | the complete package: requirements, exact VPS-side setup commands, read-only access policy, verification, revocation, fallback |
| `vps-access/irexpro-export-wrapper.sh` | VPS-side forced-command wrapper: whitelisted read-only subcommands, argument validation without eval, audit logging |
| `vps-access/irexpro_export_ed25519.pub` | the dedicated assignment key (public half) |

**Dedicated key** (generated 2026-12-26 for this assignment only; Ed25519,
200-round KDF; the private half never leaves the assignment environment and
is not in the delivery):

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID1IZTE4Wpl+Upumax04jc00WhNgegz1xsKm36zXUOTk irexpro-ati001-r3-readonly-export@zai-sandbox
```

Fingerprint: `SHA256:EPrvLGe9tMoWtG+jBUsWIuv9ypG9aZ2CfsSe6y1fiSI`.
Assignment egress for firewall allowlisting: `47.57.232.232` (AS45102, HK).

## 3. Security model (least privilege, enforced at three layers)

1. **SSH layer** — `restrict,command="/usr/local/bin/irexpro-export-wrapper"`
   in authorized_keys: no PTY, no forwarding, no agent; every connection runs
   only the wrapper.
2. **Wrapper layer** — a fixed whitelist of subcommands (`verify`,
   `export-ati1`, `export-apg4`, `export-csv90`, `summary-ati1`, `list`,
   `sha256`, `fetch`); arguments validated by regex (dates) and
   basename+charset (filenames); no eval; every invocation (allowed or
   rejected) appended to `/var/log/irexpro-export/audit.log` with the client
   IP and timestamp.
3. **Database layer** — the APG-002 allow-list role `apg_research_export`:
   SELECT on exactly 7 research relations (trades, intents, allocations,
   two shadow-observation tables, candles, broker-identity view), no writes,
   no credentials, anonymized-at-source identity view; the role password is
   generated on the VPS and stored only in a server-side `.pgpass` — **the
   assignment never receives any password**.

Explicitly excluded by design: root credentials, production DB passwords,
broker credentials, existing private keys (none requested or accepted);
interactive shells, port forwarding, tunnels, remote agents (none used).

## 4. Validation performed

The wrapper was functionally validated against the representative PostgreSQL
18.1 database (full migration chain + deterministic fixture + the real
read-only role): `verify` (PG 18.1, 7 relations granted), `export-ati1`
(24 rows, sha256 `6a25b5ff…c31fe9` — **byte-identical to the direct pipeline
export of the same window**, proving the wrapper adds zero data distortion),
`sha256`/`fetch` round-trip, and fail-closed rejection of malformed dates,
non-whitelisted commands (`psql …`), and path-traversal filenames — all
logged to the audit trail. Evidence: `r3-vps-wrapper-test.log`.

## 5. Owner actions to activate

1. Schedule a window (UTC) and confirm the egress IP allowlist.
2. Run the setup commands in `vps-access/README.md` §3 (root, ~10 commands;
   the R3-corrected role script is a prerequisite — the r2 version fails on
   the real schema, doc 17 §3).
3. Confirm readiness; the assignment then connects, runs `verify`, a small
   round-trip test window, and the directed exports.
4. Revoke with the single `sed` command in README §6 at any time; full
   cleanup commands included (audit archive, account removal, role removal).

If controlled SSH is declined, README §7 is the operator-executable fallback:
the same corrected scripts run by the operator with any read-only credential,
transferring the JSONL + sha256 by any agreed channel. No functionality is
lost — only automation and audit granularity.
