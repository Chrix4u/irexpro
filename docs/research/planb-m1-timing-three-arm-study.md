# Plan-B / M1 timing three-arm entry-timing study (read-only)

## Purpose

`planb-m1-timing-three-arm-study-v2` extends the shipped missed-entry audit
(`audit-planb-m1-timing-counterfactual.cjs`, see
`planb-m1-timing-missed-entry-audit.md`) from a two-group description to a
descriptive **three-arm comparison** of recorded entry-timing decisions for V1
(`plan-b-multimodel-shadow-v4` + `m1-tactical-v2-m5-lifecycle`), using
recorded decision-time inputs and subsequent broker-native market paths. A and B are distinct selected cohorts, not a complete paired policy simulation. C is a one-to-one later authorized-leader comparison of mature B origins. This tool is exploratory, and cannot by itself establish the causal value of M1 or qualify a change.

The runner is standalone, manually invoked and READ-ONLY. It never modifies
trading decisions, promotion state, broker authorization, open positions or
market data; it does not import or call any order-submission module; every
report row carries `executionAuthority: 'NONE'`, `modifiesExecution: false`,
`promotionEligible: false`, `qualificationEvidence: false`, `researchOnly: true`.

## Predeclared arms

| Arm | Definition | Recorded blockers used |
| --- | --- | --- |
| `ARM_A_MANDATORY_M1` | Recorded primary Plan-B broker-native authorization (not proof of a fill) | authority and final scheduler blockers empty; valid affirmative governance and portfolio evidence |
| `ARM_B_OBSERVATIONAL` | Hypothetical immediate entry at Plan-B admission when **M1 timing was the only** authority blocker | timing blockers only across authority and final scheduler; valid governance and portfolio evidence; no execution authority |
| `ARM_C_DELAYED_UNTIL_M1` | Same episode key as an ARM-B leader, entered at the first available strictly later timing-consistent authorized leader within the linkage window and fold | the later row's own recorded geometry and cost |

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
   window (max 72 h per invocation, ≤ 20000 rows; fail closed if truncated; exact Plan-B v4 and drift v4 provenance) inside
   `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.
3. Deduplicate minute-level evaluations into **episode leaders** with the
   shipped 5-minute, instrument+direction+Plan-B-route semantics. Minute rows
   are never treated as independent trades; `selectStudyEpisodes` is unit-tested
   to reproduce the shipped generic selection. Each scored cohort additionally retains only the first non-overlapping 16-minute episode per instrument across directions/routes. Different cohorts and instruments may overlap; no portfolio or independence claim.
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
   leader (no look-ahead) with the same episode key; each later leader is used at most once; the linked entry's
   outcome is measured from the linked row's own decision minute. A linkage
   sensitivity table (30/60/120 minutes) is disclosed; **acceptance criteria
   apply only to the predeclared primary linkage of 120 minutes**.
6. Chronological holdout: the last `holdoutFraction` (default 0.25) of the
   window is the untouched holdout fold. A leader whose 15-bar observation
   horizon crosses the split boundary is **purged** (counted, never scored in
   either fold). Delayed comparisons additionally require the complete linkage plus 16-minute outcome horizon to mature within the same fold. Unlinked and boundary/immature origins are disclosed. Both folds remain exploratory without authenticated prospective preregistration.

## Metrics

Per arm, per fold, and per stratum (strategy route, instrument, pair:side,
M1 rejection reason): episodes, observed, unobservable, ambiguous, wins,
losses, net R, win rate, expectancy R (net R per observed episode, after the
recorded cost), profit factor, chronological max drawdown of the arm's R
stream, and a non-annualized per-episode Sharpe reported only when
`observed >= 30` (not a portfolio Sharpe; sample size is not significance and `statisticallyMeaningful` remains false). Instruments with insufficient verified coverage (EURUSD, AUDUSD,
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
  recorded authorized leaders, not verified fills); arm-level aggregates are therefore not
  independent samples and must not be combined into one portfolio simulation.
- Max drawdown treats each arm's chronological R stream as a toy portfolio; it
  is an approximation without exposure, sizing or overlap handling.
- Single-window runs are descriptive only; the Nov-2026 staging observation in
  the missed-entry audit (timing-rejected episodes net −15.04 R over 53
  observable episodes) is historical context, not proof.


## Integration review corrections (2026-12-14)

The original four-commit handover is preserved. The integration adds strict validation of both final and authority blockers, explicit recorded execution state, portfolio and governance validity, a fixed version cohort, fail-closed row limits, valid OHLC geometry, non-overlapping within-cohort windows, one-to-one delayed matching, and a full linkage-horizon fold purge. Delayed linkage is restricted to 30/60/120 minutes. A and B are descriptive cohorts and C is a selected paired comparison, not a proof of full strategy performance. Missing and invalid evidence cannot confer authority. The tool remains manual, DEMO-scoped and non-executing. New regression tests exercise these specific defects. No production trading files are changed.

A successful empty-window query reports `NO_MATCHING_DECISIONS`, not a zero-loss result. Missing focus-pair coverage is explicit. The legacy differential field `linkedPairs` counts mature origins; use `matchedOrigins` and `unmatchedOrigins` for linkage counts.

### Fixed historical replay (v3)

Set `PLANB_M1_TIMING_STUDY_OBSERVATION_THROUGH` to a past UTC ISO timestamp together with `PLANB_M1_TIMING_STUDY_SINCE` and an explicit `PLANB_M1_TIMING_AUDIT_CONNECTION_ID`. The interval may span at most 72 hours; the last 16 minutes are reserved for causal outcomes. Future cutoffs and missing explicit DEMO scope fail closed. A fixed cutoff makes the temporal query bounds repeatable, not the underlying database immutable. The report separates generation time from observation cutoff. `PLANB_M1_TIMING_STUDY_DRIFT_MODEL_VERSION` selects exactly one supported version (v4 default or v5); versions are not pooled. Historical results remain retrospective and non-executing.
