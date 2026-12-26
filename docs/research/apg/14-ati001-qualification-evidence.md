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

## 3. Cost sensitivity (R3 CORRECTED — full recalculation in doc 18)

| Policy | 1× | 2× | 3× (stressed) | slope R/(×) |
| --- | --- | --- | --- | --- |
| A | −0.048 | −0.162 | −0.275 | −0.113 |
| C15 | +0.125 | +0.012 | −0.101 | −0.113 |
| F6B | +0.191 | +0.078 | −0.036 | −0.113 |
| MPH | −0.143 | −0.236 | −0.335 | −0.096 |
| ATH | −0.104 | −0.217 | −0.331 | −0.113 |
| PST | −0.074 | −0.187 | −0.300 | −0.113 |
| ISS / ISS_COUNTER | −0.108 | −0.221 | −0.334 | −0.113 |

F6B retains positive expectancy at doubled costs; nothing is positive at the
pre-registered stressed 3× scenario (all spreads, slippage and commission
tripled simultaneously); the ranking is cost-stable and the F6B-vs-A paired
edge is cost-scale-invariant by construction (doc 18 §5.4). The r2 table's
"≈ proportional" degradation note is superseded by the measured slopes.

## 4. Statistical confidence and disclosures

- All CIs are seeded, reproducible bootstraps (trade-level AND day-clustered; correlated observations disclosed).
- Multiple comparisons: full grid reported (doc 12 §5); the verdict uses only the pre-registered comparisons.
- Window consumption: every window used in this study was already consumed by APG-002/003/004 (doc 12 §2). The EVAL window is out-of-sample **for the MHPE models only**. **No fresh-OOS claim is made.**
- Small samples: n=45 (EVAL) is the entirety of MHPE-out-of-sample lifecycle data that exists as of 2026-12-25; CIs are wide and reported as such.
- Actual-trade qualification remains blocked on the operator export (standing since APG-001; doc 10 §3-4).

## 5. Engineering acceptance evidence

| Item | Evidence |
| --- | --- |
| ATI unit/integration suite | 83/83 passed (`apps/api/src/modules/trading/ati/*.spec.ts`: strategies 21, lifecycle+selector 25, MHPE 14, counter 10, orchestrator+wiring 6, **APG×ATI arbitration 7 (new — conflict/duplicate prevention)**) |
| **Production-composition spec (new)** | `apps/api/src/execution-module-observers.spec.ts` 5/5: the REAL 21-module graph boots; the 5s loop carries the real singleton APG/ATI observers; `runOnce()` invokes both (APG first) with the verified payload; composed posture fail-closed; control test freezes the pre-fix `undefined` signature |
| Full API regression | see `evidence/api-jest.log` (this delivery: full suite re-run; tsc clean) |
| Web | tsc clean; AdaptiveTradingIntelligencePanel 6/6 passed (`evidence/web-jest.log`) |
| ai-engine | full declared environment: **594/594 passed** (baseline APG-004 tree: 587/587; the prior 28 sandbox failures were environmental — pyarrow missing — byte-identical on both trees; dedicated report: `AIENGINE-TEST-FAILURES.md`) |
| Replay parity | ATI harness imports the production modules directly (no reimplementation); APG baselines consumed from the APG-004 frozen outcome files (no re-run drift) |
| Wiring-fix regression | three layers: `ati-orchestrator.spec.ts` (reflect-metadata module imports + acyclicity), `execution-module-observers.spec.ts` (real-graph composition + invocation proof — this spec caught and closed the `import type` metadata layer), `apg-ati-position-action-arbitration.spec.ts` (cross-subsystem conflict/duplicate prevention — this spec caught and closed RC-002) |
| Root-cause documentation | doc 16: the two-layer DI root cause + the companion RC-002 contained-pipeline defect, with blast radius, test-gap analysis and regression guards |
| Resource benchmarks | doc 11 §4 (2.03 ms/forecast GBT tier; ~170 MB peak; 0.012 ms cached lookups — 2-vCPU/4-GB VPS tier) |
| Integrity | MHPE registry sha256-pins all 71 members; loader fail-closes on mismatch; migration additive-only with append-only trigger |

## 6. The APG observation wiring defect (found and fixed by ATI-001 — two layers)

**Finding.** `LiveDemoProfitProtectionService` (the deployed 5s loop) receives its APG/ATI observers via `@Optional()` constructor injection. Two compounding defects kept both observers `undefined` in the composed application since APG-001: **(layer 1)** its host module (`ExecutionModule`) never imported the modules that PROVIDE them — NestJS resolves optional params only against the host module's import graph; **(layer 2)** the observer classes were imported with `import type`, so `design:paramtypes` emitted `Object` instead of the classes — an unresolvable token that no module import can repair. Layer 1 was fixed in the first ATI-001 delivery (`a76cdc8f`); layer 2 was exposed by this delivery's production-composition spec (the loop still had `undefined` observers against the layer-1-fixed tree) and is fixed here (value imports). Consequence: **the APG observation hook delivered in APG-001..004 was a structural no-op in the composed application** (the call site existed; `this.apgIntegration` was always `undefined`). No execution risk ever existed (fail-closed in the safe direction — nothing ran); the defect was observational silence, not a safety breach. Full root-cause analysis: doc 16 (dedicated report).

**Fix + proof.** `ExecutionModule` imports `ApgModule` and `AtiModule` (acyclic); the observer classes are value-imported so the emitted metadata carries the real tokens. Proven by the production-composition spec (`apps/api/src/execution-module-observers.spec.ts`): the REAL 21-module graph is booted, the composed loop is shown to carry the real app-wide singleton observers, and a driven `runOnce()` invokes BOTH observers with the verified position payload (APG first) while dispatching nothing itself. A control test freezes the pre-fix `undefined` signature. **Operational note for the owner:** after this deploy, APG/ATI SHADOW observation will start writing evidence rows for the first time in the composed app. Expected volume: ≤ one row per position per minute (idempotency is per closed M1 bucket); the append-only table is indexed on (position, time). Rollback = the module/file revert (§ runbook 15).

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
