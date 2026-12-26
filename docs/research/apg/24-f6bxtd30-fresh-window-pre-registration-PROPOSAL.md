# IREX — F6B × TD30 Fresh-Window Qualification PRE-REGISTRATION (PROPOSAL)

**Status: DRAFT PROPOSAL — NOT REGISTERED, NOT FROZEN.** This document
proposes a SEPARATE, future pre-registration. It modifies NOTHING: the
frozen December 28 F6B protocol (doc 19, `19-ati001-r3-f6b-fresh-window-
pre-registration.md`) is untouched by this file and by the branch that
carries it, and the pinned engine (`apps/api/scripts/apg-replay-v2.ts`)
is NOT modified. The proposal becomes a binding pre-registration only if
and when the owner registers it (§8); until then nothing in it may be run
against any fresh window.

**Proposed by:** Z.ai implementation engineer · **For review by:** the
principal architect / independent reviewer and the owner
**Date drafted:** 2026-12-26

---

## 1. Motivation (consumed-window evidence only — no fresh data touched)

The APG-006 challenger battery (docs/IREXPRO_20261226_APG006_ATI002_FINAL_
ENGINEERING.md §6, market-replay evidence on two already-consumed windows)
found:

* **TD30** (time-dependent trail: k = 1.5 for the first 30 minutes, k = 1.0
  afterwards) beat **C15** on BOTH windows with bootstrap CI95s excluding
  zero: DEV +0.0076 [+0.0014, +0.0171], EVAL +0.0064 [+0.0017, +0.0139].
* TD30 did **not** displace **F6B** (TD30 − F6B CIs include 0 on both
  windows) — F6B remains the leading challenger.
* No other APG-006 challenger qualified; complexity was net harmful.

The natural untested combination is **F6B × TD30**: F6B's three-consecutive-
close confirmation (which suppresses whipsaw exits on temporary pullbacks)
combined with age-tightened trailing (older positions get the tighter
k = 1.0 trail). The two mechanisms are complementary in kind — confirmation
governs WHEN an exit is accepted, TD30 governs WHERE the trail sits — so the
combination is a pre-registrable single hypothesis, not a search over a grid.
This proposal freezes that single hypothesis exactly.

**Evidence class of this motivation:** market-replay evidence on CONSUMED
windows (DEV = APG-003 fresh window, EVAL = R2 eval window). No fresh window
was loaded, replayed, calibrated on or otherwise touched by the APG-006
study or by this proposal.

## 2. The exact policy to be registered (single a-priori variant)

**Policy key:** `F6BxTD30`. One variant, round a-priori parameters inherited
from the two parent policies — there is NO parameter grid and no selection
among variants in this protocol.

Semantics (per M1 bar m of a lifecycle; `distance = |entry − stopLoss|`;
peak/ATR state exactly as F6B — doc 23 §2):

1. **Broker barriers first, identically to every policy** (doc 23 §5.1):
   original SL fills at −1R, original TP at its R multiple (both-touched ⇒
   SL); close-based mark at −1R exits at −1R.
2. **Trail multiple by position age:** `k(m) = 1.5` for `m < 30`,
   `k(m) = 1.0` for `m ≥ 30` (the TD30 switch, applied on the same running
   peak/ATR machinery as F6B).
3. **Stop level:** `stop(m) = peakPrice(m) ∓ k(m) · atr(m)` (BUY subtract,
   SELL add), recomputed every bar; no breakeven floor, no activation
   threshold, no regime adaptation.
4. **Confirmation (F6B, unchanged):** from minute 14 onward, a bar breaches
   if its CLOSE is at/beyond the CURRENT bar's stop level. `breachBars`
   increments on a breaching bar and resets to zero otherwise. Exit signal
   on the **third consecutive breaching close**, judged each against its own
   bar's stop level (so the streak can span the minute-30 k-switch; each bar
   is evaluated with its own k).
5. **Exit pricing:** stop-touch fill at the confirmation bar's stop level
   minus the exit-leg cost — `exitR = R(stop) − exitCostR` — with the
   engine cost table (EURUSD 0.6 / GBPUSD 0.9 / USDJPY 0.7 / AUDUSD 0.8 /
   USDCAD 1.0 / USDCHF 1.1 pips spread, 0.2 pips slippage, 0.02R
   commission; `max(0.03, ·)` floor; cost-scale 1 primary, 2×/3× reported
   as context). Baselines A, C15, F6B and TD30 run in the SAME invocation
   with identical costs.

**Implementation vehicle (to be pinned at registration, NOT before):** a
dedicated research script `apps/api/scripts/apg006s-f6bxtd30-replay.ts`,
mirroring `apg-replay-v2.ts` semantics bar-for-bar for A / C15 / F6B / TD30 /
F6BxTD30 (the APG-006 challenger script already mirrors the engine's exit
semantics and cost model; the new script extends that pattern). The pinned
engine file `apg-replay-v2.ts` is NOT modified — doc 19's content-hash pin
stays intact regardless of this proposal's fate.

## 3. Window definition and accumulation discipline

* **Fresh** = market minutes never loaded, replayed, calibrated on or
  otherwise touched by ANY APG/ATI study. Already-consumed windows (Oct 1 –
  Dec 24, 2026, plus every window named in the window inventory) and the
  doc-19 F6B accumulation window are excluded.
* **Strictly disjoint from doc 19:** doc 19 accumulates weekly blocks
  (Mon 00:00 UTC … Sun 24:00 UTC) starting 2026-12-28 until its ≥100-
  lifecycle trigger fires and its single run executes. This proposal's
  window begins at the **first weekly block AFTER the doc-19 single run has
  executed** (the Monday following the doc-19 trigger date), or any later
  Monday the owner directs. If doc 19 is amended, extended or re-registered,
  this proposal's window still starts strictly after every block doc 19 has
  touched.
* Blocks become eligible only when fully closed (data complete). Lifecycle
  construction per block: `ati1-r3-fetch-fresh.py` → `build-replay-
  lifecycles.py --per-day 3 --seed-step 37` → freeze with
  `ati1-r3-freeze-fresh.py` BEFORE any replay — methodologically identical
  to doc 19 §2 (the builder reproduced the APG-003 set 35/35 and the
  APG-004 set 10/10 by lifecycleId).
* **No interim evaluation.** No policy, engine, threshold or model may be
  run against any part of this window before the single test of §4.
* **Trigger:** ≥ **100 lifecycles** accumulated, or an owner-directed
  earlier test (reduced n and wider CIs reported prominently).
* Consumption labeling: the moment the single run executes, the tested
  window is CONSUMED and may never be used for selection, tuning or another
  qualification claim.

## 4. The single run (exact command, frozen at registration)

```bash
node apps/api/node_modules/ts-node/dist/bin.js --transpile-only \
  -O '{"module":"commonjs"}' apps/api/scripts/apg006s-f6bxtd30-replay.ts \
  --input <frozen-blocks>/lifecycles.jsonl \
  --policies A,C15,F6B,TD30,F6BxTD30 \
  --dump-outcomes <out>/f6bxtd30-outcomes.jsonl \
  --summary <out>/f6bxtd30-summary.json \
  --cost-scale 1
```

One run, no parameters, no re-runs. Cost-scale 2 (and 3, context only)
reported in the same summary structure.

## 5. Decision rule (to be frozen at registration)

**Primary test** — paired **F6BxTD30 − F6B** per-trade mean Δ on the
accumulated fresh window, with trade-level AND day-clustered bootstrap
CI95 (deterministic, seeded, 10,000 iterations; the consolidator already
validated in APG-004/R3).

* **F6BxTD30 is CONFIRMED** iff mean Δ > 0 AND both CI95s exclude 0.
* **NOT CONFIRMED otherwise** (including inconclusive-wide CIs). No re-test,
  no parameter change, no window extension on the same data; the combination
  reverts to "post-hoc candidate, not confirmed" and any new attempt
  requires a NEW pre-registration on later fresh data.

**Secondary (reported, non-gating):** F6BxTD30 − C15, F6BxTD30 − TD30,
F6B − C15 (replication context for doc 19's primary), per-instrument
positive share, PF / win rate / MDD at 1× and 2×, and the regime split.

**Power disclosure (a-priori honesty):** the TD30 − C15 effect on consumed
windows was ≈ +0.006…+0.008R/trade with paired CI95 half-widths of similar
magnitude at n = 35–45. At n = 100 the expected half-width shrinks by
roughly √(45/100) ≈ 0.67×, so a true effect of +0.007R remains near the
detection boundary. A "NOT CONFIRMED (wide CI)" outcome is a fully
acceptable result of this protocol and MUST be reported as such — the
protocol is registered to ANSWER the question, not to confirm the
hypothesis.

## 6. What confirmation does and does not unlock

* Unlocks: a model-registry review entry marking the F6B×TD30 family
  **DEMO_ELIGIBLE-proposed**, feeding the APG-004 Stage-2 runbook
  (owner-approved DEMO activation path, tighten-only protective stops).
* Does NOT unlock: LIVE (Stage 3 blocked by design); any automatic
  activation; any change to the deployed ladder without the owner's
  explicit release decision; any change to entry or execution authority.
* This proposal does NOT modify, extend or re-scope doc 19 in any way, and
  does not touch the pinned engine, builder or fetcher files.

## 7. Integrity measures (identical discipline to doc 19)

* Freeze-before-run: every block's sha256 manifest (data, lifecycles,
  builder, fetcher, the new replay script, this document) is written before
  any replay; the test run's inputs must hash-match the manifest.
* All files pinned by content hash at registration; any change afterwards
  invalidates THIS proposal (never doc 19) and must be disclosed.
* All outputs (outcomes, summary, manifest, decision memo) archived with
  sha256s; the decision memo records the exact command line and input hashes.
* Evidence classes labeled: market-replay (research corpora) vs actual
  broker (export tooling only, no claims) vs synthetic fixture (bridge
  correctness only).

## 8. Registration checklist (owner decision)

This proposal becomes a binding pre-registration when the owner:

1. Approves this document's content (any edit before registration is
   allowed and re-dated; after registration, frozen).
2. Confirms the F6B × TD30 fresh window start rule (§3) — the first weekly
   block after the doc-19 single run executes.
3. Directs implementation of `apg006s-f6bxtd30-replay.ts` (one script, no
   engine changes) and its inclusion in the freeze manifest.
4. Records the registration date and the document sha256 in the window
   inventory BEFORE the first eligible block closes.

Until all four steps are recorded, this document is a proposal only.
