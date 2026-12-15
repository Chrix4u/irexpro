# Subthreshold profit-protection evaluation protocol

Status: research only; no execution authority. Freeze the protocol before
inspecting candidate outcomes. Do not change deployed settings, submit orders,
amend stops, close positions, or promote a model from this work.

## Scope and denominators

- Existing independently admitted owner Pepperstone USD DEMO M1 Confirmed
  Reversal positions. Keep other routes and LIVE as separate, unaffected cohorts.
- Historical discovery window: 2026-11-23 00:00 UTC to 2026-12-01 07:32 UTC
  by entry time. Separate settlement cutoff: 2026-12-01 08:12 UTC.
- Include every eligible entry, including winners, losers, zero outcomes,
  unresolved outcomes and missing evidence. No selection by final peak or
  final close result when constructing the replay population.
- Preserve immutable entry lineage and the exact initial risk at stop used
  by the existing policy. Report missing risk and identity separately.
- Freeze a prospective untouched validation cohort after this protocol commit.
  Do not choose its end based on outcomes.

## Compare policies without lookahead

1. Baseline: original actually deployed configuration and original broker
   barriers, with the exact code's decision-time eligibility and costs.
2. Diagnostic alternative: the existing separately gated post-peak rescue
   assessed on the same causal evidence (not an assumption that enabling it
   solves the incident).
3. Research-only alternatives: compare continuous fee/risk-normalized
   protection coverage below the existing arming boundary and independently
   verified adverse-movement evidence. Freeze exact alternative definitions
   before replay. Do not optimize on the incident or change entry authority.
4. Distinguish a hypothetical close recommendation, a feasible broker action
   and a verified fill. Never infer a fill at a sampled peak, price or floor.
   A broker stop requires provider-native rounding, minimum-distance and
   acknowledgement/readback proof. No assumption that a stop guarantees price.

For each observation, use only information available then: chronological
broker-native mark, exact position identity, bid/ask, observed timestamp,
verified stop/TP, causal initial risk, completed independently quoted M1
evidence, and historical costs known before the decision. Preserve the
pre-existing positive-profit reserve and identity gates; missing input is
UNKNOWN, not zero, and cannot become authority.

## Required report

- Same entry cohort for each policy. Report counts by baseline disposition,
  candidate coverage, first eligible timestamp and exact rejection reason.
- Separate protected gain, loss limitation, unchanged winner, potentially
  truncated winner, unchanged loss, no evidence, unresolved position, and
  unverified settlement. Include adverse and favorable opportunity costs.
- Actual economic outcomes require independent broker deal identity and
  documented gross/net convention, commissions, swap and other charges.
  No additive fee deduction when the supplied P&L is already net.
- Minute-level shadow warnings are not five-second executable decisions.
  If historical complete position marks or native executable quotes are
  missing, report coverage and bounds only; do not synthesize order fills.
- Report uncertainty and selection bias; tiny subgroups cannot establish
  performance benefit. No promotion based on synthetic tests or one incident.
- Preserve private account IDs, raw broker exports and exact financial
  records outside the repository. Publish only permitted aggregate evidence.

## Acceptance

Independent review of scope, data completeness, chronological replay,
full-cost comparison, winner preservation, broker action feasibility and
regression tests is required before any separate DEMO rollout proposal.
Production deployment requires a new signed revision and normal quiescence.
