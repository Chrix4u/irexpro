## Response to comment #7276912852 — status and evidence

**No certified result is claimed. The original research artifacts are
preserved. The corrected EV rerun is not authorized yet because 99 of 225
event timestamps remain independently unverified. The actual-DEMO replay is
blocked on operator broker evidence and was not fabricated.**

### 1. November 2022 PPI release date — corrected and independently confirmed

The official BLS release header states 8:30 a.m. ET **Friday, December 9,
2022** (`https://www.bls.gov/news.release/archives/ppi_12092022.htm`). The
corrected candidate ledger carries `2022-12-09T13:30:00Z` for PPI November
2022. CPI December 13, 2022
(`https://www.bls.gov/news.release/archives/cpi_12132022.htm`) and the
November 2, 2022 FOMC
(`https://www.federalreserve.gov/newsevents/pressreleases/monetary20221102a.htm`)
are separately confirmed. The original `ev-events-20261130.json` and
`sig-ev-20261130.json` are untouched.

### 2. Independent verification of all 225 timestamps — PARTIAL, fail-closed

A new independent schedule audit (`v2_ev_schedule_audit.py`,
`ev-schedule-audit-partial-20261201.json`) matched:

- **125/225** records against official sources — 47 FOMC via the
  federalreserve.gov calendar, 78 BLS via the 2021/2022/2024 annual schedule
  pages;
- **1** future FOMC (2026-12-09) outside the frozen window;
- **99 BLS records PENDING** — the 2023, 2025 and 2026 BLS annual pages
  returned HTTP 403 from this sandbox and the web-fetch quota was exhausted.

The corrected EV runner requires `allInWindowHeadersMatched: true` and a
hash-bound audit report. Because 99 records are pending, **the corrected
frozen EV experiment was not rerun**. Running it on a partial audit would
violate the pre-registration and could produce a mis-specified event list.
The partial audit is evidence of progress, not a certificate.

### 3. Original research artifacts — preserved

The original event ledger, the original EV result, the TM/TM2/TM3 artifacts
and the SIG campaign artifacts are unchanged. The corrected candidate is a
separate file (`ev-events-corrected-candidate-20261130.json`) with
`originalIndex`/`originalUtc` provenance. Nothing was overwritten or
retro-edited.

### 4. Frozen EV experiment — NOT rerun

Blocked by item 2. No retuning, no window re-selection, no post-hoc event
addition. The original negative EV result remains the historical evidence;
it is not relabeled as corrected.

### 5. Schema-v5 certification — fail-closed, strengthened

`certifyPairedClaim()` now requires all of:

- independent gross and net totals for the **identical** selected trade set;
- complete selected economics (realised, costs, lots);
- complete paired cohort and fill evidence (no absent or mismatched deals);
- independent native deal identity match;
- exact cohort bounds and a fixed settlement cutoff;
- independent source authenticity review.

Even when every check passes it returns `eligible: false` and adds
`INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED`. Aggregate totals alone can
never certify. The 154 unit checks + 12 real-PostgreSQL checks cover the
lot-unit comparison, cohort enforcement, identical-selection reconciliation,
private deal matching and fail-closed behavior.

### 6. Actual-DEMO replay and comparative V1/V2 report — prepared, BLOCKED

`v2_tm2_preflight.py` returns `BLOCKED` on:

- `dataset_corpus_binding` and `dataset_present` (sandbox restoration of the
  replay corpus view);
- `cohort_freeze_present` (original freeze file not preserved here);
- `OPERATOR_EXPORT_NOT_PERFORMED` — **no actual DEMO broker evidence exists
  in this environment, and none was manufactured**.

Readiness and the exact operator steps are documented in
`AI_ENGINE_V2_DEMO_REPLAY_READINESS_20261201.md`. No comparative V1/V2
performance result exists.

### 7. No manufactured evidence, no exploratory result classified as certified

Every artifact carries its claim boundary. The prospective observer's
32/11/−7.40/−4.60 numbers are quote-only, not broker execution, and are not
presented as a V1/V2 performance result. The entry-signal campaign is a
separate negative result. No exploratory result is certified.

### Additional work completed this session

- **New entry-signal family campaign — single-shot NEGATIVE.** Nine
  quote-derived families on 305/366 pair-months with chronological
  dev/val/test/holdout, quarterly walk-forward, Pepperstone Razor costs,
  matched random baseline and Holm across 27 tests. Eight families found no
  valid dev threshold; the one selected family (`FALSE_BREAKOUT` H240) failed
  val/test/holdout. Cost drag 0.26–0.47 R dominates a near-zero gross edge.
  Pre-registration, module, tests, artifact and results are committed.
- **Full-cost comparative framework** — measured vs estimated costs, spread,
  commission, swap, slippage/latency, pip value, account currency, actual
  lots, turnover, frequency, net expectancy, drawdown, profit factor and
  bootstrap uncertainty. Tests pass.
- **Controlled DEMO candidate card** — model identity, versioned config,
  deterministic evidence, separate reporting, gates all `NOT_PASSED`.
- **PR #903 independent release review** — no approval; six deployment
  blockers (prior-version rollback, production-schema upgrade, target ABI,
  signed provenance, floating Docker tags, explicit non-deployability).

### Next checkpoint

1. Complete the 99 pending BLS schedule verifications when the host is
   reachable; rerun the corrected frozen EV without retuning.
2. Restore the replay corpus view and original `cohort-freeze.json`.
3. Operator schema-v5 export + independent broker evidence.
4. Run the actual-DEMO replay once; produce the comparative report.
5. No LIVE promotion; V2 remains `NOT_RECOMMENDED`.
