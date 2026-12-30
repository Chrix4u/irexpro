# ATI / ATI-Counter SHADOW-only configuration transition — reviewed cutover runbook

**Date:** 2026-12-30 · **Scope:** production telemetry recovery ONLY (architect
review of PR #1105, P0 finding 1) · **Authority impact:** NONE — no LIVE
execution value exists in the ATI type space before, during or after this
change (`liveExecutionPossible` is structurally `false`).

## 1. Why this runbook exists

Read-only production inspection confirmed that BOTH live-mode settings are
**explicitly DISABLED** in production:

| Setting | Production value (pre-cutover) | Effect |
| --- | --- | --- |
| `IREXPRO_ATI_LIVE_MODE` | `DISABLED` (explicit) | zero ATI decision evidence on LIVE |
| `IREXPRO_ATI_COUNTER_LIVE_MODE` | `DISABLED` (explicit) | zero ATI-counter evidence on LIVE |

PR #1105 corrected the **unset** default (`parseLiveMode` now falls back to
`SHADOW`, not `DISABLED`), which prevents future silent telemetry loss — but an
explicit `DISABLED` is an honored operator opt-out and **stays `DISABLED`**.
Recovering LIVE telemetry therefore requires this reviewed, explicit
configuration transition. Nothing else in the deployment changes.

## 2. The transition (the ONLY change)

```diff
- IREXPRO_ATI_LIVE_MODE=DISABLED
- IREXPRO_ATI_COUNTER_LIVE_MODE=DISABLED
+ IREXPRO_ATI_LIVE_MODE=SHADOW
+ IREXPRO_ATI_COUNTER_LIVE_MODE=SHADOW
```

Both values are inside `AtiLiveOperatingMode = 'DISABLED' | 'SHADOW'`. `SHADOW`
records decision evidence and refuses execution with exactly the semantics of
an explicit opt-in; there is no executing value to mistype into (unparseable
values fail closed to `SHADOW`, never to an executor).

## 3. Pre-cutover checklist

1. PR #1105 (or its successor containing `ati-settings.ts` /
   `ati-shadow-cutover-verification.spec.ts`) is deployed to the target.
2. CI green at the exact deployed head; `ATI SHADOW-only configuration
   transition` suite green.
3. Confirm the current posture in the environment (both settings visible as
   `DISABLED`) and record the pre-cutover status output (§4 step 2) for the
   change record.
4. Confirm no LIVE execution authority can appear: the ATI status controller
   must report `liveReachable: false` and
   `counterEngine.liveExecutionPossible: false` both before and after.

## 4. Cutover steps

1. Apply the two-line environment change (§2) through the normal deployment
   channel and restart the API process.
2. **Startup verification** — the log line (emitted once at construction):
   ```
   ATI effective modes: orchestrator(demo=SHADOW,live=SHADOW) counter(demo=SHADOW,live=SHADOW) mhpe=SHADOW liveExecutionPossible=false liveTelemetryRecovered=true
   ```
   `liveTelemetryRecovered=true` and NO `explicitDisabled=` suffix is the pass
   condition. A `live=DISABLED` in either component means the transition did
   not apply — do not proceed to step 3 until it does.
3. **Runtime verification** — authenticated owner GET
   `/trading/ati/status` must show:
   ```json
   "telemetryRecovery": {
     "liveTelemetryRecovered": true,
     "liveExecutionPossible": false,
     "explicitDisabled": [],
     ...
   },
   "liveReachable": false,
   "counterEngine": { "liveMode": "SHADOW", "liveExecutionPossible": false }
   ```
4. **Evidence receipt** — while a LIVE position is open (or at the next one),
   confirm non-zero decision counters:
   `stats.decisions >= 1` in the status payload and rows appearing in
   `trading.ati_decision_evidence` for `account_type = 'LIVE'`. ATI decides on
   closed finalized M1 bars: the first evidence for a newly-opened position
   appears after its second post-entry finalized minute (GATE 2, fail-closed
   by design).
5. Record: timestamp, head SHA, log line, status JSON, and the first-evidence
   timestamps in the change record.

## 5. Rollback (explicit-disable semantics preserved)

```diff
- IREXPRO_ATI_LIVE_MODE=SHADOW
- IREXPRO_ATI_COUNTER_LIVE_MODE=SHADOW
+ IREXPRO_ATI_LIVE_MODE=DISABLED
+ IREXPRO_ATI_COUNTER_LIVE_MODE=DISABLED
```

Restart, then verify the startup line shows `live=DISABLED`,
`liveTelemetryRecovered=false` and
`explicitDisabled=IREXPRO_ATI_LIVE_MODE,IREXPRO_ATI_COUNTER_LIVE_MODE`.
Live decisions stop immediately (pinned by the rollback regression in
`ati-shadow-cutover-verification.spec.ts`). Already-recorded evidence rows are
append-only history and are never deleted or rewritten.

## 6. Invariants held throughout

* No value in the LIVE mode space can execute — `liveExecutionPossible=false`
  is a constant, and the LIVE execution-delegate path is unreachable.
* DEMO behavior is independent and unchanged (`IREXPRO_ATI_MODE`,
  `IREXPRO_ATI_COUNTER_MODE` untouched).
* Explicit `DISABLED` always wins (fail-closed parse; operator opt-out).
* The F6B forward cohort, frozen research protocols and every other subsystem
  are untouched by this transition.

## 7. Scope limitation (disclosed)

The minute-aligned M1 post-close pass that feeds ATI finalized bars selects
positions **opened within the last 6 hours**. An ATI/APG-observed position
that outlives 6 hours is served only by the legacy 15-second rotation (which
covers the resolved collection connection). This bound keeps the shared
per-connection broker request budget finite; it is a deliberate scope limit,
not a promise of minute-aligned refresh for every open position. Pin:
`ctrader-quote-collector.service.spec.ts` ("the position-selection window is
bounded at 6 hours").
