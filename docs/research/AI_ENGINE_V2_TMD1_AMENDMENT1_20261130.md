# AI Engine V2 — SIG-TM-D1 Amendment #1: Corpus-Loss Scoping

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED AMENDMENT — committed before any TM-D1 simulation
is run. Amends `AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md` (which stays
in force except where explicitly changed here).

## 1. The incident (found 2026-11-30, session 3)

While executing TM-D1 phase `--pair EURUSD`, the runner produced 1,954
evaluable rows where the frozen dataset holds 5,166 window rows. Diagnosis:

1. **The untouched M1 view `data/m1-beyondwin` lost 29 of its 78
   pair-month CSVs** (the side-manifests and their pinned `dataset_sha256`
   survive; all 49 surviving CSVs re-verify against their pinned sha256 —
   zero mismatches). The same months are absent from `data/m1` and from
   every other sandbox location; `m1-fresh2` (the read-once untouched
   replication view) is INTACT and was not touched.
2. The frozen dataset `runs/v2-sig-campaign-20261129/dataset-beyond-20261130`
   (committed npz, sha256-pinned) is INTACT — but its `dec_idx` references
   the bar array of the corpus AS IT WAS AT BUILD TIME. With months
   missing, `dec_idx` is misaligned from the first missing month onward
   (verified on EURUSD: all 1,926 rows before 2026-03 align exactly;
   the first misaligned row is the first decision after the missing
   202603 month). **Any simulation using `dec_idx` on the damaged view is
   silently wrong and must not be run.**
3. **Bit-exact re-restoration from HistData is impossible.** Pilot
   re-fetch of GBPUSD 202603: same source (HistData Generic ASCII Tick
   Data), same row count (31,946), but a different source-zip sha256
   (pinned `2ef2c940…` vs served `5bbf28d0…`) and a different coverage
   tail (pinned end 2026-04-01T03:59 vs served 2026-04-01T04:59) → the
   provider re-serves revised month vintages. The pinned CSV sha256
   cannot be reproduced. The pilot file was NOT placed into any corpus
   view (it sits in `data/m1` and is marked below as a non-authoritative
   re-fetch; the view `m1-beyondwin` was not modified).

## 2. Amended entry construction (replaces §1's "identical frozen entry
rows" mechanics; the entry RULE itself is unchanged)

Per pair, per frozen dataset row, all bars from the CURRENT view
(sha256-verified intact months only):

- **Decision bar:** the M1 bar whose close time equals the row's frozen
  `dec_time` must exist (`ct[jd] == dec_time`). Where it exists on the
  intact view it is, by the verified prefix-alignment property, the SAME
  bar the original `dec_idx` pointed at (verified: 1,926/1,926 pre-loss
  rows align exactly on EURUSD). Rows whose decision bar is missing
  (their month is lost) are excluded and counted `no_decision_bar`.
- **Entry bar:** `i0 = jd + 1` — provably identical to the original
  construction `dec_idx + 1` wherever the decision bar exists.
- **Horizon:** `i1` = last bar with close time ≤ `dec_time + 240 min`
  (original rule). A safety rule additionally excludes rows whose
  simulated window contains an inter-bar gap above 100 hours — for the
  240-minute horizon this can never fire (a >100 h hole inside a 4 h
  horizon always manifests as horizon truncation, never as caught
  misalignment), and in the computed coverage it excludes zero rows;
  it is retained as a general invariant, tested in CI at its true
  scope. Horizon truncation itself (weekend entries; the original
  EURUSD 202610 file ends 2026-10-30 21:00) reproduces the ORIGINAL
  campaign's behaviour exactly, because every intact file is
  byte-identical (sha256-verified) to the one the campaign simulated
  on — where the original had no bars, the amended run has no bars;
  where the original truncated, it truncates identically.
- Predictions, ATR, direction, costs, policies, simulation mechanics,
  statistics, Holm family, verdict rules: **all unchanged** from the
  TM-D1 pre-registration (§§1–5 there).

## 3. Amended entry set (computed, frozen, single-shot)

| pair | decisions | test-eligible | beyond-eligible | excluded (no decision bar) |
|---|---|---|---|---|
| EURUSD | 6,411 | 1,000 | 3,591 | 768 |
| GBPUSD | 6,415 | 1,000 | 3,594 | 530 |
| USDJPY | 5,891 | 974 | 3,098 | 528 |
| AUDUSD | 6,414 | 1,000 | 496 | 3,864 |
| USDCAD | 6,418 | 975 | 1 | 4,152 |
| USDCHF | 6,426 | 975 | 1 | 4,160 |
| **total** | 37,975 | **5,924** | **10,781** | 16,002 |

- **Primary (untouched/beyond) set: n = 10,781** — 51.1% of the frozen
  campaign's 21,082 beyond rows; EURUSD + GBPUSD fully covered
  (Apr..Oct), USDJPY from May (202604 was already the provider-defective
  month), AUDUSD April only, USDCAD/USDCHF effectively uncovered.
- **Reference (test) set: n = 5,924** — Jan..Feb only (202603 is lost
  for every pair); NOT comparable to the campaign's published test
  window and reported for context only, with this caveat attached.
- Rows outside both windows are simulated (where covered) but excluded
  from all statistics, as in the campaign.

**Honest scope statement:** the amended primary set is a ~51% subset of
the frozen entry rows, concentrated in EURUSD/GBPUSD/USDJPY beyond-window
coverage. Results generalize to that covered population — a material
restriction versus the pre-registration, accepted here because the
alternative (running on misaligned bars, or silently substituting
revised provider data) is not research, and because the covered subset
is exactly the untouched window that the campaign's primary verification
used. The exclusion is documented per row and never silent. If the lost
months are ever recovered bit-exactly (e.g. from an operator-side
backup), the FULL single-shot run may be re-registered against them.

## 4. Additional integrity rules (this amendment)

- The pilot re-fetch (GBPUSD 202603) and any future re-fetched months
  are NEVER copied into `m1-beyondwin` or any view a frozen dataset
  references; they may only seed a future, separately-registered corpus
  rebuild with its own census.
- The runner must emit `no_decision_bar` / `coverage_gap` counts and the
  per-pair coverage table in the results artifact.
- All other TM-D1 integrity rules (single-shot, no search, frozen
  engine, research-only) remain in force.
