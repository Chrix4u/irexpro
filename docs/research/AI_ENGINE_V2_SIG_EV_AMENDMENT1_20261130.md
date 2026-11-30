# AI Engine V2 — SIG-EV Amendment #1: Event List Provenance, Corpus Scope and Implementation

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed BEFORE any EV evaluation. Amends
§1 (SIG-EV) of
`AI_ENGINE_V2_PHASE4_DIRECTIONAL_PREREGISTRATION_20261130.md`, which
was itself committed before any Phase-4 execution.

## 1. Event-list provenance (deviation disclosed)

The pre-registration required "FOMC dates … pre-registered as an
explicit operator-supplied list before any run (no post-hoc
additions)". No operator list has been supplied; waiting for one would
leave SIG-EV blocked indefinitely. **Deviation (before any data
contact):** the event list is fixed from OFFICIAL public calendars and
committed — with every source URL — BEFORE any evaluation:

- **CPI / Employment Situation / PPI (national):** the BLS annual
  "Schedule of Selected Releases" pages per year
  (`https://www.bls.gov/schedule/{year}/home.htm`, years 2022–2026) and
  the November 2021 monthly page; December 2021 and December 2022 dates
  cross-verified against the BLS news-release archives
  (`empsit_12032021`, `cpi_12102021`, `ppi_11092021` → Dec 14 2021,
  `empsit_11042022` → Dec 2 2022, `cpi_12132022` → Dec 13 2022) and the
  BLS PPI archive index for the remaining December 2022 PPI entry.
- **FOMC:** `https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm`
  — every regular meeting 2021–2026; the decision event is the
  statement release at **2:00 PM ET on the final day** of each meeting.
  The **2025-08-22 notation vote is EXCLUDED** (no scheduled 2:00 PM
  statement; disclosed).

The committed artifact is
`runs/v2-sig-campaign-20261129/ev-events-20261130.json` (225 events:
59 CPI, 59 Employment Situation, 59 PPI, 48 FOMC). The runner FAILS
CLOSED if the file carries any unverified entry. No date may be added
after evaluation begins. The 2025-10..12 appropriations-lapse period
distorted the BLS cadence (delayed and skipped releases); those events
carry their ACTUAL release times and are flagged in the artifact —
none of October 2025 is in corpus coverage anyway (see §2).

## 2. Corpus scope (restored corpus, full-coverage months only)

SIG-EV executes on the RESTORED canonical corpus
(`data/m1`, census `census-m1-corpus-20261130Tsession4.json`:
**305/366 pair-months, all hash-verified**; 61 provider-refused months
— the 2022–2023 defective re-issues plus 202410/202510 — sha256-bound
into the artifact). An event is **usable only when ALL SIX pairs** have
complete, gap-guarded M1 windows (max inter-bar gap 5 minutes inside
the measurement span; pre-release anchor; first-5-minute close; both
horizon closes). Events in months without all-pair coverage are
excluded and counted by reason — never imputed, never partially
pooled. Expected usable event counts are reported per window before
any statistic (power honesty; a low-power negative is reported as
inconclusive-negative, never as a pass).

## 3. Window definitions (frozen)

- Windows follow the frozen dataset boundaries: **dev < 2025-04-01**,
  **val 2025-04-01..2026-01-01**, **test 2026-01-01..2026-04-01**
  (single-shot), **fresh 2026-04-01..2026-12-01** (untouched
  confirmation).
- Per event with release time T (UTC): t0 = last M1 close ≤ T;
  t1 = first M1 close ≥ T + 300 s; r5 = c(t1)/c(t0) − 1; pre60 =
  c(t0)/c(t_prev) − 1 with t_prev = last close ≤ t0 − 3600 s;
  r_H = c(tH)/c(t1) − 1 with tH = first close ≥ t1 + H·60 for
  H ∈ {120, 240}.

## 4. Hypothesis implementation (EV1/EV2/EV3)

- **EV1** score = sign(r5); target = 1[r_H > 0]; pooled AUC with the
  event-block bootstrap (below). Dev discovery bar: pooled dev AUC
  − 0.5 ≥ +0.02.
- **EV2** reversal: score = sign(pre60); target = 1[r_H > 0]; the
  pre-registered bar is dev 0.5 − AUC ≥ 0.02 (i.e. AUC ≤ 0.48). The
  TEST/confirmatory statistic is the same raw-side AUC (a reversal
  pass requires Holm-adjusted significance with AUC < 0.5 on test).
- **EV3** magnitude sharpening: on the FROZEN hourly decision grid
  (the campaign datasets; features → the frozen H6/mag model from the
  TMD1 cache, no retraining), event rows = grid decisions with
  dec_time ∈ (T, T + 240 min] for any listed event; baseline rows =
  the SAME pair-months' grid decisions outside every event window.
  Statistic: Spearman(pred |r_240|, |r_240|)_event −
  Spearman(…)_baseline. Dev bar: Δ ≥ +0.05. (Implementation note: the
  pre-registration's "post-release windows" is operationalised on
  hourly-grid rows — no arbitrary-timestamp feature recomputation;
  disclosed here before the run.)
- **Statistics:** event-block bootstrap, 9,999 replicates, seed
  20261129 — all six pairs' same-timestamp rows resample together
  (the time-synchronous design the pre-registration requires);
  two-sided p against the null (AUC = 0.5; Δ = 0) with the add-one
  correction; **Holm across m = 5** (EV1-H120, EV1-H240, EV2-H120,
  EV2-H240, EV3) on the single-shot test window. A hypothesis that
  clears its dev bar and test Holm must then replicate on the fresh
  window (CI excluding the null on the pre-registered side) for any
  confirmed claim.

## 5. What would count as a result

- Any hypothesis: PASS requires dev bar → test Holm p < 0.05 in the
  pre-registered direction → fresh-window CI excluding the null on
  the same side. Everything else is a documented negative or
  inconclusive outcome, honestly reported with per-window event
  counts.
- No claim of tradeability: EV1/EV2 are classification statements; a
  PASS would feed the FULL frozen chain (Stage-D after-cost
  construction) before any expectancy claim — that is future,
  separately pre-registered work.

Research-only. Never order authority. No production activation, broker
execution, or real-money promotion.
