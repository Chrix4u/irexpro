# AI Engine V2 — SIG-TM2 Amendment #3: Engine Corrections Before Replay Execution

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Supersedes machinery of:** TM2 pre-registration (2026-11-30) +
Amendment #2 (actual DEMO entries)
**Trigger:** external review findings 1-6 at PR #885
(issuecomment-7265781876), all resolved BEFORE the frozen actual-entry
replay is executed. The replay has NOT run; no results exist yet.

The pre-registration discipline requires that every change to the
frozen machinery be recorded before execution. This amendment records
the six corrections, their semantics, and the regression locks. Each
correction is committed separately with its tests; CI runs the full
regression battery on every push.

## Finding 1 — Portfolio accounting: entry-locked monetary P&L, additive settlement

**Defect:** settlement compounded `eq *= (1 + pnl_frac)`: two
overlapping trades entered at equity 100 each earning +10% of entry
equity produced 121 instead of 120 — compounding never available at
entry, double-counted across concurrent positions. Aggregate exposure
was a sum of fixed fractions, not monetary.

**Correction (`v2_tm_engine.portfolio`):**
- `pnl_usd = (net_atr / stop_atr) * risk_frac * equity_at_entry` and
  `risk_usd = risk_frac * equity_at_entry` are LOCKED at entry from
  settled equity only; settlement is `eq += pnl_usd` (additive);
- aggregate exposure = `locked_risk_usd / current_settled_equity`,
  reported as `max_risk_exposure_ratio` (monetary basis);
- sequential (non-overlapping) trades still compound through entry-
  equity sizing; exit-order realized-only settlement, per-pair
  concurrency, insolvency halt and abstention accounting unchanged.

**Regression locks:** overlapping +10% pair at start equity 100
settles to exactly 120 (not 121); settlement events exit-ordered;
overlap exposure = 2% monetary.

## Finding 2 — Exporter gross/net semantics separation + verification

**Defect:** `priceImpliedNetPnl` computed the GROSS price P&L while
`pnlCompositionCheck` compared the NET (realised + signed costs)
against it — a category error that could both hide and fabricate
discrepancies; the production sign convention was assumed, not
verified; account currency was never asserted; MFE/MAE could be
labelled supported without a positive observation count; conflicting
fills were only counted, never surfaced per row.

**Correction (`v1_signal_history_export.cjs`, schema v3):**
- `priceImpliedGrossPnl` (renamed) reconciles the recorded
  `realised_pnl` (documented GROSS) against the price-implied gross;
  net derivation (`netPnlUsd`) is separate and requires complete
  signed costs;
- per-row `realisedPnlSemantics` VERIFIES which storage convention the
  row satisfies — `GROSS_SEPARATE_SIGNED_COSTS` (declared) /
  `NET_SIGNED_COSTS` / `NET_POSITIVE_COMMISSION` — a row matching none
  is a `CONFLICT` and counts toward the 10% abort threshold;
- `accountCurrency` selected and asserted USD (fail-closed: every USD
  computation is account-currency-bound);
- MFE/MAE is `ENGINE_PATH_OBSERVATION` only with a positive integer
  `pathObservationCount`; otherwise `UNSUPPORTED_MISSING_OBSERVATIONS`
  (invalid counts abort);
- per-row `entryEvidenceStatus` / `exitEvidenceStatus`
  (OK / ABSENT / MISMATCH at 2-pip tolerance) surface incomplete and
  conflicting fills;
- CSV schema v3 (manifest discloses the declared + verified
  conventions); `v2_tm2_run.load_export` is v3-fail-closed and aborts
  non-USD rows.

## Finding 3 — Pre-entry decision attribution bound to exact provenance

**Defect:** the `preEntryDecision` lateral join matched ANY latest
`m1_tactical_decisions` row for the owner/connection evaluated before
`opened_at` — an unrelated decision (different instrument, different
direction, arbitrarily stale) could be labelled as the entry's
provenance.

**Correction:** primary linkage is `d.trade_intent_id =
t.trade_intent_id` (exact provenance); a contextual fallback is
admitted ONLY with instrument + direction match AND a 300-second
freshness bound; intent-linked rows take precedence; the authoritative
top-level `route` column replaces the fragile governance jsonb path;
per-row `preEntryDecisionLink` (INTENT_LINKED / CONTEXTUAL_5M) exports
the basis; `validateRows` aborts decisions postdating the entry or
carrying no linkage basis.

## Finding 4 — Exporter CLI, path and artifact safety

**Defects:** option VALUES counted as positionals (any `--out-dir DIR`
invocation aborted with usage); the env path resolved to `apps/.env`
(not `apps/api/.env`); the repo root resolved to `apps/` (not the
repository root), leaving repo paths outside `apps/` unguarded; the
transaction was READ COMMITTED; directories/files were creatable
over existing same-day artifacts.

**Correction:** proper flag parsing (`--flag value` / `--flag=value`,
unknown-option rejection); env path and repo root resolved from the
script's realpath with the repo root located by MARKER
(`pnpm-workspace.yaml`); out/keyring dirs must be outside the repo
lexically AND after realpath (symlink escapes rejected) and disjoint
from each other; leaf directories created exclusively; every artifact
opened `O_EXCL` (same-day overwrite aborts); the entire export reads
one `REPEATABLE READ READ ONLY` snapshot.

## Finding 5 — Intraminute actual fills never use pre-fill entry-bar extremes

**Defect:** for an actual fill INSIDE the entry bar, the containing
bar's full OHLC extremes were attributed to the trade — a stop or
target that occurred entirely BEFORE the fill could be booked as a
post-entry event.

**Correction (`v2_tm_engine.simulate_trade`):** when the actual entry
price differs from the entry-bar open, the entry bar is represented by
post-fill observations ONLY — the supplied tick path
(`entry_tick_path`, excursions floored at the fill offset) when
available, otherwise the entry-bar CLOSE (the one definitely
post-fill price) — disclosed per trade as `entry_path_basis`
(tick / actual_close_only / bar_open). Entry-bar extremes that crossed
a barrier are flagged `ambiguous_entry_bar` (counted in the replay
`execution_realism` coverage block, never silently booked). A
close-based stop trigger on the intraminute entry bar fills at the
worse of the stop level and the observed close, never at the pre-fill
open. Bar-open (campaign-parity) entries are unchanged.

## Finding 6 — November 2026 market-data acquisition + validation pipeline

**Requirement:** the actual-DEMO replay needs verified M1 coverage for
the six pairs across 2026-11-10 .. 2026-11-30 (the actual entry
window) PLUS the feature warm-up before the first entry and the
240-minute exit horizon after the last entry (through 2026-12-01
~04:00 UTC). No November data existed in any local corpus.

**Pipeline (new, CI-tested):**
1. `v2_tm2_november_fetch.py` — acquires 2026-11-01 .. 2026-12-01
   05:59 UTC per pair from Dukascopy's public tick datafeed with the
   SIG-B3 conventions (mid-basis M1, zero-tick minutes omitted, no
   interpolation, weekend skips, resumable per-hour state, sha256
   manifests) into a NEW directory — the frozen corpora are never
   written to; `--dry-run` plans the schedule offline;
2. `v2_tm2_november_coverage.py` — fail-closed validation: C1 span
   (warm-up 36h before the first entry .. horizon end), C2 intraweek
   minute continuity (weekend closures bounded and tolerated),
   C3 hourly decision grid across the entry window, C4 exit-horizon
   tail, C5 cross-pair synchrony (>= 90% of trading hours common to
   all six pairs), C6 tick coverage disclosure (close-only basis until
   a tick pass exists). Any failure exits
   `NOVEMBER_COVERAGE_INSUFFICIENT` — the replay refuses partially
   covered windows (same philosophy as COVERAGE_ABORT_FRAC).

**Sequencing note (honest):** the exit horizon extends into
2026-12-01 UTC, so the FINAL coverage pass can only pass after the
window closes. The pipeline is complete and CI-locked now; the
validation re-runs (resumable) until it passes.

## Replay execution order (unchanged gates, restated)

1. Operator runs the corrected exporter (findings 2-4 closed) after
   external re-review; evidence moves through the secure channel only.
2. November coverage validation passes (finding 6 pipeline).
3. The frozen actual-entry replay executes ONCE on the verified
   export + verified corpus, with the corrected engine (findings 1,
   5), and reports — including the execution-realism disclosure
   (entry-path basis distribution, ambiguous entry bars, tick
   coverage) and the verified per-row P&L semantics.

V2 remains NOT_RECOMMENDED for activation; the honest negative
remains a possible outcome. Research-only. Never order authority.
