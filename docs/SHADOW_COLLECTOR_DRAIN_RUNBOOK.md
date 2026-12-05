# iRexPro research collector maintenance drain runbook

**Status: NOT AUTHORIZED FOR EXECUTION.** This is a reviewed-sequence template, not permission to stop live processes. Current maintenance admission remains held at revision 2. The original owner token/closeout evidence has not been recovered. The staging runtime is not the immutable release candidate.

## Scope

The current staging environment has 19 PM2-supervised research collectors plus one separate systemd oneshot research workload (`irexpro-v2-shadow.service`, admitted by `irexpro-v2-shadow.timer`). The API/web/admin/AI staging services and the M1 scanner/native quote collection are separate workloads and are not implicitly covered by this collector list.

## Hard preconditions

Do not begin until every item is independently evidenced:

1. The graceful-shutdown source PR is independently reviewed, merged, built from an exact main SHA, and deployed only as an authenticated immutable candidate after release approval.
2. Child-process SIGTERM/SIGINT tests prove admission stop, in-flight completion, database closure, scorer-child exit, durable output flush, bounded timeout behavior, and final watermarks for all 19 PM2 scripts.
3. The V2 oneshot has cancellation/atomic-report tests and a bounded systemd stop policy; its timer/service artifact checksum and source lineage are verified.
4. The external initiator of repeated clean SIGINT restarts for `irexpro-owner-loss-pattern-forward-shadow` is identified and safely suspended through a reviewed maintenance procedure. Do not assume PM2 stop is durable while an external controller may restart the worker.
5. The `irexpro-forward-direction-shadow` account-scope/freshness errors and historical DB statement timeouts are resolved or the collector is formally retired in a reviewed build.
6. Owner-authorized maintenance closeout evidence and the retained original maintenance token are recovered and verified. Never read the database token, reconstruct it, or release revision 2 without the original owner evidence.
7. A fresh verified backup and isolated restore/rollback rehearsal are complete. All order/reconciliation exceptions remain preserved; no financial repair is bundled into this drain.

## Drain order (future approved window only)

1. Record a UTC timestamp, exact main/release SHA, maintenance revision, PM2 daemon identity, and all process PIDs/restart counters. Capture PM2 stdout/stderr log paths, current log byte offsets/inodes, log-bus destinations, and research output file sizes/inodes/mtimes/hashes. Preserve evidence outside the directories that the disk guard may prune.
2. Stop new V2 timer admissions first using the approved systemd maintenance procedure. Do not stop an active oneshot blindly: wait until `irexpro-v2-shadow.service` is inactive, then capture the private ledger/report watermarks and confirm no temporary report remains. The timer is currently enabled and must not be disabled during this audit.
3. Confirm no hidden research timers, scheduled tasks, external PM2 controllers, or restart hooks can recreate work. Preserve the owner-loss restart investigation evidence and confirm no unexpected restart during the drain.
4. Stop PM2 collectors one at a time, never `pm2 stop all`. Capture the exact process identity immediately before each stop. Allow the tested graceful signal path to complete. Require a final per-process `DRAINED` watermark, no in-flight query/child process, closed DB client, stable durable research output watermark, and stopped PM2 status. If any requirement fails or the timeout is reached, halt the sequence and preserve the process/log evidence; do not escalate to SIGKILL without explicit incident authorization.
5. Re-read the PM2 inventory and systemd timer/service state. Confirm no collector restarted, no V2 timer admission resumed, no child process remains, and no collector-owned database query remains. Reconcile final file hashes/byte counts against the pre-drain snapshot.
6. Separately drain M1 scanner/native quote collection and application schedulers using their own reviewed procedures. Collector shutdown alone is not database quiescence and does not authorize schema migration.
7. Only after owner closeout, full quiescence, and restore evidence are verified may the migration/release runbook proceed. Preserve the revision-2 fence until the owner explicitly authorizes its release.

## Current 19 PM2 collectors

- `irexpro-counter-shadow`
- `irexpro-forward-direction-shadow`
- `irexpro-native-quote-shadow`
- `irexpro-forming-candle-shadow`
- `irexpro-forming-candle-forward-shadow`
- `irexpro-forming-candle-outcome-audit`
- `irexpro-m5-asof-context-shadow`
- `irexpro-m5-quote-readiness-shadow`
- `irexpro-prospective-entry-timing-shadow`
- `irexpro-owner-net-r-walkforward-shadow`
- `irexpro-owner-demo-entry-blockade-watch`
- `irexpro-owner-loss-pattern-forward-shadow`
- `irexpro-owner-low-peak-forward-shadow`
- `irexpro-owner-usd-crosspair-forward-shadow`
- `irexpro-owner-usd-trade-alignment-shadow`
- `irexpro-sampled-path-shadow`
- `irexpro-owner-demo-drawdown-guard-postexit-shadow`
- `irexpro-owner-recovery-risk-shadow`
- `irexpro-owner-weak-reversal-forward-scorecard`

## Safety boundary

No step in this document has been executed. Do not use this runbook to release maintenance admission, start a trading session, enable automated execution, place or modify broker orders, mutate financial records, or activate a production release. A passing source test or CI workflow is not a live drain certificate.
