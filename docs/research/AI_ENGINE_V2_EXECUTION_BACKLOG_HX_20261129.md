# iRexPro V2 — Execution Backlog Extension: HX Phase (2026-11-29)

Extends `AI_ENGINE_V2_EXECUTION_BACKLOG_20261127.md` and its 2026-11-27
extension with the **Historical Intelligence Validation and Expansion**
directive (operator, 2026-11-29, items 1–11). Branch:
`research/ai-engine-v2-champion-challenger-20261127`. Research-only.

## 0. Recovery note (2026-11-29)

A sandbox recycle lost the unpushed original HX commits (9a48e46a,
28b6334d, c8c87294, 66a1e610) and parts of the corpus working
directory. The GitHub token was unavailable then. This session
restored the token, pushed the privacy-remediation branch (PR #884,
directive 10), rebuilt the four HX commits from the surviving corpus
+ backup, re-ran the full campaign, and pushed everything to PR #846.
Byte-identity with the lost originals is NOT claimed; all numbers in
this document come from the rebuilt campaign's artifacts.

## 1. HX directive items — status

- [x] **HX-1** Extend genuine historical coverage ≥ 3 years,
  preferably 5. Delivered (2026-11-29 #2): the FULL five-year corpus
  restored — 366 pair-months (60 historical months + fresh 2026-11 per
  pair), 10,944,133 M1 bars, 749,979,919 ticks; all 366 months verified
  row-for-row against the surviving D1 import manifests; the 59
  recycle-lost pair-months re-fetched from HistData and re-imported
  fail-closed; aggregate corpus manifest committed in-repo
  (`runs/v2-hx-campaign-20261129/corpus-manifest.json`). See the
  reconciliation report.
- [x] **HX-2** Label-clock integrity on the extended corpus (carried
  remediation): in-repo fail-closed `histdata_label_clock.py` + 13
  tests; importer integration with `repair`/`verify` policies (+4
  integration tests; ai-engine suite 597 green); pre-repair backup
  recovery re-ran the audited data-side repair; cross-pair consensus
  battery re-run green with disclosed residuals.
- [x] **HX-3** Correct chronological partition boundaries by
  outcome-availability timestamps. Delivered: rows join partitions by
  when forward labels become computable; unit-tested that no label
  crosses a boundary; per-fold availability purge disclosed.
- [x] **HX-4** Synchronized UTC folds across all six instruments.
  Delivered: identical absolute UTC partition and fold boundaries for
  every pair (`v2-hx-dataset.cjs`).
- [x] **HX-5** Missing candles, weekend gaps, market closures.
  Delivered: elapsed-time outcomes against the last CLOSED bar at the
  target time; gapSeconds/spansClosure accounting; weekend holds
  excluded from main trade stats, evaluated only in the financed
  sensitivity arm; 8 unit tests.
- [x] **HX-6** USDJPY on fresh unseen data. Delivered: fresh 2026-11
  segment evaluated only by models trained on pre-fresh data. Primary
  (logistic-L2) fresh cells: AUCs 0.480..0.525 with CIs spanning zero
  or zero trades → replication NOT established. One EXPLORATORY cell
  (recency-logistic, 240m, n=64, meanR +0.173, CI [+0.034, +0.360])
  satisfies the gate's raw replication criterion — disclosed as an
  uncorrected single-cell outlier (1 of 20 fresh cells; expected
  false-positive count at 5% is one). Gate remains NOT_RECOMMENDED.
  Artifact `usdjpy-fresh-diagnostic.json` (sha 98cc097b…).
- [x] **HX-7** Dependence-aware CIs and multiple-comparison
  corrections. Delivered: MBB CIs (n^(1/3) blocks, lag-1 inflation,
  deterministic seed; degenerate series → null intervals) — raised to
  **9,999 replicates** per the 2026-11-29 #2 directive (module floor
  `HX_STAT_MIN_NBOOT = 9999`, regression-tested on both the statistics
  module and the campaign default); Holm on the 30-cell pre-registered
  logistic-L2 primary family; BH on the 120-cell full table; zero cells
  survive either correction. 15 + 2 unit tests.
- [x] **HX-8** Full cost model. Delivered: measured spread ×2 +
  commission 0.2/0.6 + slippage 0/0.5/1.0 + financed-inclusive
  sensitivity (0.5R/24h, R-units-correct); every variant reported.
  No cost assumption produces a positive CI-excluding-zero cell.
- [x] **HX-9** Volatility intelligence. Delivered: direction arm
  (logistic + volRatio/momSharp/microVolRatio; +0.003 AUC — noise) and
  trade-management arm (vol-band gating; WORSE after cost). Honest
  negative on both arms.
- [x] **HX-10** Broker-fixture privacy remediation as an independent PR
  to `main`. Delivered: branch
  `fix/broker-fixture-privacy-remediation-20261129` (c14d9c71 off
  b82f0b7d), pushed; PR #884 open against `main`; no shared-history
  rewrite.
- [x] **HX-11** Preserve all previous research generations; maintain
  this backlog; commit frequently. Delivered: four HX commits on the
  research branch (rebuild), artifacts hash-frozen, this extension
  written; prior generations untouched on the remote.
- [x] **HX-12** (2026-11-29 #2) Bootstrap resolution ≥ 9,999
  replicates with dependence-aware CIs and properly corrected
  significance. Delivered: `HX_STAT_MIN_NBOOT = 9999` defaults across
  statistics + campaign; full campaign re-run on the restored five-year
  corpus; all CIs in `hx-results.json` / fresh diagnostic are 9,999-
  replicate MBB intervals; Holm/BH families unchanged (zero survivors);
  determinism re-verified (byte-identical re-run).
- [x] **HX-13** (2026-11-29 #2) Independent validation of the
  historical timezone correction against provider documentation and
  external timestamp anchors. Delivered: in-repo harness
  `histdata_label_clock_external_validation.py` (BLS Employment
  Situation 08:30 ET dates 2021-2026 + FOMC 14:00 ET dates 2023-2026 as
  ground truth; provider spec verified verbatim); before/after
  agreement measured (45% → 86-94% exact); anchor-tiebreak improvement
  for contradictory event votes (fail-closed preserved, +2 tests);
  report `AI_ENGINE_V2_HX_CLOCK_VALIDATION_20261129.md`.
- [x] **HX-14** (2026-11-29 #2) Reconcile the reported five-year tick
  and candle counts. Delivered: both previously reported figures were
  wrong ("~123.5M ticks" is a per-pair number mislabeled as the corpus
  total — actual 749,979,919; "~1.28M bars/pair" corresponds to no
  measured state — actual ~1.82M/pair). Measured, verified, and
  committed as `corpus-manifest.json`; report
  `AI_ENGINE_V2_HX_CORPUS_RECONCILIATION_20261129.md`.
- [x] **HX-15** (found during HX-13, disclosed) Provider raw-file data
  holes in the 2023-03..2023-07 vintages (all six pairs; ~90–120
  missing hours per pair-month) with residual ±60-minute label-clock
  artifacts; fresh re-import of those vintages fails closed (correctly);
  D1 states retained and disclosed. Recorded in the clock-validation
  report §4; no interpolation.

## 2. Gate decision (this phase)

`NOT_RECOMMENDED` — no primary-family cell achieves positive
after-cost mean R with an MBB CI excluding zero on the sealed test
partition after Holm; zero BH survivors in the full table; the primary
logistic-L2 fresh cells do not establish USDJPY replication (one
uncorrected exploratory recency-logistic cell does nominally —
disclosed, not treated as replication). Not even broker-connected DEMO
evaluation is recommended on this evidence.

## 3. Follow-ups (proposed, operator decision)

- [x] ~~**F-1** Five-year corpus completion~~ — DONE (2026-11-29 #2,
  see HX-1/HX-14).
- [ ] **F-2** Trade-construction study: does the mild direction signal
  (test AUC ≈ 0.53) become an edge under lower-cost assumptions or
  different exit/stop design? Explicitly NOT a threshold-tuning loop —
  any proposal must use a fresh sealed partition.
- [ ] **F-3** PR #884 review and merge (privacy remediation) — operator
  gate.
- [ ] **F-4** Provider data-quality escalation (HX-15): consider a
  provider-side inquiry or an alternative tick source for the
  2023-03..2023-07 vintages; any replacement corpus would be a new
  campaign generation, not an edit of this one.

## 4. Standing constraints (inherited, unchanged)

V1 Champion frozen; all candidates research-only; no V2 activation;
no broker provisioning or LIVE promotion; no new broker execution
authority; private broker records only after specific authorization and
never on GitHub; no confidence gates or frequency reductions as
substitutes for intelligence; no shared Git-history rewrite.
