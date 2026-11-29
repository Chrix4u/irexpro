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
  preferably 5. Delivered: ~4.3 years (2021-11 .. 2026-11, 307
  pair-months, 9.16M M1 bars). The five-year target was met by the
  original corpus but partially lost to the sandbox recycle; recovered
  from the pre-repair backup to ~4.3 years (76 files re-repaired, 2
  with genuine defects). Full five-year re-fetch remains available as
  follow-up if the operator directs.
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
  segment evaluated only by models trained on pre-fresh data; AUCs
  0.5163..0.5477 with CIs spanning zero; after-cost mean R cells do
  not exclude zero → replication NOT established.
  Artifact `usdjpy-fresh-diagnostic.json` (sha 48e95170…).
- [x] **HX-7** Dependence-aware CIs and multiple-comparison
  corrections. Delivered: MBB CIs (n^(1/3) blocks, lag-1 inflation,
  deterministic seed; degenerate series → null intervals); Holm on the
  30-cell pre-registered logistic-L2 primary family; BH on the 120-cell
  full table; zero cells survive. 13 unit tests.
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

## 2. Gate decision (this phase)

`NOT_RECOMMENDED` — no primary-family cell achieves positive
after-cost mean R with an MBB CI excluding zero on the sealed test
partition after Holm; USDJPY fresh replication not established. Not
even broker-connected DEMO evaluation is recommended on this evidence.

## 3. Follow-ups (proposed, operator decision)

- [ ] **F-1** Five-year corpus completion: re-fetch the ~60 missing
  pair-months to restore the full 2021-11..2026-10 span and re-run the
  campaign (deterministic stack makes the re-run mechanical).
- [ ] **F-2** Trade-construction study: does the mild direction signal
  (test AUC ≈ 0.53) become an edge under lower-cost assumptions or
  different exit/stop design? Explicitly NOT a threshold-tuning loop —
  any proposal must use a fresh sealed partition.
- [ ] **F-3** PR #884 review and merge (privacy remediation) — operator
  gate.

## 4. Standing constraints (inherited, unchanged)

V1 Champion frozen; all candidates research-only; no V2 activation;
no broker provisioning or LIVE promotion; no new broker execution
authority; private broker records only after specific authorization and
never on GitHub; no confidence gates or frequency reductions as
substitutes for intelligence; no shared Git-history rewrite.
