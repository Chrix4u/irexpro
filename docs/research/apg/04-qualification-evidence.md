# APG 04 — Qualification Evidence, Deployment & Rollback (IREX-APG-001 Phases 21–24)

**Date:** 2026-12-22 · **Branch:** `feat/adaptive-profit-guardian` (from main `e0dae426`)
**Delivery state: SHADOW (default), DEMO_ACTIVE implemented but NOT QUALIFIED (doc 03), LIVE structurally unreachable.**

---

## 1. Test evidence (executed in this sandbox)

| Suite | Result | Notes |
| --- | --- | --- |
| `apps/api …/apg/apg-scenarios.spec.ts` | **16/16 PASS** | scenarios A–J + mode gates + hysteresis + monotonicity + no-future-data |
| `apps/api …/apg/apg-execution-safety.spec.ts` | **10/10 PASS** | idempotency, per-position locks, LIVE refusal, never-widen (BUY+SELL), min-lot split, terminal refusal, broker-exception containment, cross-position parallelism |
| trading module regression (`src/modules/trading/`) | **148/148 PASS** (10 suites) | includes the new APG suites; zero deployed-behavior change |
| deployed protection service spec (`live-demo-profit-protection.service.spec.ts`) | **110/110 PASS** | the integration hook is additive and invisible to existing semantics |
| full `apps/api` project type-check (`tsc --noEmit`) | **CLEAN** | strict mode |
| replay engine (TypeScript) | 295 lifecycles × 4 rounds | doc 03; measurement bug found+fixed |
| training pipeline self-test | 17,180 obs, 3 walk-forward folds | doc 03 §6; label-window bug found+fixed by its own test |
| `services/ai-engine/tests/test_apg_train.py` | 3/3 logic-verified | pytest runs where engine deps installed (sandbox lacks structlog; test bodies executed directly and pass) |

**Sandbox limitations (honest):** `apps/web` dependencies are not installed in this
sandbox — `ApgStatusPanel.spec.tsx` (3 cases) is delivered and follows the exact
conventions of the passing `LiveAllocationLossNotice` specs, but executes only in
CI/VPS. UI screenshots for the delivery package require that environment.

## 2. The ten required behavioral scenarios → where each is proven

| # | Scenario | Test |
| --- | --- | --- |
| A | small profit → full reversal (protect from first peak) | `SCENARIO A` (floor > 0 at 0.35R peak — below every deployed arming threshold) |
| B | large profit → opportunity deterioration | `SCENARIO B` (2.4R peak floor retains > 1.0R) |
| C | healthy pullback → recovery (hold/tighten, not close) | `SCENARIO C` |
| D | strong trend → hold to TP | `SCENARIO D` (HOLD + `OK_HOLD_CONTINUATION`) |
| E | immediate thesis failure | `SCENARIO E` (MAE budget, emergency class) |
| F | spread expansion → earlier protection | `SCENARIO F` (floor rises with 5× spread) |
| G | missing market data → fail closed | `SCENARIO G`/`G2` (`VETO_DATA_UNAVAILABLE`, `VETO_RISK_UNPROVEN`) |
| H | concurrent positions → isolation | `SCENARIO H` (independent peaks/recovery state) |
| I | restart → state resume | `SCENARIO I` (peak survives via telemetry seeding) |
| J | execution uncertainty → honest DISPATCHED | `SCENARIO J` + execution-safety suite (broker-exception containment) |

## 3. Integrity invariants (verified by tests + code audit)

1. Entry intelligence, sizing, allocation, daily-loss protection, kill switch, manual closes and deployed protections P1–P9: **untouched** (diff shows only additive files + a 3-line hook + close-reason enum entry + module registration).
2. SHADOW default; `DISABLED` is O(1) no-I/O; no env value can reach LIVE.
3. Never-widen stop invariant enforced twice (ensemble floor side + execution adapter side).
4. Append-only evidence (PG trigger) — no UPDATE/DELETE on decision rows.
5. Peak/recovery state never crosses positions; restart resumes from persisted telemetry.
6. No fabricated data: every unavailable input ⇒ explicit veto reason code.

## 4. Deployment runbook (VPS, authorized operator)

```bash
# 0) baseline (must be e0dae426 or its descendant)
git fetch origin && git checkout -b feat/adaptive-profit-guardian origin/feat/adaptive-profit-guardian

# 1) migrations (additive; both tables new)
cd apps/api && pnpm migration:run
# verify:
psql "$DATABASE_URL" -c "\d trading.apg_decision_evidence"          # 24 columns
psql "$DATABASE_URL" -c "SELECT tgname FROM pg_trigger WHERE tgname='trg_apg_evidence_append_only'"

# 2) build + tests
pnpm build && pnpm test -- --testPathPatterns 'apg|trading'
cd ../web && pnpm test -- ApgStatusPanel

# 3) deploy with SHADOW default (no env change needed — SHADOW is the default).
# Optional explicitness:
#   IREXPRO_APG_MODE=SHADOW
# NEVER set DEMO_ACTIVE: it is not qualified (docs/research/apg/03-replay-study.md).

# 4) post-deploy verification
curl -s /api/v1/trading/apg/status | jq        # operatingMode: "SHADOW"
tail -f logs | grep 'APG'                      # evidence inserts, no errors
psql … -c "SELECT operating_mode, count(*) FROM trading.apg_decision_evidence GROUP BY 1;"
```

## 5. Rollback runbook

```bash
# APG is env-gated and additive: the immediate rollback is
IREXPRO_APG_MODE=DISABLED   # restart API — zero APG I/O from the next tick
# Evidence rows remain (append-only history is deliberately preserved).
# Full removal (only if directed):
psql "$DATABASE_URL" -c "DROP TABLE IF EXISTS trading.apg_model_registry; \
  DROP TRIGGER IF EXISTS trg_apg_evidence_append_only ON trading.apg_decision_evidence; \
  DROP FUNCTION IF EXISTS trading.apg_evidence_append_only(); \
  DROP TABLE IF EXISTS trading.apg_decision_evidence;"
git revert <apg-merge-commit> && redeploy
```

## 6. Known limitations & blockers (complete list)

1. **Phase 1 production forensics: BLOCKED** (no DB credentials by design). Two-command runbook delivered (doc 01 §1). Until run, the live baseline metrics and the winner→loser/giveback production numbers are unknown.
2. **Candidate E not qualified** (doc 03): deterministic thresholds cannot separate recoverable deep pullbacks from failures on the qualification sample. DEMO_ACTIVE stays unreachable-in-good-conscience until the trained overlay passes the re-qualification protocol on a frozen out-of-sample window.
3. **MFE/MAE are 5s samples** of the broker mark — inherited under-approximation (audit 00 §2.2).
4. **Web suite + screenshots** need the web toolchain environment (§1).
5. **Model registry ships with the deterministic baseline only** — no trained model is promoted (by design, per §2).
6. The integration hook currently observes cTrader-family connections through the deployed loop's verified population; positions whose identity cannot be verified by that loop are (correctly) not observed by APG either.

## 7. File inventory (this delivery)

Core: `apps/api/src/modules/trading/apg/` — 12 files (contracts, lifecycle, features, detectors, thesis, recovery, giveback, EV, ensemble, execution-safety, evidence entity+service, model registry, guardian, integration, module, status controller, test helpers) + 2 spec files (26 tests). Migration `1796300000000-CreateApgDecisionEvidence.ts`. Replay: `apps/api/scripts/apg-replay.ts` + `scripts/apg/build-replay-lifecycles.py`. Training: `services/ai-engine/app/domain/training/apg_train.py` + `tests/test_apg_train.py`. Web: `ApgStatusPanel.tsx` + spec + 2-line trade-page mount. Docs: `docs/research/apg/00–04`. Artifacts: `artifacts/apg/*` (forensics pipeline validation, lifecycles, replay rounds 1–4, training report + manifest).
