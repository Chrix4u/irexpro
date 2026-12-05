# iRexPro V2 — RH Phase: Data Provenance, Infrastructure Audit and Acquisition Record

Phase: **Real historical market intelligence** (directive 2026-11-28).
Branch: `research/ai-engine-v2-champion-challenger-20261127` (PR #846 continuation).
Authority: research-only (`executionAuthority: NONE`). V1 Champion untouched.

## 1. Scope and red lines

This phase evaluates predictive candidates on **genuine unseen historical
market data** instead of synthetic fixtures. The privacy boundary is
unchanged and explicit:

- The operator's private broker-account records (statements, deals,
  balances) are **not used** in this phase — directive 8 of the phase
  authorizes their use only after *specific* authorization, which has not
  been given; nothing private is uploaded to GitHub.
- Market data is not broker-account data. The sources used here are
  legitimately free **public market-data** archives that require no
  subscription payment and no account.
- Real account evidence continues to live offline in the operator's
  upload area; RH-9 additionally completes the removal of original
  broker financial values and statement provenance from public fixtures.

## 2. RH-1 — Audit of existing historical market-data infrastructure

Audited in place and **reused** (no duplication of capability):

| Component (in `services/ai-engine`) | Role | Test suite result |
| --- | --- | --- |
| `app/domain/training/collect_dukascopy.py` | Dukascopy public datafeed hourly `.bi5` tick collector; raw cache, daily M1 materialization, adaptive backpressure, market-closed/404 semantics | `tests/test_dukascopy_collector.py` 13/13 pass |
| `app/domain/training/import_histdata_ticks.py` | HistData Generic ASCII tick ZIP → canonical UTC M1 midpoint candles; bounded tick reorder; manifests with source SHA-256 | `tests/test_import_histdata_ticks.py` 29/29 pass (with `test_m1_materialized_cache.py`, `test_historical_corpus.py`, `test_multitimeframe_corpus.py`) |
| `app/domain/training/m1_materialized_cache.py` | Verified daily M1 chunks (Parquet + manifest) for interrupted-and-resumed collection | included above |
| `app/domain/training/multitimeframe_corpus.py` | Multi-symbol chronological corpus assembly | included above |
| `apps/api/scripts/research/v2-historical-data-contract.cjs` (PI-1) | Node-side M1 → M5/M15/H1/H4 aggregation with full-window-only buckets, `closedBarAt` no-future-peek, typed refusals, provenance enforcement | 231/231 V2 suite green at `4aa7d7ee` |

Environment note: the audit initially failed on missing `structlog` and
`pyarrow` (research env, not the service container); installing them made
all 42 infrastructure tests pass — no code changes were required, which is
itself an audit result: the stored infrastructure is intact at `4aa7d7ee`.

Dukascopy probe: `https://datafeed.dukascopy.com/datafeed/...` answered
`503 Service Unavailable` from this research environment (three attempts,
correct browser-like headers). The collector is kept as in-repo
infrastructure for future runs from an authorized environment; this phase
uses the HistData path, which is provenance-equivalent public tick data.

## 3. RH-2 — Inventory of previously acquired market datasets

| Candidate location | Finding |
| --- | --- |
| Repo tree (tracked files) | No market datasets are tracked. Tracked CSVs are research fixtures derived from the operator's broker statements (see RH-9) — account evidence, **not** market data. |
| `services/ai-engine` data dirs (`var/`, `data/`) | Do not exist in the checkout. |
| Workspace `upload/` | Two broker statement CSVs (account evidence, offline by rule). No market-data archives. |
| Workspace `download/` | Reports and bundles only; no market data. |

Conclusion: **no previously acquired market datasets exist** in this
environment. All market data for this phase is newly acquired under §4.
Permitted research usage: HistData free downloads are offered for free
individual/educational use; the corpus here is research-only, is not
redistributed in the repository (only aggregated statistics and committed
run artifacts derived from it are), and the acquisition is recorded with
SHA-256 provenance below.

## 4. RH-3 — Acquisition record (legitimately free, no subscription)

Source: **HistData.com** "Generic ASCII" bid/ask **tick** archives, one
ZIP per (pair, month), fetched through the site's documented free download
form (page → one-shot token → `get.php` POST → ZIP). No account, no
payment, no scraping of licensed feeds.

| Item | Value |
| --- | --- |
| Pairs | EURUSD, GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF (the six supported symbols) |
| Months | 12 complete months: 2025-11 … 2026-10 |
| Files | 72 ZIPs under `data/histdata-zips/` (workspace, offline, NOT committed) |
| Fetch tool | `scripts/histdata_fetch.py` (workspace scripts; deterministic, polite delays, fetch log with SHA-256 per file at `data/histdata-zips/fetch-log.jsonl`) |
| Format | `DAT_ASCII_<PAIR>_T_<YYYYMM>.csv` — `YYYYMMDD HHMMSSmmm,bid,ask,volume`, EST fixed UTC−05:00, no DST |
| Importer | in-repo `import_histdata_ticks.py` (streams the ZIP directly; EST→UTC conversion; bounded reorder; midpoint OHLC M1; last-tick spread; tick volume) |

The ZIP contents and the importer's expectations match exactly (single
`*_t_*.csv` tick member; three leading columns
timestamp/bid/ask; bid/ask geometry validation). Each imported M1 dataset
gets a manifest recording the source ZIP name, source SHA-256, row count,
start/end timestamps and the dataset SHA-256 — the same provenance chain
the importer already produced for synthetic tests.

## 5. RH-9 preview — fixture sanitization completion (planned in this phase)

The two public fixtures that still carry original broker financial values
and statement provenance, and will be replaced by deterministic synthetic
economics with the originals kept offline:

- the former `v2-broker-evidence-statement-09-20261110.csv`
  (19 real deal rows + real account summary block) — REMOVED and replaced by
  the fully synthetic `v2-synthetic-broker-statement-2026.csv` (RH-9
  completion; see the remediation doc §6);
- `apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv`
  (424 real DEMO deal fingerprints).

Parsers (`v2-broker-evidence-window.cjs`,
`audit-unmatched-deal-historical-reconciliation.cjs`,
`verify-closed-demo-statement-match.cjs`), their tests, docs and generated
run artifacts will be re-derived from the synthetic fixtures; the real
values remain only in the offline upload area and the offline mapping file.

## 6. Status

- [x] RH-1 audit complete (this doc, §2).
- [x] RH-2 inventory complete (this doc, §3).
- [x] RH-3 acquisition complete (this doc, §4; fetch log).
- [ ] RH-4..RH-10 tracked in the execution backlog.
