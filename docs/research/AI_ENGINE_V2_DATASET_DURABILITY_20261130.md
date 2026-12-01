# AI Engine V2 — Historical Dataset Durability (P5) and the 2026-11-30 Corpus-Loss Incident

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Operator directive:** PRIORITY 5 — an exportable, versioned historical
dataset archive; no exclusive reliance on temporary sandbox storage; no
large-corpus transfer to the production VPS without coordinated storage
planning.

## 1. The incident (why this is urgent, not theoretical)

While attempting the reviewer-sanctioned corrected TM-campaign re-run
(derived UTC windows + corrected simulator), the re-run's beyond window
produced n=0 where the original artifact had n=21,082. Diagnosis:

1. The canonical M1 corpus (`data/m1`) now holds **238 of 366 pinned
   months**; **128 months are absent** with their pinned manifests still
   present (full restoration bill of materials:
   `runs/v2-sig-campaign-20261129/census-m1-corpus-20261130.json`).
   The 2026 losses alone include March for all six pairs and the entire
   Apr–Oct beyond-window for AUDUSD/USDCAD/USDCHF.
2. The frozen SIG datasets store M1 **indices** (`L240_dec_idx`)
   computed when the corpus was complete. Against the shrunken corpus
   those indices silently point at the wrong bars — a first re-run
   attempt produced plausible-looking but **misaligned** simulations
   (the stored max index 383,934 exceeded the surviving corpus length
   337,593).
3. That partial re-run artifact was **deleted**; nothing contaminated
   was preserved as a result.

Consequences, honestly stated:

- The corrected TM-campaign re-run (and any TM2 replay needing the
  2026 window) is **BLOCKED** until the 128 months are restored from a
  durable source. The original campaign artifacts remain valid evidence
  of what was computed on the complete corpus; they are not retracted.
- The TM2 replay's data-coverage gate (Amendment #2 §5) exists precisely
  to prevent this class of silent bias: >10% exclusions abort.

## 2. Fail-closed protection now in place

- `core.verify_corpus_alignment()` (wired into `v2_tm_run.eval_rows`
  and the TM2 `build_pair_context`): asserts the dataset's index domain
  AND that ≥99.9% of stored decision indices map to their recorded bar
  close times before any simulation. Aborts with
  `CORPUS_DATASET_MISALIGNED` otherwise. Count-matching is never
  accepted as identity (review finding 5).
- Permanent regression tests in `v2_tm_tests.py` (pass / index-overrun
  / time-mismatch cases).

## 3. The archive tool: `v2_dataset_archive.py`

Implements the operator's P5 requirements (offline, research-only):

- **census** — inventories a data directory against its pinned
  per-file manifests: present / missing / SHA-256-verified /
  hash-mismatch. Output is the restoration bill of materials.
- **build** — snapshots a data directory into a **versioned archive**
  (`<name>-<UTC timestamp>`): raw source files AND canonical candles,
  per-file SHA-256, byte sizes, classification (canonical-candles /
  raw-source-state / raw-source-archive / processed-dataset), a
  **vintage label** (`original` vs `revised` provider vintages — never
  merged), resumable (verified files skipped on re-run).
- **verify** — fail-closed re-hash of an archive against its manifest.
- **restore** — resumable restoration into a target directory with a
  `.restore-state.json` progress file; every file is re-verified after
  copy; interrupted restores continue where they stopped.
- **index** — lists versions and file-level diffs between consecutive
  versions, making vintage transitions explicit.

First archive built from the surviving corpus:
`data/archives/m1-canonical-corpus-20261130T001212Z` (604 files, 238
verified months + manifests, vintage=original, label documents the
loss). All files SHA-256 verified; restore smoke-tested.

## 4. Durable-storage plan (operator actions)

1. **Export the surviving archive off-sandbox** (rsync/rclone the
   `m1-canonical-corpus-20261130T001212Z` directory, or a tar of it) to
   durable storage. The archive manifest makes any later copy
   verifiable with `verify`.
2. **Restore the 128 missing months** from the original provider
   (operator-side; the research sandbox's Dukascopy route is currently
   unusable — 503s — and the alt-source fetcher stays resumable). Each
   restored month lands as a NEW archive version (`--vintage revised`
   when the provider redelivers different bytes for a month already
   held — original and revised vintages are never merged).
3. **Re-run the census** after restoration; 366/366 verified is the
   unblock condition for the corrected TM re-run.
4. **No large-corpus transfer to the production VPS** without
   coordinated storage planning (operator constraint). The VPS is a
   compute/evidence host, not the dataset custodian; archives live on
   durable storage and are restored into research environments on
   demand.
5. **November 2026 acquisition** for the TM2 DEMO replay is a new
   dataset version in its own right (Amendment #2 §5) and follows the
   same archive-verify-restore path.

## 5. Standing rules

- Nothing in this work feeds execution, orders or production decisions.
- Original provider bytes are never modified in place; every change is
  a new, labeled, hash-verified archive version.
- The census JSON and this document are committed; the corpus bytes
  and archives are NOT committed to GitHub (size and scope).
