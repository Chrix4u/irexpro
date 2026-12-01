# AI Engine V2 — Actual-DEMO Replay Readiness

**Date:** 2026-12-01 · **Branch:** `research/ai-engine-v2-entry-signal-families-20261201`
**Status:** **BLOCKED — NO REPLAY RESULT EXISTS.**
Research-only. No broker execution, no LIVE change, no promotion.

## 1. What is ready

- **Exporter schema v5** (`v1_signal_history_export.cjs`): production fill
  quantities compared in lots (ledger `SUM(quantity)` vs `trades.lot_size`
  within 0.0001 lots), frozen cohort bounds required in SQL and re-checked
  per row, fixed settlement cutoff required, broker-report reconciliation on
  the identical selected trade set, private native-deal matching, and a
  fail-closed certification flag. 154 unit checks + 12 real-PostgreSQL checks
  in CI.
- **Replay runner** (`v2_tm2_run.py`): artifact-bound loader (CSV +
  manifest + sidecar + completion marker), one paired denominator, full
  240-minute horizon and path-hole guards, precise fill time, per-arm
  ambiguity with an unambiguous-subset sensitivity, bar-close approximation
  labelled as not tick replay, exit-price USD conversion at actual lots,
  paired USD deltas with moving-block CIs, actual-commission sensitivity.
- **Decision grid** (`dataset-tm2-20261130`): rebuilt on the current corpus
  vintage; alignment guard passed on all six pairs; 64/78 months
  byte-identical to the original build, 6 revised (202603), 6 new vintage
  (202611), 2 missing (USDJPY_202604, USDCAD_202607 — outside the November
  window).
- **Synthetic smoke test**: the full pipeline runs and reports
  `INSUFFICIENT_N` on 48 synthetic rows; the artifact was deleted. No claim.

## 2. Exact current blockers

`python3 apps/api/scripts/research/v2_tm2_preflight.py` on this sandbox
returns `status: BLOCKED` with:

| Check | Status | Meaning |
|---|---|---|
| `dataset_npz_hashes` | OK | frozen grid npz hashes verified |
| `dataset_corpus_binding` | FAIL | the replay corpus view is not bound to the frozen vintage |
| `dataset_present` | FAIL | `data/m1-tm2-replay-20261130` is absent on this sandbox |
| `cohort_freeze_present` | FAIL | `data/m1-november-20261130/cohort-freeze.json` is absent |
| `OPERATOR_EXPORT_NOT_PERFORMED` | BLOCKED | no schema-v5 export exists |

The two data-view blockers are **sandbox restoration** items, not research
defects: the canonical corpus is present under `data/m1` (305/366 pair-months,
hash-verified), but the replay-specific view and the original cohort-freeze
file were not preserved in this environment. They must be restored from the
frozen research storage or rebuilt and disclosed as a separately versioned
view — never silently substituted.

The operator-export blocker is the substantive one: **no actual DEMO
broker evidence exists in this environment**, and none may be manufactured.

## 3. Required operator evidence (do not substitute)

1. **Cohort identity:** `--cohort-start 2026-11-10T00:00:00Z`,
   `--cohort-end 2026-11-29T22:30:00Z`, `--settlement-cutoff
   2026-11-30T00:00:00Z` (from `cohort-freeze.json`). A later cutoff is a
   different cohort and needs a new pre-registration.
2. **Independent broker report:** statement net and gross USD for **exactly**
   the selected trade set (same window + champion selection filter +
   settlement cutoff). The application DB aggregate is the compared side,
   never the report. The export aborts outside $1 + 0.5%.
3. **Private native deal evidence:** the normalized
   `ctrader-private-native-deal-evidence-v1` JSON with broker/account/
   position/deal identity, UTC executed times, lots, prices, VWAP and signed
   commission/swap. Entry and exit costs must be separately represented; if
   the broker rolls entry fees into exit fees, normalize only from
   independently verified native facts and never double count.
4. **Source authenticity review:** an operator-supplied file is not
   cryptographic provenance. The exporter keeps
   `certifiedPairedClaim.eligible: false` and adds
   `INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED` even when every other
   check passes. Automatic certification remains fail-closed.

## 4. Certification contract (already enforced)

`certifyPairedClaim()` requires all of the following and still refuses
automatic certification:

- independent gross and net totals for the identical selection;
- complete selected economics (no missing realised, cost or lot fields);
- complete paired cohort and fill evidence (no absent or mismatched deals);
- independent native deal identity match;
- fixed settlement cutoff and exact cohort bounds;
- independent source authenticity review.

No exploratory result can be classified as certified. A passing aggregate
total is necessary, never sufficient.

## 5. Report contract once evidence exists

The comparative report will state, for V1 (actual) and every arm:

- total and mean net USD at actual lots; measured vs estimated costs;
- avoided losses, improved losers, harmed winners and harm in USD;
- profit factor, win rate, average win/loss;
- maximum drawdown (realized, exit order), max concurrent positions and max
  locked risk;
- moving-block bootstrap CIs for every mean and paired delta;
- denominators: full frozen selection, eligibility exclusions by reason,
  data-coverage exclusions by reason, cohort exclusions;
- execution realism: entry-path basis, per-arm ambiguity, tick coverage,
  fill-time precision;
- cost disclosures: exit-price conversion, actual-commission sensitivity.

Until the export exists, every field is `NO_RESULT`, not zero.

## 6. Explicit non-claims

- No actual DEMO P&L, no comparative V1/V2 performance result, no
  profitability claim.
- No broker evidence was manufactured, inferred or back-filled.
- No LIVE authority, risk limit or promotion gate was changed.
- V2 remains `NOT_RECOMMENDED`.

## 7. Next checkpoint

1. Operator runs the schema-v5 exporter on the VPS with the frozen cohort
   bounds, the fixed settlement cutoff, the independent statement totals and
   the private native-deal file.
2. The four artifacts move through the authorized private channel; the
   keyring stays on the operator host.
3. Sandbox restores the replay corpus view and the original
   `cohort-freeze.json` from frozen research storage, or rebuilds and
   discloses a separately versioned view.
4. `v2_tm2_preflight.py` must return `READY_WITH_DISCLOSURES`; any `BLOCKED`
   status stops the run.
5. The replay runs once, with the pre-registered arms and the full report
   contract. A negative or insufficient result is preserved, not re-tuned.
