# IREX — F6B Exact Algorithm Specification (APG-006 security-closure round, item 8)

**Status:** REFERENCE DOCUMENT (describes the frozen implementation; changes
nothing) · **Date:** 2026-12-26
**Implementation (single source of truth):** `apps/api/scripts/apg-replay-v2.ts`
(engine v2.2.0), sha256
`f0fec3a07d6a0ab0a170686de388dd672633c473e0c6c3438a476ba15bb8677f`
at branch `feat/apg-006-ati-002` (file unchanged since APG-004; the file is
content-pinned by the frozen F6B fresh-window pre-registration, doc 19).

This document specifies F6B EXACTLY as implemented — activation thresholds,
trailing parameters, confirmation logic and exit behavior — so that the
frozen December 28 qualification protocol (doc 19) and any future study can
be reviewed against a precise, line-cited definition. Nothing in this
document modifies the implementation or the frozen protocol.

---

## 1. Identity and lineage

* Policy key: **F6B** — family `F6`, variant `B`.
* Registration: `F6B: { kind: 'C15_CONF', conf: 3 }` (apg-replay-v2.ts:210).
* Semantics: **C15 trailing stop (1.5 × ATR) with 3-bar consecutive-close
  pullback confirmation** — the position exits only after THREE consecutive
  M1 closes beyond the trailing stop, not on the first breach.
* Lineage: pre-registered in APG-004 as the leading challenger after the
  post-hoc F6B − C15 finding (+0.047…+0.053R/trade, CIs excluding zero, doc
  08 §3.2); strengthened by ATI-001 r2 (+0.066 vs C15 on the consumed EVAL
  window, doc 12) and the R3 cost matrix (only policy still positive at
  doubled costs, doc 18); awaiting its single fresh-window test (frozen
  protocol, doc 19 — first eligible data 2026-12-28).

## 2. Per-bar state (apg-replay-v2.ts:916-927)

For each lifecycle the engine maintains, per policy:

| State | Init (BUY / SELL) | Update at bar m |
| --- | --- | --- |
| `peakPrice` | −∞ / +∞ | running max of `high` (BUY) / running min of `low` (SELL), **inclusive of bar m** |
| `atr` | 0 | mean of `high − low` over the trailing window `candles[max(0, m−14) .. m]` (≤ 15 bars, growing before minute 14; simple mean, NOT Wilder-smoothed) |
| `breachBars` | 0 | consecutive-bar confirmation counter (see §4) |

`distance = |entryPrice − stopLoss|` (the R denominator from the admission
facts), `entryPrice` = broker fill (fallback: requested entry).

## 3. Trailing stop level (apg-replay-v2.ts:925-927)

```
trailStop(k) = BUY:  peakPrice − k · atr
              SELL: peakPrice + k · atr
F6B uses k = 1.5 (the C15 multiple; NOT configurable per variant — only
`conf` varies within the C15_CONF family)
```

The stop is recomputed EVERY bar from the running peak and the current
15-bar mean range. There is **no breakeven floor, no profit-activation
threshold and no regime adaptation** in F6B — the trail is armed from the
warmup minute onward regardless of profit state.

## 4. Confirmation logic — the ONLY exit signal (apg-replay-v2.ts:1009-1015)

```typescript
case 'C15_CONF': {
  const stop = trailStop(1.5);
  const breach = m >= 14 && (BUY ? raw.c <= stop : raw.c >= stop);
  s.breachBars = breach ? s.breachBars + 1 : 0;
  if (s.breachBars >= 3) fillExit(key, m, 'ATR_TRAIL_CONF_3', rOf(stop));
}
```

* **Warmup / activation threshold:** no trail exit before minute index 14
  (the 15th M1 bar) — the ATR window must hold 15 bars. Before that, only
  the broker barriers of §5 can exit.
* **Breach test:** the bar's CLOSE (not its low/high) must be at or beyond
  the CURRENT bar's trailing-stop level.
* **Confirmation:** `breachBars` increments on each breaching bar and RESETS
  TO ZERO on any bar whose close is back on the profitable side of the
  (recomputed) stop. The exit fires on the **third consecutive breaching
  close** — each judged against its own bar's stop level (peak and ATR
  evolve across the three bars).
* A deep single-bar spike that closes back inside the trail does NOT exit.

## 5. Exit behavior and pricing

Evaluation order per bar (apg-replay-v2.ts:907-916):

1. **Broker barriers first** (identical to every policy): the original
   stop-loss fills at −1R and the original take-profit fills at its R
   multiple when touched intrabar (`low ≤ SL` for BUY / `high ≥ SL` for
   SELL; `high ≥ TP` / `low ≤ TP`; both touched in one bar ⇒ SL wins —
   conservative). The close-based mark reaching −1R also exits at −1R.
2. **F6B trail exit** (§4) — priced as a stop-touch fill: `exitR =
   R(stop) − exitCostR`, i.e. the fill is priced AT the trailing-stop
   level of the confirmation bar, not at the next bar's open
   (apg-replay-v2.ts:762-784, the `barrierR` branch).
3. **Run to end:** if no exit fires within the exported window, the
   lifecycle ends at the last recorded state (`RUN_TO_END`).

**Exit-leg cost** (apg-replay-v2.ts:143-157, charged on every exit):

```
exitCostR = max(0.03, (spreadPips/2 + 0.2) · pip / distance + 0.02)   [at cost-scale 1]
spreadPips: EURUSD 0.6 · GBPUSD 0.9 · USDJPY 0.7 · AUDUSD 0.8 · USDCAD 1.0 · USDCHF 1.1
```

(`--cost-scale S` multiplies spread, slippage and commission; `distance ≤ 0`
degrades to the 0.08R decision-cost fallback.) Causality: decisions at
minute m use candles with `bucket + 60s ≤ m` only.

## 6. What F6B is NOT (variants it must not be confused with)

* **F6A** (`conf: 2`) — two-bar confirmation; not F6B.
* **C15** — the same 1.5 × ATR trail WITHOUT confirmation (exits on the
  first breaching close).
* **C15R** — regime-adaptive k per the frozen map (APG-003).
* **TD30** (APG-006 research script, not in the pinned engine) — k = 1.5
  for the first 30 minutes then k = 1.0, no confirmation. The proposed
  F6B × TD30 combination is specified separately in doc 24 (PROPOSAL —
  not registered, not implemented in the pinned engine).

## 7. Frozen-protocol references

* Fresh-window qualification: doc 19 (`19-ati001-r3-f6b-fresh-window-
  pre-registration.md`) — FROZEN 2026-12-26; single run
  `--policies A,C15,F6B` on ≥100 accumulated fresh lifecycles; paired
  F6B − C15 with trade-level AND day-clustered bootstrap CI95; the engine
  file is content-pinned by every freeze manifest.
* This document cites the engine by sha256 so any future change to the
  implementation is detectable against the frozen protocol.
