# AI Engine V2 — SIG-TM2 Amendment #4: Exporter Re-Review, Frozen Cohort and Reporting Contract

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Trigger:** independent re-review of `f7b669da` (PR #885,
issuecomment-7268947744) — operator directive: correct gross/net
classification and ambiguous accounting inference, complete broker fill
reconciliation and explicit replay eligibility, finalize exporter security
and private-evidence safeguards, correct SQL decision-linkage ordering,
validate all export artifacts, complete replay horizons and per-policy
intraminute ambiguity, prepare a frozen completed historical DEMO cohort
without future November/December data, and compare actual V1 outcomes
against alternative management policies on identical entries, actual lot
sizes and realistic broker costs.
**Amends:** TM2 pre-registration (2026-11-30), Amendment #2 (actual DEMO
entries) and Amendment #3 (engine corrections).
**Status:** the replay has NOT run; no operator export has been performed;
no performance result exists. Every item below is pre-registered BEFORE
first execution. V2 remains NOT_RECOMMENDED; no production authority changes.

## 1. Gross/net P&L classification — one declared convention, no inference

**Defect:** `realizedPnlGross` exported the raw `realised_pnl`, wrong for
NET-stored rows; a $1 + 2% tolerance cannot identify a sign convention
when several conventions fit the same row; alternate conventions were
inferred by nearest fit, including a positive commission read as a rebate.

**Correction (`v1_signal_history_export.cjs`, schema v4):**
- ONE applied convention per export. The declared production convention
  (`realised_pnl = GROSS; commission/swap SIGNED, negative = cost; net =
  gross + commission + swap`) is the sole default. An alternate
  (`NET_SIGNED_COSTS`) is applied only when the operator names it with
  `--pnl-convention` AND supplies independent provenance
  (`--pnl-convention-provenance`). The `NET_POSITIVE_COMMISSION` branch is
  removed — a positive commission is never converted into a rebate.
- `realizedPnlGross` carries the VERIFIED gross (blank when unverified); a
  row that fails the applied convention is `CONVENTION_MISMATCH` (blank
  gross/net, counted toward the 10% abort threshold) and leaves the paired
  cohort by name. `rowsWhereAlternateConventionAlsoFits` is disclosed as a
  count only — never used to pick a convention.
- Explicit per-row paired-cohort policy: `pairedCohortEligible` /
  `cohortExclusionReason` (`PNL_CONVENTION_UNVERIFIED`, `COSTS_INCOMPLETE`,
  `LOT_SIZE_MISSING`, `FILL_EVIDENCE_MISMATCH`, `FILL_EVIDENCE_ABSENT`
  under `--require-fill-evidence`; `EVIDENCE_ABSENT` is eligible but
  counted). A missing lot size is an exclusion — never a 0.1-lot fallback
  anywhere downstream.
- The aggregate of the eligible cohort (gross / commission / swap / net) is
  written to the manifest and reconciled against the authoritative broker
  report when the operator supplies `--broker-report-net-usd` /
  `--broker-report-gross-usd` ($1 + 0.5%; outside tolerance aborts).

## 2. Complete broker fill reconciliation and explicit replay eligibility

- The fill-evidence lateral exports `SUM(quantity)`; a side is `OK` only
  when the complete ledger quantity equals the executed units (lot ×
  100,000, 0.5% + 1 unit) AND its VWAP equals the recorded price within 2
  pips. Defects are named per side (`VWAP`, `QTY_SHORT`, `QTY_OVER`,
  `QTY_UNKNOWN`) in the manifest.
- MFE/MAE is supported only with both extrema, a positive observation
  count, an observation time on the trade's own path (±5 min) and the
  realized gross inside the observed envelope; otherwise the reason is
  carried in `mfeMaeSource` and counted.
- Eligibility is counted by reason against the FULL frozen selection
  (`validation.rows`). The replay re-verifies every eligibility flag
  independently (convention MATCH, semantics = applied convention, no fill
  MISMATCH, finite net, actual lot > 0) and aborts on any disagreement.

## 3. Exporter security and private-evidence safeguards

- Disjointness of the out/keyring directories is asserted on BOTH the
  lexical and the resolved (realpath) paths before creation and again on
  the created realpaths; alias (symlinked) parents cannot overlap.
- Private trusted parent: the leaf's parent must exist, be owned by the
  current user and not be writable by group/others (shared `/tmp`-style
  directories are refused). Directories are created with mode 0700 at
  creation (leaf and every missing ancestor), files 0600 with `O_EXCL`.
- Publish order: KEYRING FIRST (salt + re-identification map written before
  any CSV exists), then CSV / manifest / `.sha256` sidecar; every artifact
  is re-hashed and the atomic completion marker
  (`v1_demo_trade_history_<date>.complete.json`, temp file + rename) is
  written LAST. A failure after the out directory exists removes the
  half-published directory — no marker means no export.
- Logs carry `row#i`, never raw trade ids; DB error details are reduced to
  an error code class. The env-file loader is a tested pure parser
  (whitespace, quotes, CRLF, comments, `export`, never overriding an
  existing value). `.gitignore` blocks export directories, the CSV, the
  sidecar, the completion marker and the keyring map by name (test-locked
  with `git check-ignore`).

## 4. SQL decision-linkage ordering

**Defect:** `ORDER BY (d.trade_intent_id = t.trade_intent_id) DESC` —
PostgreSQL sorts NULLs FIRST under DESC, so a NULL-intent contextual
decision sorted ahead of an exact intent-linked one.

**Correction:** `ORDER BY CASE WHEN d.trade_intent_id = t.trade_intent_id
THEN 1 ELSE 0 END DESC, d.evaluated_at DESC`; instrument + direction must
match on BOTH branches (an intent id pointing at another instrument or
direction is an integrity anomaly and is never attributed); the
contextual fallback is restricted to decisions with NO intent of their own
within 300 s. `CONTEXTUAL_5M` is temporal proximity only — NOT causal
attribution (manifest `decisionLinkage` block). A real-PostgreSQL
regression (`v1_signal_history_export.pgtest.cjs`, CI postgres:16 service)
runs the exporter's actual lateral and proves the old ordering would have
selected the contextual decision.

## 5. Replay machinery — artifact binding, horizons, ambiguity, costs

**Export binding:** CSV + manifest + `.sha256` sidecar + completion marker
are bound together (every hash against the actual bytes); manifest row
count must equal the CSV; duplicate refs, non-finite economics, non-positive
lots and eligibility-flag inconsistencies abort. The applied convention
must be the declared one (an alternate needs explicit acceptance and
manifest provenance).

**Denominator:** eligibility exclusions, data-coverage exclusions (no
path / stale reference / no ATR / truncated horizon / path hole) and
cohort-window exclusions are ALL counted against the full frozen
selection; >10% aborts `DATA_COVERAGE_INSUFFICIENT`.

**Horizons:** the FULL 240-minute horizon must exist — the corpus must
reach `opened + 240 min` and the last bar inside the window must lie
within 10 min of the horizon end (no early time-exit across an unseen
closure); truncated horizons are excluded by name; path holes >10 min
inside the horizon are excluded. The precise fill time (ms) is carried.

**Intraminute ambiguity:** the path model is an M1 BAR-CLOSE
APPROXIMATION, explicitly NOT tick replay. Post-fill tick paths for the
entry bar are used when a tick directory is supplied (`--tick-dir`); the
entry-bar barrier-crossing ambiguity is counted PER ARM and each arm is
re-reported on its unambiguous subset as a sensitivity bound — never
silently resolved.

**Monetary comparison:** gross is converted at the EXIT price (USDJPY /
USDCAD / USDCHF) with the frozen cost components (spread + slippage +
financing pips at the exit pip value, commission $7 per lot round trip) at
the ACTUAL lot size; the former entry-pip-value approximation is reported
as disclosure only; the actual per-trade broker commission replaces the
frozen commission in a sensitivity view.

## 6. Frozen completed historical DEMO cohort (no future data required)

**Rule (derived from the corpus vintage, before any result):** the last
eligible entry = min over the six pairs (last M1 bar close) − HORIZON_S
(240 min) − MARGIN_S (30 min); the first eligible entry = the documented
DEMO evidence window start 2026-11-10T00:00Z (36 h warm-up precedes it).

**Frozen window (November 2026 acquisition, mid-basis Dukascopy M1):**
- last M1 bar close (all six pairs): `1796007600` = 2026-11-30T03:00:00Z;
- **cohort: `2026-11-10T00:00:00Z` .. `2026-11-29T22:30:00Z`**
  (`start=1794268800`, `end=1795991400`);
- coverage validation for this window: C1 span, C2 intraweek continuity,
  C3 hourly decision grid, C4 exit horizon, C5 cross-pair synchrony
  (100%) — **PASS** (`coverage-report-frozen-cohort.json`);
- corpus vintage (sha256 of the six November CSVs):
  - AUDUSD `e02916b4…0b7797`, EURUSD `cfbfbf8a…1110a`,
    GBPUSD `8c2e7709…f794`, USDCAD `f4e2be85…9d37b`,
    USDCHF `f87d7db0…1fd`, USDJPY `fd9663bb…1df5`
  (full hashes in `cohort-freeze.json`, `data/m1-november-20261130/`).

Entries with `openedAt` outside `[start, end]` are excluded and counted
against the full frozen selection. The pre-registered completed cohort
qualifies on its own: the replay does NOT wait for the unrealized
2026-11-30 or 2026-12-01 calendar data. Entries opened after the cutoff
are a NEW cohort requiring a new pre-registration.

## 7. Decision-grid rebuild on the new corpus vintage (executed, disclosed)

The frozen eval dataset (`dataset-beyond-20261130`) indexes 78 months
(2025-11 .. 2026-11 × 6 pairs). Independent verification of the rebuilt
corpus against the ORIGINAL build manifest (`vintage-verification.json`,
sha256 of every CSV):
- **64/78 months byte-identical** to the original build (proven by hash);
- **6 revised** — `*_202603` (provider-side HistData revision). The clock
  transformation of the CURRENT files is verified directly
  (`clock-verification-202603.json`, all six pairs): bars are minute-aligned
  and unique; the daily NY rollover pause sits at 22:00 UTC before the
  2026-03-08 US DST change and at 21:00 UTC after it (mode over trading
  days); decision rows are exact :00 closes. This verifies the current
  clock — it does NOT and cannot prove identity with the pre-revision
  bytes, which are not available;
- **6 replaced by a new vintage** — `*_202611` (the November 2026
  acquisition; coverage C1–C5 PASS on the frozen window);
- **2 missing** — `USDJPY_202604` (label-clock ambiguous) and
  `USDCAD_202607` (provider-defective zip); the Dukascopy alternative
  source returned HTTP 429 / connection timeouts at this session's
  attempts — recovery remains an open non-blocking track. Neither month
  touches the November replay window.

The decision grid was REBUILT on this corpus vintage
(`data/m1-tm2-replay-20261130`, `corpus-vintage.json`) with the frozen
feature builder and the frozen dev-trained models — no retraining on any
test-period row — as the separately versioned dataset
`dataset-tm2-20261130` (6,120–6,670 hourly decisions per pair, last
decision row 2026-11-30T03:00Z, 335 in-cohort decision hours per pair,
ATR finite on all of them). The fail-closed alignment guard
(`verify_corpus_alignment`) PASSED for all six pairs. **No claim of
original byte identity or complete restoration is made.**

## 8. Reporting contract for the actual-V1 comparison

On identical actual entries, actual lot sizes and realistic broker costs,
the result artifact reports, for V1 (actual) and for every arm
(P0/P1/P2/P3/P4, P5 overlay):
- **total net profit** (USD, actual lots) and mean per trade;
- **avoided losses** (USD improvement on V1 losing trades), **improved
  losing trades** (count), **harmed profitable trades** (count) and the
  harm in USD;
- **profit factor**, win rate, average win/loss, **max drawdown** (USD,
  exit order), max concurrent positions and max locked risk;
- **statistical uncertainty**: moving-block bootstrap CI for every mean,
  the PAIRED USD delta vs V1 per arm with a moving-block CI, and the
  ATR-space deltas (pre-registered H1/H2 family, Holm);
- denominators: full frozen selection, eligibility exclusions by reason,
  data-coverage exclusions by reason, cohort exclusions;
- execution realism: entry-path basis, per-arm ambiguity counts and the
  unambiguous-subset sensitivity, tick coverage, fill-time precision;
- cost disclosures: exit-price conversion vs the former entry-pip-value
  approximation; actual-commission sensitivity.
Guards unchanged: ≥100 evaluable entries (else `INSUFFICIENT_N`, no
claims), >10% exclusions abort, single-shot on the frozen export + frozen
dataset.

## Execution order

1. Operator runs the corrected exporter (schema v4) on the VPS with the
   authoritative broker report totals; the four artifacts move through the
   secure channel only (keyring stays on the operator host).
2. Decision-grid rebuild passes the alignment guard on the new vintage.
3. The replay runs ONCE with `--cohort-freeze` (frozen window above) and
   reports the contract in §8. V2 remains NOT_RECOMMENDED; research-only;
   never order authority.

## 9. Follow-up correction (2026-11-30, re-review of `d844daba`): fill
quantities are IN LOTS; cohort bounds enforced at export

Operator preflight review (PR #885 issuecomment-7269909406) verified the
deployed source (`3b6584d5`): `order-fill-evidence.entity.ts` stores the
fill quantity **in lots** (numeric 10,4), `order.service.ts` ApplyFillInput
is lots (scale ≤ 4), and `reconciliation-resolution.service.ts:900/935`
assigns `closedDeal.lotSize`/`trade.lotSize` directly. The exporter
(schema v4) compared the ledger SUM against `lotSize × 100,000` — a
production-unit mismatch that would falsely disqualify real corroborated
trades. Corrections (schema **v5**):

- **Lots comparison:** `evidenceStatus`/`evidenceDefect` compare the ledger
  `SUM(quantity)` (LOTS) against `trades.lot_size` (LOTS) within
  **0.0001 lots** (the storage scale). Columns renamed
  `entryEvidenceQtyLots`/`exitEvidenceQtyLots`; the manifest names the unit
  and the tolerance. The price-implied P&L conversion (lots × 100,000
  units) is separate and unchanged. A real-PostgreSQL regression proves
  the SUM semantics: two partial fills of 0.15 + 0.15 lots reconcile
  against lot size 0.30.
- **Frozen cohort enforced at export:** `--cohort-start` / `--cohort-end`
  are REQUIRED (values from `cohort-freeze.json`); `--settlement-cutoff`
  defaults to now. The SQL selects only trades opened inside the window and
  closed at/before the cutoff; `validateRows` re-checks both per row. The
  manifest records the bounds (`frozenCohort`), and the replay verifies the
  export's bounds match the freeze file (`verify_cohort_binding`), refusing
  a mismatch.
- **Broker-report reconciliation on the identical selection:** the operator
  supplies statement net/gross for EXACTLY the selected trade set (same
  window + filter); the exporter compares its RECORDED selection aggregate
  (`aggregateSelectedRows`) against those totals — application DB sums are
  the compared side, never the report. The matching rule and the
  incomplete-cost row count are disclosed. Without a passing
  reconciliation the manifest carries `certifiedPairedClaim.eligible:
  false` and **no certified paired performance claim** may be made from
  that export; the replay result artifact carries both blocks.
- **Absent fill evidence reported separately:** `fillEvidence.absentNote` +
  `absentEligibleCount` keep absent (no PROVIDER_DEAL rows) distinct from
  MISMATCH defects.
