# APG 08 — IREX-APG-004 Final Qualification: pooled C15 evidence, open-to-close protection family, and the C15 operational candidate

**Date:** 2026-12-25
**Branch:** `feat/apg-004-final-qualification` (base: APG-003 `f1288e56` + main `496aa55d`, merged cleanly — #1088 account-scoped dynamic LIVE lot ceilings coexists with the APG lineage)
**Engine:** `apg-replay-v2` v2.2.0 (F-series + `--cost-scale` + `--policies` + `--dump-regimes`; reproduces the APG-003 frozen outcomes **455/455 exact** — see §6)

---

## 0. Verdict in one paragraph

The directive asked for the most profitable, reliable exit-protection mechanism regardless of complexity. A pre-registered open-to-close protection family (F1–F7, 17 variants) was designed to address every protection objective from position open, the selection rule was frozen before any run, and the mechanical 1-SE procedure on the train window selected — **C15, the fixed 1.5×ATR trailing stop, for the fourth consecutive study**. Nothing in the full-trade family beats it with protocol discipline: the strongest post-hoc finding is that **F6B (C15 with a 3-bar pullback confirmation) is paired-better than C15 by +0.047…+0.053R/trade with CIs excluding zero on every pooled set** — but that evidence was observed after selection and therefore CANNOT trigger a policy change under the project's own rules; it is the leading pre-registered hypothesis for the next qualification cycle. C15's own case strengthens materially: pooled across all four available historical windows (824 unique lifecycles, not the previously reported 838 — see §1.1) its net benefit vs the deployed ladder is **+120.8R, CI95 [+0.097, +0.197] per trade**, positive on 5/6 instruments (all but USDJPY n.s.), positive in RANGE and STRESSED regimes, and its edge survives execution costs up to ~1.5× the research cost model. C15 is delivered as the initial APG production candidate in runtime form (doc 09); the E-family stays SHADOW; **production qualification on ACTUAL trades remains blocked on the read-only export (standing blocker since APG-001), and no LIVE activation is claimed or performed.**

---

## 1. The pooled C15 analysis across all four windows

### 1.1 Window inventory and count reconciliation (integrity first)

| Window | Dates (UTC) | n | Consumption status |
| --- | --- | --- | --- |
| trainval (train 286 + validation 76 + dev 63) | 2026-10-01..11-13 | 425 | **DEVELOPMENT-CONSUMED** — E-model training/calibration, C15R k-selection, APG-004 F/C15 selection |
| frozen OOS | 2026-11-16..12-18 | 364 | **QUALIFICATION-CONSUMED** — APG-002 frozen window (2 runs, disclosed there) |
| fresh | 2026-12-21..12-23 | 35 | **QUALIFICATION-CONSUMED** — APG-003 fresh window (1 run) |
| final | 2026-12-24 | 10 | **FRESH** — this study, 1 run, frozen sha256 before the run |

**The "838" reported in APG-003 `BLOCKERS.md` §B1 was an arithmetic slip.** Doc 07 §5 counted 425+63+364+35 = 887, which double-counts the dev window (the dev 63 are a strict subset of the trainval file — exact lifecycleId match verified). The deduplicated truth is **824** unique pre-existing lifecycles; adding the 2026-12-24 final window gives **834**. All APG-004 aggregates use deduplicated counts.

### 1.2 C15 per window (net benefit vs the deployed ladder A, bootstrap CI95, 5,000 resamples)

| Window | n | C15 mean benefit | CI95 | Verdict |
| --- | --- | --- | --- | --- |
| train | 286 | +0.061 | [−0.031, +0.148] | n.s. (selection window) |
| validation | 76 | +0.238 | [+0.074, +0.395] | **significant** |
| dev | 63 | +0.035 | [−0.155, +0.219] | n.s. |
| frozen OOS | 364 | +0.213 | [+0.138, +0.286] | **significant** |
| fresh | 35 | +0.158 | [−0.120, +0.376] | n.s. (directional) |
| final | 10 | +0.227 | [−0.184, +0.616] | n.s. (underpowered by construction) |

### 1.3 Pooled aggregates — **not** independent fresh evidence

| Pooled set | n | C15 meanR | PF | maxDD | Benefit vs A | CI95 |
| --- | --- | --- | --- | --- | --- | --- |
| ALL 824 (mostly consumed) | 824 | +0.046 | 1.16 | 17.3R | **+0.147** | [+0.097, +0.197] |
| development 425 only | 425 | +0.045 | 1.15 | 17.3R | +0.089 | [+0.016, +0.161] |
| prior-qualification OOS 399 | 399 | +0.048 | 1.17 | 10.1R | **+0.208** | [+0.139, +0.278] |
| all-fresh-for-C15 409 (OOS+fresh+final) | 409 | +0.058 | 1.22 | 10.1R | **+0.209** | [+0.139, +0.276] |

The pooled 824 number is the broadest view but is dominated by development-consumed data; the honest headline for C15 is the **399/409-line prior-qualification and fresh-for-C15 sets** — windows C15's parameters never touched, but which earlier qualifications already reported on. **No pooled figure here is independent fresh qualification evidence**, and none is presented as such.

### 1.4 Per instrument (C15 benefit vs A, prior-qualification pooled n=399)

| Instrument | n | mean | CI95 | net |
| --- | --- | --- | --- | --- |
| AUDUSD | 69 | +0.262 | [+0.126, +0.398] | +18.1R |
| USDCAD | 50 | +0.282 | [+0.091, +0.487] | +14.1R |
| GBPUSD | 67 | +0.244 | [+0.070, +0.434] | +16.4R |
| EURUSD | 61 | +0.236 | [+0.065, +0.416] | +14.4R |
| USDCHF | 65 | +0.225 | [+0.109, +0.355] | +14.6R |
| USDJPY | 87 | +0.063 | [−0.123, +0.251] | +5.5R (n.s.) |

Positive on all six pairs, statistically significant on five; USDJPY is the weak spot (largest n, weakest effect) — disclosed as-is.

### 1.5 Per regime (majority regime over decision minutes; prior-qualification pooled)

| Policy | RANGE (n=219) | STRESSED (n=127) | TRENDING (n=53) |
| --- | --- | --- | --- |
| A deployed ladder | −0.172 | −0.124 | −0.200 |
| C15 | +0.074 | +0.050 | −0.065 |
| F6B (post-hoc challenger) | +0.101 | +0.103 | +0.059 |

C15 improves the ladder in every regime but does not itself profit in TRENDING; F6B is the only mechanism positive in all three regimes on this set.

---

## 2. Actual iRexPro trade evaluation — status and the delivered bridge

**The authorized read-only export of DEMO/LIVE trade lifecycles has still not been executed** (standing blocker since APG-001; the runbook exists since APG-002 §4). The sandbox contains zero actual trade rows by design, and per the directive's own integrity rules no synthetic numbers are presented as production results.

What APG-004 delivers so §2 executes the moment the export runs:

1. **`scripts/apg/apg4-actual-trade-replay-export.sql`** — operator-run, read-only: joins `trading.trades` (allocation-authoritative initial risk, immutable entry lineage) with `market_data.provider_quote_candles` (the same broker-native M1 store the runtime consumes) and emits **replay-engine-compatible lifecycle JSONL** including `accountType`/`accountCurrency`, with a skipped-trade summary so nothing disappears silently.
2. **`scripts/apg/apg4-replay-actual-trades.py`** — replays the six-mechanism set on the REAL trade paths, split DEMO/LIVE, and reports **how much additional net profit each mechanism could have preserved vs the production exits, in R and account currency**.
3. Engine v2.2.0 accepts `accountType` on lifecycle rows so actual exports replay with correct facts.

**Research-corpus proxy results** (the 824 lifecycles; clearly labeled — NOT actual trades). The six mechanisms the directive named, prior-qualification pooled set (n=399), net benefit vs production exits:

| Mechanism (directive §2) | Policy | meanR | netR | PF | benefit vs A [CI95] |
| --- | --- | --- | --- | --- | --- |
| Existing production exits | A | −0.160 | −64.0R | 0.66 | — |
| C15 fixed 1.5 ATR trailing | C15 | +0.048 | +19.0R | 1.17 | +0.208 [+0.139, +0.278] |
| Adaptive trailing | C15R | +0.049 | +19.6R | 1.18 | +0.209 [+0.138, +0.279] |
| Break-even adjusted for costs | F1C | −0.154 | −61.4R | 0.75 | +0.007 [−0.093, +0.107] |
| Hybrid momentum + ATR | F2A | +0.056 | +22.3R | 1.20 | +0.216 [+0.147, +0.288] |
| Peak-profit retention | F3A | −0.156 | −62.4R | 0.74 | +0.004 [−0.077, +0.087] |
| (post-hoc challenger) | F6B | +0.096 | +38.2R | 1.32 | +0.256 [+0.185, +0.327] |

The proxy picture: ATR-trailing-family mechanisms preserve substantial profit; stop-floor mechanisms (BE-cost, peak-retention) do not — they convert too many winners into cost-neutral scratches. This is the hypothesis the actual-trade replay must confirm or refute.

---

## 3. Protection throughout the trade (from position open, not a fixed TP%)

The deployed ladder waits for +0.395R before any protection; the F-family was designed to cover the whole trade. All variants were pre-registered in the engine before any run; parameters were chosen a priori from the APG-002/003 evidence, and the ONLY selection is a mechanical train-window pick with the 1-SE rule:

- **F1 BE_COST** (arm at 0.3/0.5/1.0R; stop at entry ± exit-cost offset — a TRUE net-zero breakeven, unlike D's gross-entry breakeven which nets −cost) — *prevent winners becoming losers.*
- **F2 HYBRID** (momentum-scaled k: 1.0/1.25 against, 2.0/2.25 with the position) — *let healthy trends continue, tighten when momentum fades.*
- **F3 PEAK_RET** (arm 0.5/1.0R, keep 40–60% of peak) — *preserve accumulated peak profits.*
- **F4 EARLY_CUT** (never-profitable and ≤ −0.5/−0.65R within 30/60 min ⇒ cut) — *minimize avoidable losses from the first minute.*
- **F5 C15+BE** (both triggers), **F6 C15_CONF** (exit only after 2/3 consecutive closes beyond the trail — *avoid premature exits during normal pullbacks*), **F7 C15+EARLY_CUT** (both ends protected).

### 3.1 Selection result (train n=286, mechanical)

Best-by-mean was **F6B** (+0.105, SE 0.047); the 1-SE band [≥ +0.058] contained {C15, C15R, F2A, F2B, F6A, F6B}; the pre-registered simplicity order selected **C15** (+0.061). Verification (never selected on): C15 +0.238/+0.035 (val/dev), F6B +0.252/+0.127.

### 3.2 The honest post-hoc finding: F6B > C15, paired

| Set | F6B − C15 mean | CI95 |
| --- | --- | --- |
| all 824 | +0.047 | [+0.024, +0.072] |
| development 425 | +0.046 | [+0.014, +0.079] |
| prior-qualification 399 | +0.048 | [+0.014, +0.086] |
| fresh-for-C15 409 | +0.053 | [+0.019, +0.091] |

Every CI excludes zero. This was observed after the selection ran, so under the project's discipline it **cannot** replace C15 now (that would consume the evaluation windows as selection data — exactly what the directive's "do not tune against the final qualification window" forbids in spirit). It is recorded as the **pre-registered hypothesis for the next qualification cycle**: F6B vs C15, paired, on accumulated fresh windows (≥100 lifecycles) and on actual trades. F6B's mechanism (3-bar confirmation) directly targets premature-exit-during-pullback, and it is the only policy positive in all three regimes (§1.5) and the most cost-robust (§4).

---

## 4. Evidence quality (the directive's metric list, prior-qualification pooled n=399 unless stated)

| Metric | A (production) | C15 | C15R | F2A | F6B | F1C | F3A |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Total net profit (R) | −64.0 | **+19.0** | +19.6 | +22.3 | +38.2 | −61.4 | −62.4 |
| Profit factor | 0.66 | 1.17 | 1.18 | 1.20 | **1.32** | 0.75 | 0.74 |
| Max drawdown (R) | 67.7 | **10.1** | 10.5 | 11.9 | 12.6 | 69.2 | 70.9 |
| Avg winning trade (R) | +0.59 | +0.69 | +0.69 | +0.71 | +0.79 | +2.22 | +1.00 |
| Avg losing trade (R) | −0.99 | −0.52 | −0.52 | −0.53 | −0.58 | −0.76 | −1.09 |
| Peak-profit retention* | −0.98 | −0.37 | −0.38 | −0.36 | −0.38 | −1.14 | −1.11 |
| Winner→loser rate* | 42.4% | 47.9% | 47.9% | 47.4% | 45.4% | 74.4% | 50.1% |
| Premature-TP exit rate (OOS) | — | 26.9% | 25.8% | 27.2% | 25.3% | 15.4% | 20.6% |

\* Both metrics inherit the APG-003 §D structural bias (the ladder's early tiny-profit exits distort the denominators); the economic accounting is the arbiter — and it favors the trail family decisively.

**Execution costs and slippage sensitivity** (OOS n=364, research cost model scaled):

| Cost scale | A | C15 | C15R | F2A | F6B |
| --- | --- | --- | --- | --- | --- |
| 0.5× | −0.105 | +0.108 | +0.112 | +0.117 | +0.160 |
| 1.0× | −0.163 | +0.050 | +0.054 | +0.059 | +0.102 |
| 2.0× | −0.279 | −0.066 | −0.063 | −0.058 | −0.015 |
| 3.0× | −0.395 | −0.182 | −0.179 | −0.174 | −0.131 |

The trail family's benefit vs the ladder is cost-scale-invariant (both pay proportionally), but **absolute profitability breaks even near ~1.5× costs for C15** (F6B near ~2×). The research cost model (half-spread + 0.2 pips slippage + 2% commission in R) is load-bearing; the actual-trade replay must replace it with broker-realized costs before any LIVE decision.

**Statistical confidence**: all CIs are lifecycle-level paired bootstrap (5,000 resamples, seeded 20261225). C15's benefit vs A is significant on validation, OOS, and every pooled set; never on train/dev/fresh/final individually.

**Fresh out-of-sample adequacy — the honest blocker**: the final window added n=10 (Christmas Eve 2026 — the only unconsumed market day; 2026-12-25/26 the market is closed). **A sufficiently large fresh OOS dataset for production qualification has NOT been collected** — this cannot be honestly claimed from n=10. The requirement stands and has a concrete path: (a) accumulate fresh windows each trading day (the fetch/freeze/replay pipeline is now a repeatable script set), (b) execute the actual-trade export. Until then: **no production qualification is claimed, and LIVE stays structurally unreachable.**

---

## 5. C15 prepared as the initial APG production candidate

Runtime delivery (detail in doc 09): `apps/api/src/modules/trading/apg/trail-protection.ts` — the qualified C15 semantics as a protective-stop modifier with configurable ATR protection (k, ATR window, activation bar per env), position monitoring on the existing 5s loop, **stateless restart recovery** (recomputed from the candle store + broker stop; the broker stop is the persisted state), **idempotent closure/modify execution** (decisionId per M1 bucket + the execution-safety adapter's locks/dedupe), **broker reconciliation every tick** (never-widen vs the broker's current stop; missing stop ⇒ fail-closed refusal), and **independent DEMO/LIVE settings** (DEMO defaults SHADOW; LIVE defaults DISABLED and has no executing mode value — structural). Predictive models remain SHADOW (registry r3 unchanged; promotion NONE). 17 unit tests cover every invariant.

## 6. Integrity disclosures

1. Engine v2.2.0 reproduces the APG-003 frozen qualification outcomes **455/455 rows exact** (all 13 policies × 35 lifecycles: exitR, reason, minute) — the upgrade is provably non-destructive.
2. A code smoke test of the engine ran once on the DEV window (12 policies) to validate execution before selection; no choice was made on it — the selection script reads train outcomes only, mechanically.
3. The final window (n=10) was fetched, built with the identical deterministic rules, and sha256-frozen BEFORE the single run; the manifest was re-verified immediately before that run. One run, no reruns.
4. F6B's superiority is post-hoc evidence, reported as such, and does not change the selected candidate.
5. All windows' consumption status is labeled in every table; pooled figures are never presented as fresh qualification evidence.
6. MFE/MAE under-approximation (5s marks) and CLOSE_HALF blending are inherited limitations, unchanged.

## 7. What would change the verdict

1. **Actual-trade replay** (export runbook) confirming or refuting the trail family's preserved profit on real DEMO/LIVE trades with broker-realized costs.
2. **Fresh-window accumulation** to ≥100 lifecycles, then the pre-registered paired F6B-vs-C15 test.
3. A per-regime sample large enough to make TRENDING-regime exits a solvable problem (n=53 today).
