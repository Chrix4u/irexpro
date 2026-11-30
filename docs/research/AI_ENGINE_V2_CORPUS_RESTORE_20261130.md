# AI Engine V2 — Corpus Restoration Incident + State (2026-11-30, session 2)

**Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Scope:** canonical M1 corpus (`data/m1`) and the TM2 replay corpus view
(`data/m1-beyondwin`) after a SECOND sandbox rollback; dataset-facing
restoration executed; pre-registered replay path integrity re-verified.

## 1. Incident: a second sandbox rollback deepened the corpus loss

The rollback that also destroyed the GitHub token (restored at session
start) predates this session's first command. Against the last
git-protected census (2026-11-30T00:11:59Z: **238 CSVs**), the working
corpus at session start held only **160 CSVs**; the archive built at
00:12Z (manifest: 604 files) itself retained only 321 payload files.
The TM2 replay corpus `data/m1-beyondwin` was revealed (by the
fail-closed alignment guard) to hold only 45 of the 78 pair-months the
frozen eval dataset indexes — the replay path was ALREADY broken
before today's work; the guard was doing its job.

## 2. Restoration executed (byte-identity as the criterion)

Ground truth: the frozen eval dataset's `corpus-manifest.json`
(in-repo, git-protected) records the sha256 of every CSV it consumed
(78 pair-months: 202511, 202512, 202601..202610, 202611 per pair).

Procedure (all provenance logged):
1. hash-indexed every surviving `*_M1.csv` across all corpus
   locations; **50/78 recovered byte-identically from the sandbox**;
2. re-fetched the missing months from HistData via the proven
   fail-closed importer driver (now committed in-repo as
   `apps/api/scripts/research/hx_backfill_5y.py`; label-clock repair
   policy; per-month logs in `data/hx-backfill-*.json`);
3. re-imports verified against the recorded hashes.

**Result: 64/78 byte-identical.** Every 2026-05..10 month re-imported
byte-identically (the repair reproduces the original files exactly).

## 3. Finding: HistData server-side revised the 2026-03 files

All six 202603 months now MISMATCH (re-import, both `repair` and
`verify` policies). Diagnosis from the dataset's own stored decision
times: alignment is exact through **2026-03-29T21:00Z** and offset by
exactly **+3600s from 2026-03-29T22:00Z** onward (the EU-DST
transition) — today's provider files are label-clean where the
originals carried the EDT-labeled segment that our importer repaired.
**Byte-identity for 202603 is impossible from the current provider
files; the provider has fixed its labels.**

Consequence (honest): the frozen eval dataset's stored indices cannot
be reused against today's 202603 files. The **decision-grid extension
rebuild** — already required by Amendment #2 for the November window —
now necessarily extends to rebuilding the eval dataset on the restored
corpus with the provider revision disclosed. The frozen MODELS are
unaffected (TRAIN_DS npz fully intact in-repo, verified loadable, no
corpus read at train time).

## 4. Two months remain open

- **USDCAD_202607**: the current HistData zip is provider-defective
  (one inverted quote: bid 1.40819 > ask 1.40818 at tick line 840386);
  the fail-closed importer correctly refuses. Retry planned via the
  SIG-B3 Dukascopy alternative source; Dukascopy was rate-limiting at
  session end (the November acquisition had consumed the quota) — the
  altsource state is resumable.
- **USDJPY_202604**: the HistData zip is label-clock ambiguous
  (contradictory event votes; the previous session's attempt also
  failed — its log records rows=None). Same Dukascopy-altsource retry
  path; it is already on the altsource JOBS list.

## 5. Current corpus state

- `data/m1` canonical: 184 CSVs, 0 hash mismatches vs their own
  manifests (census `census-m1-corpus-20261130T0400Z.json`); includes
  the 21 months imported this session.
- November 2026 (separate, Dukascopy mid-basis):
  `data/m1-november-20261130/` — all six pairs, 2026-11-01..30,
  ~29,000 bars/pair, zero failed hours (see the November pipeline
  report).
- The TM2 replay remains **blocked on the dataset-extension rebuild**
  (corpus now sufficient except the two open months + the 202611
  extension, which the November data covers).

## 6. Next actions

1. Retry the two open months via the Dukascopy altsource (resumable;
   disclose provenance per the SIG-B3 rules).
2. Build the decision-grid extension dataset on the restored corpus
   (all pairs, 202511..202611+November window), run
   `verify_corpus_alignment` fail-closed, and pre-register the
   extension as required by the TM2 amendments.
3. Operator: export the refreshed archive off-sandbox (the archive
   tooling rebuilds from the current corpus).

No frozen artifact was modified: the damaged corpora were only ADDED
to; the two variant files were backed up
(`data/m1-variant-backup-20261130/`) before any overwrite.
