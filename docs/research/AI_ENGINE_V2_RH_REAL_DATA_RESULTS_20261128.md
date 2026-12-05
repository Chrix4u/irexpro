# iRexPro V2 — RH Phase: Real Historical Market Intelligence — Results

Phase: **Real historical market intelligence** (directive 2026-11-28).
Campaign artifact: `runs/v2-rh-campaign-20261128/rh-results.json`
(file SHA-256 `f2f4dfcf7c612696042e7f50fe6c01c4c52f039ca3e33112a7f4a08504545bf3`,
154,829 bytes; the runner's content hash excluding the trailing newline is
`ee9301fe…`; deterministic — a rerun over the same offline data produced a
byte-identical file).
Branch: `research/ai-engine-v2-champion-challenger-20261127`.
Authority: research-only (`executionAuthority: NONE`); V1 Champion untouched.

## 1. What was evaluated

Genuine, legitimately free public historical market data — NOT synthetic
fixtures, NOT private broker-account records:

- Six symbols: EURUSD, GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF.
- 12 complete months of HistData.com Generic ASCII bid/ask tick archives
  (2025-11 .. 2026-10), imported by the in-repo
  `import_histdata_ticks.py` into canonical UTC M1 midpoint bars
  (2,217,622 M1 bars; per-symbol ~370k; spread = last tick per minute;
  tick volume = activity).
- Aggregation to M5/M15/H1/H4 exclusively through the PI-1 contract
  (full-window buckets only; trailing partial buckets dropped; interior
  gap accounting; `closedBarAt` no-future-peek).
- Common prediction-opportunity grid from the PI stack: identical
  fixed-horizon outcome definitions for every candidate, FULL grid
  (abstention never shrinks denominators), decision spacing = label
  horizon (non-overlapping 60-minute outcomes), closed-bar-only features
  across M1/M5/M15/H1/H4, chronological walk-forward with purge +
  embargo, train-only scaler.

Chronological partitions (time-sealed, not row-shuffled):

| Partition | Period | Rows |
| --- | --- | --- |
| Development | 2025-11-02 .. 2026-06-30 | 24,416 |
| Validation | 2026-07-01 .. 2026-08-31 | 6,336 |
| **Untouched test** | 2026-09-01 .. 2026-10-30 | 6,317 |

The untouched test partition was sealed from all tuning: models are fit on
dev+val, thresholds derived on dev+val, and the test rows are read exactly
once at reporting time, for every candidate, with the multiplicity
disclosed (§6).

Candidates (PI-phase families; the previously-failed v-series families
are NOT repeated — see the failure-analysis doc): prior-baseline (simple
statistical baseline), L2 logistic, recency-weighted logistic, boosted
stumps 25/100; ridge, AR(5), boosted regression stumps.

Costs: REAL measured tick spreads per symbol (median points → pips:
EURUSD 0.3, GBPUSD 0.7, USDJPY 0.4, AUDUSD 0.9, USDCAD 1.2, USDCHF 0.8)
plus commission 0.2 pips baseline and a 0.6 pips high-commission
sensitivity schedule. Cost is normalized per-bar by ATR14, identical for
all candidates.

## 2. Layer A — prediction quality on the FULL common grid

### 2.1 Direction (forward 60-minute return sign — pure forward outcome)

| Model | dev walk-forward AUC | val AUC | **untouched-test AUC** |
| --- | --- | --- | --- |
| prior-baseline | 0.4982 | 0.5000 | 0.5000 |
| logistic-l2 | 0.5210 (z 5.09) | 0.5272 (z 3.75) | **0.5182 (z 2.50)** |
| recency-logistic | 0.5039 | 0.5296 | 0.5046 |
| stumps-25 | 0.5203 | 0.5242 | 0.5090 |
| stumps-100 | 0.5222 (z 5.37) | 0.5248 | 0.5104 |

**First genuinely positive out-of-sample finding of the V2 program**: a
small but consistent direction-prediction edge exists on real market data
and survives dev walk-forward, the validation months, AND the untouched
test months for the low-complexity logistic family (0.521 → 0.527 →
0.518). Its magnitude is small (AUC ~0.52), the recency variant does not
hold it on test (0.505), and the boosted variants decay toward it
(0.509/0.510) — the edge is concentrated in the 13-parameter linear
model, not in extra capacity.

Calibration on test (logistic-l2): Brier 0.2497, Brier skill +0.0011,
ECE 0.008 — the direction probabilities are close to honest for the
small edge that exists.

### 2.2 Vol-expansion regime (forward 24h realized vol > trailing 24h)

| Model | untouched-test AUC | Brier skill | ECE |
| --- | --- | --- | --- |
| prior-baseline | 0.500 | −0.0058 | 0.038 |
| logistic-l2 | 0.5954 (z 13.3) | +0.0298 | 0.029 |
| recency-logistic | 0.5828 | −0.0637 | 0.142 |
| stumps-25 | 0.5759 | +0.0146 | 0.017 |
| stumps-100 | **0.6006 (z 14.1)** | +0.0251 | 0.031 |

Volatility-regime prediction is REAL and robust on genuine data
(AUC ≈ 0.60 across families). This is genuine market-structure
predictability (intraday volatility clustering) — but it predicts variance
regime, not trade direction, and is NOT by itself a trading edge. It is
reported as an honest structural finding, excluded from any gate claim.

### 2.3 Expected return (fwdR regression, untouched-test rank IC)

- prior-mean IC ≈ 0; **ridge IC +0.0307 (z 2.44)**; AR(5) IC −0.0175;
  stumps-reg-25 IC +0.010.
- The ridge IC is consistent with the small direction edge (§2.1); AR(5)
  finds no exploitable mean-reversion structure at this horizon.

### 2.4 Continuation / reversal

Reported for completeness with the standing PI-phase caveats: their labels
partially embed past-return signs/thresholds, so Layer-A AUCs on these
tasks are partially feature-determined and are excluded from gate claims.
Their test AUCs are in the artifact (0.55-0.62 range) and must NOT be
interpreted as intelligence improvements.

## 3. Layer B — identical standardized fixed-horizon policy, after REAL costs

One identical policy for every candidate (entry above train-derived
per-symbol breakeven threshold, 60-minute fixed exit, constant sizing);
differences reflect direction-prediction quality only:

| Model | nTrades (test) | mean R/trade | 95% CI |
| --- | --- | --- | --- |
| logistic-l2 | 173 | **+0.260** | [−0.143, +0.664] |
| recency-logistic | 583 | −0.105 | [−0.344, +0.133] |
| prior / stumps | 0 | — | — |

The point expectancy is positive (+0.26 R/trade over 173 trades) but the
95% interval includes zero, so the after-cost expectancy is NOT
statistically credible. Under the high-commission schedule (0.6 pips)
the logistic policy trades far less (29 trades) at +0.37 R/trade — the
same non-conclusion with wider uncertainty. Stability: both test months
are positive (+0.29 R on 111 trades; +0.20 R on 62 trades); per-symbol it
is heterogeneous (USDJPY +0.39 on 128 trades; EURUSD −0.16 on 35; others
near-zero sample), so the point estimate concentrates in one instrument
and cannot support a general claim.

Direction (prediction quality) and after-cost expectancy (economics)
remain cleanly separated: the C2 improvement is real while C1 fails —
prediction signal of this size does not survive realistic transaction
costs at this frequency. This is exactly the separation the phase
directives demanded.

## 4. Gate — broker-connected evaluation

Conditions: C1 untouched-test after-cost mean R/trade > 0 with 95% CI
excluding zero; C2 untouched-test Layer-A improvement vs prior-baseline
significant at one-sided 5%; C3 genuine unseen public historical data
(satisfied by construction in this phase; the operator-authorized
PRIVATE export remains a separate blocked path).

| Candidate | C1 | C2 | Pass |
| --- | --- | --- | --- |
| logistic-l2 (direction) | FALSE | TRUE (z 2.50) | NO |
| other direction models | FALSE | FALSE | NO |
| ridge (expectedReturn) | FALSE | TRUE (z 2.44) | NO |

**Gate verdict: NOT_RECOMMENDED.** No candidate has statistically
credible positive after-cost expectancy on the untouched test partition.

Multiplicity: the test partition was evaluated once for every candidate;
five direction models and four regression models mean the two nominal C2
passes (z 2.50, z 2.44) do not survive a family-wise correction across
candidates. They are interesting research leads (the first real-data
leads of the program), not recommendations.

## 5. Interpretation and standing conclusions

1. The framework's sensitivity on synthetic fixtures was not wasted: on
   real data it distinguishes cleanly between (a) robust non-directional
   structure (vol-expansion AUC 0.60, survives everything), (b) a small
   real directional signal (AUC 0.52, survives out-of-sample but not
   family-wise correction), and (c) economics where the signal is smaller
   than the cost drag.
2. Cost realism matters: the tick-derived spreads are RAW interbank-quote
   spreads (median 0.3-1.2 pips). A real execution path adds markup and
   slippage; the broker-evidence-derived friction (~0.6 pips/lot
   commission family) motivated the high-commission sensitivity, under
   which the conclusion is unchanged.
3. The v-series failure modes are NOT repeated (failure-analysis doc):
   this campaign's registered hypothesis — "classical low-complexity
   baselines under leakage-controlled chronological evaluation on real
   multi-instrument data" — is confirmed to the extent that the logistic
   baseline is the only family holding the direction edge on test, and
   additional capacity does not add value.
4. No confidence gate, abstention rule, or frequency reduction is
   counted as intelligence improvement (anti-gate-substitution enforced);
   all improvement claims live on Layer A over the FULL grid.

## 6. Honesty and red lines

- The untouched test partition was read once, after all models and
  thresholds were frozen from dev+val; no post-hoc tuning of anything.
- Negative and non-conclusive results are reported as-is: recency
  negative expectancy on test; AR(5) no edge; per-symbol instability of
  the positive point estimate.
- No profitability claim anywhere in this phase; no LIVE promotion; V2
  remains research-only with no order authority; V1 untouched.
- Real account evidence stays offline; the public market data used here
  is not broker-account data and required no authorization.

## 7. Reproducibility

- Runner: `apps/api/scripts/research/v2-rh-run.cjs` (deterministic; the
  committed artifact's SHA-256 is recorded above).
- Loader: `v2-rh-data-loader.cjs` (offline M1 directory required; the
  data itself is not part of the repository).
- Tests: `v2-rh-data-loader.test.cjs` (6 tests) and
  `v2-rh-campaign.test.cjs` (4 tests) run in CI; local full research
  suite: 291/291 pass.
- Acquisition/import provenance: `AI_ENGINE_V2_RH_DATA_PROVENANCE_20261128.md`
  §4 and the offline fetch/import logs.
