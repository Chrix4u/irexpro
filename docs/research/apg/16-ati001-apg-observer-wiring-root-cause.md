# IREX-ATI-001 — Root-Cause Report: the APG Observation-Hook Dependency-Injection Defect (two layers)

**ID:** ATI-001-RC-001 (layers 1+2) · **Severity: MEDIUM (observational; zero execution risk)** · **Status: both layers FIXED + regression-frozen**
**Layer 1 found/fixed:** 2026-12-25, commit `a76cdc8f` (module-graph layer) · **Layer 2 found/fixed:** 2026-12-26, this delivery (decorator-metadata layer)
**Found by:** layer 1 — Nest composition probe; layer 2 — the production-composition spec added by this delivery (`apps/api/src/execution-module-observers.spec.ts`)

## 1. Executive summary

From APG-001 (commit `67367df5`, 2026-12-22) until this delivery, the APG
SHADOW observation hook **never executed in the composed application** — and
the first fix shipped for it (ATI-001 commit `a76cdc8f`) was **necessary but
not sufficient**. The silence had two independent, compounding causes in the
same constructor parameters:

- **Layer 1 — module graph.** The deployed 5-second loop
  (`LiveDemoProfitProtectionService`, provided by `ExecutionModule`)
  receives its observers through `@Optional()` constructor injection, but
  `ExecutionModule` never imported the modules that PROVIDE them. NestJS
  resolves constructor tokens only against the host module's import graph;
  a provider exported by a merely-sibling module (`TradingModule` imports
  `ApgModule`) is invisible to the host's injector. Fixed in `a76cdc8f`
  (ExecutionModule now imports `ApgModule` + `AtiModule`, acyclic).
- **Layer 2 — decorator metadata.** The observer types were imported with
  `import type`. TypeScript therefore emitted **`Object`** (not the classes)
  for those parameters in `design:paramtypes`, so Nest searched for a
  provider with token `Object` — which can never exist. The parameters
  resolved to `undefined` **regardless of any module import**; the layer-1
  fix alone left the observers dead. Proven by direct metadata inspection:

  ```
  before (import type):  …, DemoProtectedProfitRunnerOrchestrator, Object, Object
  after (value import):  …, DemoProtectedProfitRunnerOrchestrator, ApgIntegrationService, AtiOrchestratorService
  ```

  Fixed in this delivery (value imports; no runtime cycle: neither the APG
  nor the ATI module imports anything from execution/reconciliation).

In both layers the defect was **fail-closed in the safe direction**: no
execution risk, no order risk, no data corruption — only observational
silence: the `trading.apg_decision_evidence` table never received the
SHADOW decision rows the APG runbooks told the operator to verify. No
research conclusion is invalidated: every APG-001..004 qualification verdict
was derived from the offline replay engine, never from production
observation.

## 2. Timeline

| When | Event |
| --- | --- |
| 2026-12-22, `67367df5` (APG-001) | The `@Optional() apgIntegration` parameter, the `import type` of its class and the observation call site are added to `LiveDemoProfitProtectionService`. `ApgModule` is imported by `TradingModule` only. **Both defect layers introduced.** |
| 2026-12-22..24 (APG-002/003/004) | The defect persists unchanged through `26f58a7b` (APG-004 tip). Verified: no `ApgModule` reference in the pre-fix `execution.module.ts`. |
| 2026-12-24, doc 09 | APG-004 runbook instructs the operator to "review `trading.apg_decision_evidence` rows" post-deploy — the production check that would have exposed the silence (no rows were ever delivered for inspection). |
| 2026-12-25, ATI-001 | While wiring the ATI observer into the same loop, a composition probe established that an optional dependency stays `undefined` when the provider's module is not in the HOST's imports. **Layer 1 fixed** (`a76cdc8f`): ExecutionModule imports `ApgModule` + `AtiModule`; a reflect-metadata spec asserts the import facts. The delivery states the hook is fixed — **an incomplete claim: layer 2 was still live** (the composition probe from the previous session did not drive the real graph's constructor; it validated the module-import principle, not the emitted metadata). |
| 2026-12-26 (this delivery) | The new production-composition spec boots the REAL 21-module graph and asserts the loop carries real observer instances — **it fails against the layer-1-fixed tree**, exposing layer 2. Metadata inspection pins `Object, Object`. **Layer 2 fixed** (value imports). All composition assertions pass: real instances, singleton identity, both observers actually invoked by `runOnce()`, APG first, correct payloads, zero dispatch from the loop itself. A control test freezes the pre-fix signature (`undefined` observers) permanently. |

## 3. Mechanism, layer by layer

### 3.1 Layer 1 — host-module import graph

NestJS constructor injection resolves each parameter token against the
injector of the module that **provides** the class being constructed — here
`ExecutionModule` provides `LiveDemoProfitProtectionService`. That injector
sees: the module's own providers, providers exported by modules in its
`imports`, and `@Global()` modules. `ApgModule`/`AtiModule` are not global
and (pre-fix) were not in `ExecutionModule`'s imports — `TradingModule`'s
import of them is invisible to `ExecutionModule`. With a required
parameter, the composition would fail loudly ("Nest can't resolve
dependencies…"); `@Optional()` converts the failure into a permitted
`undefined`. Fixed by importing the two leaf modules directly (acyclic;
the pre-existing `RiskModule ↔ ExecutionModule` cycle is untouched).

### 3.2 Layer 2 — `import type` erases the injection token

The service file imported the observer classes as:

```ts
import type { ApgIntegrationService } from '../../trading/apg/apg-integration.service';
import type { AtiOrchestratorService } from '../../trading/ati/ati-orchestrator.service';
```

`import type` is fully erased at emit time — including from
`design:paramtypes` under `emitDecoratorMetadata`, where TypeScript falls
back to `Object` for types it can no longer reference. The constructor:

```ts
@Optional() apgIntegration?: ApgIntegrationService,
@Optional() atiOrchestrator?: AtiOrchestratorService,
```

emits `[... DataSource, BrokerService, ExecutionService, AuditService,
DemoProtectedProfitRunnerOrchestrator, Object, Object]`. Nest looks up the
token `Object`; no such provider can exist; `@Optional()` again converts
the miss into `undefined`. **No module-import arrangement can repair this**
— the fix is value imports:

```ts
import { ApgIntegrationService } from '../../trading/apg/apg-integration.service';
import { AtiOrchestratorService } from '../../trading/ati/ati-orchestrator.service';
```

(Verified by metadata re-inspection after the change: the parameter types
now emit the real classes. The imports add no runtime cycle — the APG/ATI
module graphs do not reference execution/reconciliation.)

### 3.3 Why the silence was total

The call site made both layers invisible at runtime:

```ts
if (this.apgIntegration) {           // always false in the composed app
  void this.apgIntegration.observePosition({ … }).catch(() => undefined);
}
```

No error, no log, no metrics — the guard simply never fired.

## 4. Why every existing test passed anyway (the honest test-gap analysis)

| Layer | Why it could not catch the defect |
| --- | --- |
| Unit specs (e.g. `live-demo-profit-protection.service.spec.ts`) | Construct the service directly with explicit constructor arguments — DI and its metadata are never involved. |
| `bootstrap.spec.ts` (full 21-module graph compile) | Proves that every **required** dependency resolves and the graph compiles. An unresolved **optional** dependency is by definition not an error; nothing asserted the optional observers were non-`undefined`. It would also not catch layer 2 even with such an assertion added lazily: resolution-only checks pass because `Object` simply never matches, silently. |
| Reflect-metadata wiring spec (`ati-orchestrator.spec.ts`, layer 1 guard) | Asserts `ExecutionModule.imports` contains the observer modules — true after `a76cdc8f` — but import facts say nothing about the **emitted constructor metadata** (layer 2). |
| The composition probe that found layer 1 | Validated the module-import principle on a minimal module — it did not boot the real `ExecutionModule` constructor against the real provider modules, so the `Object`-token mismatch remained hidden. |
| Replay/research harnesses | Never use the runtime DI path (they instantiate the engines directly) — by design, unaffected. |

Root cause of the test gap: **nothing asserted the injection OUTCOME on the
REAL composed graph.** Optional-injection defects are invisible to
resolution-only and metadata-fact assertions by construction.

## 5. Blast radius (what was and was not affected)

**Affected:**
- APG SHADOW observation of live DEMO/LIVE positions never ran in the
  composed application (APG-001..004 deploys, and the `a76cdc8f` tree until
  this delivery). Zero `apg_decision_evidence` rows from production
  observation; the APG-002/004 post-deploy verification steps ("review
  evidence rows") could not have succeeded.
- The ATI-001 delivery of 2026-12-25 stated the wiring defect was fixed;
  that claim was incomplete (layer 2 still dead). **Corrected by this
  report and the re-verified composition spec.**

**NOT affected:**
- **Execution safety:** the defect removed an observer; it could not
  create, modify or close anything. LIVE/DEMO order flow, protective
  orders and every dispatch path were untouched. The APG/ATI execution
  delegates are (and remain) unwired by default — fail-closed construction
  on both sides of both layers.
- **Research verdicts:** all APG-001..004 qualification studies were
  computed by the offline replay engine on frozen market data; none claimed
  production-observed evidence. The C15 baseline, the F6B challenger and
  every "nothing qualifies" verdict stand unchanged. (The ATI replay
  harness also bypasses the orchestrator entirely — see §6, RC-002.)
- **Telemetry:** the loop's own `persistTelemetry` path (max favorable /
  max adverse / giveback) is unconditional and ran throughout — the trade
  path tables were always populated; only the APG/ATI decision evidence was
  missing.

**Correction discipline:** doc 09's post-deploy verification section is
superseded by runbook 15 §5.1 (expected first-ever evidence rows after this
deploy). Doc 14 §6 and the `BLOCKERS.md` disclosure are updated by this
delivery to describe both layers. No other documentation claim required
retraction.

## 6. Fix and permanent regression guards

1. **Layer 1 fix** (`a76cdc8f`) — `ExecutionModule` imports `ApgModule` +
   `AtiModule` (acyclic).
2. **Layer 2 fix** (this delivery) — value imports of the observer classes
   in `live-demo-profit-protection.service.ts` (the emitted
   `design:paramtypes` now reference the real classes — pinned by the
   composition spec).
3. **Static guard** — `ati-orchestrator.spec.ts` (module wiring
   regression): `ExecutionModule` imports both observer modules; neither
   observer module imports `ExecutionModule` (acyclicity);
   `TradingModule` still imports `ApgModule` (lineage wiring unchanged).
4. **Dynamic guard — the one that found layer 2** —
   `apps/api/src/execution-module-observers.spec.ts` (this delivery):
   - boots the REAL 21-module feature graph (same infrastructure-mocking
     technique as `bootstrap.spec.ts`),
   - asserts the composed loop carries REAL `ApgIntegrationService` /
     `AtiOrchestratorService` instances and that they are the app-wide
     singletons (`moduleRef.get(token)` identity),
   - **drives `runOnce()`** with one verified open DEMO position and
     asserts BOTH observers are invoked with the correct payload, in the
     documented order (APG first, ATI immediately after), and that the
     driven tick dispatches nothing itself,
   - asserts the composed fail-closed posture (ATI delegate `null`; APG
     guardian + trail adapters refuse a synthetic DEMO_ACTIVE close),
   - **control test:** a host module without the observer imports resolves
     both observers to `undefined` and the loop still completes — freezing
     the defect's exact signature and proving the assertion technique
     detects this failure class (it failed against the layer-1-fixed tree
     and passes against the fully fixed tree).
5. **Arbitration guard** — `apg-ati-position-action-arbitration.spec.ts`
   (this delivery): proves the two observers cannot issue conflicting or
   duplicate position-management actions (single CAS funnel, duplicate-close
   absorption under sequential and concurrent races, monotonic never-widen
   convergence, close-wins, LIVE structural refusal on both sides) — and,
   by driving the REAL orchestrator pipeline to real dispatches, doubles as
   the end-to-end liveness guard that surfaced RC-002 (§7).

## 7. Companion finding ATI-001-RC-002 (found by the new arbitration spec)

While building the cross-subsystem arbitration spec — the first test to
drive the REAL `AtiOrchestratorService` pipeline end-to-end to a dispatch —
a second latent defect surfaced: the orchestrator's market-regime step
passed a structurally wrong object to `apgMarketRegime`
(`{ realizedVolR, htfAlignment } as never`; the function reads
`features.volatility.realizedVolR`, `features.availability…`,
`features.m15…`). The call threw `TypeError` on **every tick**, and the
orchestrator's per-position containment (correctly) swallowed it — so the
runtime pipeline never reached a decision, silently: `stats.decisions`
incremented, no evidence rows, no actions, no error propagation.

- **Introduced:** `a76cdc8f` (the initial ATI-001 delivery — this
  delivery's predecessor).
- **Research impact: NONE.** The replay harness (`apps/api/scripts/ati-replay.ts`)
  drives the family managers, the selector and the counter engine directly
  (`regime: 'RANGE'`); it never executes the orchestrator's regime step.
  Every doc 11/12/13/14 result is computed by that harness and stands.
- **Runtime impact:** identical failure mode to RC-001 — observational
  silence. SHADOW evidence rows would never have been written; the
  containment made it invisible. Had ATI been activated (it was not, and
  is not qualified), the same silence would have meant "no decisions",
  never a wrong action — fail-closed again.
- **Why the prior suite missed it:** the orchestrator specs assert mode
  gates, idempotency, containment and stats counters — none drove a tick
  to a completed decision with a delegate attached.
- **Fix:** the orchestrator now builds a correctly-shaped minimal feature
  view (`volatility.realizedVolR`, `availability.momentumWindowComplete`
  (≥30 closed bars), `m15.emaSlope: 0`) — preserving the original intent
  (STRESSED classification at the frozen APG-003 threshold 0.2111, RANGE
  otherwise, INCOMPLETE during warmup).
- **Regression guard:** the arbitration spec's fixture-sanity test now
  asserts a REAL dispatch occurs through the full pipeline (a close for the
  breakdown fixture, a stop modification for the rising fixture); any
  pipeline regression that containment would hide fails that assertion.

## 8. Operational impact of the fix (owner-facing)

- After this deploy, APG + ATI SHADOW observation **starts writing evidence
  rows for the first time**. Expected volume: at most one decision row per
  open position per closed M1 bucket (5s ticks re-evaluating the same
  bucket are idempotent skips); the evidence tables are append-only with an
  append-only trigger and indexed on (position, time).
- First rows appearing is the EXPECTED confirmation the fix works — not an
  anomaly (runbook 15 §5.1).
- Rollback = the module revert (runbook 15 §6): remove the two imports and
  the two value imports' effect (revert the file) and the observers return
  to `undefined` — observational silence returns, no other behavior
  changes. `IREXPRO_APG_MODE=DISABLED` / `IREXPRO_ATI_MODE=DISABLED`
  remain available as in-process kill switches (O(1), zero I/O).

## 9. Lessons encoded into the engineering rules

1. An `@Optional()` dependency is a **resolution contract** like any other:
   whatever composition is supposed to supply it must be asserted in a
   composition test, not just in unit tests.
2. **Never use `import type` for a class used as a DI injection token.**
   The metadata emits `Object`; the injection is unfixable at the module
   level. (A lint rule candidate: forbid `import type` for identifiers
   appearing in constructor parameter positions of `@Injectable()` classes.)
3. Full-graph compile tests must assert **injection outcomes** (real
   instances, singleton identity, actual invocation), not merely that the
   graph compiles.
4. A "wiring fixed" claim is only proven by a test that drives the composed
   application through the wired path — the layer-1 fix shipped with a
   reflect-metadata assertion and still left the hook dead.
5. Containment (correctly) hides observer failures from the host loop —
   which means observer liveness needs its own end-to-end assertions; the
   `stats.containedErrors` counter should be monitored post-deploy.
