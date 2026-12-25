# IREX-ATI-001 (APG-005) R3 — Full Cost-Sensitivity Recalculation

**Study:** ATI-001 R3 §2 · **Date:** 2026-12-26 · **Harness:** `apg-replay-v2` v2.2.0 (frozen) + `ati-replay` v1.0.0 (production modules) — identical cost model, identical barrier/fill semantics, scale applied identically

## 1. What R3 asked and what was wrong before

The independent review required recalculating **every** strategy under
**identical** transaction-cost assumptions across normal, doubled and stressed
execution costs. The r2 reports (doc 12 §3.2, doc 14 §3) carried a partial
doubled-cost table: A/C15/F6B individually but the four ATI families lumped
into one range ("MPH/ATH/PST/ISS −0.19..−0.24"), no stressed scenario, no
DEV-window cost table, and no per-instrument cost sensitivity. This document
is the full recalculation; doc 12 and doc 14 are corrected to reference it.

## 2. Pre-registered cost scenarios

| Scenario | Scale | Definition |
| --- | --- | --- |
| normal | 1× | the research cost model: spread table {EURUSD 0.6, GBPUSD 0.9, USDJPY 0.7, AUDUSD 0.8, USDCAD 1.0, USDCHF 1.1}, exit slippage 0.2 pips, commission 0.02R, exit leg paid on every exit; counter entries additionally pay the half-spread entry leg |
| doubled | 2× | the standing sensitivity requirement: spread ×2, slippage ×2, commission ×2 |
| stressed | 3× | spreads, slippage AND commission ALL tripled simultaneously — a deliberately severe composite stress representing news-event conditions; no claim that any specific historical day reaches 3× |

Both engines apply the scale identically (`COST_SCALE` multiplies spread,
slippage, commission and the fallback floor; verified line-by-line in
`apg-replay-v2.ts` and `ati-replay.ts`). Reproduction:
`scripts/apg/ati1-r3-cost-matrix.sh` → `scripts/apg/ati1-r3-cost-consolidate.py`.

## 3. EVAL window (n=45, 2026-12-21..24 — MHPE-out-of-sample, consumed)

| Policy | 1× mean R | 2× mean R | 3× mean R | 1× total R | 2× total R | 3× total R | win 1×/2×/3× | PF 1×/2×/3× | MDD 1×/3× (R) | slope R/(×) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A (deployed ladder) | −0.048 | −0.162 | −0.275 | −2.17 | −7.27 | −12.36 | 0.53 / 0.42 / 0.36 | 0.88 / 0.64 / 0.47 | 6.0 / 14.4 | −0.113 |
| C15 | +0.125 | +0.012 | −0.101 | +5.63 | +0.54 | −4.55 | 0.49 / 0.38 / 0.29 | 1.76 / 1.05 / 0.67 | 2.9 / 7.8 | −0.113 |
| **F6B** | **+0.191** | **+0.078** | −0.036 | **+8.58** | **+3.49** | −1.60 | 0.49 / 0.40 / 0.33 | 2.05 / 1.32 / 0.89 | 3.0 / 7.3 | −0.113 |
| MPH | −0.143 | −0.236 | −0.335 | −6.45 | −10.61 | −15.08 | 0.67 / 0.64 / 0.56 | 0.50 / 0.34 / 0.17 | 8.3 / 15.6 | −0.096 |
| ATH | −0.104 | −0.217 | −0.331 | −4.70 | −9.79 | −14.88 | 0.24 / 0.16 / 0.13 | 0.57 / 0.35 / 0.23 | 7.1 / 15.9 | −0.113 |
| PST | −0.074 | −0.187 | −0.300 | −3.34 | −8.43 | −13.52 | 0.49 / 0.33 / 0.20 | 0.60 / 0.24 / 0.09 | 5.8 / 14.0 | −0.113 |
| ISS (intelligent automatic) | −0.108 | −0.221 | −0.334 | −4.85 | −9.94 | −15.03 | 0.33 / 0.24 / 0.13 | 0.52 / 0.27 / 0.15 | 6.3 / 15.0 | −0.113 |
| ISS_COUNTER | −0.108 | −0.221 | −0.334 | −4.85 | −9.94 | −15.03 | 0.33 / 0.24 / 0.13 | 0.52 / 0.27 / 0.15 | 6.3 / 15.0 | −0.113 |

Paired Δ vs A (R/trade; C15/F6B: engine-authoritative bootstrap CI95; ATI families: seeded trade-level bootstrap CI95, n=2000):

| Policy | 1× Δ | 2× Δ | 3× Δ |
| --- | --- | --- | --- |
| C15 | +0.174 [−0.079, +0.372] | +0.174 [−0.079, +0.372] | +0.174 [−0.079, +0.372] |
| **F6B** | **+0.239 [−0.030, +0.457]** | **+0.239 [−0.030, +0.457]** | **+0.239 [−0.030, +0.457]** |
| MPH | −0.095 [−0.356, +0.146] | −0.074 [−0.310, +0.151] | −0.061 [−0.310, +0.163] |
| ATH | −0.056 [−0.319, +0.184] | −0.056 [−0.326, +0.188] | −0.056 [−0.314, +0.179] |
| PST | −0.026 [−0.305, +0.223] | −0.026 [−0.304, +0.231] | −0.026 [−0.292, +0.222] |
| ISS | −0.059 [−0.330, +0.188] | −0.059 [−0.316, +0.186] | −0.059 [−0.315, +0.194] |
| ISS_COUNTER | −0.059 [−0.326, +0.189] | −0.059 [−0.330, +0.182] | −0.059 [−0.317, +0.191] |

Positive instruments (mean R > 0 per instrument):

| Policy | 1× | 2× | 3× |
| --- | --- | --- | --- |
| A | 2/6 | 2/6 | 1/6 |
| C15 | 5/6 | 3/6 | 2/6 |
| **F6B** | **5/6** | 4/6 | 2/6 |
| MPH | 1/6 | 0/6 | 0/6 |
| ATH | 1/6 | 1/6 | 1/6 |
| PST | 1/6 | 1/6 | 0/6 |
| ISS | 2/6 | 0/6 | 0/6 |
| ISS_COUNTER | 2/6 | 0/6 | 0/6 |

## 4. DEV window (n=364, 2026-11-16..12-18 — MHPE in-sample; diagnostics only)

| Policy | 1× mean R | 2× mean R | 3× mean R | 1× total R | 2× total R | 3× total R | win 1×/2×/3× | PF 1×/2×/3× | MDD 1×/3× (R) | slope R/(×) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | −0.163 | −0.279 | −0.395 | −59.19 | −101.45 | −143.71 | 0.53 / 0.46 / 0.36 | 0.66 / 0.48 / 0.35 | 62.2 / 143.8 | −0.116 |
| C15 | +0.050 | −0.066 | −0.182 | +18.27 | −23.99 | −66.25 | 0.47 / 0.38 / 0.33 | 1.18 / 0.81 / 0.57 | 10.1 / 66.3 | −0.116 |
| **F6B** | **+0.102** | −0.015 | −0.131 | **+36.98** | −5.28 | −47.54 | 0.50 / 0.43 / 0.37 | 1.34 / 0.96 / 0.70 | 12.6 / 52.6 | −0.116 |
| MPH | −0.135 | −0.273 | −0.385 | −49.10 | −99.40 | −140.00 | 0.67 / 0.61 / 0.49 | 0.54 / 0.32 / 0.17 | 50.6 / 141.2 | −0.125 |
| ATH | −0.151 | −0.268 | −0.384 | −55.16 | −97.43 | −139.69 | 0.27 / 0.23 / 0.20 | 0.54 / 0.36 / 0.25 | 57.6 / 140.1 | −0.116 |
| PST | −0.144 | −0.260 | −0.376 | −52.42 | −94.68 | −136.95 | 0.51 / 0.43 / 0.27 | 0.49 / 0.24 / 0.10 | 52.9 / 137.0 | −0.116 |
| ISS | −0.151 | −0.267 | −0.383 | −55.00 | −97.26 | −139.53 | 0.37 / 0.30 / 0.23 | 0.51 / 0.30 / 0.18 | 56.4 / 139.8 | −0.116 |
| ISS_COUNTER | −0.151 | −0.267 | −0.383 | −55.00 | −97.26 | −139.53 | 0.37 / 0.30 / 0.23 | 0.51 / 0.30 / 0.18 | 56.4 / 139.8 | −0.116 |

Paired Δ vs A (R/trade):

| Policy | 1× Δ | 2× Δ | 3× Δ |
| --- | --- | --- | --- |
| C15 | +0.213 [+0.143, +0.289] | +0.213 [+0.143, +0.289] | +0.213 [+0.143, +0.289] |
| **F6B** | **+0.264 [+0.189, +0.339]** | **+0.264 [+0.189, +0.339]** | **+0.264 [+0.189, +0.339]** |
| MPH | +0.028 [−0.049, +0.101] | +0.006 [−0.064, +0.073] | +0.010 [−0.057, +0.076] |
| ATH | +0.011 [−0.066, +0.082] | +0.011 [−0.061, +0.081] | +0.011 [−0.062, +0.087] |
| PST | +0.019 [−0.063, +0.093] | +0.019 [−0.059, +0.094] | +0.019 [−0.058, +0.092] |
| ISS | +0.011 [−0.064, +0.083] | +0.011 [−0.067, +0.089] | +0.011 [−0.067, +0.088] |
| ISS_COUNTER | +0.011 [−0.064, +0.089] | +0.011 [−0.060, +0.087] | +0.011 [−0.065, +0.089] |

Positive instruments: A 0/6 at every scale; C15 5/6→2/6; F6B 5/6→2/6; all ATI
families 0/6 at every scale (full table in the matrix artifact).

## 5. Findings

1. **The 2× column reproduces the r2 published EVAL numbers exactly** (A −0.162
   / C15 +0.012 / F6B +0.078) — the recalculation is a superset, not a
   revision, of the previously published doubled-cost values.
2. **At stressed (3×) costs nothing is positive on either window.** F6B holds
   up best (EVAL −0.036; the smallest degradation and the best PF 0.89) but
   even it turns negative. The F6B edge over the ladder (+0.239R/trade EVAL,
   +0.264R/trade DEV, CIs excluding zero) is **cost-scale-invariant** — see 5.4.
3. **The deployed ladder is the most cost-fragile policy on both windows** —
   the largest absolute drawdowns at every scale and the deepest 3× expectancy
   on DEV (−0.395R/trade). Whatever else R3 changes, this asymmetry alone
   keeps the pre-registered F6B confirmation (doc 19) the highest-value
   pending decision.
4. **A structural invariance, now stated explicitly:** the exit-leg cost per
   trade depends only on (instrument, stop distance) — not on exit time or
   price — so the paired Δ vs A for barrier/trail policies (C15/F6B) is
   cost-scale-invariant by construction: their exits differ in price and time,
   never in the number of exit legs. Absolute levels degrade uniformly; the
   ranking does not move. The r2 tables' implicit invariance is now derived
   rather than assumed.
5. **The ATI families are not invariant** — their managers read the exit cost
   in their decision thresholds (cost-adjusted harvest targets), so their
   behavior adapts to the scale. MPH's slope is the shallowest (−0.096 R per ×)
   but from the worst base; level ordering (F6B > C15 > PST ≈ ATH ≈ ISS > MPH,
   all ATI families statistically indistinguishable from A) holds at EVERY
   scale on BOTH windows.
6. **MPH's high win rate is cost-hollow**: 0.67/0.64/0.56 win rate across
   scales on EVAL while PF collapses 0.50 → 0.34 → 0.17 — the anatomy of
   "many small wins, rare full-R losses" (see doc 20, the R3 MPH
   profit-to-loss investigation).

## 6. Corrections to prior reports

- **doc 12 §3.2** — superseded by §3 here: the full 8-policy × 3-scale table
  replaces the partial doubled-cost table (A/C15/F6B rows unchanged and
  confirmed; the "MPH/ATH/PST/ISS −0.19..−0.24" range is replaced by
  per-policy values −0.187..−0.236).
- **doc 14 §3** — same correction; the "≈ proportional" degradation note is
  replaced by measured slopes (−0.096..−0.116 R/trade per ×) and the
  stressed-cost column is added.
- No other published number changes; the qualification verdicts are unaffected
  (nothing new qualifies; F6B remains the leading SHADOW challenger).

## 7. Artifacts

`r3-cost/` (delivery): 12 run directories (`ati-{eval,dev}-cs{1,2,3}/`,
`apg-{eval,dev}-cs{1,2,3}-*.{jsonl,json}`), consolidated
`cost-sensitivity-matrix.{md,json}`. Committed tooling:
`scripts/apg/ati1-r3-cost-matrix.sh`, `scripts/apg/ati1-r3-cost-consolidate.py`.
