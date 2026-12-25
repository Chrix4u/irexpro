# IREX-ATI-001 (APG-005) R3 — F6B Fresh-Window Qualification Pre-Registration

**Study:** ATI-001 R3 §5a · **Registered:** 2026-12-26 (before any 2026-12-28 data exists) · **First fresh window begins:** 2026-12-28T00:00:00Z (Monday) · **Status:** FROZEN — no parameter of this protocol may change after registration

## 1. What is pre-registered, and its lineage

APG-004 pre-registered F6B (C15 + 3-bar consecutive-close confirmation) as
the leading challenger after the post-hoc finding that F6B − C15 = +0.047…+0.053R/trade
with CIs excluding zero on every pooled set (doc 08 §3.2). The ATI-001 r2
study strengthened the directional evidence on the consumed EVAL window
(+0.066 vs C15; +0.239 vs A, day-clustered CI excluding zero; positive at 2×
costs; doc 12). The R3 cost matrix adds: the F6B-vs-A edge is
cost-scale-invariant by construction (doc 18 §5.4), and F6B is the only
policy still positive at doubled costs. What F6B does NOT have is a single
fresh-window test. This document freezes that test completely, before the
first eligible data (2026-12-28) exists.

## 2. Window definition and accumulation discipline

* **Fresh** = market minutes after 2026-12-27T23:59:59Z that no APG/ATI
  study has loaded, replayed, calibrated on, or otherwise touched. (All prior
  windows — Oct 1..Dec 24, 2026 — are consumed and labeled as such.)
* The window accumulates in **weekly blocks** (Mon 00:00 UTC .. Sun 24:00
  UTC). A block becomes eligible only when fully closed (data complete).
* Lifecycle construction per block: `scripts/apg/ati1-r3-fetch-fresh.py`
  (identical transport/decode/bucketing to the APG-003/004 fetchers) →
  `scripts/apg/build-replay-lifecycles.py --per-day 3 --seed-step 37` (the
  DENSE corpus variant used for EVERY prior evaluation window — verified in
  R3 to reproduce the APG-003 fresh set 35/35 and the APG-004 final set
  10/10 exactly) → freeze with
  `scripts/apg/ati1-r3-freeze-fresh.py` BEFORE any replay of the block.
* **No interim evaluation.** No policy, engine, threshold or model may be
  run against any part of the fresh window before the single test of §4.
  Any accidental or exploratory contact is disclosed and the touched block
  is disqualified (labeled consumed) — the project's standing rule.
* **Trigger:** the single test runs when the accumulated frozen blocks
  reach **≥100 lifecycles** (the APG-004 §7.2 requirement), or when the
  owner directs an earlier test (in which case the reduced n and wider CIs
  are reported prominently).

## 3. The single run (exact commands, frozen)

```bash
# 1) fetch + build + freeze the accumulated blocks (per block, when closed):
python3 scripts/apg/ati1-r3-fetch-fresh.py --from <MON> --to <NEXT-MON> \
  --out-dir /home/z/my-project/scripts/replay-data-fresh-r3
python3 scripts/apg/build-replay-lifecycles.py \
  --data-dir /home/z/my-project/scripts/replay-data-fresh-r3 \
  --out /home/z/my-project/scripts/replay-data-fresh-r3/lifecycles.jsonl \
  --per-day 3 --seed-step 37
python3 scripts/apg/ati1-r3-freeze-fresh.py \
  --data-dir /home/z/my-project/scripts/replay-data-fresh-r3 \
  --lifecycles /home/z/my-project/scripts/replay-data-fresh-r3/lifecycles.jsonl \
  --out /home/z/my-project/download/ati1-r3-fresh-window/FREEZE-MANIFEST-<label>.json \
  --label <label> --note '<week covered>'

# 2) THE test — one run, no parameters, no re-runs:
npx ts-node --transpile-only -O '{"module":"commonjs"}' \
  apps/api/scripts/apg-replay-v2.ts \
  --input /home/z/my-project/scripts/replay-data-fresh-r3/lifecycles.jsonl \
  --policies A,C15,F6B \
  --dump-outcomes <out>/f6b-fresh-outcomes.jsonl \
  --summary <out>/f6b-fresh-summary.json
```

Engine: `apg-replay-v2` v2.2.0 — unchanged since APG-004 (the R3 cost matrix
reproduced the r2 numbers exactly with this file; its sha256 is pinned in
every freeze manifest). Costs: the research cost model at 1× (doc 18 §2);
the 2×/3× sensitivities are reported as context, not gating.

## 4. Decision rule (frozen)

**Primary test** — paired F6B − C15 per-trade mean Δ on the accumulated
fresh window, with trade-level AND day-clustered bootstrap CI95 (engine
comparisons + the seeded consolidator, both already validated).

* **F6B is CONFIRMED** iff mean Δ > 0 AND both CI95s exclude 0.
* **F6B is NOT CONFIRMED** otherwise (including inconclusive-wide CIs). No
  re-test, no parameter change, no window extension on the same data; F6B's
  status reverts to "post-hoc candidate, not confirmed", C15 remains the
  operational SHADOW candidate, and any new attempt requires a NEW
  pre-registration on later fresh data.

**Secondary (reported, non-gating):** F6B − A and C15 − A paired deltas,
per-instrument positive share, PF / win rate / MDD at 1× and 2×, and the
regime split (labels via the engine's frozen regime map).

## 5. What confirmation does and does not unlock

* Unlocks: a model-registry review entry marking the F6B trail-protection
  family **DEMO_ELIGIBLE-proposed**, feeding the APG-004 Stage-2 runbook
  (owner-approved DEMO activation path with tighten-only protective stops).
* Does NOT unlock: LIVE (Stage 3 remains blocked by design — requires the
  actual-trade export + this fresh-window qualification + independent
  architectural review + an owner-reviewed release, per doc 09 §4); any
  automatic activation of anything; any change to the deployed ladder
  without the owner's explicit release decision.
* The ACTUAL-trades arm of the pre-registration (APG-004 §7.1): the same
  paired F6B − C15 test on exported ACTUAL lifecycles, executed with the
  R3 tooling (doc 22 §2 steps 3–4) once authorized data arrives — reported
  alongside the fresh-window test, each labeled by source.

## 6. Integrity measures

* Freeze-before-run: every block's sha256 manifest (data, lifecycles,
  builder, fetcher, engine, this document) is written before any replay;
  the test run's inputs must hash-match the manifest.
* The engine, builder and fetcher files are pinned by content hash; any
  change to them after registration invalidates the pre-registration and
  must be disclosed (a re-registration would be required).
* All outputs (outcomes, summary, manifest, decision memo) are archived in
  the delivery with sha256s; the decision memo records the exact command
  line and the input hashes.
* Consumption labeling: the moment the single run executes, the tested
  window is labeled CONSUMED in the window inventory and may never be used
  for selection, tuning, or another qualification claim.

## 7. Reproduction of the corpus method (R3 verification)

`build-replay-lifecycles.py --seed-step 37` was verified in R3 to reproduce
two frozen historical lifecycle sets exactly by lifecycleId:

* APG-003 fresh set (2026-12-21..23): **35/35 exact**
* APG-004 final set (2026-12-24): **10/10 exact**

This closes the reproducibility gap created when the sandbox-only
`apg2-build-lifecycles-dense.py` was not preserved: the committed builder
with the pinned `--seed-step 37` IS the dense corpus builder, and the
fresh-window corpus will be methodologically identical to every prior
evaluation window.
