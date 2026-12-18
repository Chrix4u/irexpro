# V1 Qualification Remediation Research — 2026-12-16

Priority model qualification and LIVE execution remediation: offline research
artifacts, demonstrable DEMO-side corrections and separately reviewed LIVE
policy candidates. This study was produced by the independent review
verification path; nothing in it authorizes a broker order.

## Scope and verified cases

| Verified case | Source |
| --- | --- |
| USDCAD BUY 2026-12-16 08:42 UTC: ensemble 61.42%, M1 route `TREND_CONTINUATION`, M1 timing `TREND_STRUCTURE_ALIGNED`, drift clear, Plan B rejection `REGIME_TREND_EXTENDED` | task brief (16 Dec 2026) |
| Eight qualified decisions rejected with executable stop-loss distances 4.0–4.9 pips against a configured 5-pip minimum | task brief (16 Dec 2026) |
| EURUSD SELL 2026-12-15 10:53/10:55 GMT pair-side reliability veto | PR #1059 + `research/v1-strategy-reconciliation` branch |

## Root causes identified

### RC1 — Extended-trend classification is a single static threshold (Section 1)

`plan-b-multimodel-shadow.ts regimeOf()` classifies `TREND_EXTENDED` purely on
`extensionAtr > 1.15`, evaluated BEFORE any trend-weakness check, and
`regimeAllowed` is false for `TREND_EXTENDED`. The classification therefore
does NOT distinguish exhausted trends from healthy continuation:

- A structurally healthy continuation (strong EMA separation, strong MTF,
  positive aligned momentum, clear drift) at extension 1.2 ATR is rejected
  with `REGIME_TREND_EXTENDED` — the verified USDCAD 08:42 case. The M1
  route classifier, using multi-factor exhaustion evidence (mature run +
  body contraction + momentum slowing, `m5ContinuationExhausted`), labels
  the same candidate `TREND_STRUCTURE_ALIGNED`, and M1 explicitly tolerates
  extension up to 1.4 ATR for fresh continuations.
- Conversely, a genuinely exhausted trend (extension 1.3, weak structure,
  fading momentum) is classified `TREND_EXTENDED` and can never reach the
  reversal/early-transition routes, which require `baseRegime ===
  'TREND_WEAK'` — the weakness check is unreachable when extension > 1.15.

Conclusion: the extended-trend classification as deployed does NOT correctly
distinguish exhausted trends from healthy continuation opportunities. It is
both over-blocking (healthy continuations) and mis-routing (exhausted trends
cannot be considered as reversals).

### RC2 — Model disagreement surfaces (Section 2)

Directional agreement between Plan B and M1 is not evidence of agreement
about strategy classification or timing; the taxonomy and three-arm policy
study on the `research/v1-strategy-reconciliation` branch (commits
`62d32495`, `d9b6cab7`, built on PR #1059) already classify direction
opposition, abstention, stale expert evidence, reliability failures and
strategy-classification disagreement, and hold the 15 Dec 2026 EURUSD case
blocked in every arm (the independent pair-side reliability veto binds in
all policies). This remediation adds the extended-trend axis to that work.

### RC3 — Stop-loss geometry anchoring defect (Section 3)

The M1 candidate builder anchors the stop to the latest M1 candle close with
`stopDistance = max(1.1 × ATR14, 5 pips)`; when the ATR floor does not bind
the stop sits exactly at the 5.0-pip policy minimum. The risk engine then
measures `|executable quote − stop| / pipSize` against the minimum:

1. Any adverse quote movement of 0.1–1.0 pips between the candle close and
   the executable side turns 5.0 pips into 4.0–4.9 pips →
   `INVALID_SL_DISTANCE` (`SL_DISTANCE:MARKET_QUOTE_REJECTED`). Eight
   qualified decisions were rejected this way.
2. The DEMO rebase that would prevent this (`DEMO_MARKET_GEOMETRY:REBASED`)
   applies ONLY when `allocationAwarePaperSizing === true` (the
   allocation-aware paper path). Every other DEMO path and EVERY LIVE path
   is unprotected.
3. On LIVE cTrader, `normalizeCtraderLiveProtectionGrid` additionally rounds
   the stop TOWARD the entry ("never farther"), shaving up to one 1e-5 grid
   unit (0.1 pip) AFTER the check — an at-floor stop can fail even with
   zero quote drift.

Instrument-specific pip sizes (JPY 0.01 vs 0.0001) and the exact-decimal
comparisons in the risk engine are correct; the defect is anchoring versus
measurement, not arithmetic.

### RC4 — DEMO/LIVE parity (Section 4)

The analytical core (model inputs, confidence, qualification, timing, drift)
is intentionally identical in both environments. Intentional differences:
allocation (LIVE requires an approved execution policy), account protections
(DEMO reliability/probation stack; LIVE admission policy), data freshness
(LIVE adds provider acknowledgement/readback), and DEMO evidence workflows.
Exactly ONE accidental difference exists today: the stop-geometry rebase
asymmetry of RC3 — a DEMO-only protection with no LIVE counterpart that has
no protective purpose (the rebase preserves the exact intended risk distance
and R:R). Full inventory: `apps/api/scripts/research-demo-live-parity.cjs`.

### RC5 — Rejection-code presentation (Section 5)

One underlying cause (e.g. `REGIME_TREND_EXTENDED` failing Plan B admission)
surfaces as four dependent codes across three layers
(`MULTIMODEL_PLAN_B_NOT_ADMITTED`, `MULTIMODEL_GOVERNANCE_BLOCKED`,
`ENSEMBLE_NOT_PAPER_ADMITTED`, `ENSEMBLE_NOT_PROMOTABLE_ADMISSION`) and is
displayed as independent problems. Two of the four codes were additionally
filtered out of the readiness display entirely (missing labels).

## Software corrections implemented (DEMO-side, verified)

1. `strategy-orchestrator.service.ts`: `paperMarketReferenceEntryPrice` is
   propagated whenever the execution candidate carries a model reference
   entry, not only on the allocation-aware paper path.
2. `risk.service.ts`: the DEMO MARKET geometry rebase now applies whenever a
   model reference entry is present (still DEMO-only; LIVE unchanged). This
   eliminates the 4.0–4.9 pip at-floor rejections for every DEMO path that
   carries a reference entry while preserving the exact intended stop/target
   distances and R:R, and never widening any protection.
3. `rejection-consolidation.ts` (new): primary-cause vs consequential-wrapper
   classification as a pure presentation-layer utility.
4. `m1-demo-entry-diagnostics.ts`: `consolidatedLeadingCauses` in the
   readiness contract folds the four dependent codes into one explanation;
   the two previously invisible wrapper codes now have labels. Raw blocker
   lists are unchanged (no evidence removed).

## Separately reviewed LIVE candidates (NOT for automatic promotion)

- `docs/proposals/20261216-stop-geometry-rebase-policy.md` — extend the
  geometry rebase to LIVE with grid-tolerant stop rounding.
- `docs/proposals/20261216-planb-extended-trend-admission-policy.md` —
  structure-aware extended-trend admission.

Both affect real-money admission and require independent validation and
policy review before any merge.

## Research artifacts (all `executionAuthority: 'NONE'`)

| Artifact | Purpose |
| --- | --- |
| `apps/api/scripts/research-planb-extended-trend.cjs` (+ test) | Three predeclared classification arms; exhaustion-evidence assessment; policy study with holdout, false rejections, false admissions, net after costs, profit factor, drawdown, strata |
| `apps/api/scripts/research-stop-loss-geometry.cjs` (+ test) | Gap decomposition (drift/spread/grid/pip-size), rebase candidate, grid-tolerant candidate, 12-case BUY/SELL × 6-instrument regression matrix, eight-case verified replay |
| `apps/api/scripts/research-rejection-consolidation.cjs` (+ test) | Primary vs consequential classification and the readiness display contract |
| `apps/api/scripts/research-demo-live-parity.cjs` (+ test) | Parity inventory with structural audit; exactly one ACCIDENTAL_DEFECT on record |
| `apps/api/scripts/research-rejected-opportunity-replay.cjs` (+ test) | Decision-time-only replay harness: profitable/unprofitable rejected, net after costs, profit factor, max drawdown, directional accuracy, MFE/MAE, instrument/direction/strategy/session strata, holdout split, look-ahead and selective-reporting guards |

## Historical validation status

The replay harness is validated on deterministic synthetic cohorts. The
production replay over real decision-time evidence and broker-native candles
must be executed against the production database (read-only, decision-time
features plus subsequent broker-native M1 candles); this sandbox has no
broker or production database access. The harness enforces: candles open
strictly after the decision time, chronological processing, conservative
stop-first resolution inside ambiguous candles, per-record costs, and full
accounting of invalid records (no selective reporting).

## Acceptance criteria (predeclared)

1. The verified USDCAD case is classified `EXTENDED_BLOCKED` under the
   current arm and `CONTINUABLE_EXTENDED` under both alternative arms, with
   exhaustion evidence absent.
2. Genuinely exhausted trends stay blocked under every arm.
3. All eight verified 4.0–4.9 pip rejections reproduce under current
   behaviour and pass under the rebase with the 5-pip minimum preserved.
4. The regression matrix (BUY/SELL × 6 instruments) shows zero rebased
   rejections and minimum rebased distance exactly at the configured floor.
5. A genuinely tight model stop (4.2 pips) stays rejected before and after
   the rebase (risk limits preserved).
6. Consolidation never drops a code; wrapper-without-cause is reported
   independently; reliability/drift/event codes are never absorbed.
7. Every research artifact carries `executionAuthority: 'NONE'`,
   `guaranteesProfit: false`, and `readinessScoreIsNotProbabilityOfProfit:
   true` where applicable.

The qualification problem is NOT claimed resolved: the extended-trend
admission change is a candidate policy requiring independent validation;
only the DEMO-side geometry and diagnostics corrections are implemented.
