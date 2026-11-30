# AI Engine V2 — SIG-EV Economic-Event Intelligence: Results

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Pre-registration:** `AI_ENGINE_V2_PHASE4_DIRECTIONAL_PREREGISTRATION_20261130.md`
§1 + Amendment #1 (`AI_ENGINE_V2_SIG_EV_AMENDMENT1_20261130.md`), both
committed BEFORE any evaluation · **Event list:**
`runs/v2-sig-campaign-20261129/ev-events-20261130.json` (225 events,
fully verified, committed before the run — including the correction of
the provisional PPI 2022-12-16 entry to the verified 2022-12-13
same-day CPI+PPI stack) · **Artifact:**
`runs/v2-sig-campaign-20261129/sig-ev-20261130.json`
Research-only; nothing activated; the gate remains `NOT_RECOMMENDED`.

## 1. Executive summary

The economic-event family was evaluated single-shot on the RESTORED
corpus (305/366 pair-months, all hash-verified) with 146 usable events
(876 pair-rows; an event is usable only when ALL SIX pairs have
complete, gap-guarded M1 windows — 158 candidate events excluded and
counted, mostly in the 2022–2023 provider-defective months). Windows:
dev 96 events, val 22, test 12 (low power — pre-registered honesty
clause applies), fresh 16.

**Every hypothesis fails. The SIG-EV family is closed as a documented
negative result.**

1. **EV1 post-release momentum — DISCOVERY FAIL on dev.** The pooled
   dev AUC of sign(first-5-minute post-release return) against
   sign(r_H) is **0.4428 (H=120)** and **0.4706 (H=240)** — below the
   0.5 null, nowhere near the +0.02 uplift bar. Post-release momentum
   does not exist at these horizons on the six majors.
2. **EV2 pre-positioning reversal — dev bar met, SINGLE-SHOT TEST
   FAIL.** The dev raw-side AUCs (0.4693 at H=120; 0.4449 at H=240,
   p = 0.032) met the ≤ 0.48 reversal bar, but the test window
   (n = 12 events) produced **0.4929 (H=120)** and **0.5846 (H=240)**
   — the latter in the OPPOSITE direction — Holm p = 1.0. The window
   instability (dev: mild reversal; test: momentum; fresh: strong
   reversal, H=120 AUC 0.3026, p = 0.016) is itself the signature of
   an unreliable effect. No claim.
3. **EV3 event-conditioned magnitude sharpening — DISCOVERY FAIL, with
   a disclosed secondary finding.** The frozen magnitude model's
   Spearman on post-release-window grid decisions is **LOWER** than
   its all-hours value in the same pair-months, everywhere: dev
   **−0.146** (0.260 vs 0.406), val −0.071, test −0.032, fresh
   −0.203. Event windows do not sharpen the magnitude model — they
   **degrade** it. The vol-structure signals are regime-consistent in
   quiet hours and blunted around top-tier USD releases. Practical
   research implication (descriptive, no inference claimed): event
   windows are a distinct regime for the confirmed volatility signals,
   and any future event-aware construction should treat them as an
   exclusion or interaction, not an amplifier.

## 2. Coverage and exclusions (disclosed)

146 of 304 candidate event-window measurements usable; exclusions by
reason: month_missing 26, no_pre_bar 37, gap 16, one-pair-missing
event drops 79 (the all-six-pairs requirement). The test window
carries only 12 usable events — the pre-registration's power-honesty
clause applies: negatives at this power are reported as
inconclusive-negative, and no positive claim is made anywhere. The
single same-timestamp event stack (2022-12-13 CPI+PPI) is carried as
two events (1 of 146 timestamps; double-weight disclosed).

## 3. Numbers (pooled AUC, event-block bootstrap, 9,999 replicates)

| hypothesis | window | n events | AUC / Δ | 95% CI | p |
|---|---|---|---|---|---|
| EV1 H=120 | dev | 96 | 0.4428 | [0.3663, 0.5209] | 0.157 |
| EV1 H=240 | dev | 96 | 0.4706 | [0.3957, 0.5471] | 0.459 |
| EV2 H=120 | dev | 96 | 0.4693 | [0.4208, 0.5195] | 0.243 |
| EV2 H=240 | dev | 96 | 0.4449 | [0.3958, 0.4957] | 0.032 |
| EV2 H=120 | test | 12 | 0.4929 | [0.3352, 0.6644] | 0.986 |
| EV2 H=240 | test | 12 | 0.5846 | [0.4249, 0.7347] | 0.306 |
| EV2 H=120 | fresh | 16 | 0.3026 | [0.1640, 0.4601] | 0.016 |
| EV2 H=240 | fresh | 16 | 0.3432 | [0.1875, 0.5061] | 0.062 |
| EV3 Δ Spearman | dev | 2,593 / 86,964 rows | −0.146 | event-side MBB | — |
| EV3 Δ Spearman | fresh | 952 / 34,031 rows | −0.203 | event-side MBB | — |

EV3 note (disclosed): the delta interval bootstraps the EVENT side
(moving-block, serial-dependence-aware) with the 10–40× larger
same-pair-month baseline treated as fixed. Full per-window numbers,
exclusion counts and the Holm table are in the artifact.

## 4. Integrity trail

Event list built from official public calendars (BLS annual schedule
pages + news-release archives; federalreserve.gov FOMC calendar; the
2025-08-22 notation vote excluded; the 2025 appropriations-lapse
distortions disclosed), verified (one provisional date corrected
during verification — caught by the fail-closed pending gate), and
committed BEFORE any evaluation. Amendment #1 (provenance, corpus
scope, implementation) committed before the run. Runner + truth-table
tests committed and green (CI) before the run. Single-shot execution;
dev discovery gates applied before any test-window statistic was read;
Holm m = 5 on test; no re-tuning, no window re-selection. Both the
negative direction (EV1, EV3) and the unstable near-miss (EV2) are
reported with their numbers.

## 5. Phase-4 status after SIG-EV

- SIG-CS: executed — **negative** (closed earlier session).
- SIG-EV: executed — **negative** (this document; family closed).
- SIG-MI: NOT executed — blocked on tick-corpus storage (the tick
  zips are deleted after M1 import by design; re-fetching ~5 years of
  tick data needs a streaming feature-extraction pipeline and durable
  storage that the sandbox cannot host this session; feasibility note
  in the backlog — it remains the last Phase-4 family, requiring a new
  pre-registration when data infrastructure allows).

The honest Phase-4 conclusion so far: two of the three genuinely-new
information sources carry no exploitable directional information for
the six majors at 2–4 hour horizons under the frozen chain. Directional
research continues only with another genuinely new source, never a
re-tune.

Research-only. Never order authority. No production activation, broker
execution, or real-money promotion. The V1 production Champion is
untouched; the gate remains `NOT_RECOMMENDED`.
