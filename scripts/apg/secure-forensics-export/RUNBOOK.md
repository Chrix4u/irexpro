# IREX-APG-002 §4 / APG-006 SECURITY CLOSURE — Secure Historical Trade-Lifecycle Export Runbook

**Purpose:** retrieve the available ACTUAL DEMO and LIVE trade lifecycle
evidence for APG model training and qualification — prioritizing positions
from **21–22 December 2026**, then all reliable available historical periods.

**Executed by:** the production operator (authorized DB access). The research
side receives ONLY the pseudonymized package; no credentials, tokens, raw
identifiers or unnecessary personal information ever leave the production host.

**Security model (APG-006 security closure, 2026-12-26):** every export is
scoped by TWO mandatory, independent controls:

1. **Server-side connection authorization** — `trading.apg_research_export_scope`
   registers the exact broker connections the owner authorizes for research
   export (revocable, optionally time-boxed). The role's restricted views
   filter EVERY row through it; unregistered / revoked / expired /
   soft-deleted connections are invisible. There is no unscoped path.
2. **Mandatory owner allow-list** — every export script REFUSES to run unless
   `-v owner_user_ids=<uuid[,uuid...]>` is provided AND every in-scope
   connection belongs to one of those owners (verified through salted
   pseudonyms — raw user ids never leave the database).

---

## 1. What is exported (and what is deliberately NOT)

Exported, per trade: `trade_id` (**HMAC-SHA256 pseudonym**, 64 hex — stable
within a run at the per-run salt; the ati1/apg4 lifecycle exports use a
deterministic default salt so lifecycle ids stay stable ACROSS runs, or pass
`-v export_salt=<value>` for a per-run salt), `user_pseudonym`
(HMAC-SHA256 of `user_id` with the same salt), account type (DEMO/LIVE),
broker id, instrument, direction, lot size, entry/SL/TP prices, opened/closed
timestamps, status, close reason, realised P&L, commission, swap, account
currency, broker-observed path telemetry (MFE/MAE/giveback in account
currency), path observation count, peak time, allocation-authoritative
initial risk (the R denominator), strategy route, entry model version, hold
minutes. The priority run additionally exports checkpoint observations
(5/10/15/30/60/120/240-minute state/probability/current-R) from the scoped
`post_entry_shadow_observations` view. The enriched ATI-001 export
(`ati1-actual-trade-forensics-export.sql`) additionally carries per-candle
bid/ask/spread, M5 history, entry slippage and APG/ATI shadow decisions.

NOT exported (by design): user emails/names/PII, broker connection tokens or
credentials, OAuth artifacts, payment profiles, KYC data, raw connection /
trade / intent / allocation / decision ids (all pseudonymized at source in
SQL, keyed by the run salt). Broker account numbers and broker-side order /
position identifiers are not even exposed to the role (column-minimal views).

## 2. Required permissions

- A PostgreSQL superuser (or the schema owner) runs `01-create-readonly-role.sql`
  once. It creates:
  - the `apg_research_export` role — SELECT on EXACTLY ten restricted views,
    nothing else (the previous base-table grants are revoked; the script
    self-verifies that no non-view grant remains);
  - `trading.apg_research_export_scope` — the authorization registry;
  - the scope-filtered views the exports read (incl.
    `trading.apg_export_broker_connections`, now scope-enforced).
- The operator registers the authorized connections with
  `01a-register-export-scope.sql` (per owner user; registration refuses a
  declared owner that does not actually own the connection).
- All subsequent exports run as `apg_research_export` — a role that CANNOT
  write anything and CANNOT read any base research table (proven by the
  adversarial battery, A1–A3).
- `pgcrypto` (`hmac()`) must be available (standard in PG 14+ contrib; it is
  already a dependency of this project's schema).

## 3. Exact commands (operator, on the production host)

```bash
# 0) ONE-TIME (superuser): role + scope table + restricted views
psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql

# 0a) REGISTER the connections to export (superuser; repeat per connection).
#     Get <conn_id> from the app or: SELECT id, broker_id, account_type FROM broker.broker_connections;
psql "$ADMIN_DATABASE_URL" -v conn_id=<uuid> -v owner_user_id=<owner-uuid> \
  -v reason="APG-006 actual-trade export $(date -u +%F)" \
  -v data_from="2026-11-26T00:00:00Z" -v data_to="2026-12-27T00:00:00Z" \
  -f scripts/apg/secure-forensics-export/01a-register-export-scope.sql
#     optional time-boxing: add  -v expires_at="2027-01-31T00:00:00Z"
#     revoke later:           -v conn_id=<uuid> -v revoke=1 (same script)

# 1) THE preferred operator-local actual-trade export (single command):
export READONLY_DATABASE_URL='postgresql://apg_research_export:<password>@<host>:5432/<db>'
export OWNER_USER_IDS='<owner-uuid>'        # MANDATORY
bash scripts/apg/secure-forensics-export/export-actual-trades.sh \
  /secure-exports/actual-$(date -u +%Y%m%d) \
  --from 2026-11-26 --to 2026-12-27 --apg4
#     (scope self-check + ATI-001 enriched export + optional APG-004 export
#      + DEMO/LIVE split + leak scans + SHA256SUMS + MANIFEST)

# 2) the APG-002 priority/extended CSV package (per-run salt; 21–22 Dec
#    priority window + 30/60/90-day extended windows):
export EXPORT_DATABASE_URL="$READONLY_DATABASE_URL"
bash scripts/apg/secure-forensics-export/04-anonymize-and-package.sh \
  /secure-exports/apg002-$(date -u +%Y%m%d)

# 3) (recommended) verify locally before shipping:
python3 scripts/apg/secure-forensics-export/05-verify-export.py \
  /secure-exports/apg002-<date>/
```

The package script generates the per-run salt, runs the priority window and
the 30/60/90-day extended windows (all owner-scoped, all guards enforced),
refuses to ship anything containing a raw uuid-shaped token, gzip-compresses
the CSVs, and writes `SHA256SUMS` + `MANIFEST.txt`.

## 4. Output paths and files

```
/secure-exports/actual-YYYYMMDD/                  (export-actual-trades.sh)
  ati1-actual-lifecycles.jsonl                    enriched ATI-001 export
  ati1-actual-lifecycles-demo.jsonl / -live.jsonl DEMO/LIVE split
  apg4-actual-lifecycles.jsonl                    replay-engine compatible
  ati1-export-summary.stderr                      per-run scope + skip summary
  SHA256SUMS / MANIFEST.txt

/secure-exports/apg002-YYYYMMDD/                  (04-anonymize-and-package.sh)
  export-salt.txt                     per-run HMAC salt (32-byte hex)
  apg002-priority-20261221-22-trades.csv.gz       priority-window trades
  apg002-priority-20261221-22-checkpoints.csv.gz   priority-window checkpoints
  apg002-extended-30d.csv.gz                 30-day closed trades (60d/90d likewise)
  SHA256SUMS                          sha256 of every file above
  MANIFEST.txt                        window, host, role, scope, row counts
```

## 5. Data schema (trades CSV)

| column | type | notes |
| --- | --- | --- |
| trade_id | hex(64) | HMAC-SHA256(position uuid, per-run salt) — stable WITHIN the run |
| user_pseudonym | hex(64) | HMAC-SHA256(user_id, per-run salt) |
| account_type | DEMO/LIVE | |
| broker_id | text | cTrader family only |
| instrument / direction / lot_size | text/text/numeric | direction ∈ {BUY,SELL} |
| entry_price / original_stop_loss / original_take_profit | numeric | admission-immutable |
| opened_at / closed_at | timestamptz | UTC |
| trade_status / close_reason | text | all statuses in the priority window |
| realised_pnl / commission / swap | numeric | account currency |
| account_currency | text | |
| mfe_broker_net / mae_broker_net / giveback_broker_net | numeric | 5s-sampled broker marks (under-approximation documented in APG-001 audit §2.2) |
| path_observation_count / path_peak_observed_at | int/timestamptz | |
| initial_risk_pnl | numeric | allocation-authoritative R denominator |
| strategy_route | text | TREND_CONTINUATION / CONFIRMED_REVERSAL / EARLY_TRANSITION |
| entry_model_version | text | |
| hold_minutes | numeric | |

BUY liquidation convention: the broker's net mark already embeds the exit-side
(bid) price; no cost is double-counted (APG-001 audit, unchanged).

## 6. Checksums

`SHA256SUMS` covers every artifact. The research side MUST run
`05-verify-export.py` (checksums + schema + pseudonym conformance + PII/uuid
scan) before loading, and record the package digest in the qualification
report.

## 7. Security properties

1. Read-only role with SELECT on ten restricted views ONLY — no base-table
   access at all (adversarially proven; see §8).
2. Server-side scope registration — unregistered/revoked/expired/deleted
   connections are invisible to every view, every summary and every export.
3. Mandatory owner allow-list — exports refuse to run without it and refuse
   on any owner mismatch (salted-pseudonym check).
4. OWNER-CONSISTENCY AT QUERY TIME (SC-4) — every restricted view ALSO
   requires `broker_connections.user_id = scope.owner_user_id`. If a
   connection's ownership changes AFTER registration, the connection and
   all of its rows become invisible in every view IMMEDIATELY — no operator
   action required — until it is re-registered under the new owner via `01a`
   (upsert). Registration is bound to the (owner, connection) pair.
5. Anonymization at source — raw trade and user ids never leave the
   database; the packager and the operator-local command both REFUSE to ship
   anything containing a raw uuid-shaped token.
6. METADATA MINIMIZATION (SC-5) — the free-form jsonb columns
   (`trade_intents.metadata`, `capital_allocations.sizing_inputs`) are
   exported through `trading.apg_redact_jsonb()`: credential-named keys are
   dropped and any string value containing a uuid-shaped or email-like
   token becomes `"[REDACTED]"`. The diagnostic keys the research exports
   read survive unchanged.
7. Per-run salt for the APG-002 CSV family and the operator-local command
   (cross-run linkage impossible; within-run linkage preserved). The
   operator-local command generates a fresh 256-bit salt per run unless the
   operator supplies one for a deliberate repeat. Deterministic default
   salt for the lifecycle exports (stable cross-run lifecycle ids) unless
   overridden.
8. Salt ships with the package (needed to reproduce HMAC verification of
   within-run consistency) but is useless for identity recovery on its own.
9. Rotate/drop the role after the export: `DROP ROLE apg_research_export;`
   and revoke scope registrations with `01a` (`-v conn_id=... -v revoke=1`)
   or drop the scope table entirely (`DROP TABLE
   trading.apg_research_export_scope;`) — re-running 01/01a restores.

## 8. Regression evidence

`scripts/apg/apg006s-security-regression.sh` runs the complete battery on a
representative database (full production migration chain): role/view
creation, scope registration via the operator path, the deterministic fixture
(including four adversarial out-of-scope trades owned by a second user or on
revoked/expired/deleted registrations), both export modes, the extended
validation harness (pseudonyms, adversarial absence, scope summary), the
window-predicate mutation proof, the adversarial scope proof (A1–A10: no
base-table access, invisibility of unauthorized data, every refusal path,
guard byte-identity, legacy-export scoping; B1–B4: post-registration
ownership transfer invisible in EVERY view with the documented 01a
re-registration remediation, strict half-open date-window boundaries
[inclusive from, exclusive to], the role's complete privilege surface — no
memberships, no privileged attributes, no writes via any view, no SET ROLE
escalation — and SC-5 metadata minimization with hostile payloads),
the 02/03/04 CSV path with the research-side verifier, and the
operator-local command end-to-end (step 13: fresh private dir, generated
per-run salt, both JSONL exports, DEMO/LIVE split, leak scans, checksums,
manifest).

## 9. After receipt (research side)

1. `python3 05-verify-export.py <package-dir>` — must PASS.
2. Convert to the APG training format (decision-time feature rows are
   recomputed from the M1 market data by the TS engine; the trade rows
   provide entry facts + R denominators + outcome labels).
3. Re-run `apg_train_v2.py` with the production-derived dataset, then the
   frozen-window qualification replay — the same protocol used for the
   research corpus in this delivery.

## Round 3 bounded database authorization (pending exact-head database proof)

Every registration requires finite `data_from` (inclusive) and `data_to` (exclusive),
expressed in UTC. Existing registrations with both fields NULL are inert; an owner must
explicitly authorize the correct connection and dates again. The trade view exposes only
CLOSED trades with a matching historical trade owner and a close inside the approved
interval. Trade intents, allocations and linked decisions/checkpoints must match that
lifecycle and available owner/connection lineage. Broker-native quote candles are limited
to the post-entry 240-minute support of an authorized lifecycle, including support outside
the close-date interval where necessary for that lifecycle. Owner-wide ensemble rows are
withheld because connection provenance is unavailable. Re-registration following transfer
does not authorize former-owner trades. The operator asks for a subset of the registered
dates; the database views still enforce the bounds independently of the client query.
Direct grants remain restricted to ten views; old exports may now contain fewer rows.
Do not use this change on production until the new regression and exact PG18.1 drill
have passed and the rollout is independently accepted.
