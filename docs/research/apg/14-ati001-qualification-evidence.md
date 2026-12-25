# IREX-ATI-001 (APG-005) — Qualification Evidence

**Study:** ATI-001 §10/§12 · **Date:** 2026-12-25 · **Posture: NOTHING NEW QUALIFIES; F6B pre-registered confirmation STRENGTHENED; everything ships SHADOW**

## 1. Verdict in one paragraph

ATI-001 set out to convert correct predictions into retained, realized net profit via multi-horizon prediction (MHPE), three strategy families (MPH/ATH/PST), an intelligent selector (ISS) and a counter-position engine (ICPE). The engineering is delivered, tested and SHADOW-gated end-to-end — including a latent **wiring defect fix** that had silently disabled the APG observation hook in the composed application since APG-001 (§5 below). The research verdict is honest and negative on the new complexity: on the only MHPE-out-of-sample data that exists (the consumed 12-21..24 windows, n=45), **every ATI family underperforms the simple, pre-registered C15/F6B trails**, and the ICPE refused every counter candidate — correctly, because unconditional close-and-reverse loses money after both cost sets. **F6B (C15 + 3-bar confirmation, the APG-004 pre-registered challenger) is now positive on a second window family (+0.191R/trade on EVAL, PF 2.05, +0.078R at doubled costs, 5/6 instruments positive, day-clustered CI vs A excluding zero) and remains the leading candidate — still SHADOW, awaiting the first unconsumed market window (2026-12-28+) exactly as pre-registered. No LIVE activation of anything; no qualification claim rests on software tests passing.**

## 2. Threshold scorecard (existing iRexPro qualification bar)

| Threshold | F6B (leading candidate, EVAL window) | ATI families (best: PST) |
| --- | --- | --- |
| Profit factor ≥ 1.15 | **2.05 ✓** (2× costs: n/a — PF below bar at 2×) | 0.55 ✗ |
| Sharpe ≥ 1.0 | not computable on n=45 consumed window — **withheld** (fresh window required) | ✗ |
| Max drawdown ≤ 12% | 4.5R on a 45-trade window — window too small to claim | ✗ (8–10R) |
| Positive instruments ≥ 67% | **5/6 = 83% ✓** | 17–33% ✗ |
| Balanced accuracy ≥ 0.52 | n/a (entry models unchanged; MHPE heads AUC 0.51–0.55, disclosed doc 11) | — |
| Walk-forward folds ≥ 60% positive | **withheld — no unconsumed folds exist** | ✗ |

**Qualification decision: NO promotion.** F6B meets the computable thresholds on consumed data only; the lineage discipline (APG-002 §"frozen-OOS") requires the fresh-window confirmation before any DEMO_ELIGIBLE status. This is recorded in the model registry posture (below).

## 3. Cost sensitivity (EVAL window)

| Policy | 1× | 2× | Δ |
| --- | --- | --- | --- |
| A | −0.048 | −0.162 | −0.114 |
| C15 | +0.125 | +0.012 | −0.113 |
| F6B | +0.191 | +0.078 | −0.113 |
| MPH/ATH/PST/ISS | −0.07..−0.14 | −0.19..−0.24 | ≈ proportional |

F6B retains positive expectancy at doubled costs; the ranking is cost-stable.

## 4. Statistical confidence and disclosures

- All CIs are seeded, reproducible bootstraps (trade-level AND day-clustered; correlated observations disclosed).
- Multiple comparisons: full grid reported (doc 12 §5); the verdict uses only the pre-registered comparisons.
- Window consumption: every window used in this study was already consumed by APG-002/003/004 (doc 12 §2). The EVAL window is out-of-sample **for the MHPE models only**. **No fresh-OOS claim is made.**
- Small samples: n=45 (EVAL) is the entirety of MHPE-out-of-sample lifecycle data that exists as of 2026-12-25; CIs are wide and reported as such.
- Actual-trade qualification remains blocked on the operator export (standing since APG-001; doc 10 §3-4).

## 5. Engineering acceptance evidence

| Item | Evidence |
| --- | --- |
| ATI unit/integration suite | 76/76 passed (`apps/api/src/modules/trading/ati/*.spec.ts`: strategies 21, lifecycle+selector 25, MHPE 14, counter 10, orchestrator+wiring 6) |
| Full API regression | see `evidence/api-jest.log` (this delivery: full suite re-run; tsc clean) |
| Web | tsc clean; AdaptiveTradingIntelligencePanel 6/6 passed (`evidence/web-jest.log`) |
| ai-engine | `test_ati_mhpe_train.py` 7/7 passed (label semantics, isotonic monotonicity, baseline shape, fail-closed) |
| Replay parity | ATI harness imports the production modules directly (no reimplementation); APG baselines consumed from the APG-004 frozen outcome files (no re-run drift) |
| Wiring-fix regression | `ati-orchestrator.spec.ts` asserts ExecutionModule imports ApgModule + AtiModule (the defect's permanent guard) + acyclicity |
| Resource benchmarks | doc 11 §4 (2.03 ms/forecast GBT tier; ~170 MB peak; 0.012 ms cached lookups — 2-vCPU/4-GB VPS tier) |
| Integrity | MHPE registry sha256-pins all 71 members; loader fail-closes on mismatch; migration additive-only with append-only trigger |

## 6. The APG observation wiring defect (found and fixed by ATI-001)

**Finding.** `LiveDemoProfitProtectionService` (the deployed 5s loop) receives its APG/ATI observers via `@Optional()` constructor injection, but its host module (`ExecutionModule`) never imported the modules that PROVIDE them. NestJS resolves optional params only against the host module's import graph — verified empirically with a minimal Nest composition probe (host module's optional dependency stayed `undefined` when the provider's module was imported only by a sibling). Consequence: **the APG observation hook delivered in APG-001..004 was a structural no-op in the composed application** (the call site existed; `this.apgIntegration` was always `undefined`). No execution risk ever existed (fail-closed in the safe direction — nothing ran); the defect was observational silence, not a safety breach.

**Fix.** `ExecutionModule` now imports `ApgModule` and `AtiModule` directly (acyclic — neither imports back). The regression spec freezes this permanently. **Operational note for the owner:** after this deploy, APG/ATI SHADOW observation will start writing evidence rows for the first time in the composed app. Expected volume: ≤ one row per position per minute (idempotency is per closed M1 bucket); the append-only table is indexed on (position, time). Rollback = the module revert (§ runbook 15).

## 7. Model registry posture

| Model / mechanism | Qualification |
| --- | --- |
| `ati-mhpe-20261225` (71 members) | **SHADOW_ONLY** |
| MPH / ATH / PST / ISS / ISS_COUNTER policies | **SHADOW** (runtime orchestrator DEMO default SHADOW; LIVE structurally observation-only) |
| ICPE counter engine | **SHADOW**; counter emission additionally requires the reviewed delegate wiring |
| C15 trail protection (APG-004 candidate) | unchanged — SHADOW runtime candidate |
| **F6B** | **pre-registered challenger, evidence strengthened (doc 12); next action = fresh-window confirmation run 2026-12-28+** |

## 8. Blocked work (owner actions)

1. **Actual-trade export** (doc 10 §3) — standing blocker since APG-001; unblocks §2 ACTUAL forensics and the APG actual-trade qualification.
2. **Fresh market window** — first unconsumed data 2026-12-28 (Mon). The pre-registered F6B confirmation protocol: fetch → freeze (sha256 manifest) → single replay run → decision, with no parameter changes of any kind.
3. **Oct–Nov M1 corpus extension** — the Dukascopy backfill continues; extending MHPE training to the full APG lineage windows is a retrain decision for the next cycle (would consume the current bundle's windows for training — disclosed trade-off).
