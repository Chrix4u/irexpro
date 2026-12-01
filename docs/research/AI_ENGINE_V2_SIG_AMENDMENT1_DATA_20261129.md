# SIG Campaign — Amendment #1: Data-Integrity Finding and Partition Re-Map

**Date:** 2026-11-29 · **Status:** committed BEFORE any val/test/fresh
evaluation (extends the frozen pre-registration; discovery unaffected)

## SIG-D1 — corpus coverage discrepancy (documented, not modified)

The restored-corpus census (`hx-corpus-census-restored.json`) claims 61
months / ~1.82 M bars per pair for `data/m1`. The HX campaign corpus
manifest (`runs/v2-hx-campaign-20261129/corpus-manifest.json`) likewise
pins months such as `EURUSD_202204_M1.csv` (29,708 bars,
sha256 `8b6664cb…`). **Current disk state does not match:**

| pair | M1 CSVs present (of 61) | missing windows |
|------|-------------------------|-----------------|
| EURUSD | 32 | 2022-04..09, 2023-08..09*, 2024-04..10, 2025-04..10, 2026-04..10 |
| GBPUSD | 33 | similar Apr–Sep windows |
| USDJPY | 32 | similar Apr–Sep windows |
| AUDUSD | 38 | 2022-04..10, 2023-08..09, 2024-04..10, 2025-04..10 |
| USDCAD | 61 | none (complete) |
| USDCHF | 61 | none (complete) |

(*quarantined provider defects; see `m1-quarantine-2023-provider-defects/`.)

Consequences recorded:
1. The census's `total_bars`/`months` figures are inconsistent with the
   current `m1/` contents; they correspond to the post-restoration state
   before some segments became unavailable in this sandbox. No census or
   manifest file has been modified — the discrepancy is recorded here and
   in the campaign artifacts.
2. All per-month manifests remain sha256-pinned; any future re-fetch can
   be verified against them. Re-fetching the missing Apr–Sep windows from
   the provider is logged as **SIG-B1** (backlog) — it must NOT silently
   modify the corpus.
3. `m1-fresh2/USDJPY_202611_M1.csv` is byte-distinct from
   `m1/USDJPY_202611_M1.csv` (sha256 prefix `c4af041c…` vs `96b18ae0…`);
   fresh2 keeps its dedicated manifests and remains the only Stage E
   source. `m1/…202611` is not read by the SIG pipeline for evaluation.
4. `m1-2023excl/` is stale relative to `m1/` (26–56 CSVs per pair) and is
   NOT used; the robustness variant derives 2023-exclusion at row level
   from the canonical `m1/` build (availability-year 2023 excluded).

## Amendment: partition re-map (chronological, availability-based)

The frozen boundaries (dev ≤ 2026-01-01, val ≤ 2026-05-01,
test ≤ 2026-11-01) assume data through 2026-10 exists. With actual
coverage the test window would be empty except the untouched month,
violating the protocol. Re-mapped boundaries (synchronized UTC, shared by
all pairs, outcome-availability assignment unchanged):

| partition | availability window | data months |
|-----------|--------------------|-------------|
| dev | ≤ 2025-04-01 | 2021-11 .. 2025-03 (with Apr–Sep holes) |
| val | ≤ 2026-01-01 | 2025-11 .. 2025-12 |
| test | ≤ 2026-04-01 | 2026-01 .. 2026-03 |
| fresh | ≤ 2026-12-01 | 2026-11 from `m1-fresh2` only (untouched) |

Chronology preserved; no label crosses a boundary (availability rule);
fresh remains genuinely untouched. Power note: val ≈ 2 months, test ≈ 3
months pooled across six pairs — documented as the achievable resolution
under the actual corpus; per-pair test conclusions are indicative only.
All frozen acceptance criteria (§7 of the pre-registration) apply
unchanged.

## SIG-B1 (backlog, opened)

Re-fetch the missing Apr–Sep 2022/2024/2025 and 2026-04..10 windows from
HistData (or an independent provider), verify each month against its
sha256-pinned manifest before acceptance, and record provenance — without
removing or modifying any existing file.
