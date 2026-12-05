# iRexPro AI Engine V2 — execution backlog

Status: research-only backlog for the V2 Champion–Challenger directive.
Coordinates with `docs/EXECUTION_BACKLOG.md` (release-critical accounting
track; disjoint scope) and PRs #834/#836/#837/#838 (M1 abstention research
chain; V2 consumes their conclusions and adds no duplicate artifacts).

Phase numbering: P0 audit (this branch) → P1 consolidation → P2 evaluation
harness → P3 synthetic campaigns → PI predictive-intelligence research
(2026-11-28 directive; offline, added after E-10's negative results) →
P4 historical replay (blocked) → P5 broker-connected DEMO (blocked on
review) → P6 reporting and decision.
Every item carries an owner-of-record role (research), an acceptance
criterion, and a blocking dependency where applicable. No item modifies
production runtime.

---

## P0 — Audit and architecture (delivered in this branch)

- [x] **P0-1** Full-engine audit, seven categories →
  `AI_ENGINE_V2_AUDIT_FINDINGS_20261127.md`. Acceptance: every finding cites
  real files/numbers; M1 findings inherited by reference, not duplicated.
- [x] **P0-2** Challenger architecture with six DEMO-isolation requirements
  mapped to platform capabilities →
  `AI_ENGINE_V2_CHALLENGER_ARCHITECTURE_20261127.md`. Acceptance: each
  requirement has code-verified capability, enforcement contract, and gap.
- [x] **P0-3** Attribution ledger contract (synthetic) →
  `apps/api/scripts/research/v2-challenger-attribution.cjs` (+ test).
  Acceptance: duplicate tradeId refused; append-only semantics; isolation
  and equivalence assertions; authority restricted to research values.
- [x] **P0-4** Statistical evaluation framework (synthetic) →
  `v2-statistical-evaluation.cjs` (+ test). Acceptance: after-cost endpoint,
  Wilson CIs, Brier/reliability, detection limits, typed refusals
  (`INSUFFICIENT_SAMPLE`, `CLUSTERED_INPUT`); reference values pinned.
- [x] **P0-5** Entry/exit decomposition contract (synthetic) →
  `v2-entry-exit-decomposition.cjs` (+ test). Acceptance: realized R =
  design payoff + exit delta + cost drag; cohort deficit classification;
  missing stop distance = typed refusal, never guessed.
- [x] **P0-6** CI verification of all three suites (api-ci.yml steps).

## P1 — Research consolidation (design work, no runtime changes)

- [x] **P1-0** Engine component map (P1 groundwork, delivered in this
  branch) → `docs/research/AI_ENGINE_V2_COMPONENT_MAP_20261127.md` +
  executable mirror `apps/api/scripts/research/v2-engine-component-map.cjs`
  (+ test, CI-verified). Acceptance: 64 components across 17 families; every
  entry cites a path-verified file, exported artifact and constants with
  line references; audit counts reconciled exactly (4 scorers / 6 reversal
  definitions / 9 reliability gates / 6 calibration layers / 6 exit engines /
  5 prediction families / 6 confidence-floor copies; Python 128-column
  contract verified by execution); CI drift detector re-proves path
  existence and count reconciliation on every run; inventory tampering is a
  typed refusal. Inputs for P1-1..P1-6 (see the map's §10).
- [x] **P1-1** Direction-scorer unification spec (A1): inventory the four
  scorers' feature sets; define the single V2 contract (columns, units,
  missing-value semantics). Delivered →
  `AI_ENGINE_V2_P1_1_DIRECTION_SCORER_UNIFICATION_SPEC_20261127.md` +
  executable mirror
  `apps/api/scripts/research/v2-direction-scorer-contract.cjs` (+ test, CI
  step). Acceptance: signed-off spec doc; no runtime edit. Verified: four
  missing-value rules recorded (SILENT_DEFAULT /
  PARTIAL_DEFAULT_NAN_PROPAGATES / THROW_ON_NON_FINITE /
  ZERO_OR_NEUTRAL_ON_MISSING); weight sums pinned (S1 = 1.00, S2 trend =
  1.00, S4 = 1.00, S3 = 29 unnormalized entries); DS-1 fail-closed
  refusals (`SCORER_INPUT_REQUIRED`, `SCORER_UNSUPPORTED_INSTRUMENT`,
  `SCORER_INPUT_OUT_OF_RANGE`); confidence prohibited as an input; one
  correction to component map §1 (the momentum `?? 0` default lives in S2,
  not S3).
- [x] **P1-2** Reversal-definition unification spec (A2) with a frozen test
  corpus of borderline bars where the six definitions disagree today.
  Delivered → `AI_ENGINE_V2_P1_2_REVERSAL_DEFINITION_UNIFICATION_SPEC_20261127.md`
  + executable mirror
  `apps/api/scripts/research/v2-reversal-definition-contract.cjs` (+ test, CI
  step). Acceptance: disagreement corpus committed as synthetic fixtures.
  Verified: twelve frozen records (`RV-D01`..`RV-D12`), verdicts **computed**
  by faithful predicate mirrors of all six definitions and reconciled
  against committed expectations on every run — 11 disagreement records + 1
  all-reject control (the near-miss corridor), confirmation counts
  R1=5/R2=4/R3=7/R4=5/R5=4/R6=1, 12 distinct verdict+reason patterns;
  six-definition inventory pinned with line references (incl. R2's two
  inline ceilings l.150-151 and the R5/R6 ladders); the unified contract
  **RD-1** (19 columns, five pre-registered gate slots — turn, impulse,
  conviction ≥ DS-1's calibrated probability, net economics floor, regime
  support set — with the failed breakout retired to a recorded stratifier);
  typed refusals `REVERSAL_INPUT_REQUIRED`, `REVERSAL_UNSUPPORTED_INSTRUMENT`,
  `REVERSAL_INPUT_OUT_OF_RANGE`; tampering with inputs, expectations, records
  or definitions is a typed refusal.
- [x] **P1-3** Reliability-layer consolidation spec (A3): one service,
  shared floors, explicit sample-count ladders. Delivered →
  `AI_ENGINE_V2_P1_3_RELIABILITY_CONSOLIDATION_SPEC_20261127.md` +
  executable mirror
  `apps/api/scripts/research/v2-reliability-gate-contract.cjs` (+ test, CI
  step). Acceptance: nine-gate inventory with verified floors and invocation
  sites; one sample ladder (COLD < 3 → SCOUT 3-5 → MEANINGFUL ≥ 6 → cap 20)
  with G4's mature handoff promoted to the ladder rule; one floor set per
  tier taking the strictest observed V1 value; one verdict vocabulary and
  authority gradient (NONE → SHADOW_ONLY → REDUCED → PROVISIONAL → ADVISORY
  → PAPER_FULL → FULL); extraction seams SEAM-1/2/3 defined with
  CI-verified scheduler/collector anchors (the phase-2 §13 runOnce
  requirement); frozen disagreement corpus `RL-D01..RL-D12` (10 divergence
  records + 2 controls, verdicts computed by faithful mirrors and
  reconciled on every run); typed refusals
  (`RELIABILITY_INPUT_REQUIRED`, `RELIABILITY_UNSUPPORTED_SURFACE`,
  `RELIABILITY_INPUT_OUT_OF_RANGE`); tampering with sources, corpus or
  statistics is a typed refusal (21-test suite). Verified: floors span
  3→20 samples and PF 0.75→2.0 across the nine gates; the composition veto
  covers 2 of G1's ten failure reasons (corpus RL-D07); the advisory
  overlay multiplies risk to a 0.2 floor and can never veto. Integration
  note (2026-11-28): recovered from
  `research/ai-engine-v2-p1-3-reliability-20261127` @ `cff28862`, stacked on
  the P1-0.5 engine-map extension @ `31c4e862`; cherry-picked post
  main-sync `ce447f47` with CI/backlog conflict resolution; contract content
  byte-preserved; 21/21 tests green on the synced baseline. P1-0.5 extension
  (`AI_ENGINE_V2_EXECUTION_BACKLOG_EXTENSION_20261127.md` +
  `AI_ENGINE_V2_COMPONENT_MAP_PHASE2_20261127.md` + phase-2 map mirror, 14/14
  tests green) integrated in the same recovery series.
- [x] **P1-4** Calibration-service consolidation spec (A4/B4) including the
  pre-outcome prediction registration format (V2-7 scoreboard). Delivered →
  `AI_ENGINE_V2_P1_4_CALIBRATION_CONSOLIDATION_SPEC_20261127.md` +
  executable mirror
  `apps/api/scripts/research/v2-calibration-contract.cjs` (+ test, CI
  step). Acceptance: six layers + two auxiliaries and five families pinned
  with path-verified constants (13 anchors re-proven on every run); frozen
  corpus `CL-D01..CL-D12` (10 divergence records + 2 controls, 7 disposition
  conflicts, 2 within-layer splits, 12 distinct patterns) computed by
  faithful mirrors and reconciled on every run; unified contract CAL-1 (one
  evidence ladder, one sample ladder COLD/SCOUT/AUTHORITATIVE/MATURE, one
  Bayesian blend prior 8, one maturity vocabulary, one authority gradient);
  CAL-2 append-only pre-outcome scoreboard with retrodiction and duplicate
  refusal, P4 excluded; typed refusals
  (`CALIBRATION_INPUT_REQUIRED`, `CALIBRATION_UNSUPPORTED_SURFACE`,
  `CALIBRATION_INPUT_OUT_OF_RANGE`, `CALIBRATION_CONTRACT_TAMPERED`,
  `CALIBRATION_PATH_DRIFT`). Integration note (2026-11-28): recovered from
  `research/ai-engine-v2-p1-4-calibration-20261127` @ `f97bb7e9` (stacked on
  P1-3 @ `cff28862` and the P1-0.5 extension @ `31c4e862`), cherry-picked
  post main-sync `ce447f47` with CI/backlog conflict resolution; contract
  content byte-preserved.
- [x] **P1-5** Exit-specification consolidation spec (A7/G1): parameterized
  retention/force-close policy; document the four current divergent
  implementations as the comparison baseline; no constants changed.
  Delivered 2026-11-28 (post-sync with main `ce447f47`) →
  `AI_ENGINE_V2_P1_5_EXIT_INTELLIGENCE_UNIFICATION_SPEC_20261128.md` +
  executable mirror
  `apps/api/scripts/research/v2-exit-intelligence-contract.cjs` (+ test,
  CI step). Verified: six-engine inventory path-verified with byte-exact
  constants (X1 ladder + route arms + M1 rescue, X2 tiered retention +
  0.91 overlay, X4 guard 5/7min/-0.4R, X5 unprotected band); X3/X6
  recorded as EVALUATION_BASED divergences (typed refusals, never
  emulated); EI-1 unified schema with 16 typed refusals; frozen champion
  baseline (1.1xATR/5pips/1.6R geometry, no ladder); pre-registered
  challenger preset (X1 ladder + X4 guard + 288-bar time stop).
- [x] **P1-6** Dead-code removal list (A6, A9, D4) — proposal only, staged
  for a separately reviewable cleanup PR (never mixed with research docs).
  Delivered 2026-11-28 →
  `AI_ENGINE_V2_P1_6_REDUNDANT_CODE_INVENTORY_20261128.md` +
  executable scanner
  `apps/api/scripts/research/v2-redundant-code-inventory.cjs` (+ test,
  CI step). Verified: all five pinned A6 files reproduce (plus the
  transitive v75 case), the A9 shim and the D4 0.2-constant group
  reconcile; 45 duplicate-constant groups, 459 unused-export candidates
  and 0 token-level near-duplicate pairs recorded as the removal-list
  proposal.

## P2R — Runnable engine and offline evaluation (extension of P2,
delivered 2026-11-28 on this branch)

Directive extension: the backlog now explicitly requires a RUNNABLE,
isolated V2 intelligence engine — not only architecture documents and
predicate mirrors — plus the complete offline evaluation stack:

- [x] **E-1** Runnable isolated V2 intelligence engine →
  `v2-intelligence-engine.cjs` (+ tests). Acceptance: champion mirror
  (S1 composite byte-exact, frozen hash canary) + challenger policy
  (confidence floor, RD-1-shaped reversal gate, EI-1 exits,
  risk-fraction sizing, V2-7 pre-outcome probability registration);
  research authority only.
- [x] **E-2** Deterministic synthetic market generator (P2-1) →
  `v2-synthetic-market.cjs`. Acceptance: planted drift recovered within
  3 sigma on 20k-bar paths (pinned).
- [x] **E-3** Paired-engine simulator (P2-2) →
  `v2-paired-engine-simulator.cjs`. Acceptance: identical paths and
  costs for both engines; ledger identity exact; equity reconciles to
  settled nets to 1e-9; exit reasons attributed per EI-1.
- [x] **E-4** Attribution-ledger persistence (P2-3) → JSONL export/import
  in `v2-offline-evaluation-harness.cjs`. Acceptance: round-trip
  integrity proof; tamper detection.
- [x] **E-5** Offline evaluation harness computing the seven metric
  families (entry discrimination, confidence calibration, reversal
  detection, exit efficiency, profit retention, cost-adjusted
  expectancy, drawdown) → `v2-offline-evaluation-harness.cjs`.
- [x] **E-6** Comparative performance dashboard (P2-4, R6) →
  `v2-comparative-dashboard.cjs`. Acceptance: read-only projection of
  the ledger (single code path), self-contained HTML.
- [x] **E-7** V1 broker-confirmed evidence window →
  `v2-broker-evidence-window.cjs` + committed statement fixture.
  Acceptance: four-way reconciliation (net total, balance chain,
  realized match, duplicate guard) on the sanitized real statement
  (broker identifiers replaced with synthetic sequence IDs; every economic
  field byte-identical to the operator upload — sanitization record:
  `AI_ENGINE_V2_SENSITIVE_DATA_REMEDIATION_20261128.md`).
- [x] **E-8** Isolated DEMO evaluation environment for independent
  review → `v2-demo-evaluation-environment.cjs` +
  `v2-demo-evaluation-run.cjs`. Acceptance: fail-closed R1/R2/R4
  assembly; byte-identical reruns; artifact hashes printed.
- [x] **E-9** Campaigns P3-1..P3-3 (executed by the harness):
  null false-positive calibration (1,000-replay runs via CLI;
  200-replay artifact committed), known-edge detection power
  (binormal planting, recovered within stated uncertainty),
  exit-dominance attribution (>= 0.90 both controlled arms).
- [x] **E-10** Full 1,000+-replay null and edge campaigns; multi-instrument
  campaigns; walk-forward variant of the paired simulator. Delivered
  2026-11-28 → `v2-e10-campaign.cjs` + `v2-ablation-campaign.cjs` + CLI
  `v2-e10-run.cjs` (+ tests, CI steps); full-scale artifact committed under
  `runs/v2-e10-campaign-20261128/` (SHA-256 recorded). Verified: null
  campaign 1,000 replays — FP champion 0 / challenger 0 / paired 0.01
  (≤ nominal 5%); known-edge 1,000 trials per target — planted 0.55 →
  measured 0.5511, detection 0.820; planted 0.60 → measured 0.6010,
  detection 0.802 (predicted power 0.8); multi-instrument matrix EURUSD +
  GBPUSD × {TREND_REGIMES, EDGE_ZERO, REVERSION, PLANTED_DRIFT} at 250
  replays per cell (2,000 paired replays) with normal-approximation 95%
  intervals and typed refusals below 30 replays; chronological walk-forward
  variant (7,200 bars, 6 folds, both instruments; per-fold deltas and
  cumulative curves; nothing re-fitted — temporal-stability semantics
  documented). Controlled offline ablations (seed family 43xxxxx, disjoint
  from E-10 families 41/45 and the untouched final held-out family 47xxxxx):
  winner-truncation retention arms (tighter / frozen / looser / no-ladder),
  turnover arms (entry gate 0.50/0.60/0.70/0.80, confidence floor
  0.45/0.55/0.65), cost-drag arms (0.5×/1×/1.5×/2×) — 15 arms × 250 replays.
  **Honest results (negative, reported as-is)**: challenger after-cost net
  expectancy is negative in every matrix cell (−0.248 … −0.391 R/trade);
  paired delta favors the challenger only on REVERSION cells (+0.016 /
  +0.019) and disfavors it on TREND/EDGE_ZERO/PLANTED_DRIFT (up to
  −0.092); every walk-forward fold for both instruments shows a negative
  cumulative paired delta (EURUSD −148.4 R, GBPUSD −116.0 R); ablations
  show net expectancy flat in the entry gate (−0.299…−0.300) and dominated
  by transaction-cost drag (−0.245 → −0.408 R/trade as costs scale 0.5× →
  2×). No arm is promoted; the frozen pre-registered preset/policy is
  unchanged.
- [x] **E-10m** Evaluation-methodology corrections (independent review,
  2026-11-28) — delivered in `v2-offline-evaluation-harness.cjs` +
  dashboard + tests: (a) reversal evaluation with strict one-to-one
  event matching (repeated observations of an already-matched reversal
  are counted as repeated, NOT as new true positives; false alarms vs
  repeated observations distinguished; precision = TP/events, recall =
  TP/points, median detection latency reported); (b) entry intelligence
  evaluated on COMMON prediction opportunities with IDENTICAL outcome
  definitions (fixed-horizon forward return sign on the both-registered
  grid — exit-policy-free), with challenger-abstention selectivity
  (taken vs abstained win rates, Newcombe CI); the settled-trade AUC is
  retained but explicitly labeled exit-confounded secondary; (c) faithful
  V1 comparison semantics: campaign outputs and dashboard now carry
  `SIMPLIFIED_S1_MIRROR` labeling stating the paired campaign is NOT the
  complete deployed V1 Champion, and the only actual-V1 datum is the
  broker-confirmed evidence window.

## P2 — Evaluation harness (offline, synthetic)

- [x] **P2-1** Deterministic synthetic market generator (bar paths with
  known planted edge, zero edge, and adverse-selection scenarios) for
  campaign rehearsals. Acceptance: planted parameters recovered by the
  framework within stated uncertainty. Delivered → E-2 above.
- [x] **P2-2** Paired-engine simulation harness: Champion-shaped and
  Challenger-shaped policies evaluated on identical synthetic paths with
  identical costs. Acceptance: paired deltas have correct coverage in
  Monte-Carlo rehearsal. Delivered → E-3 above (+ E-10 multi-instrument
  matrix coverage with 95% intervals; walk-forward variant E-10).
- [x] **P2-3** Attribution-ledger persistence adapter (research DB sandbox
  or file export — no production DB). Acceptance: round-trip integrity
  tests. Delivered → E-4 above.
- [x] **P2-4** Comparative dashboard read-only projection prototype on the
  synthetic ledger (R6). Acceptance: projection cannot diverge from ledger
  (single code path). Delivered → E-6 above.

## P3 — Synthetic campaigns

- [x] **P3-1** Null-discrimination campaign: verify the framework detects
  "no entry edge" at honest rates (false-positive rate ≤ nominal) across
  ≥1,000 replays. Acceptance: size/level calibration report. Delivered →
  E-9 + E-10 (1,000-replay null campaign: FP champion 0, challenger 0,
  paired 0.01).
- [x] **P3-2** Known-edge detection campaign: planted AUC 0.55/0.60 edges
  detected at the pre-registered power. Acceptance: detection-power table
  matches Hanley–McNeil predictions. Delivered → E-9 + E-10 (1,000 trials
  per target: detection 0.820 / 0.802 vs predicted 0.80).
- [x] **P3-3** Exit-dominance campaign: planted win-truncation and
  loss-extension scenarios; decomposition must attribute ≥90% of planted
  deficit to the correct channel. Acceptance: attribution accuracy report.
  Delivered → E-9 (attribution share ≥ 0.9091 both controlled arms) +
  ablation campaign E-10 (retention arms with uncertainty).

## PI — Predictive intelligence research phase (directive 2026-11-28)

Directive basis: the E-10 evaluation results demonstrate that threshold
adjustments and exit-policy tuning alone do not establish predictive
advantage — all eight tested market-condition cells remain negative after
costs. This phase therefore researches INDEPENDENT predictive models on
chronological, leakage-controlled datasets, compares classical /
gradient-boosted / temporal candidate classes on COMMON prediction
opportunities (including rejected opportunities) with IDENTICAL outcome
definitions, and separates direction-prediction quality from exit-policy
quality, position sizing and transaction-cost effects. Anti-goal
(explicit): additional confidence gates or reduced trading frequency are
NOT a substitute for improved intelligence — improvement claims require
prediction-quality gains on the full common grid, never abstention
artifacts.

- [x] **PI-0** Preserve the current V2 generation as the immutable
  research baseline → `v2-baseline-freeze.cjs` (+ test). Generation
  `V2-G1` pinned at `559d4d06` with SHA-256 of the six core runnable
  artifacts; in-place drift is a typed refusal (`BASELINE_TAMPERED`).
  Acceptance: freeze verified on every run; fingerprint stable.
- [x] **PI-1** Secure historical-data ingestion contract (schema
  validation, chronological ordering, duplicate refusal, OHLC sanity,
  multi-timeframe aggregation with strict closed-bar no-future-peek
  semantics). Delivered → `v2-historical-data-contract.cjs` (+ test, CI
  step). Verified: six symbols, five timeframes, typed refusals on every
  malformed ingestion class; raw broker records refused at the boundary
  (`DATA_PROVENANCE_REFUSED`) — synthetic fixtures and future
  operator-authorized exports only; trailing-partial-bucket protection
  and interior gap accounting; `closedBarAt` provably uses only bars
  whose window closed at or before the decision time.
- [x] **PI-2** Synthetic multi-symbol multi-timeframe fixtures. Delivered
  → `v2-pi-market-fixtures.cjs` (+ test, CI step). Verified: M1 base
  aggregated through the PI-1 contract into M5/M15/H1/H4 for EURUSD,
  GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF; PI_NULL zero-edge rate ≈ 0.5;
  PI_PLANTED_CONTINUATION conditional calm-momentum edge with measured
  continuation rate at triggers 0.5576 (planted 0.56) and
  non-overlapping trigger windows; PI_TREND_REGIMES episode ground
  truth; PI_REVERSION OU pull. Fully synthetic, seeded, deterministic.
- [x] **PI-3** Common prediction-opportunity dataset builder. Delivered
  → `v2-prediction-dataset.cjs` (+ test, CI step). Verified: FULL common
  grid including rejected opportunities (abstention never shrinks the
  denominator); identical fixed-horizon outcome definitions computed by
  one code path; M1/M5/M15/H1/H4 context features from closed bars only
  (mutation-test proof); decision spacing equals label horizon
  (non-overlapping outcomes); chronological walk-forward splits with
  purge + embargo; 20% held-out preserved against tuning; train-only
  scaler.
- [x] **PI-4** Candidate model classes. Delivered → `v2-pi-models.cjs`
  (+ test, CI step). Verified: classical (prior, L2 logistic,
  closed-form ridge), temporal (recency-weighted logistic with flip
  adaptation; AR(p) with coefficient recovery), boosted shallow stumps
  (small/large tiers; nonlinear-interval advantage over logistic);
  fixed-threshold regime classifier; deterministic fits with parameter
  counts recorded for the complexity-vs-value comparison.
- [x] **PI-5** Unified evaluation campaign. Delivered →
  `v2-pi-campaign.cjs` + CLI `v2-pi-run.cjs` (+ test, CI step) +
  committed full-scale artifact `runs/v2-pi-campaign-20261128/`
  (SHA-256 recorded). Verified: null FP control CONTROLLED (direction
  task, Bonferroni family-wise, 0 rejections; continuation/reversal
  labels excluded as partially tautological); planted-edge sensitivity
  recovered (null direction AUC 0.4967 vs planted 0.5341, z = 4.07;
  fixture rate 0.5576); complexity-vs-value table (stumps-100 buys
  nothing over the 13-parameter logistic; AR(5) matches larger
  regression models); Layer A on the FULL grid strictly separated from
  Layer B (one identical standardized fixed-horizon policy,
  train-derived thresholds).
- [x] **PI-6** Research design + results documentation. Delivered →
  `AI_ENGINE_V2_PI_RESEARCH_DESIGN_20261128.md`: directive mapping,
  privacy compliance (synthetic fixtures only; original evidence
  preserved offline; no squash-merge/history rewrite/broker
  provisioning), layer semantics, methodology corrections found during
  the first full-scale run (tautological labels; family-wise FP
  control; planted-edge detection task; H4 vol degeneracy fix), honest
  results, red lines.
- [x] **PI-7** CI steps for every new suite (6 added; 26 V2 research
  steps total); deterministic run artifacts committed under `runs/` with
  SHA-256 recorded (`448b3132…`).
- [x] **PI-8** Held-out final report (single evaluation on the preserved
  held-out dataset; nothing tuned there) and the pre-registered decision
  gate: NOT_RECOMMENDED — C3 (real-data evaluation) unmet on synthetic
  fixtures; the single C1+C2 pass (ridge expected-return on the
  planted-regimes cell) is a sensitivity-validation artifact, not a
  recommendation. No profitability claim from synthetic results.
- [x] **PI-9** Operator-blocked items recorded (unchanged): the authorized
  private historical export (P4) and any broker provisioning (P5) remain
  outside this phase; V2 stays research-only with no LIVE authority.

## RH — Real historical market intelligence phase (directive 2026-11-28)

Milestone: independently reproducible performance on genuine unseen
historical market data — not another synthetic-only campaign. Sources are
legitimately free public market data (HistData.com Generic ASCII ticks;
Dukascopy public datafeed was probed and answered 503); the operator's
private broker-account records are NOT used (no specific authorization),
never uploaded, and real account evidence stays offline.

- [x] **RH-1** Audit of the existing historical market-data infrastructure:
  delivered — `collect_dukascopy.py` (13/13 tests), `import_histdata_ticks.py`
  + `m1_materialized_cache.py` + `multitimeframe_corpus.py` (29/29), the
  PI-1 Node ingestion contract reused for aggregation; 42/42 infra tests
  green with zero code changes (research-env deps installed only). Record:
  `AI_ENGINE_V2_RH_DATA_PROVENANCE_20261128.md` §2.
- [x] **RH-2** Inventory of previously acquired market datasets: documented
  conclusion — NONE previously acquired in this environment; broker
  statements are account evidence, not market data. Record §3.
- [x] **RH-3** Acquisition of legitimate free tick history for all six pairs:
  HistData.com Generic ASCII tick ZIPs, 6 pairs × 12 complete months
  (2025-11 .. 2026-10), 72 archives, SHA-256 fetch log; Dukascopy datafeed
  probed (503) and recorded; pre-clean dropped 353 crossed-quote ticks of
  ~123.5M (0.0003%) with documented provenance; imported via the in-repo
  importer → 2,217,622 canonical M1 bars. Record §4.
- [x] **RH-4** M1, M5, M15, H1, H4 research datasets with strict
  closed-candle and anti-lookahead controls: delivered →
  `v2-rh-data-loader.cjs` (+6 tests, CI step) — month-file chronology and
  overlap refusals, minute alignment, PI-1-contract ingestion with
  PUBLIC_MARKET_DATA provenance (contract extended), full-window-only
  aggregates, measured real spreads per symbol. The real data stays
  offline; only synthetic inputs appear in tests.
- [x] **RH-5** Chronological partitions: delivered in `v2-rh-campaign.cjs`
  (+4 tests, CI step) — dev (2025-11 .. 2026-06, 24,416 rows) / validation
  (2026-07 .. 08, 6,336) / untouched test (2026-09 .. 10, 6,317), sealed
  from all tuning: thresholds and fits frozen on dev+val before the single
  test read.
- [x] **RH-6** Candidate evaluation on the common prediction grid against
  simple statistical baselines: delivered — PI-4 families reused (prior,
  logistic-L2, recency logistic, stumps 25/100, ridge, AR(5), regression
  stumps) on the identical fixed-horizon outcome definitions; vol-expansion
  regime task added (pure forward 24h outcome); unsuccessful v-series
  families NOT repeated — failure analysis delivered →
  `AI_ENGINE_V2_RH_FAILURE_ANALYSIS_20261128.md` (8 documented failure
  mechanisms; registered new hypothesis + reuse gate for any future
  family).
- [x] **RH-7** Realistic after-cost evaluation with real measured spreads:
  delivered → full-scale campaign
  `runs/v2-rh-campaign-20261128/rh-results.json` (file SHA-256 `f2f4dfcf…`,
  deterministic rerun verified byte-identical). Honest results: direction
  AUC on untouched test — logistic 0.5182 (z 2.50; family-wise candidate),
  others ≤0.51; vol-expansion AUC ≈ 0.60 (robust, non-directional);
  ridge IC +0.031; Layer B after-cost — logistic 173 trades +0.26R/trade
  CI95 [−0.14, +0.66] (NOT significant); high-commission sensitivity same
  conclusion; per-symbol heterogeneity disclosed; calibration
  Brier-skill +0.0011/ECE 0.008. **Gate NOT_RECOMMENDED** — no candidate
  has statistically credible positive after-cost expectancy. Doc:
  `AI_ENGINE_V2_RH_REAL_DATA_RESULTS_20261128.md`.
- [x] **RH-8** Failure analysis: why previously developed iRexPro models
  failed to generalize — delivered (see RH-6) with code-grounded mechanisms
  (multiple-comparisons treadmill D2, validation contamination D1, holdout
  re-purposing, unreproducible state A6, exit-policy confounding A7, cost
  optimism, tiny samples, correlated selection) and the registered new
  hypothesis that gated this campaign.
- [x] **RH-9** Completion of the removal of original broker financial
  values and statement provenance: delivered — statement-09 fixture REMOVED
  and replaced by the deterministic synthetic structure-preserving
  statement (generator + byte-identical pin); pepperstone fingerprints
  corpus replaced by the synthetic 424-row corpus (generator + byte-identical
  pin); parser/tests/docs de-provenanced and re-pinned; demo-evaluation run
  artifacts regenerated; e10/pi frozen artifacts audited (no account values;
  live-code labels corrected; artifacts left byte-intact per the V2-G1
  freeze — recorded as the V2-G2 documented generation succession);
  originals preserved offline. Record:
  `AI_ENGINE_V2_SENSITIVE_DATA_REMEDIATION_20261128.md` §6/§7.
- [x] **RH-10** Reproducibility maintained end-to-end: deterministic
  scripts, 291/291 research tests + 22/22 statement suites green, committed
  run artifacts with SHA-256, 6 phase commits, this backlog checkpoint,
  WORKLOG updated.

## P4 — Historical replay (BLOCKED: data authorization)

Blocked on the separately authorized anonymized per-trade exports
(audit C11: the 192-trade dataset is not in the repo; per-trade R
multiples exist only in production tables out of research reach).

- [ ] **P4-0** Documented absence + data request (this branch documents it;
  the operator must authorize the export).
- [ ] **P4-1** Provenance/chronology verification of the export (decision
  linkage, policy version, as-of discipline) per PR #834's contract.
- [ ] **P4-2** Entry-vs-exit decomposition on real per-trade R multiples
  (G1 split: win truncation / loss extension / cost drag).
- [ ] **P4-3** Calibration backtest of the single V2 probability contract
  (out-of-sample Brier/reliability, route-stratified).
- [ ] **P4-4** Historical replay report — explicitly labeled preliminary.

## P5 — Broker-connected DEMO (BLOCKED: independent review + provisioning)

Gate: architecture review checklist (architecture doc §6) fully signed off
before the first broker-connected minute.

- [ ] **P5-1** Owner provisions two isolated Pepperstone cTrader DEMO
  accounts (R1); connection ids registered.
- [ ] **P5-2** V2 identity registry declared (R2); generations frozen.
- [ ] **P5-3** Equivalence verification run (R4) and recorded.
- [ ] **P5-4** Campaign pre-registration: primary endpoint (after-cost net
  expectancy in R with interval), cluster unit, stopping rule, detection
  limit, family count = 1. Frozen before first trade.
- [ ] **P5-5** Simultaneous run under identical conditions; brake
  semantics identical (F3); attribution ledger live; dashboard projection
  on.
- [ ] **P5-6** Interim reports at pre-declared checkpoints only; no ad-hoc
  peeking; every peek disclosed in the final report.

## P6 — Reporting and decision

- [ ] **P6-1** Final comparative report: broker-confirmed after-cost
  outcomes, uncertainty, calibration, entry/exit separation, all
  pre-registered analyses + disclosed deviations.
- [ ] **P6-2** Go/no-go recommendation for V2 with explicit statistical
  basis, or documented null result. No production-readiness claim from
  retrospective performance.

## Standing constraints (every phase)

- V1 Champion untouched; no production credentials/DB/broker access; no LIVE
  activation; no deployment; deployment hold intact.
- No private datasets in the public repo; synthetic fixtures only in-repo.
- Coordinate with #834/#836/#837/#838 (M1 chain: when it merges, retarget
  V2 artifacts referencing it); PR #818 stays stacked on #810 as before.
- All V2 artifacts carry research-only authority semantics
  (`executionAuthority: NONE`).
