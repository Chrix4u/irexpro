# IREX-SPH-001 — Smart Profit Harvester: policy, arbitration and pre-registered qualification protocol

**Status:** PRE-REGISTERED PROTOCOL + IMPLEMENTATION (results in doc 29) ·
**Date:** 2026-12-29 · **Posture:** SHADOW-only. No LIVE execution authority,
no production setting change, no interruption of F6B forward monitoring.

## 1. What SPH is

SPH-001 is an independent SHADOW exit-intelligence challenger built for the
regime the 2026-12-29 incidents exposed: positions whose peak net profit is
small in absolute terms but real, which currently round-trip to losses
because no protective policy arms that early. SPH never executes: it writes
recommendation evidence to its own append-only ledger.

Design requirements (assignment 5) → implementation map:

| Requirement | Implementation |
| --- | --- |
| Continuous net profit high-water tracking | `grossHwmUsd`/`netHwmR` recomputed every closed M1 bar (net = gross peak − exit-leg cost; the harvestable amount) |
| Cost-adjusted profit activation | arm only when `netHwmR ≥ actR` **and** `netHwm ≥ costMultiple × close cost` |
| Adaptive profit retention floors | `floorR = ret × netHwmR − volAllowance`, ret ∈ [0.4, 0.9] |
| Intraminute momentum & reversal detection | consecutive-close counters + signed 3-bar momentum; reversal tightens the floor by `reversalAdj` |
| Volatility-sensitive retracement tolerance | `volAllowance = min(volCapR, volMult × ATR15 / stopDistance)` |
| Trend continuation patience | continuation evidence (favorable closes / momentum near the HWM) loosens the floor by `continuationAdj` — patience can only delay, never accelerate, an exit (pinned by test) |
| Break-even & broker-side protective stop feasibility | recorded as feasibility evidence (price vs `minStopDistancePrice`), never amended |
| Optional partial harvesting under volume constraints | lot-split feasibility vs `minLot`/`lotStep`, never executed |
| Restart-safe lifecycle persistence | append-only `trading.sph_shadow_evidence` (ADMISSION/DECISION/TERMINAL, unique `(trade, phase, decision_at)`, PG trigger rejects UPDATE/DELETE); all state recomputed from the causal path |
| Independent account isolation | owner+connection+account-type scoped ledger, forward-only enrolment (≤90 s from open), admission-drift terminal |

Everything is risk-normalized (R), volatility-normalized (ATR/stop) and
cost-normalized — **no USD thresholds anywhere in the production policy**
(assignment 7). The USD mode exists solely to reproduce the architect's
two-trade observation replay and is pinned by its own regression.

Implementation: `apps/api/src/modules/trading/sph/`
(`sph-shadow-policy.ts` pure policy, `sph-shadow-observer.service.ts`
ledger observer, `sph-shadow-status.controller.ts` owner-scoped aggregate,
`sph-shadow.module.ts`), migration `1798600000000-CreateSphShadowEvidence`,
wired into the 5-second loop exactly like APG/ATI/F6B (optional injection,
fully contained, never awaited, `IREXPRO_SPH_SHADOW_MODE` fail-closed to
SHADOW-observe / DISABLE-everything-else). The frozen replay engine
(`apg-replay-v2.ts` v2.2.0, sha256-pinned by doc 19) is untouched.

## 2. Single exit arbitration (assignment 6)

**Status (PR #1104 review finding 6): future research, NOT an operational
runtime arbiter.** `arbitrateExit` is a pure function exercised by tests and
the offline replay only; no runtime service imports it, and nothing in this
branch makes cross-policy arbitration operational. A runtime arbiter would
require its own independently qualified and reviewed integration.

`sph-exit-arbiter.ts` is a pure, deterministic arbiter over same-tick exit
recommendations from any set of policies:

1. **At most ONE exit per position per decision instant** — duplicates are
   suppressed with an audit trail.
2. Same-instant priority: `CLOSE_FULL` > `CLOSE_PARTIAL` > `TIGHTEN_STOP`;
   then higher protected exit R; then a fixed a-priori rank. Arrival order,
   jitter and load can never change the outcome (pinned by test).
3. A full close subsumes partials/tightens; two partials collapse into the
   larger fraction — never two executions.
4. No execution delegate exists anywhere in the arbiter.

The replay-side composition (`sph001-replay.py arbitrate`) uses the same
semantics at minute granularity: earliest signal minute wins; same-minute
ties by higher exit R, then fixed rank. Combinations evaluated in doc 29:
`SPH+A`, `SPH+C15`, `SPH+F6B`, `SPH+A+F6B`, `SPH+MPH`, `SPH+A+F6B+MPH`.

## 3. Replay semantics (zero baseline drift)

Baselines (A, C15, C15R, F6B, F3B, E1) are evaluated **by the pinned
engine itself** and consumed as outcome rows — no porting drift for any
existing policy. Only SPH and the ATI proxy are ported, under the engine's
exact fill semantics (doc 23 §5): broker barriers first (SL touch at −1R,
SL wins double touches, close-based −1R also exits; TP at its R multiple),
policy decisions on a bar's close fill at the NEXT bar's open, every exit
pays the identical exit-leg cost. `--cost-scale 2` doubles spread, slippage
and commission everywhere; `--extra-latency-min 1` delays SPH fills one
extra bar for latency sensitivity. Engine RUN_TO_END rows are priced from
the lifecycle's last close minus the same exit-leg cost so paired deltas
include never-exited positions (disclosed; identical convention for every
policy).

**ATI-assisted policy.** `ATI_MPH_PROXY` implements the ATI-001 MPH family
with the production config defaults (ati-settings.ts): early unsuccessful
entry cut (0.55R adverse within 5 min), cost-adjusted dynamic target
(`max(1.6×cost+0.05R, ATR floor)` capped at 0.35R), small-profit ATR-fraction
trailing (0.9×ATR15 from the post-entry peak, net-floor protected). The
momentum branch requires the MHPE forecast model, which does not exist in
replay; it is inert exactly as the runtime degrades without a forecast —
disclosed, not approximated.

## 4. Corpus (assignment 9 — consumed windows only)

Consumed research windows, identical instruments to every prior study:

* **DEV (selection):** 2026-10-05 .. 2026-10-30
* **EVAL1 (chronological out-of-sample):** 2026-11-02 .. 2026-11-27
* **EVAL2 (final holdout, one shot):** 2026-11-30 .. 2026-12-23

Lifecycles: `build-replay-lifecycles.py --per-day 3 --seed-step 37` (the
dense corpus convention verified in R3 to reproduce prior frozen sets
exactly). M1 data: Dukascopy public datafeed, day-level BID M1 candle files
(`sph001-fetch-m1.py`) — the same source as the frozen fetcher at day
granularity; consumed windows only, F6B fresh window (2026-12-28+)
untouched. Prospective observations: the SPH SHADOW observer itself
(doc 26 discipline — forward-only, no retrospective enrolment); its
evidence accumulates independently of this retrospective study.

## 5. Pre-registered selection and gates (frozen before any EVAL run)

**Grid (DEV only):** `actR ∈ {0.25, 0.4, 0.6, 0.8, 1.0}` ×
`ret0 ∈ {0.5, 0.65, 0.8, 0.9}` × `volMult ∈ {0, 0.25, 0.5}` ×
`momentumAware ∈ {on, off}` (120 configs; `reversalAdj=0.15`,
`continuationAdj=0.15`, `volCapR=0.15`, `costMultiple=1.6` fixed).

**Selection (1-SE rule, DEV only):** among configs whose mean paired Δ
vs A is within 1 SE of the best, choose the one with the largest reduction
in surrendered trades (gross peak ≥ 0.3R, exit < 0); tie-break: fewer early
exits; final tie-break: lower `actR` (arm earlier). No configuration is
ever tuned on EVAL1/EVAL2.

**Gates (EVAL2, single run of the single selected config):**

* **G1 (expectancy):** mean paired Δ vs A > 0 AND day-clustered bootstrap
  CI95 excludes 0.
* **G2 (robustness):** mean paired Δ vs A > 0 at 2× costs.
* **G3 (no risk-adjusted degradation):** profit factor not below A's, and
  max drawdown not above A's by more than 0.25R.
* **G4 (the incident class, reported not gated):** surrendered-trade count
  strictly below A's on DEV and EVAL1.
* **G5 (anti-overfit):** DEV→EVAL1 mean-Δ sign flip disqualifies; the
  two incident trades are never used in selection.

If any of G1–G3/G5 fails, SPH-001 remains SHADOW-only with status
"not qualified — no promotion path", exactly like every prior challenger
that failed (registry precedent: APG-003 promotion NONE). Confirmation
unlocks nothing more than a registry review entry marking SPH
**DEMO_ELIGIBLE-proposed** — LIVE stays blocked by design (doc 09 §4).

**Metrics (assignment 10):** net expectancy (mean R), profit factor, max
drawdown (chronological, R), peak capture, surrendered-trade count and
reduction (the "profitable-to-losing" metric), recovery opportunity (mean Δ
on A's surrendered stratum), early-exit share, missed continuation profit,
mean exit minute, exit delay after activation. Optimization target is the
full-corpus expectancy with the retention metrics as tie-breakers — never
the two incidents alone.
