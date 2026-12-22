# APG 05 — Predictive Guardian Remediation (IREX-APG-002 §1–§4)

**Date:** 2026-12-22 · **Branch:** `feat/apg-002-predictive-remediation` (from
`feat/adaptive-profit-guardian`) · **Status: all challengers remain SHADOW;
no qualification granted (doc 06).**

---

## 1. §1 Corrected reversal detection — root cause and fix

**Root cause of the 74% reversal over-fire (replay r1):** the APG-001
3/5-vote rule classified ANY pullback with three weak adverse signals as
`GENUINE_REVERSAL` — an EMERGENCY class that bypassed EV arbitration. On the
295-lifecycle qualification sample: 218/293 exits (73.9%) were reversal
closes with only 53% would-SL precision (31 future TP-hitters destroyed).
Even the tightened r4 rule (structure mandatory, 4/5 votes, 1.8 ATR) kept
25% precision. Threshold voting on correlated single-bar signals cannot
separate this population's ordinary pullbacks from real reversals.

**The v2 discriminator** (`detectors.ts — classifyAdverseExcursion`):
six evidence-graded classes — `NORMAL_VOLATILITY`, `HEALTHY_PULLBACK`,
`DEEP_RECOVERABLE_RETRACE`, `MOMENTUM_EXHAUSTION` (temporary),
`ADVERSE_STRUCTURAL_CHANGE`, `PERSISTENT_REVERSAL` — with:

- **volatility normalization + regime conditioning**: depth is scored in ATR
  units with regime-conditional thresholds (ATR-in-R regime: WIDE_NOISE
  2.4 ATR / BALANCED 1.9 / TIGHT_STOP 1.6);
- **feature interactions**: a weighted composite (0.32·depth +
  0.22·persistence + 0.30·structure + 0.16·HTF-adverse), never OR-votes;
- **confirmation requirements**: a structure break is EVIDENCE only when it
  persisted ≥1 further M5 bar (`breakAgeBars`); fresh breaks are explicitly
  unconfirmed; adverse persistence uses the 8-bar adverse fraction;
- **deceleration discounts**: a materially slowing adverse move (≥30% speed
  reduction or turn-up) weakens reversal evidence — the V-bottom signature;
- **predictive uncertainty**: every verdict carries an uncertainty that
  rises with channel disagreement and mid-band ambiguity; ≥0.7 defers
  authority to EV and cites `VETO_CLASSIFICATION_UNCERTAIN`.

**Thesis MAE confirmation** (the dominant APG-001 destroyer, 155/293 closes
at 54% precision): an excursion beyond the volatility-scaled budget now
invalidates HARD only when it is **not recovering** AND (adverse momentum
persists OR structure is confirmed). A breaching-but-recovering excursion is
a SOFT signal (`MAE_BREACH_UNCONFIRMED`) that reduces the hold EV in the EV
engine. Replay precision: **54% → 79%** (89/112 would-SL), destroyed
would-TP trades **10 → 3**. Material-turn thresholds (momentum3 gap ≥0.10,
velocity ≥0.005 R/min, ≥30% speed reduction) prevent single-bar noise from
masking genuine failures (proven by SCENARIO E).

## 2. §2 Corrected exit decision arbitration

**The APG-001 defect:** `GENUINE_REVERSAL` was an EMERGENCY class — a
heuristic detector could force `CLOSE_FULL` with the only EV gate being
`margin > −0.15` (close even when holding was up to 0.15R better).

**v2 authority model** (`decision-ensemble.ts`):
- **MANDATORY** (bypass EV, preserved): fail-closed vetoes, thesis HARD
  invalidation (now confirmation-gated), execution-safety invariants
  (never-widen, min-lot, idempotency).
- **OPTIONAL** (EV-arbitrated — everything else): ALL detector classes
  including `PERSISTENT_REVERSAL`. An exit acts only when
  `marginOverHoldR ≥ requiredMarginR` where the required margin =
  0.04R + 1.2·σ(EV margin), with σ from per-horizon probability
  uncertainty + classification uncertainty. The EV v2 result exposes every
  §2 quantity: executable net profit, hold EV, peak-recovery probability,
  adverse-continuation probability (new STOP target), transaction costs,
  opportunity cost of premature closure, and the uncertainty-scaled
  threshold. Soft evidence (unconfirmed MAE, adverse-evidence probability)
  reduces the hold EV by bounded haircuts instead of forcing exits.

**Latent APG-001 production bug found and fixed:** `withHysteresis`
compared the previous tick's VETOED `selectedAction` (always HOLD after a
veto) instead of the accumulated candidate — every non-emergency action
(tighten, floor close) was structurally unreachable in any mode. Fixed with
`hysteresisState.candidateAction` (legacy rows fall back gracefully).

## 3. §3 Challenger family and baselines

| Challenger | Composition | Validation quality |
| --- | --- | --- |
| E1 | corrected deterministic guardian (parametric recovery probabilities) | — (no model) |
| E2 | LightGBM recovery, one model per target (PEAK/TP/STOP/BE), `logHorizon` monotone-increasing + `distanceR` monotone-decreasing constraints, isotonic calibration, PAV cross-horizon pass | AUC 0.951/0.984/0.977/0.981; **0 monotonicity violations** |
| E3 | CatBoost adverse-evidence classifier (P(stop before recovery ≤30 min)) | AUC 0.985, Brier 0.046 |
| E4 | discrete-time hazard survival (monotone by construction) | AUC@30m 0.923 (PEAK) … 0.268 (STOP — dominated) |
| E5 | validation-weighted ensemble + stacking isotonic | collapses to w(E2)=1.0 on every target — **the simplest challenger wins the ensemble** |

Vol-adjusted trailing-stop baselines C15/C20/C25 (1.5/2.0/2.5×ATR) join
A (deployed ladder), B (fixed 50%), D (breakeven). The replay engine v2
executes ALL policies with next-bar-open fills, exit-leg costs
(half-spread + slippage + commission), barrier fills, and challenger
tightened-stop modeling with the never-widen invariant mirrored.

**§5 monotonicity (non-monotonic recovery outputs):** fixed at the MODEL
level, not by runtime rejection — LightGBM monotone constraints (0
violations observed), hazard models monotone by construction, PAV as the
final guarantee. The runtime `isMonotoneReprobabilityCurve` remains only as
an assertion guard.

## 4. Model-evaluator correctness trail (full disclosure)

The frozen-window calibration audit exposed THREE evaluator defects, each
found by evidence and fixed before the final qualification:
1. LightGBM dump leaves use `leaf_value` (not `value`) — evaluators
   returned constant 0.5;
2. dump leaf values ALREADY include learning-rate shrinkage — evaluators
   double-applied it (verified: `sigmoid(sum(leaf)) === model.predict`
   exactly);
3. the trainer fed distance-to-PEAK as `distanceR` to every target's model
   while inference fed per-target distances (train/serve skew) — fixed at
   both ends.
Post-fix: TS adapter === Python evaluation on a shared row (parity proven);
frozen-window calibration is excellent at short horizons (see doc 06 §4).

## 5. §4 Historical data integration

Delivered `scripts/apg/secure-forensics-export/` (operator-executed,
read-only): SELECT-allow-list role + anonymizing view, priority window
21–22 Dec 2026 (ALL statuses + checkpoint observations), parameterized
30/60/90-day extended windows, per-run-salt HMAC pseudonyms, PII scan
gate, gzip+SHA256SUMS packaging, and a research-side verifier
(self-tested: PASS on a valid package, graceful FAIL on tampering).
RUNBOOK.md documents exact commands, permissions, schemas, paths.

## 6. §8 Engineering verification (this delivery)

| Requirement | Evidence |
| --- | --- |
| Full frontend test suite | **49/49 suites, 459/459 tests PASS** in-sandbox (APG-001 blocker closed; ApgStatusPanel spec needed an explicit jest-dom import — fixed; 3 api.ts-importing suites need NEXT_PUBLIC_API_BASE_URL like CI) |
| DB migration on supported PostgreSQL | **PG 18.1**: full chain runs clean; APG tables + append-only trigger verified; UPDATE/DELETE correctly rejected; revert drops APG objects cleanly (`apg002-pg18-migration-verification.log`) |
| Restart recovery / broker reconciliation | SCENARIO I (telemetry resume) + 11 reconciliation specs — all in the 92/92-suite regression |
| Account and position isolation | SCENARIO H + execution-safety suite (independent lifecycle state, per-position locks) |
| Runtime integration hook | `ApgIntegrationService.observePosition()` wired into the deployed protection loop (additive, error-contained) |
| Guardian active from position opening | SCENARIO A (floor > 0 at 0.35R peak — below every deployed arming threshold) — no TP-percentage activation dependency |
| Frontend controls ↔ authorized backend ops | ApgStatusPanel is read-only; test asserts "never renders an execution surface for any mode" |
| CPU / memory / disk benchmark | 364 lifecycles × 11 policies replayed in **6.1s**, peak RSS **89 MB**; model load 8 ms; scoring **17,921/sec** (0.056 ms); evidence ≈2.2 KB/row → ~65 KiB per position-hour (upper bound; see benchmark notes) |
| 116k-line audit | 110,330/119,856 lines (92%) were generated datasets — removed from the repo (regenerable; preserved in the delivery package); repo diff vs main is now **10,299 lines** of source/tests/models/reports |

## 7. Decisions made without explicit owner guidance (all disclosed)

1. Built the frozen OOS window from Dukascopy's public datafeed
   (repo-existing research source, read-only) when production forensics
   remained credential-blocked — same M1 midpoint schema as the APG-001
   research cache.
2. Ran the frozen window twice (once with the degenerate evaluator, once
   corrected) — both results reported in doc 06; a fresh untouched window
   is required before any future promotion decision.
3. Kept the secondary test (Nov 9–13) as a development window after the
   embargo; it informed no threshold or calibration changes (only bug
   fixes, each mechanically verified).
4. E5's ensemble weights collapsed to E2 — retained E5 as a distinct
   artifact for reproducibility rather than dropping it.
