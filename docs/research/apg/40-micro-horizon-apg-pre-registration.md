# APG Doc 40 — Micro-Horizon APG (IREX-APG-MICRO-001): Pre-Registered Research Protocol

Status: PRE-REGISTERED (frozen before any evaluation data is consumed)
Date: 2026-12-31
Owner: iRexPro research (multi-engine corrective engineering release)
Doc numbering note: docs 27–39 are reserved for the SPH research line
(PR #1104); this series deliberately starts at 40 to avoid collision.

## 1. Motivation

APG-004's qualified C15 policy is candle-anchored: it requires FINALIZED M1
candles for ATR(15) trailing and confirmation bars. A Rapid Scalping (RSE)
position with a 30–60 s harvest window can complete its entire lifecycle
before a single M1 candle closes. The deployed C15 requirements are
PRESERVED for all standard-pipeline positions (unchanged, frozen); the
micro-horizon candidate is a SEPARATE, clearly split research line for
engine-class positions only.

Existing finalized-candle requirements of current APG, ATI and F6B
implementations are NOT modified. Tick-based evidence and policies for this
candidate live in separate stores (trading.apg_micro_shadow_evidence) and
separate code (apps/api/src/modules/trading/apg/micro/).

## 2. Study cohort

Positions opened by the Rapid AI Scalping Engine (trades.engine_code =
'RAPID_SCALPING') while IREXPRO_APG_MICRO_MODE=SHADOW is enabled. RSE
SHADOW-mode evidence positions are included (synthetic fills are NOT used —
only real DEMO fills or recorded SHADOW decision paths with executable
bid/ask marks).

Excluded: STANDARD_AI positions (C15 already covers), EXTENDED_SCALPING
positions (separate future study), any position without a durable
executable bid/ask mark at observation time.

## 3. Pre-registered hypotheses

H1 (peak-surrender harvesting): replacing "hold until 30/60 s window
elapsed" with the micro giveback ladder (lock at 35% peak surrender,
harvest at 60% peak surrender) increases NET-of-cost R per RSE position by
≥ 0.05R versus the engine's own fixed-window harvest, on the frozen
evaluation window.

H2 (early reversal): the composite early-reversal signal (adverse tick
momentum < −1.2 µσ + adverse acceleration + adverse wick rejection, while
net-positive) captures ≥ 60% of RSE profits-at-peak in reversing windows
(i.e. peak-surrender losses avoided), at the cost of ≤ 0.03R per trade in
false alarms.

H3 (spread guard): forced harvesting at spread ratio ≥ 2.5× reduces
realized slippage-plus-spread cost per trade by ≥ 15% versus no guard.

H4 (cost floor): harvesting only above net-of-cost + 25% of round-trip cost
margin beats harvesting at any positive net (net expectancy improvement
≥ 0.02R/trade).

All four hypotheses are evaluated against the SAME frozen window; none may
be re-tuned on it.

## 4. Frozen policy parameters (implementation: MICRO_APG_POLICY_DEFAULTS)

- lockGivebackFraction = 0.35
- harvestGivebackFraction = 0.60
- earlyReversalMomentum = −1.2 (micro-volatility units)
- forceHarvestSpreadRatio = 2.5
- minNetCostMarginFraction = 0.25
- policyVersion = apg-micro-v0.1-preregistered

Any change to these values after the evaluation window opens invalidates
the study (post-hoc finding, C15-vs-F6B precedent: post-hoc findings can
NEVER trigger a policy change).

## 5. Evaluation design

- Windows: DEVELOPMENT-CONSUMED (tuning history of RSE entry policy),
  QUALIFICATION-CONSUMED (this study's frozen window), FRESH (never
  touched until the next cycle). Window accounting is disclosed per the
  APG-002..004 discipline (doc 08 §1.1).
- Costs: executable bid/ask pricing, commission open+close, conservative
  slippage, swap; identical treatment for candidate and control.
- Statistics: per-position R deltas; bootstrap 95% CI (5,000 resamples);
  paired comparison candidate-vs-control on the SAME positions.
- Control arms: (a) the RSE engine's own window-harvest decision path,
  (b) C15_REF applied at M1 granularity where at least one candle closed
  during the position life (documented honestly, including how many
  positions are coverable by it).

## 6. Qualification gates (all must pass for DEMO_ACTIVE promotion)

G1 Net-of-cost R improvement ≥ 0.05R/position vs control (a), CI95 lower
   bound > 0.
G2 Winner preservation: the change must NOT degrade the top-decile
   RSE winners (median top-decile R delta ≥ −0.02R) — protecting winners
   is a hard constraint, mirroring the SPH-001 NOT QUALIFIED lesson.
G3 False-alarm cost ≤ 0.03R/trade for H2.
G4 Decision latency: p99 evaluation time per tick observation < 5 ms
   (measured on the bench harness, docs/research/engines/).
G5 Evidence completeness: ≥ 95% of in-cohort position-seconds have
   recorded observations with executable quotes; gaps itemized.
G6 Zero execution-authority incidents during SHADOW (structural: the
   observer has no execution surface — verified by code review + the
   append-only SHADOW-only CHECK constraint).

Failing ANY gate keeps the candidate in SHADOW and requires a NEW
pre-registered protocol version.

## 7. Promotion path

SHADOW (this doc) → qualification study on the frozen window → if all
gates pass, a separate reviewed release adds DEMO_ACTIVE for RSE DEMO
positions only, through the APG execution-safety adapter and the exit
arbitration coordinator (never bypassing them). LIVE is structurally
unreachable (APG_UNREACHABLE_MODES precedent).

## 8. Honest negative-result policy

If the study fails, the result is PUBLISHED as a negative result in this
series and the RSE engine keeps its own harvest policy. No silent
parameter retuning, no window reuse, no synthetic data.
