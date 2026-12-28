# IREX — F6B Stop-Priced Fill Sensitivity Study (instruction item 6, round 2)

**Status:** RESEARCH-ONLY sensitivity study — COMPLETED on consumed windows ·
**Date:** 2026-12-26 · **Script:** `apps/api/scripts/apg006s-f6b-fill-sensitivity.ts`
(research tooling; the pinned engine `apps/api/scripts/apg-replay-v2.ts`, sha256
`f0fec3a07d6a0ab0a170686de388dd672633c473e0c6c3438a476ba15bb8677f`, is NOT
modified and remains content-pinned by the frozen doc-19 protocol)

**Data discipline:** this study ran ONLY on the two ALREADY-CONSUMED windows —
DEV = the APG-003 fresh window (35 lifecycles, `apg003-fresh-oos/fresh-
lifecycles.jsonl`) and EVAL = the ATI-001 R2 eval window (45 lifecycles,
`scripts/ati1/eval-lifecycles.jsonl`) — the same corpora the APG-006 challenger
battery consumed. They are nested cohorts, not independent windows: all 35 DEV
lifecycle IDs recur in EVAL and all 420 paired model/policy outcomes are
identical. EVAL contains only 10 additional lifecycle IDs. The December-28 F6B fresh window (doc 19) was NOT loaded,
replayed or touched, and this script must never be run against it.

---

## 1. The assumption under investigation

The pinned engine prices F6B's exit as a **barrier fill at the trailing-stop
level of the confirmation bar** (apg-replay-v2.ts:1009-1015):

```typescript
case 'C15_CONF': {
  const stop = trailStop(1.5);
  const breach = m >= 14 && (BUY ? raw.c <= stop : raw.c >= stop);
  s.breachBars = breach ? s.breachBars + 1 : 0;
  if (s.breachBars >= 3) fillExit(key, m, 'ATR_TRAIL_CONF_3', rOf(stop));
}
```

`fillExit(..., barrierR)` with `barrierR !== null` fills AT that barrier R
(apg-replay-v2.ts:762-784). The same stop-touch pricing applies to C15
(:884-886) and to the APG-006 research script's TD30 (`TIME_TRAIL`, fill at
`rOf(stop)`). The engine's own NON-barrier exits instead fill at the NEXT
bar's open (the `barrierR === null` branch) — the engine itself treats
next-open as the realistic signal-exit fill.

**Why this is optimistic for a confirmation-gated trail:** F6B exits only on
the THIRD consecutive close beyond the (recomputed) trail stop. At that
confirmation minute, price has already traded THROUGH the stop for at least
three bars; the stop level being used for the fill is the CURRENT bar's stop,
which the close is beyond by construction. A stop-market exit executed at the
confirmation minute fills near the market (the confirmation close, or the
next bar's open after propagation), not at the stop level. The gap between
"fill at stop" and "fill at market" is pure assumption profit that a real
execution would not collect.

## 2. Fill models (trail exits only — broker SL/TP fills stay engine-identical)

| Model | Trail-exit fill | Meaning |
| --- | --- | --- |
| `F0_ENGINE_STOP` | barrier fill at the confirmation bar's stop | engine parity (also the mirror-validation target) |
| `F1_CONFIRM_CLOSE` | the confirmation bar's close | market exit at decision time |
| `F2_NEXT_OPEN` | next bar's open | the engine's own non-barrier fill path |
| `F3_NEXT_OPEN_SLIP` | F2 − 0.2 pips extra adverse slippage | conservative stack |

Isolating the trail fill alone keeps the broker-barrier fills (−1R SL / TP at
their R) engine-identical in every model, so every delta below measures
EXACTLY the one assumption under investigation. Exit-leg cost (half-spread +
0.2 pips slippage + 0.02R commission, `max(0.03, …)` floor) is charged in all
models as in the engine.

## 3. Mirror faithfulness (validation before any claim)

The script re-implements C15 / TD30 / F6B bar-for-bar (barriers → ATR window
→ running peak → trail; C15 keeps the engine's trail-loop ordering asymmetry —
breach precedence on the same bar — while TD30/F6B use the F-family
barriers-first order). `F0` reproduces the pinned engine EXACTLY on both
windows (meanR, 4-dp): C15 `+0.0208` / F6B `+0.0351` on DEV and C15
`+0.1251` / F6B `+0.1907` on EVAL — identical to the engine's summary
(`engine-dev-summary.json` / `engine-eval-summary.json`, both in the local
evidence dir). The mirror is a faithful re-pricer, not an approximation.

## 4. Results (mean R per trade; paired seeded bootstrap CI95, 10,000 iterations)

### DEV window (35 lifecycles; 30/35 exits via the trail)

| Policy | F0 engine | F1 close | F2 next-open | F3 +slip |
| --- | --- | --- | --- | --- |
| C15 | +0.0208 | −0.1242 | −0.1230 | −0.1489 |
| TD30 | +0.0264 | −0.1173 | −0.1168 | −0.1427 |
| F6B | **+0.0351** | −0.1879 | −0.1868 | −0.2118 |

* **Fill-assumption cost of F6B (F1 − F0):** **−0.2230 R/trade**
  [−0.2905, −0.1604]; F2 − F0: −0.2219 [−0.2906, −0.1589]; F3 − F0: −0.2469
  [−0.3178, −0.1813]. All firmly negative.
* **F6B − C15 within a model:** F0 +0.0143 [−0.0670, +0.0899] → F2
  **−0.0639** [−0.1497, +0.0170] — the apparent F6B advantage INVERTS on DEV
  under realistic fills.

### EVAL window (45 lifecycles; 39/45 exits via the trail)

| Policy | F0 engine | F1 close | F2 next-open | F3 +slip |
| --- | --- | --- | --- | --- |
| C15 | +0.1251 | −0.0350 | −0.0339 | −0.0598 |
| TD30 | +0.1295 | −0.0297 | −0.0291 | −0.0550 |
| F6B | **+0.1907** | −0.0244 | −0.0232 | −0.0484 |

* **Fill-assumption cost of F6B (F1 − F0):** **−0.2151 R/trade**
  [−0.2699, −0.1637]; F2 − F0: −0.2139 [−0.2696, −0.1624]; F3 − F0: −0.2391
  [−0.2968, −0.1855].
* **F6B − C15 within a model:** F0 +0.0656 [−0.0278, +0.1827] → F2 +0.0107
  [−0.0917, +0.1344] — the advantage compresses ≈ 6× under realistic fills
  (its sign survives on EVAL only).

### Cohort overlap and incremental EVAL-only diagnostic (10 lifecycles)

A direct join on `lifecycleId` across the committed outcome JSONL files
finds 35 shared IDs, 0 DEV-only IDs and 10 EVAL-only IDs. All 420 shared
(policy × fill-model × lifecycle) outcomes match in `exitR`, `reason` and
`minute`. The 960 outcome records therefore do **not** represent 80 independent
trades; there are 45 distinct lifecycles in total.

| Policy | F0 engine | F1 close | F2 next-open | F3 +slip |
| --- | --- | --- | --- | --- |
| C15 | +0.4904 | +0.2771 | +0.2778 | +0.2518 |
| TD30 | +0.4904 | +0.2771 | +0.2778 | +0.2518 |
| F6B | +0.7352 | +0.5478 | +0.5494 | +0.5234 |

The EVAL-only diagnostic uses already-consumed outcomes, not the frozen
fresh window. These ten lifecycles had positive simulated mean returns even
with realistic fills, but the small, selected, previously consumed cohort
cannot establish an independent edge or justify promotion. The DEV and EVAL
results must not be pooled or cited as independent replication. The reported
whole-cohort estimates and paired within-cohort CIs remain unchanged.

## 5. Findings

1. **The stop-touch fill assumption is the single largest per-trade effect in
   the entire policy comparison** — worth ≈ **+0.22 R/trade** to F6B (and,
   symmetrically, to C15/TD30 whose exits use the same pricing), dwarfing the
   F6B − C15 edge itself (+0.014 / +0.066 R on the consumed windows).
2. **Under realistic fills, absolute profitability goes negative on both
   consumed windows** (F6B −0.187 / −0.023 R at F2); the confirmation edge
   does not survive as an absolute-profit edge.
3. **F6B's advantage over C15 is not robust to the fill assumption:** it
   inverts on DEV and compresses ~6× on EVAL. The three-close confirmation
   trades "exit later, at a worse market price" against "exit earlier, at an
   assumed stop price" — the latter is where its measured benefit lives.
4. Directionally (EVAL), F6B ≥ TD30 ≥ C15 ordering survives within every
   model — the *ordering* is fill-robust; the *magnitudes* are not.

## 6. What this changes — and what it deliberately does not

* **Nothing in the frozen protocol changes.** Doc 19 (December-28 F6B
  fresh-window qualification) and the pinned engine are untouched; the single
  run, its decision rule and its content-hash pins operate exactly as
  registered. December 28 begins the window; doc 19 requires fully closed
  weekly blocks and at least 100 lifecycles unless the owner directs an
  earlier eligible test. Do not run a partial-window or interim replay. This document and its script are research-side disclosure.
* **Interpretation discipline (mandatory context for the December-28 read):**
  the frozen protocol's numbers are `F0_ENGINE_STOP` numbers by construction.
  Should the fresh-window run CONFIRM F6B, the confirmation holds under the
  pinned engine's pricing; §4 quantifies how much of the measured performance
  rests on the stop-touch fill assumption. This disclosure belongs in any
  qualification memo that reports the December-28 result.
* **Any protocol change is the owner's separate decision.** Reporting a
  realistic-fill sensitivity alongside the frozen primary metric, or
  re-registering an exit-realist protocol, requires a NEW registration under
  the same fresh-window discipline (doc 19 §freeze; doc 24 §8 pattern) — it
  cannot be patched into doc 19 after registration.
* The effect is a property of the SIMULATION's fill model, not of the
  production ladder: the deployed APG protection executes at market through
  the broker and already pays real exit costs — this study narrows the gap
  between simulated and executable performance, which is exactly the class of
  risk the actual-trade export (D1) is designed to measure.

## 7. Evidence checksums

Deterministic outputs of the study (committed under `artifacts/apg006s/evidence/`):

```
sens-dev-summary.json / sens-eval-summary.json  (per-model stats + paired deltas)
sens-dev-outcomes.jsonl / sens-eval-outcomes.jsonl  (per-lifecycle outcomes, 4 models × 3 policies)
```

Regenerate: run the script per §Usage on the two consumed corpora at
cost-scale 1 (deterministic seed 20261226); the summaries must be
byte-identical. Engine parity targets: C15 +0.0208 / F6B +0.0351 (DEV),
C15 +0.1251 / F6B +0.1907 (EVAL) at `F0_ENGINE_STOP`.
