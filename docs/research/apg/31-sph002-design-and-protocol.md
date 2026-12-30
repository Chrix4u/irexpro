# IREX-SPH-002 — Selective Intelligent Profit Harvester: design and pre-registered qualification protocol

**Status:** PRE-REGISTERED DESIGN (SHADOW research only; no runtime code in
this PR; no execution authority) · **Date:** 2026-12-30 · **Supersedes
nothing:** SPH-001 remains NOT QUALIFIED (doc 29); this is a fundamentally
different challenger, not a retune. **Protocol freeze:** the gates in §5 are
frozen at commit time — no parameter, threshold, window or gate may change
after the first EVAL run.

## 1. Why SPH-002 is not SPH-001 retuned

SPH-001's post-mortem (doc 29 §5) identified the mechanism of its failure:
a **universal armature**. Once net HWM crossed a small activation threshold,
the retention floor applied to every position, so 82–85% of SPH exits fired
BEFORE the path peak — it systematically converted winners into small
realized gains and paid the exit cost for the privilege. Even the
surrender-minimizing corner of the pre-registered grid (actR=0.25,
ret0=0.9) failed expectancy out-of-sample (G1 −0.0384R, G5 sign flip).
Lowering/raising thresholds inside that family cannot fix a policy that
decides to harvest from *profit existence* rather than from *evidence that
the profitable phase has ended*.

SPH-002 inverts the decision: **harvesting is off by default and turns on
only when the expected value of holding has fallen below the expected value
of exiting.** The inputs to that comparison are (a) calibrated continuation
and recovery probabilities, (b) an explicit genuine-reversal versus
recoverable-pullback discriminator, (c) dynamic retention that tightens
only as continuation probability falls, and (d) intraminute profit
deterioration that SPH-001 could not see (it decided on M1 closes only).

## 2. Decision mechanism

### 2.1 State features (all normalized: R = initial risk, ATR = 15-minute
ATR at entry, cost = round-trip cost in R)

Post-activation state vector, evaluated once per closed M1 bar (replay) and
once per protection-loop mark (forward SHADOW):

| Feature | Definition | Replay proxy |
| --- | --- | --- |
| `netHwmR` | net (cost-adjusted) high-water mark in R | exact |
| `ddR`, `ddAtr` | drawdown from net HWM in R and in ATR units | exact |
| `adverseRun` | consecutive adverse M1 closes since HWM | exact |
| `bodyPressure` | signed M1 body/range average, last 3 bars | exact |
| `m5AlignRetained` | M5 alignment still agrees with position direction (same feature family the admission path computes) | exact |
| `minutesSinceHwm` | time since the HWM mark | exact |
| `distToTargetR` | remaining distance to original target in R | exact |
| `intraminuteDeterioration` | adverse mark velocity: pips/minute of adverse movement over the last 60 s of broker marks; plus `withinBarGiveback` = (bar high − close)/bar range | **forward-only exact; replay uses the M1 (high−close)/range proxy — disclosed** |
| `favorableMarkGap` | seconds since last favorable broker mark | forward-only; replay proxy: bars since last favorable close |

### 2.2 Calibrated probabilities (trained on DEV only, before any holdout)

* **P_cont(state)** — probability the path makes a NEW net HWM at least
  δR above the current one before the position exits (δ pre-registered in
  the grid, §5.2).
* **E_gain(state)** — expected size of that new-HWM increment.
* **E_surr(state)** — expected further giveback before exit conditional on
  NO new HWM.

Models: logistic regression (primary, for auditability) and gradient-boosted
trees (secondary, for capacity check) over §2.1 features, trained on DEV
lifecycles only, with day-clustered cross-validation; calibration
(Isotonic) checked on DEV folds. No model may be retrained after the first
EVAL1 touch.

### 2.3 The exit rule (EV-gated, reversal-evidenced)

Harvest (CLOSE_FULL recommendation, SHADOW only) requires ALL of:

1. **Armature:** `netHwmR ≥ actR` (grid) — positions that never reached
   meaningful net profit are untouched (the doc-30 USDCAD class: peaks
   ≤1.7 pips are an *entry* problem; SPH-002 explicitly does not arm there).
2. **EV condition:** `P_cont × E_gain − E_surr × (1 − P_cont) < −κ × cost`
   (κ grid) — expected net value of holding is materially negative.
3. **Reversal evidence (the genuine-reversal vs recoverable-pullback
   discriminator):** `adverseRun ≥ k` AND `ddAtr ≥ θ` AND
   `bodyPressure < 0` (or, in forward mode, `intraminuteDeterioration`
   above its volatility-scaled band). A shallow retrace inside the noise
   band with M5 alignment retained (`ddAtr < θ` or `m5AlignRetained`) is
   treated as a **recoverable pullback**: the EV condition may not fire and
   the retention floor deliberately stays loose — this is the structural
   protection for large winners that SPH-001 lacked.
4. **Dynamic retention floor (backstop, not trigger):**
   `floorR = retBase × netHwmR × g(P_cont)` where `g` is decreasing in
   P_cont (grid over two shapes: linear and piecewise). The floor can only
   TIGHTEN as P_cont falls; it never triggers an exit by itself unless the
   EV and reversal conditions also hold. A floor breach without reversal
   evidence records a `FLOOR_WATCH` evidence row, not an exit.

### 2.4 Cooperation with APG, ATI, C15, F6B

* SPH-002 runs as a **SHADOW observer** (same containment contract as
  SPH-001: look-ahead-only registration, append-only ledger, restart-safe,
  mode-gated, never awaited by the protection loop). It records; it never
  executes.
* **Never-earlier-than-C15 — replay composition (absolute by
  construction):** in replay composition, an SPH-002 exit that would fire
  before the qualified C15 trail on the same lifecycle is recorded as
  `PRE_C15` and suppressed — the deployed qualified baseline's protection
  timing is respected exactly. In replay, SPH-002 therefore never precedes
  C15 on any jointly-exited lifecycle; the rate is 0% by construction and
  is reported as such (a nonzero replay rate would be a replay bug).
* **Never-earlier-than-C15 — forward SHADOW evidence (bounded clock
  asynchrony):** the forward EVAL2 cohort records SPH-002 and C15 evidence
  INDEPENDENTLY (SPH-002 decides on protection-loop broker marks; C15
  confirms on M1 closes), so same-minute ordering can be asynchronous. G7′
  (§5.3) therefore permits at most 5% of jointly-exited lifecycles where
  SPH-002's recommendation timestamp strictly precedes C15's terminal
  confirmation — the allowance absorbs mark-vs-close clock asynchrony, not
  genuine timing aggressiveness. "Before" means recommendation timestamp <
  C15 terminal timestamp on the same lifecycle; "jointly-exited" means both
  policies exited that lifecycle (independently recorded) rather than one
  timing out at horizon.
* APG guardian recommendations, ATI family decisions (now observable on
  LIVE after PR #1105) and F6B terminals are recorded in the same evidence
  stream so the **combination matrix** (A / A+SPH-002 / A+C15 / A+F6B /
  A+SPH-002+C15 / A+SPH-002+F6B, first-signal arbitration semantics per
  doc 28 §2 — still research, not a runtime arbiter) can be evaluated on
  fresh data exactly as doc 29 did on consumed data.
* ATI's early adverse-thesis evidence (doc 30 §4) is an INPUT candidate for
  future entry-side work; SPH-002 stays exit-side.

## 3. What each WS-004 investigation question maps to

| Question | Mechanism |
| --- | --- |
| Genuine trend reversals vs recoverable pullbacks | §2.3 condition 3 (explicit discriminator; pullbacks suppress the EV exit) |
| Dynamic profit retention adapted to market conditions | §2.3 condition 4 (P_cont- and volatility-scaled floor; ATR-normalized) |
| Tick-level and intraminute profit deterioration | §2.1 `intraminuteDeterioration`, `favorableMarkGap`, `withinBarGiveback` (forward-exact; replay proxy disclosed) |
| Continuation probability and recovery probability | §2.2 P_cont / E_gain / E_surr |
| Expected additional profit vs expected profit surrender | §2.3 condition 2 (the EV inequality IS the decision) |
| Cooperation with APG, ATI, C15, F6B | §2.4 |
| Early protection without sacrificing larger winners | armature + EV gate + pullback suppression + the G-WP protocol gate (§5.3) |

## 4. Data windows (honest audit, 2026-12-30)

| Window | Status | Use |
| --- | --- | --- |
| 2026-10-05 .. 2026-11-27 | consumed (SPH-001 DEV+EVAL1; earlier studies) | **DEV only** — calibration, model training, grid selection |
| 2026-11-30 .. 2026-12-23 | consumed (SPH-001 EVAL2) | **EVAL1 — reported dry-run cohort**: every metric computed and reported, but no selection, no gate and no abort ever reads it (§5.3); its consumption by SPH-001 is the disclosed reason |
| 2026-12-24 | consumed (APG-004 final set) | excluded |
| 2026-12-25 .. 2026-12-27 | untouched but ≈1 tradeable day (holiday Friday + weekend) | excluded as unusable; disclosed |
| 2026-12-28 + | **F6B fresh window (doc 19) — untouched, reserved** | **excluded from SPH-002 replay**; SPH-002's forward SHADOW observer may run during this period only because it is passive (no collection-regime change; the PR #1105 minute-aligned pass is already disclosed as its own cohort) |
| forward, from SPH-002 SHADOW deployment | fresh by construction | **EVAL2 — the one-shot gate cohort** (≥150 lifecycles AND ≥20 trading days after the observer is live; market minutes SPH-002 never saw during design) |

The F6B forward evaluation is not interrupted, modified or read by this
protocol.

## 5. Pre-registered qualification protocol (FROZEN)

### 5.1 Baselines

A (deployed), C15, C15R, F6B, F3B, E1 from the pinned engine
(`apg-replay-v2.ts` v2.2.0, frozen C15R k-map) at cost scales 1× and 2×,
consumed as outcome rows (zero porting drift, doc 28 §3 semantics: broker
barriers first, close-decided exits fill at next-bar open, identical exit
costs).

### 5.2 Grid (selection on DEV only, day-clustered)

`actR ∈ {0.3, 0.5, 0.8}` × `δ (new-HWM increment) ∈ {0.15R, 0.3R}` ×
`κ (EV strictness) ∈ {0.5, 1.0, 1.5}` × `retBase ∈ {0.5, 0.65, 0.8}` ×
`g-shape ∈ {linear, piecewise}` × `reversal gate (k, θ) ∈ {(3, 0.8),
(4, 1.2), (5, 1.6)}` = 324 configs, all evaluated on DEV.

**Selection rule (deliberately opposite to SPH-001's):** among configs
whose DEV mean Δ vs A is within 1 SE of the best, select the one with the
**HIGHEST winner-preservation score** (mean realized R on DEV trades whose
path peak ≥ 2R), i.e. the least early-exit-introducing eligible config.
SPH-001's tie-break maximized surrender-reduction and thereby selected the
most aggressive harvester; SPH-002 pre-commits to the conservative corner.

### 5.3 Gates (one-shot on EVAL2; EVAL1 is a reported dry-run, not a gate)

**EVAL1's role, unambiguous:** EVAL1 (the consumed 2026-11-30..12-23
window) is a REPORTED DRY-RUN cohort. Every EVAL1 metric is computed and
reported for transparency, but **no gate — primary or secondary — is
evaluated on EVAL1**, and no abort or halt of any kind fires from an EVAL1
result. EVAL1 was SPH-001's EVAL2 holdout; its information about SPH-002
is weakened by consumption and gating on it would be pseudo-validation.
Pseudo-validation is exactly what G5′ exists to prevent: G5′'s sign-flip
check is therefore evaluated on the true holdout transition **DEV →
EVAL2**, the same cohort every other gate uses.

| Gate | Rule | Failure disposition |
| --- | --- | --- |
| **G1′ expectancy** | EVAL2 mean Δ vs A > 0 AND day-clustered 95% CI excludes 0 | primary — fail ⇒ NOT QUALIFIED |
| **G2′ cost robustness** | mean Δ > 0 at 2× costs on EVAL2 | primary |
| **G3′ risk-adjusted** | PF ≥ A's; MDD ≤ A's + 0.25R | primary |
| **G-WP winner preservation** | on trades with path peak ≥ 2R: mean realized R degradation vs A ≤ 0.05R AND realized-≥2R count ratio ≥ 0.95 (EVAL2, 1× and 2×) | **primary — the anti-SPH-001 gate** |
| **G4′ incident class** | surrendered trades (peak ≥ 0.3R, close < 0) reduced ≥ 30% vs A on EVAL2 | secondary (report + minimum bar) |
| **G5′ anti-overfit** | no DEV→EVAL2 mean-Δ sign flip (the gate cohort; EVAL1's DEV→EVAL1 delta is reported as a dry-run diagnostic only and never gates) | primary |
| **G6′ intraminute ablation** | replay-proxy-only variant (intraminute features zeroed) must NOT recover the full Δ — the forward-exact feature layer must contribute ≥ 25% of the positive Δ, else SPH-002 degenerates to an M1 retune | secondary |
| **G7′ cooperation safety** | forward EVAL2 cohort only: on at most 5% of jointly-exited lifecycles may SPH-002's recommendation timestamp strictly precede C15's terminal confirmation (replay composition is 0% by construction, §2.4) | primary |

No re-test, no parameter change, no window extension on the same data. Any
primary-gate failure ⇒ **NOT QUALIFIED**, reported in full like doc 29.

### 5.4 Evidence and reproducibility

Every run produces: per-config DEV metrics, the selection trace, per-cohort
outcome JSONs with day-clustered bootstrap CIs (seeded, Mulberry32 as in
doc 29), the combination matrices, and the EVAL2 forward-collection
manifest (observer version, first/last evidence timestamp, lifecycle count,
instrument mix). All artifacts sha256'd. The replay's intraminute proxies
and their forward-exact counterparts are reported side by side.

## 6. Implementation plan (next assignment; nothing in this PR)

1. `sph002` SHADOW observer (forward-exact features from the protection
   loop's broker marks; append-only ledger `trading.sph002_shadow_evidence`
   mirroring SPH-001's design; migration in its own reviewed suffix
   rehearsed per doc 27/PR #1104 finding 1 process).
2. Replay port under the pinned engine's fill semantics with the §2.1
   disclosed proxies.
3. Calibration + grid + gate pipeline (extend `sph001-replay.py` family).
4. Forward-collection runbook; EVAL2 executes only after the §4 cohort
   minimums are met.

## 7. Standing constraints

SHADOW-only; no LIVE execution authority exists or is proposed; no
production trading setting changes; F6B forward monitoring and its fresh
window untouched; SPH-001's NOT QUALIFIED verdict and frozen protocol
remain exactly as documented in doc 29.
