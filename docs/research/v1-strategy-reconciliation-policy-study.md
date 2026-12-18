# V1 strategy reconciliation: findings, taxonomy and predeclared policy study

Independent offline review of the Plan-B / M1 reconciliation across the three
V1 strategies (TREND_CONTINUATION, EARLY_TRANSITION, CONFIRMED_REVERSAL),
prepared 2026-12-15 on top of PR #1059 (`6e9dcf36`). Everything in this
document is research tooling or a fail-closed defect correction. No LIVE
execution change is enabled by this branch; enabling any behavioral change
requires the existing independent production policy review.

## 1. Demonstrated findings

F1 — An `ABSTAIN` trained-expert overlay was accepted as timing corroboration
by the confirmed-reversal → early-transition semantic bridge. The overlay
contract (`high-conviction-overlay.ts`) defines ABSTAIN as "the expert
ensemble was READY, broker-native and aligned, but its own admission pipeline
did not admit the setup". Unanimous vote geometry alone bypassed that state.
This was test-encoded in `multimodel-demo-authority.reversal-consistency.spec.ts`
("accepts same-direction M1 early-transition timing when three broker-native
experts unanimously confirm"), which expected `executable: true` with
`state: 'ABSTAIN'`, `admitted: false`.

F2 — The same bridge enforced no expert freshness bound at all, while its own
comment promises "unanimous, fresh broker-native expert corroboration" and the
sibling confirmed-reversal → trend-continuation bridge enforces a 120-second
bound. A time-mismatched (or arbitrarily old) expert observation could confirm
reversal timing.

F3 — The high-conviction rescue path consumed expert evidence with the same
gap: direction, votes and confidence were checked, the overlay state was not.
An expert that itself failed admission (ABSTAIN) could rescue a candidate
whose Plan-B admission also failed, leaving raw vote geometry as the only
admitting evidence.

F4 (retained by design, documented) — `trainedExpertStronglyOpposes` ignores
the overlay state: an ABSTAIN or STALE expert leaning opposite still caps
volume at 0.2. This is the conservative direction (it can only shrink
volume), so it is retained; the research layer classifies abstention and
stale evidence distinctly instead of relaxing the cap.

F5 (design observation, unchanged) — The pair-side degradation veto and the
non-DEMO scout-evidence veto are EARLY_TRANSITION-scoped; the loss-streak
veto covers every route. Reliability evidence itself is tracked per
route × instrument × direction, so TC and CR sleeves are covered by the
loss-streak and fallback-path reliability requirements. Changing this scope
is a policy question and is out of scope here.

Corrected behavior (fail-closed): `multimodel-authority.ts` now routes every
expert-consuming escape path through one shared `expertCorroborates`
predicate — overlay state CONFIRM, direction match, ≥3 unanimous broker-native
votes, confidence ≥ 0.7, freshness ≤ 120 s — identical for BUY and SELL and
for all three strategies. It can only remove corroborations, never add them.

## 2. The 15 December 2026 EURUSD SELL cases (10:53 and 10:55 UTC)

The 10:53 decision is represented by the regression fixture in
`research-v1-route-reconciliation.test.cjs` (PR #1059) and classified by
`research-v1-reconciliation-policy.test.cjs`:

- Plan-B proposed SELL under CONFIRMED_REVERSAL; M1 classified the same
  candidate as M1_EARLY_TRANSITION — same side, different route label:
  a strategy-classification disagreement, not directional opposition.
- The trained expert leaned BUY with 3/0 unanimous votes at confidence 0.728
  but its own state was ABSTAIN: recorded opposite lean, not an admitted
  opposite signal. Under the corrected contract it cannot confirm anything,
  and the volume cap it triggers (F4) is retained.
- The entry was rejected by TWO independent causes: the reversal-timing
  classification blocker (`MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED`) AND the
  independent pair-side reliability veto
  (`M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED`).
- Under every alternative reconciliation policy in this branch the 10:53 case
  stays BLOCKED: the reliability veto binds in all arms. Route
  reconciliation would not have admitted it.

The 10:55 decision lacked an expert side entirely (`MISSING_SIDE`
provenance). Missing evidence is a primary class of its own; it can never be
treated as confirmation under any policy.

Neither case demonstrates that route labels alone caused rejection. The
dashboard explanation work (PR #1057) and this branch make the same statement
in evidence terms: no policy change may be justified by these two cases
alone.

## 3. Evidence taxonomy

`classifyDisagreement` maps every normalized record (PR #1059
`reconcile()`) onto one primary class with non-destructive secondary flags:

| Class                                | Meaning                                                                                    | Binding?         |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------- |
| MISSING_EVIDENCE                     | invalid record, UNAVAILABLE/missing expert side, unverifiable native source, missing votes | every policy     |
| RELIABILITY_FAILURE                  | loss-streak, pair-side degradation, scout-evidence vetoes                                  | every policy     |
| STALE_EXPERT_EVIDENCE                | STALE state or mismatched/future/unrecorded causal time                                    | every policy     |
| DIRECTIONAL_OPPOSITION               | admitted CONFLICT overlay on the opposite side                                             | every policy     |
| ABSTENTION                           | M1 route ABSTAIN (e.g. HIGHER_TIMEFRAME_CONFLICT) or expert ABSTAIN                        | policy-dependent |
| STRATEGY_CLASSIFICATION_DISAGREEMENT | same side, same candidate, different eligible route labels                                 | policy-dependent |
| AGREEMENT                            | same route label on the shared candidate                                                   | —                |

Governance/admission/economics blockers (`ENSEMBLE_*`, `DRIFT_*`,
`EXECUTION_SPREAD_UNAVAILABLE`, `SLEEVE_*`, `EVENT_RISK_*`,
`MULTIMODEL_PLAN_B_NOT_ADMITTED`, `MULTIMODEL_GOVERNANCE_BLOCKED`) bind in
every policy. Only the pure route/timing-classification blockers
(`MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED`,
`MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED`,
`MULTIMODEL_CONTINUATION_TIMING_NOT_READY`) are policy-dependent.

## 4. Predeclared arms

1. `CURRENT_M1_TIMING_REQUIRED` — status quo. Any route/timing
   classification mismatch blocks.
2. `M1_OBSERVATIONAL_EVIDENCE` — the M1 route label becomes observational
   evidence. Route/timing classification blockers are forgiven; every other
   protection (reliability, governance, opposition, stale/missing evidence,
   portfolio snapshot, plan admission) still binds exactly as today.
3. `DELAY_M1_CONFIRMATION` — a candidate with unresolved route classification
   waits (`DELAY`) instead of entering against the disagreement.

`applyReconciliationPolicy` never returns EXECUTE for a record whose binding
protections fail, preserves the recorded blocker list verbatim, and always
reports `executionAuthority: 'NONE'`, `modifiesExecution: false`,
`promotionEligible: false`, `qualificationEvidence: false`. A simulated
EXECUTE is a study observation, never an authorization.

## 5. Metrics and acceptance criteria

Per arm × segment (chronological 70 % in-sample / 30 % holdout by default,
computed over causally ordered records):

- admissions, blocked, delayed, unresolved outcomes
- win rate, net expectancy (R, after costs), profit factor (net), max
  drawdown (R, on the admitted-trade cumulative net-R series), net R per
  admission
- missed opportunities (profitable outcomes blocked purely by
  route/timing-classification blockers — never by reliability or governance)
- false admissions (cost-adjusted losing admissions)
- missing market-data evidence (malformed/incomplete records, reported, never
  imputed)
- strata by plan/M1 route combination, by instrument, and by disagreement
  class

Acceptance criteria for promoting any alternative policy (predeclared, all
must hold on staging data):

1. Holdout net expectancy after realistic broker costs ≥ the current arm's
   holdout net expectancy, evaluated on the same causal record set.
2. No increase in false admissions in the holdout segment.
3. Every protection class above binds identically in both arms (structural
   invariant, verified by the regression suites).
4. The study explicitly does NOT interpret any readiness score as a
   guaranteed probability of profit. `simulatePolicyStudy` returns
   `guaranteesProfit: false` and
   `readinessScoreIsNotProbabilityOfProfit: true` as invariants.

## 6. What was executed here vs. what must run on staging

Executed in this sandbox (synthetic data only): the 24 direction-and-route
combinations, the five-way taxonomy, policy binding invariants, cost/holdout
accounting on synthetic profitable and unprofitable cohorts, plus the full
production regression listed in the PR evidence.

NOT executed here, and required before any policy change: staging-DB
execution of `simulatePolicyStudy` over real causal broker-native decision
records (the runner is delivered read-only for exactly that), real cost
series from broker-observed spreads, and out-of-sample confirmation. No
real-market performance number is claimed from this sandbox.

## 7. Protections preserved

Stop-loss geometry, exposure and volume caps (including the 0.2 rescue/bridge
and expert-conflict caps), capital allocation, broker authorization scope,
news/event vetoes, portfolio snapshot requirements, loss-streak and
pair-side reliability vetoes, drift envelopes, sleeve states and the DEMO/LIVE
evidence isolation are all unchanged and re-verified by the production
regression suites. The only behavioral delta on this branch is the fail-closed
expert-corroboration harmonization (F1–F3), which strictly reduces admissions
and is itself subject to the production policy review before any LIVE
enablement.
