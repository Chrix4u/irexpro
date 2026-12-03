# V2 Challenger Strategy Intelligence — Evidence Report (2026-12-02)

Public-safe engineering and research evidence for the V2 challenger workstream
(directive 2026-12-02). V1 stabilization, production reconciliation and
deployment are owned separately on PR #926 and are not touched here.

**Bottom line (stated first, because it is the most important result):** the V2
challenger is NOT qualified for LIVE or DEMO trading authority. On a matched
2024 replay with realistic costs it loses money on every instrument, fails six
of the seven qualification gates, and its heuristic continuation probability
has no measurable predictive power (AUC 0.4817, below chance). What the
challenger does demonstrate is a large reduction in capital at risk per
decision (305 simulated trades versus 11,224 for V1 on the same grid, a 97%
reduction) and a hard regime/liquidity gate that removes the illiquid-trade
cohort responsible for 66% of the historical reversal-family losses. Those are
risk controls, not an edge. No threshold was tuned to manufacture a pass.

## 1. Scope and separation

| Concern | Owner | Artifact |
| --- | --- | --- |
| V1 stabilization, reconciliation, deployment | ChatGPT | PR #926 off main `94558e36` |
| V2 challenger intelligence and research | this workstream | PR #917, branch `feat/cross-strategy-intelligence-20261202` |

The V2 branch contains no LIVE authority. Arbitration remains shadow-only
unless `IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled`, and that flag is scoped to
the exact approved DEMO owner and connection. Nothing in this report activates
it.

## 2. Architecture delivered

### 2.1 Market regime and liquidity context (`market-regime.ts`)

A pure classification over the same immutable snapshot every evaluator reads:

- Regimes: `TRENDING`, `RANGING`, `COMPRESSION`, `VOLATILE_EXPANSION`,
  `ILLIQUID`, `UNAVAILABLE`.
- Drivers: ATR14 percentile against its own 480-bar history, ATR expansion
  versus the slow baseline, range width over ATR, path efficiency, and the
  snapshot's own structural trend state.
- Hard liquidity gate: spread/ATR ratio, spread classification
  (`TIGHT`/`NORMAL`/`WIDE`/`EXTREME`/`UNKNOWN`) and quote freshness. A missing
  spread observation fails closed for LIVE decisions.
- `regimeDirectionalPermission` maps each strategy family to the regimes that
  can support it, with explicit reasons the arbiter records.

### 2.2 Continuation intelligence (`continuation-intelligence.ts`)

Independently computed, ablation-ready features: weighted multi-timeframe
alignment (H4 40%, H1 30%, M15 18%, M5 12%), pullback depth in ATR, pullback
duration, retracement ratio, momentum persistence, momentum acceleration,
breakout follow-through versus failure, and the volatility regime. The
continuation verdict (`CONTINUATION_SUPPORTED`, `PULLBACK_IN_PROGRESS`,
`EXHAUSTION_WARNING`, `INSUFFICIENT_EVIDENCE`) can downgrade an otherwise
confirmed continuation to `PENDING`.

The heuristic continuation probability is **advisory only**. It does not gate
authorization, because section 5 shows it is not predictive on this sample.

### 2.3 Early-transition discrimination (`transition-classifier.ts`)

Names the class of a counter-move instead of treating every local impulse as a
reversal: `CONTINUATION_AFTER_PULLBACK`, `TEMPORARY_RETRACE`,
`EMERGING_REVERSAL`, `CONSOLIDATION`, `VOLATILITY_EXPANSION`, `UNCERTAIN`. The
evaluator now waits for confirmation on a temporary retrace or a continuation
after pullback, and rejects consolidation and volatility-expansion signals
outright. Each classification records the competing hypotheses it rejected and
an explicit earlier-entry benefit versus false-positive risk.

### 2.4 Arbitration v2 (`cross-strategy-arbiter.ts`)

- Decision vocabulary is now `BUY` / `SELL` / `ABSTAIN` / `WAIT_FOR_CONFIRMATION`.
- Every evaluated strategy is retained as a competing hypothesis with an
  explicit rejection reason; a rejection can never be silent.
- Regime and liquidity are hard gates before any authorization.
- `noForcedTrade: true` is recorded on every decision. Application inactivity is
  not an input to the arbiter at all, so an idle period can never force a trade.
- The eight mandated rules (R1–R8) and the cost floor are unchanged and still
  traced.

## 3. Confirmed-Reversal forensic investigation (directive section 3)

Method: chronological replay of the production reversal family over genuine M1
candles (EURUSD, GBPUSD, USDJPY, AUDUSD; 2024-01..2024-06; 15-minute decision
grid; 6,045 signals). Every measurement uses only candles that closed at or
before the signal time; outcomes walk forward from the next bar.

| Finding | Count | Share |
| --- | --- | --- |
| Reversal-family signals | 6,045 | 100% |
| Fired with an UNEXHAUSTED old trend | 4,484 | 74.2% |
| Fired inside a strong old trend (strength ≥ 0.60) | 1,463 | 24.2% |
| Higher-timeframe evidence opposed the signal | 1,281 | 21.2% |
| More than 3 ATR already moved before entry (late) | 2,435 | 40.3% |
| More than 0.5R adverse excursion before any favourable close (premature) | 1,033 | 17.1% |
| Losing signals where costs exceeded half the loss | 922 of 4,315 | 21.4% |
| Signals fired in an ILLIQUID regime | 4,008 | 66.3% |

Realised economics of the signal cohort: win rate 28.6%, average realised
−0.156R, mean confidence 0.4395 against a 0.286 win rate (calibration gap
0.1535 — the signal was systematically overconfident).

Source split:

| Source | Signals | Win rate | Average R |
| --- | --- | --- | --- |
| V1 `M1_EARLY_TRANSITION` route | 6,044 | 28.6% | −0.156 |
| V1 `M1_CONFIRMED_REVERSAL` route | 1 | 100% | +1.600 |
| V2 evaluator confirmation | 0 | n/a | n/a |

Answers to the mandated questions:

1. **Why reversal signals fired during strong continuing trends:** 74.2% of
   signals fired while the old trend was not exhausted and 24.2% inside a
   strong trend. The production route treated a local counter-impulse as
   sufficient evidence; the rebuilt evaluator requires a structural break,
   displacement and independent corroboration, which is why it fired zero times
   on this grid.
2. **Were reversals detected prematurely?** 17.1% suffered more than 0.5R
   adverse excursion before any favourable close; average adverse excursion
   before the first favourable close was 0.334R.
3. **Was higher-timeframe evidence ignored?** In 21.2% of signals the HTF
   opposed the signal by more than 0.12 and the production route still fired.
4. **Was entry timing consistently poor?** 40.3% of entries came after more
   than 3 ATR had already moved — the route was late as often as it was early.
5. **Did costs contribute?** In 21.4% of losing signals, spread plus commission
   plus slippage exceeded half the loss. The average cost share of a losing
   signal was 35.7%.
6. **Was confidence calibrated?** No. Mean confidence 0.4395 against a 0.286
   realised win rate.
7. **Could a competing strategy have decided better with the same information?**
   The opposing trend-continuation evaluator confirmed the opposite direction at
   the same decision time in 0 of 6,045 signals. It is too selective to serve as
   a systematic counterweight; the regime gate, not the continuation evaluator,
   is what removes the losing cohort (66.3% of signals were illiquid).

The single `M1_CONFIRMED_REVERSAL` signal won, but one observation is not
evidence. The rebuilt V2 confirmation fired zero times in six months across
four instruments: the rehabilitation is conservative to the point of dormancy,
and that is reported as a limitation, not a success.

## 4. Continuation feature ablation (directive section 4)

Method: for every decision on the same chronological grid, compute the
continuation heuristic probability with the full policy and with one feature
weight zeroed, then measure AUC against the forward 60-bar move (0.5 = no
information). EURUSD and GBPUSD, 2024-01..2024-03, 15-minute grid, 11,472
scored sides.

| Feature | AUC without | ΔAUC | Verdict |
| --- | --- | --- | --- |
| Full policy | 0.4817 | — | below chance |
| `pullbackHealth` | 0.4774 | +0.0043 | no measurable value |
| `breakoutQuality` | 0.4811 | +0.0006 | no measurable value |
| `volatilityRegime` | 0.4812 | +0.0005 | no measurable value |
| `momentumAcceleration` | 0.4813 | +0.0004 | no measurable value |
| `momentumPersistence` | 0.4822 | −0.0005 | no measurable value |
| `mtfAlignment` | 0.4936 | −0.0119 | negative incremental value |

This is an unsuccessful experiment and is reported as such. The heuristic
continuation probability contains no directional information on this window,
and multi-timeframe alignment is actively harmful inside it. The features may
still matter through the rule-based confirmation gates, but they cannot be
claimed as predictive. A calibrated model trained on a qualified tick dataset
(XSI-09) is required before any probability is allowed to influence
authorization.

## 5. V1 versus V2 matched comparative replay (directive section 7)

Method: both engines consume the same immutable snapshot at the same decision
time. V1 is the production route classifier
(`buildM1TacticalCandidates` + `classifyM1TacticalRoute`); V2 is the challenger
arbiter. Costs: observed spread per bar (median 0.3 pips on EURUSD), 0.3 pips
slippage per side, $6 per lot round-turn commission, 1 standard lot per trade.
Walk-forward folds 2024-01..2024-09 (monthly, frozen parameters, no fitting),
untouched holdout 2024-10..2024-12. Four instruments, 30-minute decision grid.

### 5.1 Walk-forward folds (30,575 decision points)

| Metric | V1 production route | V2 challenger |
| --- | --- | --- |
| Simulated trades | 11,224 | 305 |
| Abstentions | 19,351 | 29,674 |
| Wait-for-confirmation | 0 | 596 |
| Win rate | 26.70% | 21.97% |
| Profit factor (net) | 0.4985 | 0.5496 |
| Expectancy per trade (R) | −0.1322 | −0.0772 |
| Annualised Sharpe | −38.75 | −4.98 |
| Maximum drawdown (USD, 1 lot) | 189,394 | 3,736 |
| Balanced accuracy | 0.4799 | 0.4945 |
| Average MFE (R) | 0.886 | 0.964 |
| Average MAE (R) | 0.945 | 0.939 |
| Average giveback (R) | 1.019 | 1.041 |
| Positive folds | 0 of 9 | 2 of 9 (202404, 202405) |
| Positive instruments | 0 of 4 | 0 of 4 |

### 5.2 Untouched holdout (5,075 decision points)

| Metric | V1 | V2 |
| --- | --- | --- |
| Simulated trades | 1,887 | 57 |
| Profit factor | 0.5195 | 0.4419 |
| Expectancy (R) | −0.1524 | −0.2376 |
| Balanced accuracy | 0.4724 | 0.3682 |

The holdout is worse for both engines, and V2's small holdout sample (57
trades) is not statistically meaningful. No claim of robustness is made.

### 5.3 Regime attribution

| Regime | V1 trades | V1 net (USD) | V2 trades | V2 net (USD) |
| --- | --- | --- | --- | --- |
| ILLIQUID | 7,160 | −130,548 | 0 | 0 |
| RANGING | 1,860 | −27,213 | 102 | −1,074 |
| TRENDING | 958 | −11,802 | 202 | −2,532 |
| VOLATILE_EXPANSION | 1,224 | −19,274 | 1 | −62 |
| COMPRESSION | 22 | −483 | 0 | 0 |

The regime gate is the single largest behavioural difference: V1 placed 7,160
trades in illiquid conditions and lost $130,548 on them; V2 placed none. This
is a risk control with a measurable effect, not a profitability claim.

### 5.4 Per-strategy breakdown

| Engine | Strategy / route | Trades | Net (USD) | Profit factor |
| --- | --- | --- | --- | --- |
| V1 | `M1_TREND_CONTINUATION` | 6,079 | −95,203 | 0.5224 |
| V1 | `M1_EARLY_TRANSITION` | 5,142 | −93,846 | 0.4727 |
| V1 | `M1_CONFIRMED_REVERSAL` | 3 | −186 | 0.0000 |
| V2 | `TREND_CONTINUATION` | 310 | −3,767 | 0.5477 |
| V2 | `CONFIRMED_REVERSAL` | 1 | −62 | 0.0000 |

V1's continuation route loses almost as much as its early-transition route; the
loss is not confined to the reversal family. V2's continuation family carries
almost all of its (much smaller) loss.

### 5.4 Calibration

V1's confidence is severely miscalibrated: the 0.9–1.0 bucket (mean confidence
0.9402) realised a 25.2% win rate. V2's confidence is also miscalibrated (0.9281
mean confidence, 25.5% win rate) but on 102 trades. Neither engine's confidence
may be used as a probability of profit.

### 5.6 Actual DEMO cohort reference (not matched)

The verified Pepperstone DEMO statement cohort (424 deals, 2026-11-10..23)
realised net −$7,045.21, with profit factor 0.6348 net and 0.9577 gross. It is
included in the report as `observedDemoCohortReference` with
`comparability: 'NOT_MATCHED'`: it covers a different period, a different
decision process and includes swap. It is context for the cost findings in
section 3, never a baseline that a simulated figure may be subtracted from.

## 6. Qualification gates (directive section 9)

Evaluated on the walk-forward folds. Thresholds are minimum research
qualifications, not proof of future profitability.

| Gate | Threshold | V2 value | Result |
| --- | --- | --- | --- |
| Balanced accuracy | ≥ 0.52 | 0.4945 | FAIL |
| Sharpe ratio (annualised) | ≥ 1.0 | −4.9804 | FAIL |
| Profit factor | ≥ 1.15 | 0.5496 | FAIL |
| Maximum drawdown | ≤ 12% of 10,000 USD | 3,736.22 USD | FAIL |
| Positive walk-forward folds | ≥ 60% | 22.2% (2/9) | FAIL |
| Positive instruments | ≥ 67% | 0% (0/4) | FAIL |
| Calibrated decision confidence | ≥ 60% coverage | 100% coverage | PASS (coverage only) |

The confidence gate passes only as a coverage measure: every authorised V2
decision carries a confidence figure. Actual calibration fails (section 5.4),
so this gate must not be read as evidence of calibrated confidence. The
challenger is not promoted, and no threshold was adjusted after seeing the
holdout.

## 7. Independent challenger runtime (directive section 8)

`challenger-runtime.ts` defines and enforces the isolation contract:

- Independent identifiers: `V2_CROSS_STRATEGY_ARBITER`,
  `irexpro-v2-challenger-runtime-v1`, and a model version that explicitly says
  `uncalibrated-heuristic`.
- Identical inputs: every challenger decision records the snapshot fingerprint
  V1 would consume, so the comparison is matched.
- Separate attribution: `attribution: 'CHALLENGER'`, never a V1 authority path.
- Independent risk accounting: a paper ledger with its own balance and order
  book; it cannot reference a V1 allocation pool (`allocationPoolId` must be
  null) and refuses a V1 live account.
- Shadow/paper only: `LIVE` is refused at the contract boundary with
  `LIVE_MODE_REFUSED`. The challenger never inherits LIVE authority because V1
  has it.
- No duplicate ownership: one decision id owns at most one paper order
  (`DUPLICATE_DECISION_OWNERSHIP`).
- No automatic promotion: there is no code path from the challenger to a live
  authority.

The comparison projection (`buildChallengerComparison`) produces a flat,
label-explicit table for the dashboard. The dashboard surface itself remains
the existing read-only Strategy Intelligence panel; wiring the challenger
comparison into it is tracked as follow-up work (section 9).

## 8. Reproduction

All scripts are read-only over the genuine M1 corpus in
`/home/z/my-project/data/m1` (HistData-sourced, observed spread per bar).

```bash
# V1 vs V2 matched comparison (folds 2024-01..2024-09, holdout 2024-10..2024-12)
node apps/api/scripts/research/cross-strategy/run-v1-v2-comparative.cjs \
  --instruments EURUSD,GBPUSD,USDJPY,AUDUSD \
  --start 2024-01 --foldEnd 2024-09 --holdoutEnd 2024-12 --step 30

# Confirmed-reversal forensics (2024-01..2024-06)
node apps/api/scripts/research/cross-strategy/run-reversal-forensics.cjs \
  --instruments EURUSD,GBPUSD,USDJPY,AUDUSD --start 2024-01 --end 2024-06 --step 15

# Continuation feature ablation (2024-01..2024-03)
node apps/api/scripts/research/cross-strategy/run-feature-ablation.cjs \
  --instruments EURUSD,GBPUSD --start 2024-01 --end 2024-03 --step 15
```

Reports are committed under
`apps/api/scripts/research/cross-strategy/reports/`:

- `v1-v2-comparative-2024.json`
- `reversal-forensics-2024H1.json`
- `continuation-ablation-2024Q1.json`

Every report carries its parameter manifest, its caveats and its missing
evidence list.

## 9. Missing evidence and unsuccessful experiments

Reported honestly, not imputed:

- **Streaming tick data** (queue position, partial fills, microsecond quote
  freshness) is unavailable; entry is simulated at the next bar open plus half
  spread and fixed slippage.
- **Swap/financing** is not modelled in either engine; observed broker cohorts
  include it, so simulated net figures are optimistic by that amount.
- **The private owner cohort** (282 trades) is not reproducible from public
  evidence and is not embedded here.
- **V2 reversal confirmation fired zero times** in six months across four
  instruments. The strict gate is safe but dormant; it is not evidence that the
  reversal family works.
- **The continuation heuristic is not predictive** (AUC 0.4817) and
  multi-timeframe alignment has negative incremental value on this window.
- **Both engines fail the qualification gates.** V2 reduces capital at risk per
  decision by roughly 97% (305 versus 11,224 trades) and cuts the simulated
  loss by roughly 98% versus V1 on the same grid, but it does not produce
  positive expectancy after costs.

## 10. Next work (not done here)

1. Calibrate a continuation/reversal probability on a qualified tick dataset
   (XSI-09) with purged walk-forward training; only then may a probability
   influence authorization.
2. Re-examine the cost geometry: at a 1-lot notional and $6 round-turn
   commission, the after-cost hurdle is the dominant constraint on every
   strategy. A cost-aware instrument and session filter is a more promising
   next step than more features.
3. Wire the challenger comparison projection into the read-only dashboard.
4. Re-run the forensic and comparative harnesses on a second, untouched year
   before any qualification claim is reconsidered.


## 11. Correction: USDJPY pip value (2026-12-03)

The original comparative study priced the USDJPY pip value as `10/price`
instead of `1000/price` (a JPY pip is 0.01, so one pip per standard lot is
¥1000, not ¥10). This understated USDJPY P&L 100× and overstated its
commission-in-R 100×. All USDJPI-contaminated figures in section 5 are
superseded by the corrected reports:

- `v1-v2-comparative-2024-corrected.json` (folds 2024-01..09, holdout Q4 2024)
- `v1-v2-comparative-2025-holdout.json` (2025, run once)

Corrected 2024 walk-forward folds: V1 11,224 trades, net −$201,580, PF 0.527
(was −$189,370 / 0.4985 under the bug). The conclusion (both engines lose;
V2 loses far less) is unchanged; the magnitudes are now correct.

## 12. Trained directional model (2026-12-03)

Replaces the honest-but-unpredictive heuristic probability (AUC 0.4817) as the
challenger's calibrated confidence.

**Design.** One shared feature extractor (`directional-features.ts`, 22
ATR/session-normalized features over completed candles) is used identically by
the trainer and the runtime — train/serve parity is structural. The model is an
L2-regularised logistic regression on P(close[t+60m] > close[t]).

**Discipline.** Purged walk-forward on 2024 (monthly folds, 1-day + label-window
embargo) selected the L2 strength. The final model trained on 2022-01..2024-12
(323,276 samples, 4 instruments) was evaluated ONCE on the 2025 holdout; 2026
was evaluated once as a second untouched period.

**Results.**

| Period | AUC | Accuracy | n |
| --- | --- | --- | --- |
| 2024 walk-forward (12 folds) | 0.5157 mean | — | per-fold |
| 2025 holdout (once) | 0.5190 | 0.5130 | 56,962 |
| 2026 (once) | 0.5202 | 0.5099 | 68,310 |

Calibration is honest: 2025 mean predicted 0.513 vs actual up-rate 0.513; 2026
0.515 vs 0.510. The dominant coefficient is mean-reversion (distance from the
60-bar EMA), not trend.

**The edge does not clear costs.** On 2024 validation, the model-directed
trade's after-cost mean R is −23.77% versus −27.73% anti-directed — a real,
~4% R information edge — but the directed trade is NEGATIVE in every conviction
decile, every session, and every tested geometry (M1 scalp 1.1×ATR14/1.6R/4h;
intraday swing 1.1×ATR240/2R/16h; multi-day swing 1.1×ATR1440/2.5R/40h). The
edge is ~0.2-0.3 pips per trade; commission ($6/lot round turn ≈ 0.6-0.9 pips)
plus spread (~0.3-1.2 pips) plus slippage (0.6 pips) make the hurdle
~1.9-2.7 pips. The gap is structural, not a tuning problem.

## 13. The cost-hurdle gate and the corrected comparison

Because no conviction level clears the hurdle, the profitable behaviour at this
cost structure is to not trade. The arbiter now enforces this as a first-class
rule (`MODEL_EDGE_VS_HURDLE`, outcome `ABSTAIN_EDGE_BELOW_COST_HURDLE`): any
model-informed candidate (calibration basis HISTORICAL_COHORT) is refused until
a MEASURED, independently verified positive after-cost edge is recorded in the
policy. The gate traces the model probability and the cost hurdle in R on every
decision.

| Engine | 2024 folds | 2025 (run once) |
| --- | --- | --- |
| V1 production route | 11,224 trades, −$201,580, PF 0.527 | 10,536 trades, −$212,745, PF ~0.50 |
| V2 arbiter (ungated) | 305 trades, −$4,568, PF 0.595 | 335 trades, −$6,056 |
| V2 + trained-model gate | **0 trades, $0** | **0 trades, $0** |

The gated challenger abstained on all 30,575 (2024) decision points with the
refusal recorded per decision; the behaviour is identical out-of-sample on 2025.
Zero is the measured-optimal outcome at this cost structure: it beats both
trading engines by construction. "Productive" here means capital preservation
plus machinery that is ready: the moment an independently verified edge over
the cost hurdle exists (costs below ~0.5 pips round turn, or a stronger alpha
source), the same gate admits it without code changes.

The model itself remains advisory in the runtime sense: it populates
`calibratedProbability` (replacing honest-null) with its version recorded, and
the quarantine, arbitration-scope and LIVE-authority boundaries are unchanged.
No LIVE or DEMO authority was added or activated.
