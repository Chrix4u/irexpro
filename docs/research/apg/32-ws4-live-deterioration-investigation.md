# IREX — WS4 LIVE performance deterioration investigation (28–30 Dec 2026)

**Status:** RESEARCH REPORT (SHADOW only; no production change of any kind;
no LIVE execution authority change) · **Date:** 2026-12-30 · **Companion
to:** doc 30 (entry forensics, updated with the architect-confirmed
attribution and the code-level root causes), doc 29 (SPH-001 verdict, gate
prose corrected), doc 31 (SPH-002 frozen protocol).

## 1. Scope and questions

The assignment's eight questions, answered in order:

| # | Question | Answer | Where |
| --- | --- | --- | --- |
| 1 | Trace the three losing USDCAD BUYs (29 Dec) to admission strategy, model version, execution route | M1 TREND_CONTINUATION via PRIMARY_PLAN_B, Plan-B policy `planb-v4-...-cal2-m5tim1` (active since 2026-10-30); architect-confirmed | doc 30 §1, §3 |
| 2 | Why did the opposing expert (SELL ×3) fail to prevent the BUYs | The expert's opposition is a 0.2-LOT CAP, not a blocker; a no-op at 0.01-lot size; the strict LIVE gate has no expert-agreement requirement for TREND_CONTINUATION; the conflict blocker string the scheduler tests for is never produced (dead check) | doc 30 §3a.1–3a.2 |
| 3 | Momentum exhaustion, micro-rally tops, pullbacks, spread, slippage, entry timing | 28–29 Dec was a two-day choppy-grind regime: momentum-BUY minutes and rally-top closes systematically underperformed the unconditional minute (28 Dec: median 60-min adverse −5.8/−5.9 pips vs −5.5 unconditional; 41%/39% reached −7 pips); by 30 Dec the same patterns were benign — regime-dependence, not a persistent model defect | doc 30 §2a |
| 4 | Correlated / duplicate admissions | Two of three overlapped (architect-confirmed). Code: `CONCURRENT_POSITION_COUNT:UNBOUNDED`; same-side guard is fallback-only; the same-side re-entry cooldown is DEMO-only; the only ceiling is the account-level capacity envelope (owner-authorizable to 5 since 2026-12-23) | doc 30 §3a.3 |
| 5 | Deployed model vs previously qualified versions | The active policy has been unchanged since `ce1992b8` (2026-10-30); zero commits touched `apps/api/src/modules/ai/` between 2026-12-11 and the incident; the admission code that ran on 29 Dec is exactly the previously qualified code | doc 30 §3a |
| 6 | Regression vs market conditions | **Market-regime exposure enabled by capacity, not a code regression.** The Dec 21–24 releases changed LIVE account policy (daily-loss workflow, multi-position capacity, dynamic lot ceilings) — i.e., the account could hold several simultaneous positions in a hostile microstructure — while the admission logic was untouched | doc 30 §3a |
| 7 | Replay alternative admission/arbitration mechanisms with costs | Done on the consumed-window corpus with the pinned engine (realistic costs at 1×). **Honest negative: no admission challenger qualifies** (§3 below); the arbitration side was already answered by SPH-001's combination matrix (doc 29 §3) | §3 |
| 8 | Develop and test improvements as research challengers | Developed and tested (§3); both code-level fixes are specified (§4) but deliberately NOT deployed and NOT promoted — their qualification requires the operator evidence pull plus a pre-registered forward protocol | §3–§5 |

## 2. Why this is NOT a "reverse the signal" problem

The assignment's constraint — do not assume reversing losing signals is
profitable; require out-of-sample validation and winner preservation — is
not a formality here; it is the binding result. The trained expert's SELL
indication, had it been a hard veto, would have skipped three losing BUYs
on 29 Dec. Whether that veto IMPROVES expectancy depends on how many
expert-opposed BUYs are winners over representative samples — a quantity
that only production admission records can answer, because the corpus
below does not contain expert votes. The replay study in §3 shows what
the market-data proxies alone can and cannot establish.

## 3. Admission-challenger replay (consumed windows, pinned engine)

**Design.** Corpus: the frozen lifecycle convention (dense per-day 3,
seed-step 37) on the four deployed V8 focused pairs (EURUSD, AUDUSD,
USDCAD, USDJPY), consumed windows only — DEV 2026-10-05..10-31 (162
lifecycles), EVAL1 2026-11-02..11-28 (170), EVAL2 2026-11-30..12-24 (157).
Baseline: policy A per-lifecycle outcomes from the pinned engine
(`apg-replay-v2.ts` v2.2.0) at realistic costs (half-spread + 0.2 pips
slippage + commission floor). Challengers are ADMISSION FILTERS using
backward-looking features only (no lookahead): 60-minute directional
efficiency (`eff60`), directional 10-bar extreme at entry (`top10` — the
micro-rally-top signature), ATR extension, and same-side re-entry
proximity. Script: `scripts/apg/ws4-admission-challengers.py`; evidence
JSONs under `artifacts/sph001/ws4-admission-challengers/`.

**Primary pre-specified challenger** — `CH-INCIDENT(eff<0.20, TC-only)`:
skip exactly the incident signature (TREND_CONTINUATION admission, entry
bar at the directional 10-bar extreme, inside a low-efficiency grind):

| Cohort | kept | removedMean R [CI95] | avoided | winners(≥1R) removed |
| --- | --- | --- | --- | --- |
| DEV | 151/162 | **+0.09** [−0.42, +0.61] | +0.98R | 1 |
| EVAL1 | 159/170 | **+0.22** [−0.24, +0.64] | +2.41R | 2 |
| EVAL2 | 150/157 | **−0.34** [−0.85, +0.19] | −2.36R | 0 |

No cohort's CI excludes zero; the sign flips across cohorts; on DEV and
EVAL1 the filter removes NET WINNERS. **Not qualified.**

**Secondary diagnostics** (full grid in the artifacts; key cells):

| Challenger | DEV removedMean | EVAL1 | EVAL2 | Verdict |
| --- | --- | --- | --- | --- |
| CH-HOST(eff<0.15) | −0.00 [−0.73,+0.43] | +0.23 [−0.36,+0.75] | **−0.82 [−1.11,−0.26]** | EVAL2-significant but DEV/EVAL1 remove winners → sign flip → not qualified |
| CH-TOP10(any-eff) | −0.16 [−0.41,+0.11] | +0.02 [−0.30,+0.35] | −0.08 [−0.42,+0.30] | removes 4–5 winners per cohort → fails winner preservation |
| CH-REENTRY(cool≤120m) | removes nothing (structural) | same | same | the frozen corpus's non-overlapping 240-minute windows make same-side re-entry untestable — disclosed |
| CH-REENTRY(cool=240m) | −0.03 [−0.38,+0.31] | −0.19 [−0.59,+0.20] | −0.24 [−0.60,+0.14] | consistently negative but never significant; not the incident pattern (minutes-scale overlap) |

**Verdict — honest negative.** No admission-side filter computable from
public market data shows a stable, winner-preserving, out-of-sample edge
on the consumed corpus. The one cell that reaches significance
(CH-HOST eff<0.15 on EVAL2, −0.82R removed-mean with zero winners removed)
fails exactly the SPH-001 G5 anti-overfit standard (DEV→EVAL sign flip;
DEV and EVAL1 remove winners). This mirrors doc 29's conclusion from the
exit side: the incident class is real, but a profitable fix needs
information this corpus does not contain — the production admission
features and expert votes.

## 4. The two code-level fixes (specified, NOT deployed, NOT promoted)

The forensic root causes (doc 30 §3a) identify two precise mechanisms.
Both fixes are SHADOW-evaluable using the telemetry recovered by PR #1105,
and both require a pre-registered forward protocol before any deployment
decision:

1. **Expert-opposition admission policy** — when the trained expert
   strongly opposes (the existing `trainedExpertStronglyOpposes`
   definition: opposite direction, all-broker-native, ≥3 unanimous votes,
   confidence ≥ 0.7), the primary Plan-B path currently proceeds with a
   0.2-lot cap. A policy change (veto, or DEMO-first demotion, or
   stricter sizing) is a LIVE admission change — outside this
   deployment's red lines — and must first be evaluated in SHADOW: the
   recovered ATI/ATI-counter + APG evidence streams now record, per
   admission, the expert's opposition state, so a forward cohort can
   measure the expectancy of expert-opposed vs expert-supported primary
   admissions directly. **Prerequisite:** the operator evidence pull
   (doc 30 §6) for the historical baseline.
   Also specified: remove or wire the dead
   `MULTIMODEL_TRAINED_EXPERT_DIRECTION_CONFLICT` blocker string (either
   produce it where intended or delete the consumer) — a small hygiene
   fix that is a precondition for any testable conflict policy.
2. **Per-instrument same-direction re-entry guard** — account-level
   capacity does not correlate same-side exposures. A per-instrument
   same-direction cooldown/correlation cap is a risk-control change —
   explicitly NOT weakened or added by this deployment (red line) — and
   the corpus cannot evaluate it (§3). Qualification path: operator pull
   of the actual admission spacing + a pre-registered forward SHADOW
   replay on real admissions.

**Neither fix is implemented in production code by this assignment.**
Implementing them now, on the strength of three trades and a synthetic
corpus, would repeat the SPH-001 mistake with entry-side stakes.

## 5. Recommended sequence (all SHADOW, all pre-registered)

1. Operator evidence pull (doc 30 §6) — per-trade admission metadata,
   expert votes, entry timestamps, sizing for the 28–30 Dec window; kept
   out of Git.
2. Deploy the telemetry recovery (PR #1105 + this branch) and run the
   72-hour monitoring plan
   (`docs/operations/telemetry-recovery-deployment-20261230.md`).
3. From the recovered evidence, build the expert-opposed-admission and
   same-side-re-entry forward cohorts (≥150 admissions and ≥20 trading
   days, doc 31 discipline) and pre-register each challenger's gates
   before evaluation — including winner-preservation gates of at least
   SPH-002's G-WP strength.
4. Only then propose any LIVE admission-policy change, as its own
   reviewed PR with its own rollback.

## 6. Standing constraints reaffirmed

No LIVE execution change; no research system triggers trades; no risk
control weakened (or added); no retrospective manipulation of any
outcome; no promotion from synthetic tests. The F6B reserved fresh window
(2026-12-28+) is untouched by this investigation: the 28–30 Dec data used
here is descriptive market context only.
