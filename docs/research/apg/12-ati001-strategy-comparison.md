# IREX-ATI-001 (APG-005) — Comparative Strategy Performance Report

**Study:** ATI-001 §3/§5/§7/§10 · **Date:** 2026-12-25 · **Harness:** `apps/api/scripts/ati-replay.ts` (`ati-replay-v1.0.0`) — imports the EXACT production modules (zero drift)

## 1. Candidates compared

| Policy | What it is | Source |
| --- | --- | --- |
| A | Deployed paper profit-lock ladder (the production baseline) | apg-replay-v2 v2.2.0 (APG-004 frozen outcomes) |
| C15 | Fixed 1.5×ATR(15) trailing stop, activation bar 15 | apg-replay-v2 (APG-004) |
| **F6B** | C15 + 3-bar consecutive-close confirmation — the APG-004 pre-registered challenger | apg-replay-v2 (APG-004) |
| MPH | Micro-Profit Harvesting (§3A): cost-adjusted dynamic target, early unsuccessful-entry cut, momentum-sensitive harvest, small-profit trail | ati-strategies.ts (ATI-001) |
| ATH | Adaptive Trend Harvesting (§3B): C15 base + F6B confirmation + momentum-widened adaptive trail + peak-retention floor + economically-justified partial harvest | ati-strategies.ts |
| PST | Predictive Swing Trading (§3C): M15/H1 structure holds, reversal-forecast exits, wide aligned trail, no forced time close | ati-strategies.ts |
| ISS | Dynamic selection (§5): MHPE horizon mapping + regime + cost gates + user-mode constraints; transitions between families | ati-strategy-selector.ts |
| ISS_COUNTER | ISS + ICPE close-and-reverse sequences (§6), after both cost sets | ati-counter-engine.ts |

All policies run under the identical cost model (spread table, 0.2-pip slip, 0.02R commission, exit leg on every exit; counter entries additionally pay the half-spread entry leg), identical barrier semantics (SL wins same-bar ties, barrier fills at the barrier), identical fill causality (decision at minute t fills at t+1 open).

## 2. Evaluation windows and their consumption status

| Window | Lifecycles | Status | Role in this study |
| --- | --- | --- | --- |
| 2026-11-16..12-18 ("oos") | 364 | **Consumed** (APG-002/004 evaluation); overlaps MHPE train (11-16..12-11) | DEVELOPMENT VIEW (in-sample for MHPE) — diagnostics only |
| 2026-12-21..23 ("fresh") | 35 | **Consumed** (APG-003/004 fresh evaluation) | EVAL window (out-of-sample for MHPE) |
| 2026-12-24 ("final") | 10 | **Consumed** (APG-004 frozen final run) | EVAL window (out-of-sample for MHPE) |

**No unconsumed market data exists as of 2026-12-25** (Christmas closure; next market day 2026-12-28). The EVAL window is therefore *out-of-sample for the MHPE models* but NOT fresh data in the APG-lineage sense. **No fresh-OOS qualification claim is made anywhere in this study.**

## 3. Headline results

### 3.1 EVAL window (n=45; 1× costs)

| Policy | mean R/trade | total R | win | PF | MDD | Δ vs A (R/trade, trade CI95 / day-clustered CI95) |
| --- | --- | --- | --- | --- | --- | --- |
| A | −0.048 | −2.18 | 53% | 0.88 | 9.2R | — |
| C15 | +0.125 | +5.63 | 49% | 1.76 | 4.5R | +0.174 [−0.05,+0.38] / **[+0.02,+0.27]** |
| **F6B** | **+0.191** | **+8.58** | 49% | **2.05** | 4.5R | **+0.239 [−0.02,+0.47] / [+0.01,+0.45]** |
| MPH | −0.143 | −6.45 | 64% | 0.42 | 9.9R | −0.095 [−0.31,+0.14] / [−0.24,+0.06] |
| ATH | −0.104 | −4.70 | 24% | 0.44 | 9.8R | −0.056 [−0.29,+0.16] / [−0.20,+0.08] |
| PST | −0.074 | −3.34 | 33% | 0.55 | 8.4R | −0.026 [−0.25,+0.20] / [−0.17,+0.15] |
| ISS | −0.108 | −4.85 | 27% | 0.47 | 10.0R | −0.060 [−0.30,+0.16] / [−0.21,+0.09] |
| ISS_COUNTER | −0.108 | −4.85 | 27% | 0.47 | 10.0R | (no qualified counters; identical to ISS) |

F6B vs C15: +0.066R/trade, CI95 [−0.029, +0.179] (trade) / [−0.048, +0.201] (day-clustered) — directionally consistent with APG-004's pooled paired estimate (+0.047..+0.053R), not independently significant on this small window.

### 3.2 Cost sensitivity (R3 CORRECTED — full recalculation in doc 18)

The r2 version of this table was partial (ATI families lumped into one range,
no stressed scenario). The corrected table (identical cost assumptions, both
engines, pre-registered scenarios normal 1× / doubled 2× / stressed 3×):

| Policy | 1× | 2× | 3× (stressed) | slope R/(×) |
| --- | --- | --- | --- | --- |
| A | −0.048 | −0.162 | −0.275 | −0.113 |
| C15 | +0.125 | +0.012 | −0.101 | −0.113 |
| **F6B** | **+0.191** | **+0.078** | −0.036 | −0.113 |
| MPH | −0.143 | −0.236 | −0.335 | −0.096 |
| ATH | −0.104 | −0.217 | −0.331 | −0.113 |
| PST | −0.074 | −0.187 | −0.300 | −0.113 |
| ISS | −0.108 | −0.221 | −0.334 | −0.113 |
| ISS_COUNTER | −0.108 | −0.221 | −0.334 | −0.113 |

At doubled costs only F6B (and marginally C15) remain positive on EVAL; at
stressed 3× costs nothing is positive on either window. The F6B-vs-A paired
edge (+0.239R/trade on EVAL, +0.264R/trade on DEV, CIs excluding zero) is
cost-scale-invariant by construction (the exit-leg cost depends only on
instrument and stop distance, never on exit time — doc 18 §5.4). Full matrix
with win rates, PF, MDD, per-instrument shares and the DEV window: doc 18.

### 3.3 Development view (n=364; MHPE in-sample — diagnostics only)

A −0.163 · C15 +0.050 · **F6B +0.102** (vs A +0.264 [ +0.190,+0.339 ]; vs C15 +0.051 [+0.016,+0.089]) · MPH −0.135 · ATH −0.152 · PST −0.144 · ISS −0.151. The ATI families are statistically indistinguishable from the deployed ladder (CIs cross 0 vs A) but clearly below C15/F6B (CIs exclude 0 vs C15 on this larger window).

### 3.4 Positive instruments (EVAL, 1×)

F6B and C15: **5/6 instruments positive (83%** — clears the ≥67% threshold). ATI families: 1–2/6 (17–33%).

## 4. Verdict

1. **F6B strengthens as the leading exit-protection candidate** — the second consecutive window family where it beats C15, positive at doubled costs, 83% positive instruments, day-clustered CI vs A excluding zero on the EVAL window. It remains **SHADOW**: the EVAL window is consumed data; the pre-registered fresh-data confirmation (first unconsumed window, 2026-12-28+) is the required next step, exactly as APG-004 pre-registered.
2. **The ATI-001 strategy families (MPH/ATH/PST/ISS) do NOT qualify.** They fail vs the simpler C15/F6B on every window and cost scale. They are delivered in SHADOW mode, operational and instrumented, but the directive's own bar — "Do not replace … without evidence that a replacement is superior" — is not met, and the evidence points the other way.
3. **Where the forecast layer earned its keep in this cycle:** guard rails, not exits — the ISS cost gates kept it out of the micro-profit band (MPH never selected on EVAL/DEV), and the ICPE qualification criteria refused every counter candidate on both windows (doc 13). The §2 replay forensics explain why: unconditional counters lose money; thin direction edges do not convert into exit value on these windows.

## 5. Statistical posture

- Paired per-trade bootstrap CI95 (n=1000–2000, seeded mulberry32) and **day-clustered** bootstrap CI95 (correlated observations within a trading day accounted for).
- Multiple comparisons: 8 policies × 2 bases × 2 windows are reported in full; the verdict uses only the pre-registered comparisons (F6B vs C15 vs A) and treats everything else as descriptive. A Holm correction on the F6B-vs-A family would not change any conclusion drawn.
- Small-sample disclosure: the EVAL window has n=45 lifecycles (the only MHPE-out-of-sample data that exists); CIs are correspondingly wide and are reported as such.

## 6. Reproduction

```bash
# EVAL window (fresh + final lifecycles), 1x and 2x costs
npx ts-node --transpile-only -O '{"module":"commonjs"}' apps/api/scripts/ati-replay.ts \
  --lifecycles <eval-lifecycles.jsonl> --corpus-dir <ati-corpus> \
  --artifacts-dir artifacts/ati/models/mhpe --out-dir <out>
# APG baselines on the same windows (frozen engine)
npx ts-node --transpile-only -O '{"module":"commonjs"}' apps/api/scripts/apg-replay-v2.ts \
  --input <eval-lifecycles.jsonl> --policies A,C15,F6B [--cost-scale 2] \
  --out ... --summary ... --dump-outcomes ...
```

Outcome rows and summaries: `scripts/ati1/replay-eval*/`, `scripts/ati1/replay-dev/`, APG-004 outcome files (frozen).
