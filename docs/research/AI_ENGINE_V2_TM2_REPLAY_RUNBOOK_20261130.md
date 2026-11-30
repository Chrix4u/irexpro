# SIG-TM2 — Actual-DEMO Replay Runbook (operator + sandbox)

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Pre-registration:** TM2 pre-registration + Amendments #2, #3, #4.
**Independent correction:** see [ChatGPT handover](AI_ENGINE_V2_CHATGPT_HANDOVER_20261130.md). Aggregate totals no longer certify the replay. The fixed settlement cutoff below is mandatory; independent source authenticity and exact native deal evidence remain required.

**Status:** machinery complete and CI-locked; the replay is BLOCKED on the
operator-run export (`v2_tm2_preflight.py` → `BLOCKED_ON_EXPORT`, every
other check green). No performance result exists. V2 remains
NOT_RECOMMENDED; research-only; never order authority.

## What is already in place (verified this session)

- Exporter schema v5 (`v1_signal_history_export.cjs`): production fill
  quantities compared IN LOTS (ledger SUM vs trades.lot_size within
  0.0001 lots — the storage scale; the price-implied P&L conversion stays
  separate), REQUIRED frozen cohort bounds enforced in SQL and re-checked
  per row, broker-report reconciliation on the identical selected trade set
  with the matching rule disclosed; private deal-level comparison and a
  fail-closed certification flag pending independent source review; plus the
  earlier schema-v4 properties: one declared P&L convention (no
  nearest-fit inference), verified gross, VWAP reconciliation, MFE/MAE path
  validation, explicit per-row paired-cohort eligibility,
  keyring-before-publish, atomic completion marker, trusted-parent and
  resolved-path guards, log hygiene (154 unit checks + 12 real-PostgreSQL
  checks in CI).
- Replay (`v2_tm2_run.py`): artifact-bound loader (CSV + manifest + sidecar
  + completion marker), one paired denominator (full frozen selection),
  full-horizon and path-hole guards, precise fill time, per-arm ambiguity
  with an unambiguous-subset sensitivity, bar-close approximation labelled
  (NOT tick replay), exit-price USD conversion at actual lots (no 0.1-lot
  fallback), paired USD deltas with moving-block CIs, actual-commission
  sensitivity.
- Decision grid rebuilt on the new corpus vintage
  (`dataset-tm2-20261130`): alignment guard PASSED on all six pairs; 64/78
  months byte-identical to the original build, 6 revised (202603), 6 new
  vintage (202611), 2 missing (USDJPY_202604, USDCAD_202607 — non-blocking).
- Frozen cohort (`cohort-freeze.json`): **2026-11-10T00:00Z ..
  2026-11-29T22:30:00Z**, derived from the corpus vintage; November coverage
  C1–C5 PASS (synchrony 100%). No future November/December data is needed.
- End-to-end synthetic smoke test (`v2_tm2_smoke_synthetic.py`): the full
  pipeline runs on the rebuilt grid and reports `INSUFFICIENT_N` on 48
  synthetic rows (no claims; artifact deleted).

## Step 1 — operator runs the exporter (VPS, read-only)

Prerequisites: a PRIVATE parent directory owned by the operator, mode 0700
(the exporter refuses shared/world-writable parents):

```bash
mkdir -p -m 0700 ~/private && cd ~/webapps/irexpro-staging
STAMP=$(date -u +%Y%m%d)
# frozen cohort (from cohort-freeze.json; REQUIRED since schema v5):
START=2026-11-10T00:00:00Z
END=2026-11-29T22:30:00Z
CUTOFF=2026-11-30T00:00:00Z
node apps/api/scripts/research/v1_signal_history_export.cjs \
     <owner-user-id> <broker-connection-id> \
     --cohort-start $START --cohort-end $END \
     --settlement-cutoff $CUTOFF \
     --out-dir ~/private/tm2-export-$STAMP \
     --keyring-dir ~/private/tm2-keyring-$STAMP \
     --broker-report-net-usd <statement net USD for EXACTLY the selected trades> \
     --broker-report-gross-usd <statement gross USD for the same trades> \
     --broker-evidence-json <private normalized independently obtained native deal file>
```

The cohort bounds are REQUIRED: the SQL selects only trades opened inside
the frozen window and closed at/before the settlement cutoff, and the
manifest records them (`frozenCohort`). The broker-report totals must come
from the independent cTrader statement for EXACTLY the same selected trade
set (same window + selection filter) — the application DB aggregate is the
compared side, never the report; the export aborts outside $1 + 0.5%.
Even passing aggregate totals do NOT certify the manifest. Exact native deal
matching, complete costs and all-row coverage are required; supplied report
source authenticity is still separately reviewed. Automatic certification
is fail-closed (`certifiedPairedClaim.eligible: false`). The actual replay
is descriptive until independent provenance is accepted. The leaf directories must NOT already
exist — a same-day re-export aborts by design (frozen evidence is never
overwritten). The run must end with
the four artifacts in the out directory: `.csv`, `.manifest.json`, `.sha256`
and `.complete.json` (the marker is written LAST; if it is missing the
export is incomplete — do not copy anything). The manifest's `aggregateSelectedRows` is compared to the identical
statement selection (`brokerReportReconciliation`); distinguish this from
the eligible paired subset. Keep private native reports and keys on the
operator host. Never export raw broker identifiers.

**Keep `tm2-keyring-$STAMP` on the VPS.** It is never copied, never
committed; `.gitignore` blocks it by name.

## Step 2 — move only the four artifacts to the research sandbox

Copy `v1_demo_trade_history_<date>.csv`, `.manifest.json`, `.sha256` and
`.complete.json` through the secure channel into
`/home/z/my-project/data/v1-demo-trade-history/` on the research sandbox
(that directory is git-ignored). Verify the bytes:

```bash
cd /home/z/my-project/data/v1-demo-trade-history
sha256sum -c v1_demo_trade_history_<date>.sha256
```

## Step 3 — pre-flight (sandbox)

```bash
cd /home/z/my-project/repo
python3 apps/api/scripts/research/v2_tm2_preflight.py
```

Expected with the export present: `READY_WITH_DISCLOSURES` — every check
green, disclosures for the two missing months (outside the November
window) and the close-only entry-bar basis. Any `BLOCKED` status means a
fail-closed check failed: stop and report.

## Step 4 — run the replay ONCE

```bash
cd /home/z/my-project/repo
python3 apps/api/scripts/research/v2_tm2_run.py \
    --export-csv  /home/z/my-project/data/v1-demo-trade-history/v1_demo_trade_history_<date>.csv \
    --export-manifest /home/z/my-project/data/v1-demo-trade-history/v1_demo_trade_history_<date>.manifest.json \
    --cohort-freeze /home/z/my-project/data/m1-november-20261130/cohort-freeze.json \
    --out runs/v2-sig-campaign-20261129/sig-tm2-replay.json
```

Optional: `--tick-dir DIR` with post-fill tick paths (format in the script
docstring) switches the entry-bar basis to `tick` for those trades.

Guards: artifact hashes bound; eligibility re-verified; cohort window
applied before any result; >10% of the frozen selection lost to
eligibility/data/cohort exclusions → `DATA_COVERAGE_INSUFFICIENT` (exit 3,
no results); fewer than 100 evaluable entries → `INSUFFICIENT_N` (no
claims). Single-shot: any re-run, subset or parameter change requires a
new pre-registration committed first.

## Step 5 — results document

`docs/research/AI_ENGINE_V2_TM2_RESULTS_<date>.md` is written FROM the
artifact per Amendment #4 §8: total net profit (V1 and every arm, actual
lots), avoided losses, improved losing trades, harmed profitable trades,
profit factor, drawdown, MBB CIs, paired USD deltas with CIs, denominators
and every exclusion by reason, execution realism (basis, per-arm ambiguity
and its sensitivity bound), the dataset vintage disclosure and the cost
disclosures. The pre-registered H1/H2 family (ATR space) is reported with
Holm; V2 stays NOT_RECOMMENDED regardless of the sign of the result unless
a separate activation review says otherwise — nothing here changes
production authority.

## Open items (non-blocking)

- `USDJPY_202604` and `USDCAD_202607` recovery via the Dukascopy alternative
  source (HTTP 429 / timeouts during this session; resumable fetch
  `hx_dukascopy_altsource.py`, USDCAD_202607 added to its job list). Neither
  month touches the November replay window.
- Tick paths for the actual entry bars (optional; improves the intrabar
  basis from close-only to tick for the mapped trades).
- Entries opened after 2026-11-29T22:30Z are a NEW cohort (new
  pre-registration) — not part of this replay.
