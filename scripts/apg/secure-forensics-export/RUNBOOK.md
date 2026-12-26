# IREX-APG-002 §4 — Secure Historical Trade-Lifecycle Export Runbook

**Purpose:** retrieve the available ACTUAL DEMO and LIVE trade lifecycle
evidence for APG model training and qualification — prioritizing positions
from **21–22 December 2026**, then all reliable available historical periods.

**Executed by:** the production operator (authorized DB access). The research
side receives ONLY the anonymized package; no credentials, tokens or
unnecessary personal information ever leave the production host.

---

## 1. What is exported (and what is deliberately NOT)

Exported, per trade: identity-safe lifecycle fields — `trade_id`,
`user_pseudonym` (HMAC-SHA256 of `user_id` with a per-run salt), account type
(DEMO/LIVE), broker id, instrument, direction, lot size, entry/SL/TP prices,
opened/closed timestamps, status, close reason, realised P&L, commission,
swap, account currency, broker-observed path telemetry (MFE/MAE/giveback in
account currency), path observation count, peak time, allocation-authoritative
initial risk (the R denominator), strategy route, entry model version, hold
minutes. The priority run additionally exports checkpoint observations
(5/10/15/30/60/120/240-minute state/probability/current-R) from
`trading.post_entry_shadow_observations`.

NOT exported (by design): user emails/names/PII, broker connection tokens or
credentials, OAuth artifacts, payment profiles, KYC data, raw connection ids.
The anonymization is applied AT SOURCE in SQL (keyed pseudonyms), not after
the fact.

## 2. Required permissions

- A PostgreSQL superuser (or the schema owner) runs `01-create-readonly-role.sql`
  once. It creates the `apg_research_export` role with an explicit SELECT
  allow-list and an anonymizing view over `broker_connections`
  (`trading.apg_export_broker_connections`) that exposes only
  id/user_pseudonym/account_type/broker_id.
- All subsequent exports run as `apg_research_export` — a role that CANNOT
  write anything (verified by the grant listing the script prints).
- `pgcrypto` (`hmac()`) must be available (standard in PG 14+ contrib; it is
  already a dependency of this project's schema).

## 3. Exact commands (operator, on the production host)

```bash
# 0) one-time role creation (superuser):
psql "$ADMIN_DATABASE_URL" \
  -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql

# 1) exports + packaging (read-only role):
export EXPORT_DATABASE_URL='postgresql://apg_research_export:<password>@<host>:5432/<db>'
bash scripts/apg/secure-forensics-export/04-anonymize-and-package.sh \
  /secure-exports/apg002-$(date -u +%Y%m%d)

# 2) (recommended) verify locally before shipping:
python3 scripts/apg/secure-forensics-export/05-verify-export.py \
  /secure-exports/apg002-<date>/
```

The package script generates the per-run salt, runs the priority window
(2026-12-21T00:00Z → 2026-12-23T00:00Z, ALL trade statuses — OPEN positions
are lifecycle evidence) and the 30/60/90-day extended windows, gzip-compresses
the CSVs, and writes `SHA256SUMS` + `MANIFEST.txt`.

## 4. Output paths and files

```
/secure-exports/apg002-YYYYMMDD/
  export-salt.txt                     per-run HMAC salt (32-byte hex)
  apg002-priority-20261221-22.csv.gz  priority-window trades (+checkpoints stmt)
  apg002-extended-30d.csv.gz          30-day closed trades
  apg002-extended-60d.csv.gz          60-day closed trades
  apg002-extended-90d.csv.gz          90-day closed trades
  SHA256SUMS                          sha256 of every file above
  MANIFEST.txt                        window, host, role, row counts
```

## 5. Data schema (trades CSV)

| column | type | notes |
| --- | --- | --- |
| trade_id | uuid | stable position identity |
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
`05-verify-export.py` (checksums + schema + PII scan) before loading, and
record the package digest in the qualification report.

## 7. Security properties

1. Read-only allow-list role — no writes possible from the export account.
2. Anonymization at source — raw user ids never leave the database.
3. Per-run salt — cross-run linkage impossible; within-run linkage preserved
   for position-grouped training.
4. PII scan gate — the packager refuses to ship anything containing
   email-like tokens or credential-named columns.
5. Salt ships with the package (needed to reproduce HMAC verification of
   within-run consistency) but is useless for identity recovery on its own.
6. Rotate/drop the role after the export: `DROP ROLE apg_research_export;`
   (requires re-running 01 for the next export — intended).

## 8. After receipt (research side)

1. `python3 05-verify-export.py <package-dir>` — must PASS.
2. Convert to the APG training format (decision-time feature rows are
   recomputed from the M1 market data by the TS engine; the trade rows
   provide entry facts + R denominators + outcome labels).
3. Re-run `apg_train_v2.py` with the production-derived dataset, then the
   frozen-window qualification replay — the same protocol used for the
   research corpus in this delivery.
