# Corrective review: Plan B extended-trend causal replay v2 (2026-12-18)

**HOLD. Research-only. No deployment, no real-money authority, no merge recommendation.** The original delivery at `92ac5cb3` is preserved in history. Its purported independent certification is superseded for comparative and promotion purposes. The v2 correction does not alter runtime production scorers, trading routes, broker permissions, M1 timing, risk, or exit controls. The original candidate's proposed model-version and PAPER-sleeve changes still require separate deployment review; do not infer runtime parity solely from passing tests.

## Corrective changes

- Arm A imports byte-identical snapshots of the complete deployed Plan B ensemble and meta scorers at `e0dae426395742720cfbe141b3557e69ca822860`. No runtime service imports these research fixtures. Their SHA-256 values are recorded in the compact artifact.
- Compare only when both frozen and candidate Plan B routes are TREND_CONTINUATION and the existing M1 continuation gate passed. Account for excluded routes explicitly. The v1 deployed cohort included 1,510 reversal or early-transition rows at extension <= 1.15 that were not eligible under the v1 Arm A approximation.
- B and C vary only the extension cap on otherwise eligible continuations; do not bypass rollover, volatile, weak structure, missing/non-finite momentum, or core admission vetoes. Arm A <=1.15 and actual candidate decisions must agree on the common continuation cohort.
- Non-overlap is computed independently per arm and reserves the 15-minute window plus one-minute simulated entry latency. Pre-split occupancy is preserved in the retrospective holdout. Count separately; not a portfolio simulation or broker fill.
- The band cohort now contains only candidate records explicitly tagged EXTENDED_CONTINUATION_BAND, not all candidate admissions. Window-end movement uses the actual final candle close rather than the earlier stop/target terminal price; MFE remains an excursion, not profitability.
- All study outcomes remain 15-minute simulated fills, not a verified complete order lifecycle. No additional constraints can be assumed to make negative results worse or better; filtering may change the selected cohort. Never infer actual LIVE results from these proxies.

## Verification

- 243/243 combined Jest regressions passed on the correction before the final observational window-end refinement; 22/22 replay specs passed after it (including one additional explicit regression); 20/20 node:test research specs passed.
- TypeScript clean on the first corrected revision; changed-file ESLint clean after final refinement. GitHub CI is required on the exact final head.
- All 12 source archive SHA-256 values match the original delivery. The supplied converter was used with only cache/output paths changed, preserving its New York DST assumption. All three final reports were rerun with the refined replay source.

The report key DEPLOYED_STRUCTURE_AWARE_POLICY is a legacy label for the proposed candidate, not a statement that the candidate was deployed.

## Original October 12–November 13 exact-input window

Evaluated 213969 slots; feature-ready 213353; M1 continuation-eligible 44550; mixed Plan B routes excluded 1510.

| Arm | Signals | Wins | Losses | Unobservable | Non-overlap | Net mean R P50 | PF P50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ARM_A_PRODUCTION_THRESHOLD | 1737 | 397 | 1331 | 9 | 957 | -0.478 | 0.217 |
| ARM_B_STRUCTURE_AWARE | 2220 | 513 | 1697 | 10 | 1138 | -0.462 | 0.223 |
| ARM_C_EXHAUSTION_EVIDENCE | 2884 | 652 | 2221 | 11 | 1354 | -0.463 | 0.217 |
| DEPLOYED_STRUCTURE_AWARE_POLICY | 2220 | 513 | 1697 | 10 | 1138 | -0.462 | 0.223 |

### November 7–13 chronological holdout (previously analyzed window)

| Arm | Signals | Wins | Losses | Unobservable | Non-overlap | Net mean R P50 | PF P50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ARM_A_PRODUCTION_THRESHOLD | 338 | 67 | 271 | 0 | 189 | -0.518 | 0.147 |
| ARM_B_STRUCTURE_AWARE | 428 | 90 | 337 | 1 | 224 | -0.481 | 0.171 |
| ARM_C_EXHAUSTION_EVIDENCE | 575 | 138 | 436 | 1 | 270 | -0.439 | 0.227 |
| DEPLOYED_STRUCTURE_AWARE_POLICY | 428 | 90 | 337 | 1 | 224 | -0.481 | 0.171 |

Actual band: 483 observations, 331 non-overlapping, 116 wins / 366 losses / 1 unobservable; mean -0.408R at P50, PF 0.249. Holdout band: 90 observations, 60 non-overlapping, 23 wins / 66 losses / 1 unobservable; mean -0.339R at P50, PF 0.291.

### Non-overlapping holdout sensitivity

| Arm | Signals | Wins | Losses | Unobservable | Non-overlap | Net mean R P50 | PF P50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ARM_A_PRODUCTION_THRESHOLD | 189 | 39 | 150 | 0 | 189 | -0.477 | 0.161 |
| ARM_B_STRUCTURE_AWARE | 224 | 44 | 179 | 1 | 224 | -0.455 | 0.175 |
| ARM_C_EXHAUSTION_EVIDENCE | 270 | 61 | 208 | 1 | 270 | -0.426 | 0.234 |
| DEPLOYED_STRUCTURE_AWARE_POLICY | 224 | 44 | 179 | 1 | 224 | -0.455 | 0.175 |

## December 13–17 partial independent Dukascopy window

The original supplied archive contains 30811 evaluated slots; only 3375 feature-ready. Earlier warmup retrieval timed out twice. There is no complete-window validation and the verified Dec16 08:42 case is not a full-pipeline result in this run.

| Arm | Signals | Wins | Losses | Unobservable | Non-overlap | Net mean R P50 | PF P50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ARM_A_PRODUCTION_THRESHOLD | 12 | 1 | 11 | 0 | 7 | -0.673 | 0.134 |
| ARM_B_STRUCTURE_AWARE | 14 | 3 | 11 | 0 | 8 | -0.395 | 0.407 |
| ARM_C_EXHAUSTION_EVIDENCE | 16 | 4 | 11 | 1 | 10 | -0.310 | 0.501 |
| DEPLOYED_STRUCTURE_AWARE_POLICY | 14 | 3 | 11 | 0 | 8 | -0.395 | 0.407 |

Actual band: 2 observations, 1 non-overlapping, 2 wins / 0 losses / 0 unobservable; mean 1.273R at P50, PF n/a.

## Supplementary previously inspected broker-native DEMO snapshot

Historical decisions November 24–December 9 using the December 10 archived DEMO candles, with a retrospective split December 4. The snapshot manifest explicitly says this is not independent holdout data. Aggregates only; no customer identifiers or original market data committed.

| Arm | Signals | Wins | Losses | Unobservable | Non-overlap | Net mean R P50 | PF P50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ARM_A_PRODUCTION_THRESHOLD | 35 | 8 | 27 | 0 | 21 | -0.470 | 0.198 |
| ARM_B_STRUCTURE_AWARE | 54 | 18 | 36 | 0 | 33 | -0.307 | 0.386 |
| ARM_C_EXHAUSTION_EVIDENCE | 67 | 24 | 43 | 0 | 38 | -0.251 | 0.481 |
| DEPLOYED_STRUCTURE_AWARE_POLICY | 54 | 18 | 36 | 0 | 33 | -0.307 | 0.386 |

Actual band: 85 observations, 55 non-overlapping, 30 wins / 51 losses / 4 unobservable; mean -0.311R at P50, PF 0.347. Retrospective split: 19 observations, 16 non-overlapping, 10 wins / 9 losses / 0 unobservable; mean -0.006R at P50, PF 0.983.

## Remaining release blockers / follow-up

- Fetch complete homogeneous Dukascopy warmup and missing minutes; validate timestamps, quote coverage, and exact context completeness before claiming a full December study. No fabricated candles.
- Run a separate trade-lifecycle study from frozen broker-settled DEMO trades with bid/ask path evidence: actual fill and stop/target history, partial fills, fees, spread, slippage, profit-protection moves, exits, and settlement. Use the existing owner DEMO exit-payoff, profit-protection post-exit, and entry-calibration evidence as controls, not as proof of hypothetical fill profitability.
- Audit the entry-vs-exit contribution by route on a fresh untouched cohort, predeclare criteria and evaluate net expectancy, PF, drawdown and trade dependence. Record every missing/ambiguous path. Separate price excursions from capturable outcomes.
- Preserve the M1 timing restriction and all financial safeguards. Do not promote, merge or deploy on the strength of these simulated comparisons. Fresh independent review and protected qualification are required.

Compact evidence: `apps/api/reports/planb-extended-trend-causal-replay-v2-20261218.json`. Full research reports and raw source archives remain in the isolated review directory, with hashes disclosed in the compact artifact. No production database, positions or runtime were changed.
