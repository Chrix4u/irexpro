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
- [x] ~~**F-2** Trade-construction study~~ — DONE (2026-11-29 #4,
  HX-20/HX-21): six pre-specified arms under realistic Pepperstone
  costs; no construction converts the signal (all pooled arms decisively
  negative); breakeven arithmetic recorded.
- [ ] **F-3** PR #884 review and merge (privacy remediation) — operator
  gate. Updated 2026-11-29 #4: branch reconciled with current main,
  accounting corrections verified, private-evidence validation reviewed,
  CodeQL TOCTOU alert fixed (8e6a93b2), coordination review comment
  posted; merge remains the operator decision.
- [ ] **F-4** Provider data-quality escalation (HX-15): consider a
  provider-side inquiry or an alternative tick source for the
  2023-03..2023-07 vintages; any replacement corpus would be a new
  campaign generation, not an edit of this one.

## 4. Second operator directive (2026-11-29, 10 items) — status

Directive: continue V2 development from the PR #846 remote head
(after the independent review and its UTC-lint / training-inventory
  fixes at 47aeeaed).

- [x] **HX-16** Preserve the complete historical dataset and its
  verified manifests. Delivered: all analysis via hardlink views
  (2023-exclusion, fresh-2 replication); the committed corpus and
  `corpus-manifest.json` untouched; Dukascopy fresh-2 source isolated
  in its own view with a committed source manifest.
- [x] **HX-17** Independently replicate the promising USDJPY 240m
  recency-logistic result on genuinely untouched data with predefined
  acceptance criteria. Delivered as a PRE-REGISTERED protocol
  (protocol + amendment #1 both committed before any untouched data was
  fetched): verdict **REPLICATION_NOT_ESTABLISHED** — n=86 trades,
  meanR −0.0241, MBB 95% CI [−0.1492, +0.0862], AUC 0.459 on 239
  untouched rows (Dukascopy mid-basis segment, provider-transfer
  overlap 0.0 median points / 0.999974 return correlation). The
  exploratory fresh-1 outlier is reclassified as sampling noise.
- [x] **HX-18** Sensitivity analysis excluding defective 2023 datasets.
  Delivered (33 defective pair-months removed via hardlink view): gate
  unchanged (NOT_RECOMMENDED, zero Holm/BH survivors both runs); AUCs
  within ±0.02; the outlier also fails the corpus-robustness check.
- [x] **HX-19** Investigate why development-optimized confidence
  thresholds fail to trade on unseen data. Delivered: three quantified
  root causes (narrow dev-OOF score scale + argmax-meanR over a
  4-point grid with n≥1; sealed-score contraction ratio 0.73 driven by
  2026 covariate shift m5Vol −0.24..−0.49 SD and refit shrinkage);
  18/30 zero-trade cells; fix direction (rolling-quantile admission)
  recorded and validated in HX-20.
- [x] **HX-20** Investigate entry timing / exit intelligence /
  cost-aware trade construction converting the signal to after-cost
  expectancy. Delivered (F-2): all six pooled arms decisively negative
  under realistic Pepperstone costs; best −0.078R vs baseline −0.123R.
- [x] **HX-21** Evaluate realistic Pepperstone spreads, commission,
  slippage, financing. Delivered from authoritative provider pages
  (Razor $3.50/lot/side, published per-pair average spreads crossed
  once, 0.2-pip slippage assumption, tom-next financing sensitivity);
  per-pair pip-value conversion documented (USDJPY $6.37/pip → 1.10
  commission-pips).
- [x] **HX-22** Research alternatives where evidence supports them
  rather than re-optimizing unsuccessful strategies. Delivered as
  evidence-backed guidance: (a) signal-quality work only in the
  near-breakeven 120–240m regime (+0.01–0.02 AUC changes the
  conclusion); (b) every future claimed edge must pass the established
  verification chain (pre-registration → untouched-data replication →
  corpus-robustness); (c) further trade-construction iteration on the
  current signal is explicitly discouraged by the measured evidence.
- [x] **HX-23** Coordinate privacy remediation with PR #884. Delivered:
  remediation state verified against all three earlier findings;
  CodeQL TOCTOU fix contributed on the privacy branch (8e6a93b2);
  coordination review comment posted on the PR; merge left to the
  operator; research and privacy changes remain strictly separated.
- [x] **HX-24** Continuous commits, reproducible results, updated
  backlog. Delivered: 10 research-branch commits this session
  (86a50502..a41a0f4b), deterministic artifacts (replication.json,
  threshold-diagnostic.json, trade-construction-study.json — all
  SHA-256 recorded), tests + CI wiring for every new module, this
  backlog extension.
- [x] **HX-25** No production engine modification, no promotion of an
  unvalidated strategy. Delivered: zero production/runtime files
  touched; all work research-only on the research branch; V1 Champion
  frozen; executionAuthority semantics unchanged.

## 5. Gate decision (unchanged after this session)

`NOT_RECOMMENDED` — reaffirmed by every new measurement: the
pre-registered untouched-data replication failed; the corpus-robustness
check failed; no trade construction converts the signal under realistic
costs; zero Holm/BH survivors in every campaign generation. The mild
direction signal (test AUC 0.50–0.54) is at the realistic cost floor at
240m and far below it at short horizons. The objective ("demonstrably
profitable and reliable") is NOT met; the honest path forward is
signal-quality research in the near-breakeven regime with the
established verification chain.

## 6. Standing constraints (inherited, unchanged)

V1 Champion frozen; all candidates research-only; no V2 activation;
no broker provisioning or LIVE promotion; no new broker execution
authority; private broker records only after specific authorization and
never on GitHub; no confidence gates or frequency reductions as
substitutes for intelligence; no shared Git-history rewrite.

## 7. SIG extension (2026-11-29, signal-discovery directive)

Branch `research/ai-engine-v2-signal-discovery-20261129` (from PR #846
head `0d7dff91`). Pre-registration `b23fc587`, Amendment #1 (SIG-D1
corpus-coverage finding + partition re-map) `a423cfc1`, results
`13bf3da0` (full chain in `AI_ENGINE_V2_SIG_RESULTS_20261129.md`).

- [x] **SIG-A1** Advanced market intelligence screens (structure,
  liquidity, trend, volatility, cross-currency, sessions, regimes,
  exhaustion, event proxy): ALL directional families below the
  pre-registered +0.02 dev bar (best +0.0057). Negative, recorded.
- [x] **SIG-A2** ML alternatives vs simple baselines: XGBoost/LightGBM/
  CatBoost/HGB all +0.008..+0.009 vs B1 (fail); GRU 0.5011, TCN 0.5039,
  regime-conditioned ensemble 0.5099 (fail). Complexity is not an
  achievement — measured, not assumed.
- [x] **SIG-A3** Beyond-binary objectives: magnitude (H6), MFE/MAE (H8),
  duration (H9) PASS dev bar and the FULL frozen chain (val → single-shot
  test 0.28–0.47 Spearman, MBB 9,999 p<0.05 Holm(m=14) → 2023-exclusion
  → untouched fresh2 replication 0.22–0.47). P(TP before SL) (H7) and
  after-cost return (H10, per-pair) FAIL. Positive results, replicated.
- [x] **SIG-A4** M1/M5 entry-timing for 240 m predictions (H11):
  +0.0009 AUC — no useful micro information. Negative, recorded.
- [x] **SIG-A5** Verification chain maintained: pre-registration committed
  before evaluation; purged-fold mask bug, barrier first-hit bug and
  degenerate centred bootstrap-p construction all caught by permanent
  controls (shuffled-label AUC 0.75→0.4996 regression test in
  `v2_sig_tests.py`; CI workflow `v2-sig-research-ci.yml`).
- [x] **SIG-A6** Data integrity: SIG-D1 coverage discrepancy documented
  (32–61/61 CSVs per pair vs census claim; HX-pinned months absent);
  nothing modified silently; fresh2 untouched discipline kept
  (byte-distinct from m1/202611, read once).
- [x] **SIG-A7** V1 Champion untouched; gate `NOT_RECOMMENDED` reaffirmed
  (Stage D unmet: direction-free signals cannot clear after-cost
  expectancy; no directional signal survived).
- [x] **SIG-B1** Re-fetch missing Apr–Sep 2022/2024/2025 + 2026-04..10
  windows (HistData with sha256 re-verification against pinned
  manifests, or Dukascopy independently); never splice silently.
  **2026-11-30:** 99/110 months restored via the fail-closed importer;
  **355/366 months verified against the pinned census bar counts
  exactly.** 11 months are provider-defective at source (tick-ordering
  jumps ~3,600 s; unanchorable/ambiguous clocks: GBPUSD 202410/202510,
  USDJPY 202209/202410/202507/202510/202604, AUDUSD 202210/202410/
  202510, EURUSD 202510) — refused, never spliced; Dukascopy
  alternative-source fetch infrastructure
  (`apps/api/scripts/research/hx_dukascopy_altsource.py`, resumable,
  separate directory `m1-altsource-20261130/`, own manifests).
  **Correction 2026-11-30 (session 3):** the earlier text claimed the
  fetcher was committed at `scripts/hx_dukascopy_altsource.py` — it was
  not (sandbox-only); it is committed NOW at the path above, and the CI
  workflow syntax-checks it. Execution attempts from this sandbox:
  (1) 2026-11-30 — read timeouts + 503s, ~21 s per hour-file, only 24
  hours of EURUSD 202510 fetched; (2) 2026-11-30 session 2 — 503 on
  every path including the feed root (one transient 429), recorded in
  `m1-altsource-20261130/fetch-log-20261130.json`. The fetch stays
  queued and resumes automatically in a future session — no silent
  substitution.
- [x] **SIG-B2** Pre-register a volatility-conditioned trade-construction
  study: confirmed magnitude/MFE/MAE/duration signals as exit/sizing
  intelligence on an existing entry rule (the only legal path from the
  confirmed signals to expectancy; no threshold loops).
  **2026-11-30:** executed end-to-end (TM campaign — see
  `AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md` / `_TM_RESULTS_`).
  Primary endpoint (positive after-cost expectancy) FAILS for all six
  policies — theoretically expected for a zero-edge entry. Isolation:
  cost-aware selection improves per-trade expectancy 15x (−1.261 →
  −0.083 net-ATR test; skipped subsets' naive mean −3.5/−4.3 ATR);
  adaptive barriers/trailing add +0.02..+0.04. Discovery: ATR(24×H1)
  barrier brackets are untradeable at low volatility under retail costs
  — production-grade constructions need a cost-dominance floor.
- [ ] **SIG-B3** Real economic-calendar feed to replace the burst proxy;
  re-test the event family only after SIG-B1/B3 data completeness.
  **2026-11-30:** pre-registered as SIG-EV in
  `AI_ENGINE_V2_PHASE4_DIRECTIONAL_PREREGISTRATION_20261130.md`
  (in-repo BLS calendar providers; EV1 momentum / EV2 pre-positioning
  reversal / EV3 event-conditioned magnitude sharpening).
- [ ] **SIG-B4** Regime-conditional evaluation of the volatility signals
  for exit intelligence (pre-register first; no val/test re-use).
- [ ] **SIG-B5** If SIG-B1 completes the corpus: re-run the directional
  screens once on the completed five-year coverage (single-shot,
  pre-registered). **2026-11-30:** corpus 97% complete (355/366);
  remaining 11 months blocked on the Dukascopy alternative source —
  B5 stays closed until then (no partial re-runs).

## New items — 2026-11-30 (independent-review response + TM campaign)

- [x] **SIG-R1..R6 (review findings):** all six resolved/verified —
  see `AI_ENGINE_V2_SIG_REVIEW_RESPONSE_20261130.md`. Runner
  reconstructed (Stage B bit-exact; C/F/E deltas recorded), CI green,
  corpus 355/366, untouched-window replication of all four signals,
  baselines dominated, p-floor fix + cross-currency + censoring
  verified.
- [ ] **SIG-TM2** Replay the TM management layer on the V1 Champion's
  actual historical entry signals (requires the V1 signal-history
  export from the production evidence base; identical entries, naive
  vs AI management) — the only setting where management intelligence
  can legally touch live expectancy. **2026-11-30:** pre-registered
  (`AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md`, committed BEFORE any
  replay); read-only export tool committed
  (`v1_signal_history_export.cjs`, operator-run against the production
  evidence DB, fail-closed, sha256-frozen CSV + manifest); replay
  runner + 24 CI tests committed (`v2_tm2_run.py` / `v2_tm2_tests.py`:
  export validation, entry mapping, identical-entry invariant, H1/H2
  paired bootstrap, H3 veto-selection bootstrap, INSUFFICIENT_N guard
  at n<300). Amendment #1 (cost-model defect note): the pip fix
  applies before first use; H3's filter is expected inert on corrected
  costs — report as measured. **Blocked on the operator export** — run
  `node apps/api/scripts/research/v1_signal_history_export.cjs
  <user-id> <paper-broker-connection-id>` on the production host and
  copy both artifacts to `data/v1-signal-history/`; the replay then
  executes once, single-shot.
- [x] **SIG-TM-D1** Cost-dominance floor study: pre-register a barrier
  construction whose stop distance is max(volatility-scaled,
  cost-multiple) so no trade can be cost-dominated; evaluate on the
  untouched window (single-shot). **2026-11-30 EXECUTED** — with two
  pre-registered amendments (corpus-loss scoping; corrected cost
  model) committed before the run. Result: **FLOOR structurally
  unreachable** — a 24h-ATR risk unit never falls below ~5.5–6 pips,
  so the 3×RT floor binds on 3 of 21,082 SLs (16 TPs); Δ(P6−P4)
  = −0.00005 R, p=0.73 (FLOOR_INDIFFERENT). The same run delivers the
  **corrected TM isolation ladder** on the reproducible subset
  (n=10,781 beyond): AI management +0.026 net-R vs naive (p=0.0004,
  Holm), avg loss −0.84→−0.48 R; P5 cost filter inert (0 skips);
  positive after-cost expectancy NOT achieved (−0.080 R) — zero-edge
  theorem confirmed. See `AI_ENGINE_V2_TMD1_RESULTS_20261130.md`.
- [ ] **SIG-D2 (NEW — corpus durability, escalated):** the sandbox
  lost 29/78 untouched-view months + a large part of `data/m1` CSVs;
  HistData now serves REVISED vintages (pilot GBPUSD 202603: same row
  count, different source-zip sha256 and coverage tail) — bit-exact
  provider restoration is impossible. The committed npz datasets are
  the authoritative frozen evidence; `dec_idx` in them is misaligned
  with the damaged view (timestamp-derived bars are the safe
  construction, now standard in the TM stack). Actions: operator-side
  byte-exact backup of `data/` is the only full-restoration path;
  re-fetched months may only seed a separately-registered corpus
  rebuild with its own census. The TM campaign's test-window numbers
  are no longer reproducible from raw data (202603 lost for all
  pairs).
- [ ] **SIG-D3 (NEW — pip-defect follow-ups):** the USDCAD/USDCHF
  pip defect is fixed with a permanent CI truth-table, and the TM
  campaign carries a partial-retraction banner. Remaining: (a) H10's
  per-pair numbers in the SIG results doc get an a-fortiori footnote
  (verdict unchanged); (b) any future cost study must cite the
  corrected ladder, not the retracted aggregates.
- [ ] **SIG-CS / SIG-MI** Phase-4 directional families pre-registered
  (cross-sectional currency strength; tick-rule order flow + tick
  intensity) — same frozen chain; no re-tuning of failed families.

## Operator decision — 2026-11-29: DEMO → LIVE only for broker qualification

- Paper trading is not a mandatory stage in the product's qualification or promotion workflow. Offline/synthetic checks remain research and engineering evidence, not paper-trading prerequisites or broker qualification.
- Preserve V1 Champion and continue review of SIG candidates. Restore the missing confirmation runner and reconcile corpus/holdout provenance before assessing volatility-conditioned management on a frozen V1-consistent entry rule. The current V2 verdict remains NOT_RECOMMENDED.
- A candidate that passes independent research/engineering review may proceed to an isolated, authorized broker-connected DEMO comparison with immutable model/strategy/release identity and after-cost settlement evidence. LIVE is a separate explicit operator-authorized promotion from validated DEMO only, subject to existing risk, broker and release certification gates. Do not transfer authority from DEMO to LIVE automatically.
- Market-open readiness is a priority; a deadline does not convert incomplete or negative evidence into positive validation. No execution authority or production changes are authorized by this research checkpoint.

## Session 2026-11-30 (PR #885 @ 2bc1e6cf → this session) — Actual-DEMO directive execution

- [x] **A-1 (P1): V1 export re-scoped to actual Pepperstone cTrader
  DEMO trades** (`v1_signal_history_export.cjs`, schema v2): owner +
  broker-connection scope, DB-enforced read-only session + `BEGIN READ
  ONLY`, actual entry/exit prices and timestamps, realized pnl +
  commission + swap + implied net with price-implied composition
  checks (fail-closed >10% mismatch abort), MFE/MAE with observation
  basis, per-side fill-evidence VWAP corroboration from the append-only
  ledger, per-trade decision history, pseudonymized identifiers
  (keyring-separated salt), 0600/0700 permissions, SHA-256 manifest +
  sidecar + post-write re-verification, refuses to write inside the
  repo. 28 helper tests in CI. External review + authorized VPS
  evidence acquisition pending (operator).
- [x] **A-2 (P2): TM2 Amendment #2 committed BEFORE any replay** —
  actual DEMO entries, actual executed entry prices (never bar-open
  substitution, basis disclosed), isolated P1/P2/P3 arms re-included,
  provenance reclassified (Apr–Oct 2026 = SIG-out-of-fit/HX-examined,
  not untouched), family re-scoped to H1+H2 (Holm m=2), MIN_N 300→100
  (DEMO scale, before execution), fail-closed >10% coverage gate,
  November-2026 acquisition + decision-grid extension specified.
- [x] **A-3 (P3): the four simulator defects fixed with permanent
  regressions** — derived UTC windows (finding 1); event-time
  portfolio accounting: exit-order settlement, settled-equity sizing,
  aggregate exposure, insolvency halt, abstention accounting
  (findings 2/6); executable-price trailing + gap-through SL booking
  (finding 3); plus the ACTUAL-entry-price override. Corrected
  campaign re-run writes to a separately versioned artifact —
  **BLOCKED** on corpus restoration (below).
- [x] **A-4 (P3, incident): 2026-11-30 corpus-loss fail-closed guard.**
  A corrected re-run attempt silently simulated on misaligned bars
  (stored dec_idx 383,934 > surviving corpus 337,593); the partial
  artifact was DELETED. `core.verify_corpus_alignment()` now
  fail-closes every corpus-backed run (index domain + decision-time
  correspondence), wired into the TM and TM2 runners, with regressions.
  Census: **238/366 canonical months survive; 128 missing**
  (`census-m1-corpus-20261130.json` is the restoration bill of
  materials). SIG-D2 escalation confirmed with precise numbers.
- [x] **A-5 (P3): unit-conversion audit clean + permanent CI guard**
  (`AI_ENGINE_V2_UNIT_CONVERSION_AUDIT_20261130.md`; `v2_sig_tests.py`
  §12 scans for stray pip literals and asserts the exporter table
  mirrors SIG_PIP_SIZE). No further defects found.
- [x] **A-6 (P4): SIG-CS EXECUTED — NEGATIVE.** CS1 cross-sectional
  momentum −0.0757 R, CS2 divergence reversion −0.0896 R after full
  costs (bar ≥ +0.05); both fail dev; untouched window never read;
  family closed, no re-tuning
  (`AI_ENGINE_V2_SIG_CS_RESULTS_20261130.md`). SIG-EV/SIG-MI remain
  pre-registered and corpus-blocked.
- [x] **A-7 (P5): dataset archive tooling** (`v2_dataset_archive.py`):
  census / build / verify / restore / index — per-file SHA-256,
  versioning, original-vs-revised vintage separation (never merged),
  resumable builds and restores, content diffs between versions; first
  archive of the surviving corpus built and verified; durability plan
  committed. Operator actions: export the archive off-sandbox; restore
  the 128 months; 366/366 census = unblock condition.
- [x] **A-8 (P6): broker-connected DEMO readiness plan** with
  evidence-ledger gates G1–G7, architecture, risk isolation,
  monitoring/scoreboard contracts and the DEMO→LIVE authorization
  boundary (`AI_ENGINE_V2_DEMO_READINESS_PLAN_20261130.md`). No
  activation authorized.
- [ ] **A-9 (operator): run the corrected TM campaign re-run + TM2
  replay** once (a) the actual-DEMO export is acquired from the VPS
  after external exporter review, (b) November 2026 data is acquired,
  (c) the 128-month restoration lands (census 366/366).
- [ ] **A-10 (operator): SIG-EV + SIG-MI execution** after corpus
  restoration (pre-registrations already committed).

Gate unchanged: V2 remains NOT_RECOMMENDED for activation. The
objective is positive after-cost expectancy on actual DEMO evidence —
not reduced losses.

## 4. Session 2026-11-30 (#2): external review findings 1-6 — all resolved (persistent checkpoint)

Operator directive: resolve every engineering finding in the external
review of PR #885 (issuecomment-7265781876), commit and push each
correction immediately, keep CI green, prioritize the secure DEMO
exporter, and complete the November market-data pipeline. All six
findings resolved on `research/ai-engine-v2-signal-discovery-20261129`
(see `AI_ENGINE_V2_TM2_AMENDMENT3_20261130.md` for full semantics):

- [x] **A-11 (finding 4, exporter safety)** — `3dd35f4b`: proper flag
  parsing (option VALUES never counted as positionals); env path
  `apps/api/.env` (was `apps/.env`); repo root by MARKER from the
  script realpath (was `../../..` = `apps/`); out/keyring dirs outside
  the repo lexically AND after realpath (symlink escapes rejected) and
  disjoint; exclusive leaf-dir creation + `O_EXCL` artifact writes
  (same-day overwrite aborts); one REPEATABLE READ READ ONLY snapshot.
- [x] **A-12 (finding 2, exporter P&L semantics)** — `fc23b02c`:
  `priceImpliedGrossPnl` (renamed from the mislabelled Net) reconciles
  the recorded GROSS; net derivation separated; per-row
  `realisedPnlSemantics` VERIFIES the storage convention
  (GROSS_SEPARATE_SIGNED_COSTS / NET_SIGNED_COSTS /
  NET_POSITIVE_COMMISSION; none = CONFLICT toward the 10% abort);
  USD account asserted fail-closed; MFE/MAE needs a positive
  observation count; per-row evidence status columns; schema v3.
- [x] **A-13 (finding 3, decision provenance)** — `c801e087`:
  pre-entry decision attribution bound to exact `trade_intent_id`
  linkage first; contextual fallback only with instrument + direction
  match and a 300s freshness bound; top-level route column;
  `preEntryDecisionLink` basis exported; post-entry or unlinkable
  decisions abort.
- [x] **A-14 (finding 1, portfolio accounting)** — `e326c90a`:
  entry-locked monetary P&L/risk, additive settlement (two overlapping
  +10% trades at equity 100 settle to 120, not 121); monetary
  exposure ratio vs current settled equity; regressions locked.
- [x] **A-15 (finding 5, intraminute realism)** — `51ea5022`:
  intraminute actual fills never use pre-fill entry-bar extremes;
  post-fill observations only (tick path when available, otherwise the
  entry-bar close, disclosed per trade); ambiguous entry-bar barrier
  crossings flagged, counted in the replay coverage block, never
  booked; bar-open parity unchanged.
- [x] **A-16 (finding 6, November pipeline)** — `bdc3641d` +
  `ec8e5ea4` + `22f57f38`: `v2_tm2_november_fetch.py` (Dukascopy
  mid-basis M1, resumable, threaded, --retry-failed, --dry-run) and
  `v2_tm2_november_coverage.py` (fail-closed C1-C6). ACQUISITION
  EXECUTED: all six pairs, 2026-11-01..30, ~29,000 bars/pair, zero
  failed hours. Coverage NOW: C2 continuity PASS (rollover pauses
  calibrated to real microstructure), C5 synchrony PASS (94.4%);
  C1/C3/C4 correctly fail-closed on the final ~20 hours of 2026-11-30
  + the 2026-12-01 exit horizon that have not been lived yet — the
  fetch is resumable and the validator re-runs until the window
  closes. `22f57f38` additionally fixed a pandas-3.x resolution bug in
  the M1 CSV loaders (CI installs pandas 3.1.1; full battery verified
  green under BOTH pandas 2.2.3 and 3.1.1).

**Checkpoint (2026-11-30 ~04:00Z):** exporter corrected and awaiting
external re-review (G6); November data acquired through 2026-11-30
03:00Z, completion scheduled with the window close; corpus
restoration (128 months) still blocks G2/G3/G7; V2 remains
NOT_RECOMMENDED. Next: operator export with the corrected exporter →
external re-review → final coverage pass → decision-grid extension →
frozen actual-entry replay.

## 5. Session 2026-11-30 (#2) addendum: second rollback, corpus restoration executed, dataset-extension rebuild now required

A second sandbox rollback (pre-session) deepened the corpus loss
(238→160 canonical CSVs; the 00:12Z archive itself lost 283 files) and
left the TM2 replay corpus (`m1-beyondwin`) at 45 of the 78 months the
frozen eval dataset indexes — the fail-closed alignment guard was
already failing at session start. Restoration executed to the
byte-identity criterion (`AI_ENGINE_V2_CORPUS_RESTORE_20261130.md`):

- [x] **A-17**: 64/78 eval-corpus months restored byte-identically
  (50 from surviving sandbox copies + 21 re-imported from HistData via
  the now-committed `hx_backfill_5y.py` driver; every 2026-05..10
  re-import reproduces the original bytes exactly).
- [x] **A-18 (finding)**: HistData **revised the 2026-03 files
  server-side** — today's zips are label-clean where the originals
  carried the EDT defect our importer repaired (alignment exact
  through 2026-03-29T21:00Z, +3600s after). Byte-identity for 202603
  is impossible; the eval-dataset **decision-grid extension rebuild is
  now required** (it was already planned for November) with the
  provider revision disclosed. Frozen models are unaffected (TRAIN_DS
  npz intact and loadable; no corpus read at train time).
- [ ] **A-19**: two months open — USDCAD_202607 (provider-defective
  zip: one inverted quote; importer correctly refuses) and USDJPY_202604
  (label-clock ambiguous) — retry via the Dukascopy altsource
  (resumable; Dukascopy rate-limited at session end).
- [ ] **A-20**: build + pre-register the decision-grid extension
  dataset on the restored corpus; run verify_corpus_alignment
  fail-closed before any replay.

Canonical corpus now 184 CSVs, 0 manifest-hash mismatches
(`census-m1-corpus-20261130T0400Z.json`). Variant files backed up
before overwrite (`data/m1-variant-backup-20261130/`).

## 6. Session 2026-11-30 (#3): independent re-review of `f7b669da` — exporter finalization, frozen cohort, reporting contract (persistent checkpoint)

Operator directive (2026-11-30, PR #885 issuecomment-7268947744): correct
gross/net classification and ambiguous accounting inference; complete
broker fill reconciliation and explicit replay eligibility; finalize
exporter security and private-evidence safeguards; correct SQL
decision-linkage ordering; validate all export artifacts, complete replay
horizons and per-policy intraminute ambiguity; prepare a frozen completed
historical DEMO cohort without future November/December data; compare
actual V1 outcomes against alternative management policies on identical
entries, actual lots and realistic costs. Each correction committed and
pushed immediately; CI green on every push. Pre-registration:
`AI_ENGINE_V2_TM2_AMENDMENT4_20261130.md`; operator steps:
`AI_ENGINE_V2_TM2_REPLAY_RUNBOOK_20261130.md`.

- [x] **A-21 (item 1, P&L classification)** — `02494058`: ONE declared
  convention per export (no nearest-fit inference; NET_SIGNED_COSTS only
  when named + provenance; NET_POSITIVE_COMMISSION removed);
  `realizedPnlGross` = verified gross; explicit per-row paired-cohort
  eligibility (`pairedCohortEligible` / `cohortExclusionReason`, no
  0.1-lot fallback); fill quantity == executed units AND VWAP; MFE/MAE
  path validation; aggregate reconciled against the broker report
  (`--broker-report-net-usd/-gross-usd`); schema v4; 108 unit checks.
- [x] **A-22 (item 2, exporter security)** — `ee2a80af`: disjointness on
  lexical AND resolved paths (+ post-creation); private trusted parent
  (0700 owner, not group/other-writable); mkdir 0700 at creation; KEYRING
  FIRST, CSV/manifest/sidecar, atomic completion marker LAST (temp +
  rename, refuses to replace); partial-dir cleanup; logs never carry raw
  trade ids / DB details (`sanitizeError`); `parseEnvFile` regression;
  `.gitignore` blocks every artifact (git check-ignore test); 128 checks.
- [x] **A-23 (item 3, SQL ordering)** — `2b7fd62e`: `CASE … THEN 1 ELSE 0
  END DESC` (PostgreSQL NULLS FIRST under DESC fixed); instrument +
  direction on both branches; contextual only for decisions with no intent
  of their own; CONTEXTUAL_5M ≠ causal; real-PostgreSQL regression
  (`v1_signal_history_export.pgtest.cjs`, CI postgres:16 service, 9/9,
  includes a regression proof that the old ordering selected the
  contextual); 133 unit checks.
- [x] **A-24 (item 4, replay machinery)** — `aa9f9adf`: artifact-bound
  loader (CSV + manifest + sidecar + completion marker, every hash vs
  bytes, counts, duplicates, finite economics, eligibility re-verified);
  one paired denominator (full frozen selection); FULL horizon + path-hole
  guards; precise fill time; per-arm ambiguity + unambiguous-subset
  sensitivity; bar-close approximation labelled NOT tick replay; tick
  plumbing (`--tick-dir`); exit-price USD conversion at actual lots; paired
  USD delta + MBB CI, improved losers / avoided losses / harmed winners /
  profit factor / drawdown; dataset vintage check; frozen cohort window.
- [x] **A-25 (item 5, frozen cohort)** — `b62c1459`: `--freeze` derives the
  last eligible entry from the corpus vintage (min last bar
  2026-11-30T03:00Z − 240 m − 30 m) → cohort **2026-11-10T00:00Z ..
  2026-11-29T22:30:00Z**; November coverage C1–C5 PASS (synchrony 100%);
  `cohort-freeze.json` with the six CSV hashes; Amendment #4 pre-registered
  BEFORE any result; actual-commission sensitivity.
- [x] **A-26 (item 5, decision-grid rebuild)** — `4e78b4c7`: corpus
  assembled from every surviving source (64/78 byte-identical to the
  original build, 6 revised 202603, 6 new 202611, 2 missing);
  `dataset-tm2-20261130` rebuilt with frozen features + models (no
  retraining), alignment guard PASSED on all six pairs, last decision row
  2026-11-30T03:00Z; 202603 clock transformation verified directly (NY
  rollover 22 UTC before / 21 UTC after the 2026-03-08 DST change, all six
  pairs); vintage disclosure compares against the ORIGINAL build manifest.
- [x] **A-27 (items 6/7 preparation)** — `b14ab3ea`: `v2_tm2_preflight.py`
  (every check green except the operator export → BLOCKED_ON_EXPORT);
  synthetic end-to-end smoke on the rebuilt grid (48 rows →
  INSUFFICIENT_N, artifact deleted, not a result); operator runbook.
- [ ] **A-28 (item 7, actual comparison)** — BLOCKED on the operator-run
  export (not performed; no VPS channel from the research sandbox by
  design). Replay is one command with `--cohort-freeze` once the four
  artifacts are in `data/v1-demo-trade-history/`. Pre-registered reporting
  contract: Amendment #4 §8.
- [ ] **A-19 (unchanged)** — `USDJPY_202604` / `USDCAD_202607` recovery:
  Dukascopy alt-source returned HTTP 429 / connection timeouts again
  (resumable fetch running with a 12-minute budget; USDCAD_202607 added to
  the job list). Non-blocking: neither month touches the November window.

**Checkpoint (2026-11-30 ~05:30Z):** all seven re-review items addressed
as far as possible without private data; CI green on every push
(`02494058` → `b14ab3ea`); frozen cohort and decision grid ready; the
replay is BLOCKED on the operator export. V2 remains NOT_RECOMMENDED; no
production authority changes. SIG-EV / SIG-MI independent research
continues as a separate track (not advanced in this session — the
re-review corrections took priority).

## 7. Session 2026-11-30 (#3) follow-up: fill-quantity unit mismatch corrected (schema v5)

Operator preflight review of `d844daba` (issuecomment-7269909406, verified
against deployed `3b6584d5`): production fill quantities are stored IN LOTS
(order-fill-evidence.entity numeric 10,4; reconciliation assigns lotSize
directly) — the exporter compared them against lotSize × 100,000.

- [x] **A-29 (unit mismatch)** — `7b33c463`: LOTS vs LOTS within 0.0001
  lots (storage scale); columns renamed `*QtyLots`; manifest names the unit
  and tolerance; price-implied P&L conversion kept separate; tests use
  production-realistic 0.3/1.66 lots incl. the 0.15+0.15 partial-fill SUM;
  real-PostgreSQL regression extended to the FULL tradesSql (cohort bounds
  + lots SUM): 12/12. Unit suite 154 checks.
- [x] **A-30 (cohort bounds at export)** — `7b33c463`:
  `--cohort-start/--cohort-end` REQUIRED (cohort-freeze.json values),
  `--settlement-cutoff` default now; enforced in SQL ($3/$4/$5) and
  re-checked per row; manifest `frozenCohort`; loader requires the block
  and `verify_cohort_binding` refuses bounds disagreeing with the freeze.
- [x] **A-31 (broker-report reconciliation)** — `7b33c463`: recorded
  selection aggregate (`aggregateSelectedRows`) reconciled against
  operator-supplied statement totals for the IDENTICAL selected trade set;
  matching rule disclosed (DB sums never the report);
  `certifiedPairedClaim` gate — no certified paired performance claim
  without a passing reconciliation; absent fill evidence reported
  separately. Amendment #4 §9. Runbook updated (exporter command with the
  required bounds). CI green on `7b33c463` (exporter unit + SQL
  integration steps confirmed).
- [ ] **A-28 (unchanged)** — actual comparison still blocked on the
  operator export (now unblocked for ChatGPT to proceed: exporter v5 with
  required cohort bounds + lots-correct reconciliation).

**Checkpoint (2026-11-30 ~06:10Z):** exporter v5 pushed and CI-green;
operator export unblocked. V2 remains NOT_RECOMMENDED; no authority
changes.

## 8. Session 2026-11-30 (#4): exit-intelligence campaign (TM3), schema-v5 replay verification, corpus recovery resumed

Operator directive (2026-11-30, 7 items): complete EV/MI research;
continue dataset recovery; investigate adaptive profit retention, early
loss detection, dynamic exit timing and market-regime classification;
evaluate loss reduction vs rejected profitable trades; validate OOS
with realistic costs and statistical uncertainty; prepare the DEMO
replay for the schema-v5 export; maintain the backlog and push
immediately. ChatGPT handles the production reconciliation and DEMO
evidence acquisition in parallel.

- [x] **A-32 (items 3/4/5, TM3 campaign)** — `9d2cfd7f` (pre-reg +
  engine + tests, pushed BEFORE the run) → single-shot execution →
  results doc + artifact. Five pre-registered mechanisms over the
  TMD1-winning P4 (APR profit-lock ladder, ELD early-loss cut, DET
  duration terciles, REGIME vol-map, combined) on identical frozen
  entries, n = 20,658 beyond-window pairs per arm: **ALL FAIL** the
  loss-reduction endpoint AND the winner-preservation guard; ELD and
  the combination significantly HARMFUL (Holm p = 0.001 / 0.006);
  APR positive-direction but sub-threshold (+0.0015 R, Holm 0.054);
  DET inert; fresh2 OOS inconclusive (n = 803). Decomposition: ELD
  identifies losers (88.5%) but cutting them books −0.64 R where P4
  already averages −0.61 R — identification ≠ intervention value.
  P4 is at the exit-intelligence frontier for this entry rule. See
  `AI_ENGINE_V2_TM3_RESULTS_20261130.md` (includes the TMD1 scope
  caveat: full-window P4−P0 = +0.0097 [−0.0008, +0.0203], CI spans
  zero vs the pair-skewed subset's +0.026).
- [x] **A-33 (item 6, schema-v5 replay readiness)** — verified the
  full TM2 replay workflow against schema v5 at `886bd372`:
  `load_export` enforces v5 (columns `*QtyLots`, required
  `frozenCohort` block, `verify_cohort_binding`, certified-claim
  gate); synthetic end-to-end smoke 10/10 (export→replay→artifact,
  cohort bound to the freeze); preflight all green except the operator
  export (BLOCKED_ON_EXPORT, expected). Stale v4 docstring fixed
  (`9d2cfd7f`). The replay is one command once the operator's four
  v5 artifacts land in `data/v1-demo-trade-history/`.
- [ ] **A-34 (item 2, corpus recovery)** — HistData reachable again;
  resumable backfill launched for the 217 missing canonical pair-months
  (EURUSD 202111 imported clean at session start; the sandbox kills
  background processes between calls, so the driver runs in repeated
  foreground chunks; ~40 beyond/eval months already covered by the
  TM2-replay view). Dukascopy alt-source still HTTP 429 (A-19 retry
  pending). Census + archive update when the backfill completes.
- [ ] **A-35 (item 1, EV/MI)** — SIG-EV remains blocked on the
  five-year corpus (A-34); FOMC date list must be fixed from the
  official federalreserve.gov calendar and committed BEFORE the EV
  run. SIG-MI blocked on tick-corpus storage (heaviest; feasibility
  note to be written when the corpus is complete).
- [ ] **A-28 (unchanged)** — actual-DEMO comparison blocked on the
  operator export (exporter v5 ready; ChatGPT proceeding).

**Checkpoint (2026-11-30 ~07:45Z):** TM3 negative result recorded and
pushed; schema-v5 replay verified READY; corpus recovery running;
V2 remains NOT_RECOMMENDED; no authority changes.

### Session #4 continuation: corpus restoration completed; SIG-EV executed single-shot — negative

- [x] **A-34 (corpus recovery) COMPLETE for HistData** — 305/366
  canonical pair-months restored (b74d0507 census: all hash-verified,
  clock states 144 clean / 161 repaired; 61 months provider-REFUSED —
  the 2022-2023 defective re-issues + 202410/202510; the importer
  correctly refuses, never guesses). Durability archive built + verified
  (m1-canonical-corpus-session4, 610 files, 822 MB, all SHA-256 OK).
  Dukascopy alt-source still HTTP 429 — A-19 (USDJPY_202604,
  USDCAD_202607) stays queued; non-blocking (neither month is in the
  November cohort window).
- [x] **A-35 (item 1, SIG-EV) EXECUTED — NEGATIVE.** Event list frozen
  from official public calendars (225 events, verified; one provisional
  date CORRECTED during verification by the fail-closed gate: PPI
  Dec-2022 = Dec 13, the same-day CPI+PPI stack) and committed before
  any evaluation (cbfe964a). Single-shot on the restored corpus: 146
  usable all-six-pair events (96 dev / 22 val / 12 test / 16 fresh).
  **EV1 momentum DISCOVERY_FAIL (dev AUC 0.443/0.471 — below the
  null); EV2 reversal met the dev bar but TEST_FAIL with window
  instability (dev 0.445-0.469 reversal / test 0.585 momentum / fresh
  0.303 reversal — no reliable effect); EV3 sharpening DISCOVERY_FAIL
  with a disclosed secondary finding: the magnitude model DEGRADES on
  post-release windows everywhere (dev Δ −0.146, fresh Δ −0.203) —
  event windows are a signal-blunting regime, not an amplifier.**
  Family closed. See `AI_ENGINE_V2_SIG_EV_RESULTS_20261130.md` +
  artifact sig-ev-20261130.json. SIG-MI remains blocked on tick-corpus
  storage (feasibility: streaming extraction + durable store needed;
  new pre-registration required when infrastructure allows).
- [ ] **A-28 (unchanged)** — actual-DEMO comparison blocked on the
  operator export (exporter v5 ready; ChatGPT proceeding).

**Checkpoint (2026-11-30 ~10:30Z):** directives 1 (EV done, MI
feasibility documented), 2 (corpus at HistData limit + archive), 3/4/5
(TM3 negative with full decomposition), 6 (schema-v5 replay READY) and
7 (backlog + immediate pushes) all addressed. Two of three Phase-4
families closed negative; V2 remains NOT_RECOMMENDED; no authority
changes; no profitability claims anywhere.

## Independent takeover checkpoint (30 Nov 2026)

See [ChatGPT independent correction handover](AI_ENGINE_V2_CHATGPT_HANDOVER_20261130.md). Original EV results and source ledger preserved. Corrected candidate and independent audit gate, fixed settlement cutoff, private deal-identity matching, automatic certification fail-closed, and streaming quote feature extractor committed. Public calendar audit launched at `808e19fe`; inspect actual evidence, do not interpret a workflow success as complete source coverage. Next work: complete calendar source verification and census, restore original corpus/model caches, corrected frozen EV sensitivity run, obtain full private DEMO statement and native deal evidence for exact cutoff, then actual paired replay. A-19/A-34 and SIG-MI full-data validation remain open. No LIVE/DEMO order authority changes; V2 NOT_RECOMMENDED. Continue from the exact remote PR #885 head, not stale sandbox files.

## Session checkpoint — 1 December 2026 (z.ai continuation)

Branch: `research/ai-engine-v2-entry-signal-families-20261201` (based on
PR #885 head `c60a8fd5`). Research-only; no authority changes.

- [x] **PR #903 independent release review** (candidate `7d86ad7f`).
  Reviewed the full 41-file diff; executed 60 deployment tests, 5
  observation-bundle tests, 19 audit tests and 136 Jest tests locally —
  all green. Static review of `hosted-runtime-build.yml` confirmed
  `branches: [main]` by byte dump (an earlier terminal rendering showed a
  false `ain]`). Findings: **no independent approval**; six deployment
  blockers (B1 prior-version rollback not rehearsed for this PR because
  `PRIOR_SHA` is branch-gated; B2 fresh-schema-only rehearsal, no
  production-backup upgrade; B3 target interpreter/OS compatibility
  asserted, not gated; B4 no signed provenance for PR artifacts; B5
  floating Docker base tags; B6 candidate explicitly
  `CANDIDATE_ONLY_NOT_DEPLOYABLE`). Optional: extend risk-geometry
  evidence to all rejection stages, add recovery telemetry, fix the
  ended-session Stop label edge, wire the new validation scripts into CI,
  pin `pg`/`dotenv` for the shadow artifact. Review committed on
  `review/pr903-independent-release-review-20261201`; GitHub posting was
  not possible in this environment (no credentials), so the review is
  prepared as `docs/reviews/PR903_INDEPENDENT_RELEASE_REVIEW_20261201.md`.
- [x] **PPI November 2022 correction independently confirmed.** The BLS
  release header states 8:30 a.m. ET Friday, December 9, 2022
  (`ppi_12092022.htm`); the corrected candidate already carries
  `2022-12-09T13:30:00Z`. CPI December 13, 2022 and the November 2, 2022
  FOMC are separately confirmed. Original `ev-events-20261130.json` and
  `sig-ev-20261130.json` remain untouched.
- [x] **Independent event-schedule audit — PARTIAL.** 125/225 records
  matched against official sources (47 FOMC via the Fed calendar, 78 BLS
  via the 2021/2022/2024 annual schedule pages), 1 future FOMC outside the
  frozen window, **99 BLS records pending** (2023, 2025, 2026 annual pages
  returned 403 from this sandbox and the web-fetch quota was exhausted).
  The corrected EV runner requires `allInWindowHeadersMatched: true`, so
  **the corrected EV rerun is NOT authorized**. Report:
  `ev-schedule-audit-partial-20261201.json`. The partial audit is evidence
  of progress, not a certificate.
- [x] **New entry-signal family campaign — single-shot NEGATIVE.** Nine
  quote-derived families (quote pressure, acceleration, spread regime,
  volatility compression, MTF agreement, exhaustion, session, false
  breakout, cost-aware) on 305/366 pair-months, six majors, chronological
  dev/val/test/holdout plus quarterly walk-forward, Pepperstone Razor
  costs, matched random-direction baseline and Holm across 27 tests.
  Eight families never found a valid dev threshold: mean gross R was
  within ±0.08 of zero while mean cost R was 0.26–0.47. The one selected
  family (`FALSE_BREAKOUT` H240, 709 dev trades) failed val (−0.60 R),
  test (+0.30 R, CI [−0.70, +1.14], randomisation p=0.68, Holm p=0.64)
  and holdout (−0.29 R, p=0.73). No family confirmed; no retuning; the
  holdout was read once. Pre-registration, module, tests, artifact and
  results are committed. This is a genuine negative result, not a
  re-tune of the SIG holdout.
- [x] **Full-cost comparative framework** — measured vs estimated costs,
  entry/exit spread, commission, swap, slippage/latency, instrument pip
  value, account-currency conversion, actual lots, turnover, frequency,
  net expectancy, drawdown, profit factor and bootstrap uncertainty.
  Tests cover pip values, long/short netting, measured/estimated split,
  swap estimation, currency conversion, portfolio metrics and refusals.
  The framework is ready for the DEMO replay but does not claim any
  result.
- [x] **DEMO replay readiness** — machinery is complete and CI-locked;
  the actual replay is **BLOCKED**. `v2_tm2_preflight.py` returns
  `BLOCKED` on `dataset_corpus_binding`, `dataset_present`,
  `cohort_freeze_present` (sandbox restoration items) and
  `OPERATOR_EXPORT_NOT_PERFORMED` (substantive: no actual DEMO broker
  evidence exists and none may be manufactured). Schema-v5 certification
  is fail-closed: it requires independent gross/net totals, complete
  selected economics, complete paired cohort/fill evidence, independent
  deal identity, exact cohort bounds and a fixed settlement cutoff, and
  still adds `INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED` with
  `eligible: false`. No comparative V1/V2 performance result exists.
- [ ] **Next (unblocked):** complete the 99 pending BLS schedule
  verifications when the host is reachable; then run the corrected frozen
  EV experiment without retuning. Restore the replay corpus view and the
  original `cohort-freeze.json` from frozen storage. Prepare the isolated
  V2 DEMO candidate (model identity, versioned config, deterministic
  evidence) without activating broker execution.
- [ ] **Blocked:** actual-DEMO replay and any certified paired claim
  (operator export + independent source authenticity review).

**Checkpoint (2026-12-01):** PR #903 reviewed (no approval, six
deployment blockers); PPI date confirmed; 125/225 event timestamps
independently matched, 99 pending; entry-signal campaign closed negative;
full-cost framework ready; DEMO replay blocked on operator evidence.
V2 remains NOT_RECOMMENDED; no LIVE authority, risk-limit or promotion
change; no profitability claim.

### Push and publication checkpoint (2026-12-01)

- Research branch pushed and the PR #885 head fast-forwarded
  `c60a8fd5..74b5dbe5` (`research/ai-engine-v2-signal-discovery-20261129`);
  mirror branch `research/ai-engine-v2-entry-signal-families-20261201` at
  the same head. Release-review branch pushed:
  `review/pr903-independent-release-review-20261201` @ `2c0f8b47`.
- PR #903 independent release review posted directly:
  https://github.com/Chrix4u/irexpro/pull/903#issuecomment-7297470480
  (no approval; blockers B1–B6 documented).
- PR #885 response to issuecomment-7276912852 posted directly:
  https://github.com/Chrix4u/irexpro/pull/885#issuecomment-7297474783
  (PPI date confirmed; 125/225 timestamps verified, 99 pending; corrected
  EV rerun not authorized; DEMO replay blocked on operator evidence).
- Push credentials are stored only on the research sandbox in a 0600
  file outside the repository and never committed; future milestones
  push immediately after each update.
