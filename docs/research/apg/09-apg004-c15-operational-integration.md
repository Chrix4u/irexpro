# APG 09 — C15 trail protection: operational integration, deployment and rollback

**Date:** 2026-12-25
**Scope:** runtime integration of the qualified C15 exit policy (doc 08) as the initial APG production candidate — configurable ATR protection, position monitoring, restart recovery, idempotent execution, broker reconciliation, independent DEMO/LIVE settings.

---

## 1. What ships

| Piece | File | What it does |
| --- | --- | --- |
| Trail engine (pure) | `apps/api/src/modules/trading/apg/trail-protection.ts` → `computeApgTrailStop` | The qualified C15 semantics: post-entry peak − k×ATR(15 closed M1 buckets), proposals only from bar 15 (`activationBar` 14). Decision-time data only — forming buckets and pre-entry buckets are excluded. |
| Trail service | same file → `ApgTrailProtectionService` | Per-tick orchestration: mode resolution per account type, broker reconciliation, evidence recording, execution dispatch through the existing safety adapter. |
| Integration | `apg-integration.service.ts` | The trail runs AFTER the guardian tick on the SAME 5s-loop inputs, inside its own containment envelope. The guardian's behavior is unchanged (purely additive, as in APG-001). |
| Module wiring | `apg.module.ts` | Provided with NO execution delegate by default — fail-closed construction: flipping an env flag alone can never dispatch anything until the activation runbook supplies a delegate. |
| Status | `apg-status.controller.ts` | `GET trading/apg/status` now also reports `trailProtection` (demoMode, liveMode, k, atrBars, activationBar, liveExecutionPossible: false). |
| Tests | `apg-trail-protection.spec.ts` | 17 tests: BUY/SELL trail math, warmup, decision-time candle selection, restart determinism, config fail-closed parsing, DEMO dispatch, idempotency, never-widen, missing-broker-stop refusal, LIVE structural non-execution, broker reconciliation. |
| Replay bridge | `scripts/apg/apg4-actual-trade-replay-export.sql` + `apg4-replay-actual-trades.py` | The §2 actual-trade qualification path (operator-run, read-only). |

## 2. Configuration (independent DEMO/LIVE settings)

| Env | Values | Default | Meaning |
| --- | --- | --- | --- |
| `IREXPRO_APG_TRAIL_DEMO_MODE` | `DISABLED` \| `SHADOW` \| `DEMO_ACTIVE` | `SHADOW` | DEMO accounts: evidence-only by default. |
| `IREXPRO_APG_TRAIL_LIVE_MODE` | `DISABLED` \| `SHADOW` | `DISABLED` | LIVE accounts: **there is no executing value** — anything else (including attempted `DEMO_ACTIVE`/`ACTIVE`/`LIVE`) parses fail-closed to `DISABLED`. |
| `IREXPRO_APG_TRAIL_K` | 0.5–5 | 1.5 | ATR multiple (the qualified value). |
| `IREXPRO_APG_TRAIL_ATR_BARS` | 5–60 | 15 | M1 buckets in the ATR. |
| `IREXPRO_APG_TRAIL_ACTIVATION_BAR` | 0–60 | 14 | First post-entry bar that may propose a tighten. |

Kill-switch semantics: `IREXPRO_APG_MODE=DISABLED` disables the whole APG subsystem including the trail (the integration hook returns in O(1)).

## 3. Safety invariants (each verified by a unit test)

1. **Never-widen**: a proposal only moves the stop toward price; compared against the BROKER's current stop every tick (reconciliation), and enforced again inside the execution-safety adapter.
2. **Idempotency**: decisionId = `apg4-trail-<positionId>-<M1 bucket time>`; the 5s loop re-evaluating the same minute is deduplicated by the adapter — the broker sees at most one modification per bucket.
3. **Fail-closed**: missing/unprovable broker stop, broker error, unknown config ⇒ no modification + an evidence row with the refusal reason.
4. **Restart recovery**: the service persists nothing; after a restart the trail is recomputed from the candle store + broker stop, and the lifecycle evidence state is re-seeded from persisted telemetry (the guardian's pattern). The broker's protective stop IS the persisted state.
5. **LIVE structural non-execution**: the LIVE mode space has no executing value AND the execution-safety adapter independently refuses non-DEMO accounts (defense in depth).
6. **Containment**: any trail failure is logged and swallowed — the deployed 5s protection loop is never delayed, broken, or altered.
7. **The stop is protective only**: the trail manifests as broker protective-stop modifications; position closure happens at the broker stop (or the existing barriers). No market-close dispatch is added by this module.

## 4. Deployment (staged, evidence-gated)

**Stage 0 — shipped state.** No delegate configured; DEMO=SHADOW. Nothing can execute. Deploy is inert.

**Stage 1 — SHADOW evidence collection (DEMO).**
```bash
# .env (staging/VPS): the trail observes and records, never executes
IREXPRO_APG_MODE=SHADOW
IREXPRO_APG_TRAIL_DEMO_MODE=SHADOW
```
Review `trading.apg_decision_evidence` rows with `feature_schema_version='apg-trail-v1'`: `SHADOW_PROPOSAL` rows show the stop the trail WOULD have set. Compare against the guardian's own decisions on the same positions.

**Stage 2 — DEMO_ACTIVE (requires the activation runbook).**
Only after Stage-1 evidence looks sane (proposals tighten-only, reconciliation holds, no refusal storms): supply the execution delegate via the same activation path as the guardian (APG-001 runbook; the module factory must be given a real `ApgExecutionDelegate` — the shipped default is delegate-less fail-closed), then set `IREXPRO_APG_TRAIL_DEMO_MODE=DEMO_ACTIVE`. The safety adapter enforces locks, idempotency, never-widen, terminal dedupe, broker confirmation.

**Stage 3 — LIVE. BLOCKED by design.** Requires, in order: (a) the actual-trade export executed and the §2 replay confirming the trail family's preserved profit with broker-realized costs; (b) fresh-window qualification at the required sample size (doc 08 §4); (c) independent architectural review; (d) an owner-reviewed release that changes BOTH the live-mode space and the adapter's account-type policy. None of these exist today; nothing in this delivery activates LIVE.

## 5. Rollback

- **To SHADOW (from DEMO_ACTIVE):** set `IREXPRO_APG_TRAIL_DEMO_MODE=SHADOW` and restart the API. No data migration; already-placed protective stops remain at the broker (they are ordinary protective stops — tightening only — and remain valid risk controls; the owner may widen them back manually only through the existing broker UI).
- **To off:** set `IREXPRO_APG_TRAIL_DEMO_MODE=DISABLED` (or `IREXPRO_APG_MODE=DISABLED` for the whole subsystem). Evidence rows are append-only and unaffected.
- **Code rollback:** revert the APG-004 commits (or deploy the previous release). The trail adds no schema, no migration, no broker-side persistent state beyond ordinary protective stops.

## 6. Monitoring

- `GET trading/apg/status` → `trailProtection` block (mode, k, atrBars, activationBar, `liveExecutionPossible: false`).
- Evidence table: reason codes `APG4_C15_TRAIL` (+ `SHADOW_PROPOSAL` / `NEVER_WIDEN_HELD` / `TRAIL_BELOW_BROKER_STOP` / refusal details in `execution_detail`).
- Alert-worthy patterns: `REFUSED_UNPROVABLE_STATE` storms (broker stop unreadable), `TRAIL_WARMUP` never resolving (candle store gaps), any LIVE account producing rows while `liveMode=DISABLED` (should be impossible — investigate immediately).

## 7. Known limitations (disclosed, not blockers)

- The trail is model-free by design (C15 is a mathematical policy; the E-family stays SHADOW).
- Proposals are per-M1-bucket; intra-minute spike protection is the broker stop's job (as with every protective stop).
- The ATR uses the broker-native candle store; if a connection's candle ingestion lags, the trail holds (fail-closed) rather than proposing on stale data.
- C15's qualification evidence is research-corpus + costs-model based (doc 08 §4); Stage-2 activation on DEMO is an evidence-collection step, not a production claim.
