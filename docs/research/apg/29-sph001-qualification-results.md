# IREX-SPH-001 — Qualification Results and Decision (assignments 9–11)

**Status:** FINAL REPORT — SPH-001 **NOT QUALIFIED** · **Date:** 2026-12-29 ·
**Protocol:** doc 28 §5 (pre-registered before any EVAL run) · **Posture
unchanged:** SHADOW-only; no production change, no execution authority.

## 1. Verdict

**SPH-001 fails the pre-registered qualification gates and remains
SHADOW-only with no promotion path.** The deployed baseline (A) is not
improved on any expectancy or risk-adjusted measure; SPH trades a large
reduction in profit-surrender events for a larger loss of net expectancy.
This is the same class of honest negative result as APG-003's promotion
NONE, and it is reported in full rather than re-tuned: per the frozen
protocol there is no re-test, no parameter change and no window extension
on the same data.

## 2. Study execution (doc 28 §4–§5, exactly as pre-registered)

* Corpus: consumed research windows only — DEV 2026-10-05..10-30 (251
  lifecycles), EVAL1 2026-11-02..11-27 (277), EVAL2 2026-11-30..12-23 (250);
  dense builder `--per-day 3 --seed-step 37`; Dukascopy day-level BID M1
  files (fragment-resumable fetcher); the F6B fresh window (2026-12-28+)
  was never touched.
* Baselines A, C15, C15R, F6B, F3B, E1 were produced by the PINNED engine
  (`apg-replay-v2.ts` v2.2.0, frozen C15R k-map) at cost scales 1× and 2× —
  zero baseline porting drift.
* DEV grid: 120 pre-registered configs. 1-SE selection (frozen rule):
  eligibility threshold mean Δ ≥ +0.0089R → 48 eligible; largest
  surrendered-trade reduction (99→58) → **selected
  `actR=0.25, ret0=0.9, volMult=0, momentumAware=off`** (the surrender-
  minimization tie-break, not the raw-delta winner — the rule did its job
  of preferring the incident-class fixer).
* EVAL1: chronological out-of-sample at 1×, 2× and +1-bar fill latency.
* EVAL2: one-shot gate run at 1× and 2×. No configuration was tuned on
  EVAL1/EVAL2; the two incident trades are not in any cohort.

## 3. Results (selected config, cs = cost scale)

| Cohort | Policy | mean R | PF | MDD (R) | Surrendered* |
| --- | --- | --- | --- | --- | --- |
| DEV | A | −0.0811 | 0.816 | 24.61 | 99 |
| DEV | **SPH** | **−0.0637** | 0.801 | 18.77 | **58** |
| EVAL1 | A | −0.1053 | 0.766 | 42.67 | 96 |
| EVAL1 | **SPH** | −0.1814 | 0.514 | 50.53 | **77** |
| EVAL2 | A | −0.0612 | 0.860 | 20.76 | 90 |
| EVAL2 | **SPH** | −0.0996 | 0.685 | 27.85 | **56** |

*Trade with gross peak ≥ 0.3R that closes negative (the incident class).

Paired Δ vs A (bootstrap CI95, trade-level / day-clustered):

| Cohort | mean Δ | trade CI95 | day-clustered CI95 |
| --- | --- | --- | --- |
| DEV 1× | **+0.0174** | [−0.064, +0.097] | [−0.055, +0.095] |
| EVAL1 1× | **−0.0761** | [−0.145, −0.005] | [−0.179, +0.020] |
| EVAL1 2× | −0.0309 | [−0.097, +0.034] | [−0.107, +0.042] |
| EVAL1 1× +1-bar latency | −0.0756 | [−0.146, −0.007] | [−0.175, +0.017] |
| EVAL2 1× | **−0.0384** | [−0.123, +0.048] | [−0.128, +0.043] |
| EVAL2 2× | −0.0367 | [−0.107, +0.029] | [−0.097, +0.021] |

Combinations (first-signal arbitration, EVAL2 1×): SPH+C15 +0.0111,
SPH+F6B +0.0127, SPH+A+F6B +0.0127, SPH+MPH −0.0887 (day CI excludes 0 on
the negative side), SPH+A+F6B+MPH −0.0479 — every SPH-led combination
remains inside noise, and the MPH proxy subtracts value on this corpus.

## 4. Gate outcomes (pre-registered, doc 28 §5)

| Gate | Rule | Result |
| --- | --- | --- |
| G1 expectancy | EVAL2 mean Δ > 0 AND day-CI excludes 0 | **FAIL** (−0.0384; CI spans 0) |
| G2 robustness | mean Δ > 0 at 2× costs | **FAIL** (−0.0367) |
| G3 risk-adjusted | PF ≥ A's; MDD ≤ A's + 0.25R | **FAIL** (PF 0.685 vs 0.860; MDD +7.09R) |
| G4 incident class (reported) | surrendered < A on DEV and EVAL1 | **PASS** (58 vs 99; 77 vs 96; also 56 vs 90 on EVAL2) |
| G5 anti-overfit | no DEV→EVAL1 mean-Δ sign flip | **FAIL** (+0.017 → −0.076) |

**Four of the five gates fail — G1, G2, G3 and G5; only G4 (the reported
incident-class gate) passes — including both primary ones.** (An earlier
draft of this verdict said "three of five"; the table above was always
correct and governs. Corrected per the independent architect review of
PR #1104.) **Decision: SPH-001 is NOT qualified. No registry promotion; the
runtime observer stays SHADOW (default), accumulates forward evidence only,
and no further evaluation of this configuration is permitted on these
windows.**

## 5. Interpretation — what the incidents did and did not prove

The architect's two-trade replay (reproduced exactly over the synthetic
reconstruction of the reported marks, doc 27 §5 — not the production path)
showed that a $0.50/80% floor *would have observed* breach marks at
+$0.34/+$0.51 on the two incidents. The corpus study shows why that
observation cannot
be generalized: micro-peak harvesting arms early (82–85% of SPH exits
occur BEFORE the path peak — the early-exit share), pays the exit cost on
positions that would have run to their take-profits, and the surrendered
trades it rescues are outnumbered by the winners it cuts short. Mean peak
capture is negative on every cohort. In other words: **the incident class
is real and SPH fixes it (G4, consistently, on all three cohorts), but on
this corpus the price of that insurance is a negative expectancy
premium** — precisely the trade-off the assignment warned about ("do not
optimize solely for these two incidents"; "reject strategies that improve
retention but significantly worsen expectancy"). The honest conclusion is
that a profitable micro-peak protector needs entry-side filtering or
per-regime activation this protocol did not include, and any such idea is
a NEW challenger requiring a NEW pre-registration on later data.

F6B remains the only challenger whose ENGINE-PINNED metrics look positive
on these consumed windows (EVAL2: +0.138R mean, PF 1.46, and +0.137 mean Δ
vs A with day-CI excluding 0) — unchanged by this research, and still
awaiting its frozen doc-19 fresh-window test, which this study did not
touch. **That edge is NOT cost-robust in the fill-model sense:** doc 25's
realistic-fill sensitivity study showed the trail-exit fill assumption
alone costs F6B ≈ −0.21 to −0.22R/trade (F1/F2 vs F0, both windows, CIs
excluding 0), turning its absolute edge negative under next-open fills
(−0.187/−0.023R) and compressing the F6B−C15 advantage ≈6× (EVAL) or
inverting it (DEV). The barrier-fill engine metrics above are therefore an
upper bound, not a deployable expectancy; F6B's qualification continues
to rest on the frozen forward test, not on these consumed-window numbers.

## 6. Deliverables map (assignment 11)

* Source + tests: `apps/api/src/modules/trading/sph/**` (policy, observer,
  status controller, module, arbiter) with 94 SPH/F6B/ATI/collector tests
  green (full affected battery: 210), `tsc --noEmit` clean; migration
  `1798600000000-CreateSphShadowEvidence`; 5-second loop wiring + production
  composition regression.
* Evidence artifacts: `artifacts/sph001/incident-evidence-20261229.json`
  (architect-verified facts; synthetic reconstruction provenance per doc 27
  §5, identifiers redacted), `sph001-incident-replay.json` (replay of that
  reconstruction), per-cohort engine outcomes/summaries and study JSONs
  (`sph001-{dev,eval1,eval2}-cs{1,2}[...].json`), all sha256'd in the
  delivery manifest.
* Operator SQL: `secure-forensics-export/sph001-incident-export.sql` +
  `06-register-shadow-ledger-views.sql` (owner/date-scoped, hard-refusal
  guards; verified end-to-end under the restricted role against a
  disposable representative PostgreSQL with the 46-check adversarial
  battery — doc 27 §6).
* Research scripts: `sph001-replay.py`, `sph001-fetch-m1.py`,
  `sph001-study.sh` (resumable, sandbox-recycle tested four times).
* Docs: 27 (incident forensics), 28 (policy + pre-registered protocol),
  29 (this verdict).
* Delivery: git bundle (verified) + PR runbook + SHA256SUMS in the delivery
  directory; push authentication for a live PR was unavailable in this
  session (assignment environment private credentials were lost with the
  sandbox and none were requested in chat, per the red line).

## 7. Standing constraints reaffirmed

All new policies remain SHADOW-only. No LIVE execution authority exists or
is proposed. F6B forward monitoring is untouched. No production trading
setting was changed. The doc-19 fresh-window protocol is intact.
