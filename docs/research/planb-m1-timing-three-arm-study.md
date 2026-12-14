# Plan-B / M1 timing three-arm entry-timing study (read-only)

## Purpose

`planb-m1-timing-three-arm-study-v1` extends the shipped missed-entry audit
(`audit-planb-m1-timing-counterfactual.cjs`, see
`planb-m1-timing-missed-entry-audit.md`) from a two-group description to a
predeclared **three-arm comparison** of entry-timing policies for V1
(`plan-b-multimodel-shadow-v4` + `m1-tactical-v2-m5-lifecycle`), using
identical decision-time inputs and identical subsequent broker-native market
paths. It answers one question: **does mandatory M1 timing confirmation add
measurable entry-quality value (loss avoidance, expectancy) relative to
entering at Plan-B admission or waiting for M1 confirmation?**

The runner is standalone, manually invoked and READ-ONLY. It never modifies
trading decisions, promotion state, broker authorization, open positions or
market data; it does not import or call any order-submission module; every
report row carries `executionAuthority: 'NONE'`, `modifiesExecution: false`,
`promotionEligible: false`, `qualificationEvidence: false`, `researchOnly: true`.

## Predeclared arms

| Arm | Definition | Recorded blockers used |
| --- | --- | --- |
| `ARM_A_MANDATORY_M1` | Current V1: Plan-B paper-admitted AND multi-model authority timing-consistent | authority blockers empty at decision time |
| `ARM_B_OBSERVATIONAL` | Hypothetical immediate entry at Plan-B admission when **M1 timing was the only** authority blocker | timing blockers only; no other governance blocker |
| `ARM_C_DELAYED_UNTIL_M1` | Same episode key as an ARM-B leader, entered at the first strictly later timing-consistent decision within the linkage window | the later row's own recorded geometry and cost |

Timing blocker set: `MULTIMODEL_CONTINUATION_TIMING_NOT_READY`,
`MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED`,
`MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED`. Rows still failing drift,
event-risk, sleeve, spread or other governance gates are reported separately
(`timingAndOtherGatesReference`) and are **never** credited to or blamed on the
timing gate. Rows with `MULTIMODEL_PORTFOLIO_SNAPSHOT_UNAVAILABLE` are counted
as `infrastructureUnavailableEpisodes` and excluded from every arm.

## Method

1. Scope: the exact user-owned cTrader **DEMO** connection (active FULL_AUTO
   session resolved like the shipped audit, or an explicit override). LIVE
   accounts are unreachable by construction: `SCOPE_SQL` requires
   `account_type = 'DEMO'`, and no LIVE code path exists in the runner.
2. Read all decisions for the policy `m1-tactical-v2-m5-lifecycle` in a bounded
   window (max 72 h per invocation, ≤ 20000 rows) inside
   `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.
3. Deduplicate minute-level evaluations into **episode leaders** with the
   shipped 5-minute, instrument+direction+Plan-B-route semantics. Minute rows
   are never treated as independent trades; `selectStudyEpisodes` is unit-tested
   to produce identical leaders to the shipped `selectEpisodeLeaders`.
4. For each scored leader with valid recorded stop/target geometry and a
   nonnegative recorded execution-cost estimate, replay the repository's
   `evaluateM1CausalOutcome15m` on the first 15 **consecutive completed M1
   broker-native quote candles beginning one minute after that row's decision
   time** (`source = 'ctrader-broker-native'`,
   `positive_quote_sample_count > 0`, freshness predicates preserved). Entry
   geometry, costs and the decision/rejection reason come from the recorded
   row; the subsequent market outcome comes only from candles after the
   decision minute. Incomplete or stale coverage is **UNOBSERVABLE**, never a
   zero or a loss. Both TP and SL in one bar is AMBIGUOUS.
5. ARM C linkage uses only decision rows evaluated **after** the rejected
   leader (no look-ahead) with the same episode key; the linked entry's
   outcome is measured from the linked row's own decision minute. A linkage
   sensitivity table (30/60/120 minutes) is disclosed; **acceptance criteria
   apply only to the predeclared primary linkage of 120 minutes**.
6. Chronological holdout: the last `holdoutFraction` (default 0.25) of the
   window is the untouched holdout fold. A leader whose 15-bar observation
   horizon crosses the split boundary is **purged** (counted, never scored in
   either fold). Development-fold results are exploratory; holdout results are
   the only confirmatory numbers.

## Metrics

Per arm, per fold, and per stratum (strategy route, instrument, pair:side,
M1 rejection reason): episodes, observed, unobservable, ambiguous, wins,
losses, net R, win rate, expectancy R (net R per observed episode, after the
recorded cost), profit factor, chronological max drawdown of the arm's R
stream, and a non-annualized per-episode Sharpe reported only when
`observed >= 30` (flagged `statisticallyMeaningful`; it is not a portfolio
Sharpe). Instruments with insufficient verified coverage (EURUSD, AUDUSD,
USDCAD, USDJPY, USDCHF as available) surface through `dataCoverage` (candle
counts, first/last candle, missing-minute gaps) and elevated unobservable
rates; they must be reported as excluded, never silently dropped.

## Running

From `apps/api`, with compiled `dist`, installed dependencies and the protected
staging database used by the API:

```
VPS_FOREX_SCANNER_USER_ID=<uuid> \
[PLANB_M1_TIMING_AUDIT_CONNECTION_ID=<uuid>] \
[PLANB_M1_TIMING_STUDY_SINCE=<iso-utc>] \
node scripts/research-planb-m1-timing-three-arm-study.cjs
```

Optional: `PLANB_M1_TIMING_STUDY_MAX_DECISIONS` (default 8000),
`PLANB_M1_TIMING_STUDY_HOLDOUT_FRACTION` (default 0.25),
`PLANB_M1_TIMING_STUDY_LINKAGE_MINUTES` (default 120). Run multiple
non-overlapping windows across sessions and regimes; do not stitch overlapping
windows and do not re-run with shifted boundaries until a result "looks good"
(retrospective threshold selection).

## Acceptance before any authority change

- Independent, non-overlapping prospective windows; separate results per pair,
  side, route, volatility and spread regime; untouched holdout confirms the
  development fold.
- A gate change is justified only if the **timing-only** subgroup shows a
  persistent, economically and statistically meaningful expectancy difference
  in the holdout — not a mere increase in trade count — and if ARM C's delayed
  entries do not simply inherit outcomes from rows failing other gates.
- Any executable change (timing as observational evidence, delayed-entry mode,
  or gate relaxation) is a separate, predeclared, DEMO-only experiment with its
  own approval; this study and its reports are never qualification evidence.
- All executable admission, drift, broker authorization, account-risk and
  SL/TP gates remain unchanged while the study runs.

## Tests

- `scripts/research-planb-m1-timing-three-arm-study.test.cjs` (node:test,
  synthetic data): read-only/no-order-authority flags and SQL scan; DEMO-only
  fail-closed scope; input validation; episode-semantics equivalence with the
  shipped audit; arm assignment; strictly-later ARM C linkage; causality of
  the observation window; unobservable-on-missing-data; holdout purge; metric
  math; delayed-versus-immediate differential; full synthetic-window report.
- `src/modules/ai/planb-m1-timing-three-arm-study.spec.ts` (jest): the same
  scenarios through the deployable CommonJS entrypoint with the repository's
  real `evaluateM1CausalOutcome15m` on synthetic candles.

## Limitations

- Outcomes are 15-minute causal replays with the recorded cost estimate, not
  actual fills; no latency, slippage, swap, commission-drift or market-impact
  modelling beyond the recorded estimate.
- ARM-B entries never happened; their "outcomes" measure market paths, not
  execution quality, and carry selection bias from what the scanner recorded.
- ARM-C delayed entries share rows with ARM A by construction (they are the
  trades the system actually took); arm-level aggregates are therefore not
  independent samples and must not be combined into one portfolio simulation.
- Max drawdown treats each arm's chronological R stream as a toy portfolio; it
  is an approximation without exposure, sizing or overlap handling.
- Single-window runs are descriptive only; the Nov-2026 staging observation in
  the missed-entry audit (timing-rejected episodes net −15.04 R over 53
  observable episodes) is historical context, not proof.
