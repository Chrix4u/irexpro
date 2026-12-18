# Independent Review — Structure-Aware Extended-Trend Admission (PAPER-only sleeve)

> **HOLD — comparative evidence superseded.** The v1 replay mixes Plan B routes,
> miscounts arm-local non-overlap and can bypass independent vetoes in its
> counterfactual arms. The original results below are preserved for audit only.
> They are not release or promotion certification. See the
> [v2 corrective review](../research/planb-extended-trend-replay-v2-corrective-review-20261218.md).
> The extension remains non-promotable and no LIVE change is authorized.


- Reviewer role: independent senior architect / quant risk engineer
- Candidate: `feat/planb-structure-aware-extended-trend-v1` (based on deployed
  main `e0dae426395742720cfbe141b3557e69ca822860`)
- Admission policy: `planb-extended-trend-structure-aware-v1`
- Model policy version: `...-cal2-m5tim1-etx1`
- Proposal: `docs/proposals/20261216-planb-extended-trend-admission-policy.md`
- Historical validation: `docs/research/planb-extended-trend-causal-replay-20261218.md`

## Components reviewed (implementation, not developer reports)

1. `apps/api/src/modules/ai/plan-b-multimodel-shadow.ts` — regime
   classification reorder, structure-aware sleeve, exhaustion assessment,
   version lineage, exposed `coreAdmissionPassed`.
2. `apps/api/src/modules/ai/ensemble-governance.ts` — PAPER execution
   eligibility for the band; promotion blockers.
3. `apps/api/src/modules/ai/m1-tactical-governance.ts`,
   `m1-demo-entry-diagnostics.ts` — additive compatibility fields.
4. `apps/api/src/modules/ai/planb-extended-trend-causal-replay.ts` (+ spec) —
   offline causal replay engine and its causality/conservatism tests.
5. `apps/api/scripts/research-planb-extended-trend.cjs` (+test),
   `research-rejected-opportunity-replay.cjs` (+test) — predeclared study
   tooling registered in API CI.
6. `.github/workflows/api-ci.yml` — new read-only research test steps.

## Verified invariants

| Invariant | Status | Evidence |
| --- | --- | --- |
| Extension <= 1.15 behaviour unchanged | PASS | spec matrix; 1,737 Arm A admissions identical to pre-change classifier on the historical window |
| Band confined to (1.15, 1.4] | PASS | regimeOf caps + spec boundary tests (1.4 inclusive, 1.4+0.01 blocked) |
| Multi-factor exhaustion (no single-feature block) | PASS | `assessExtendedTrendExhaustion` votes; spec single-feature cases |
| Absolute safety cap 2.0 ATR binds every path | PASS | regimeOf absolute-cap branch + spec |
| Fail-closed on missing/non-finite evidence | PASS | momentum-presence requirement; meta scorer throw; spec |
| Band is PAPER-only, never promotable | PASS | `admitted=false` for the band; governance `ENSEMBLE_NOT_ADMITTED` promotion blocker; spec |
| Sleeve cohort isolation | PASS | model_version bump + persisted `admissionSleeve`/`admissionPolicyVersion` |
| M1 timing restriction untouched | PASS | `m1-tactical-route.ts` not modified; replay preserves the gate; timing strata in the study |
| Trading risk limits, broker authorization, stop-loss protections, concurrent-position controls, profit protection untouched | PASS | diff confined to admission/governance/diagnostics/research; execution + risk suites pass (1,988 tests) |
| DEMO/LIVE signal parity | PASS | the classifier is a pure function of decision-time features (no environment input); account-specific financial controls preserved (band cannot reach LIVE; promotable paths unchanged) |
| Compatibility with deployed concurrent-position policy (PR #1071) | PASS | allocation service has no coupling to the ensemble score; execution/risk suites green |
| Realized loss brakes carried across the version bump | PASS | research/reversal/route reliability lineages include the predecessor version |

## Findings and disposition

| # | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| 1 | HIGH | Historical validation FAILS the predeclared holdout criterion: Arm B net expectancy −0.438R after P50 commission (Nov 7–13 holdout); every arm negative including the deployed threshold | Accepted as designed: the implementation is fail-closed (PAPER-only, not promotable). Promotion beyond PAPER is BLOCKED until the sleeve earns positive realized reliability on DEMO and passes a fresh independent review. Documented in the study report. |
| 2 | MEDIUM | The whole 15-minute continuation geometry (not just the band) shows negative after-cost expectancy on this window, consistent with the repository's own realized DEMO losses | Out of scope for this candidate (no risk-limit/threshold changes permitted); recorded as a priority research item for the existing qualification remediation program. |
| 3 | LOW | `paper-opportunity-scout` regime-vocabulary nuance: band records keep `TREND_EXTENDED`, so scout momentum requirements are unchanged | No action needed (conservative). |
| 4 | LOW | Guarded-pullback prior-extension query keys on `regime='TREND_EXTENDED'`; weak-structure extended records now persist as `TREND_WEAK` | Fail-closed direction (missing prior evidence blocks the recovery path, never enables it). Documented. |
| 5 | LOW | Offline study cannot reproduce live-data vetoes (trained expert, reliability ledgers, event risk, broker P90 spread) | Disclosed in the study; reported cohorts are an upper bound, so the negative economics hold a fortiori. |

## Test evidence (exact tree)

- Full API jest suite: **523 suites passed, 7,705 tests passed, 0 failed**
  (2 suites / 13 tests skipped — pre-existing).
- `plan-b-multimodel-shadow.spec.ts`: 34 passed. `ensemble-governance.spec.ts`:
  50 passed. `planb-extended-trend-causal-replay.spec.ts`: 13 passed.
- `vps-forex-signal-collector.service.spec.ts`: 138 passed (epoch fixtures
  updated to `...-etx1`).
- Execution + risk modules: 94 suites, 1,988 tests passed.
- node:test research suites: extended-trend (predeclared arms) and
  rejected-opportunity replay both green.
- TypeScript: `tsc --noEmit` clean. ESLint: 0 errors on changed files
  (pre-existing warnings only). CI registration added to api-ci.yml.

## Conclusion

**PASS — as a PAPER-only, non-promotable admission sleeve.** The
implementation matches the proposal's structure-aware semantics, preserves
every existing protection, isolates its cohort, and fails closed everywhere
the evidence is missing. The historical validation does NOT support
promotion beyond PAPER, and the candidate does not attempt it. LIVE remains
governed by the existing admission policy; the current LIVE strategy is
unchanged. DEMO qualification of the sleeve may proceed exactly as the
predeclared criteria require: realized PAPER reliability first, independent
review before any promotion.
