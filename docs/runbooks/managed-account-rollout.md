# Managed account rolling release: operator boundary

**Status:** managed-runtime candidate. Do not point the existing VPS process
manager at this entrypoint until initial commissioning has been independently
authorized and rehearsed. This runbook does not authorize any live trade,
provider mutation, new risk settings, or transfer with uncertain broker state.

## First installation is distinct from subsequent releases

The legacy API does not enforce managed account ownership. It cannot run
concurrently with an activated managed worker. The first managed installation
therefore requires the existing protected maintenance workflow, exact approved
artifact and unchanged settings, a fresh independent backup restore, the
additive migration, an admission fence, independently proven empty native
exposure and settled ledger, old ingress/producer/consumer drain, and protected
initial account/global admission. Keep the fence if a proof is unavailable.
Do not instruct users to close their positions for routine **subsequent**
managed-to-managed releases. If the initial installation cannot be commissioned
without forced liquidation, defer only commissioning; do not bypass the fence.

No connected unassigned legacy provider can be stranded by transferring public
ingress onto the managed runtime. Current managed account classes are
cTrader and PAPER; unsupported broker paths and DEMO validation must receive
separate compatibility acceptance before installation. A connected unsupported
account is a HOLD, not permission to disable or delete it.

## Subsequent account batch

1. Independently verify the exact merged SHA and hosted artifact provenance,
   release/security/compatibility gates, current settings and model fingerprints,
   rollback artifact, fresh independently restored backup, migration ledger,
   and protected rollout approval. No pending schema changes are permitted in
   this account batch. Acquire the same private deployment filesystem lock used
   by the installation operator before any service/proxy staging changes.
2. Launch both exact immutable managed release workers as separately supervised
   processes under the dedicated trusted service UID, with unique instance UUIDs,
   using `node <release>/api/dist/managed-worker.js --managed-worker-socket <sha> <uuid> <control-dir>`.
   The private control directory is canonical, mode 0700, owned by the service
   UID, with trusted ancestors. Do not use a shared web-server UID. Socket
   mode is 0600. No restart policy may automatically terminate an assigned owner,
   reuse an old UUID, remove a stale socket, or take over after heartbeat expiry.
   A lost operator connection is not a worker failure and is not receipt proof.
3. The trusted root operator issues a **root-owned, read-only 0400 or 0440**
   approval file beneath a root-owned, non-writable canonical path. The approval
   is a reviewed host trust boundary, not a substitute for upstream signatures.
   Fields are the exact `ManagedRolloutApproval` contract including the
   database name, immutable release roots, both worker identities, exact account
   UUID/user/generation/stream mapping, hosted and approval run IDs, no-more-than
   one-hour approval expiry, restore-verified backup time/digest (max four hours),
   settings review digest, maintenance revision and ordered migration ledger
   digest. The SHA-256 migration digest is over JSON.stringify of the exact
   ordered array of {timestamp,name} from
   `SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name`.
   Both backup and settings review digests must be independently verified when
   the root operator writes the approval. Never store credentials in it.
4. With the verified local DB environment already populated, run
   `node <candidate>/api/dist/managed-rollout-operator.js --check <approval-file> <control-dir> <private-journal-dir>`.
   The command checks exact release markers, database identity, applied migration
   ledger, released maintenance revision, worker heartbeats, absence of stranded
   connected accounts and exact account routes; it does not mutate. The same
   root operator can then explicitly run `--execute` for the approved batch.
   This holds the deployment-wide dedicated PostgreSQL advisory lock and a
   maintenance-row share lock, with normal trading admission still possible.
   It writes 0600 append-only intent and outcome receipts protected by O_EXCL
   and fsync. Use the exact reviewed effective database config, not a default.
5. Verified accounts move individually, using independently matching native
   proof, drained operations and a new generation. Definite deferrals remain
   on their predecessor, continuing protection. Lost/unknown outcomes stop the
   batch; never replay or automatically roll back. Inspect the actual owner,
   observed protection and durable receipts. A subsequent newly approved batch
   can handle deferrals after they clear. Old workers are retained until all
   assigned accounts, global jobs and ingress are confirmed drained.
6. Public reverse-proxy cutover is **separate** from account transfer. Verify
   both loopback API listeners, credentials/scanner data and authenticated WebSocket
   continuity; review actual TLS/forwarded headers, change only the exact
   approved upstream, check Nginx configuration and reload, then drain old
   ingress. Keep its account protection and do not stop the process while
   assigned. A verified forward-generation reversal, not a raw old-release
   restart, is the rollback path. Do not infer proxy or service readiness
   from a successful account batch.

The operator program emits aggregate results only. It does not launch processes,
apply migrations, modify proxy files, change release pointers, contact a provider
to place/close trades, authorize initial legacy admission, or retire an owner.
These deployment steps have their own explicit gated evidence and should not
be treated as certified merely because the batch reports TRANSFERRED.

### First installation: atomic commissioning and session preservation

For the one-time protected initial rollout, use the explicit
`managedInitialCommissioning: true`, `preserveSessions: true`,
`subsequentRelease: true` operator context, exact
`migration.expectedPending: ["CreateAccountRuntimeHandover1798800000000"]`, and
`runtime.managedInstanceId` from the planned new process. This named additive
migration alone may use the preserved-session maintenance phases. The
existing workflow still requires natural flat exposure, exact prior migration
prefix, fresh backup/restore proof, protected approval and old process/ingress
drain. Other migrations remain prohibited in this path.

After old processes are stopped and the migration is applied under the held
fence, the root operator issues a separate protected initial approval file
(`InitialOperatorApproval`) with the exact fence revision/token, candidate
worker identity/release, predecessor digest/release/port, complete nondeleted
account mapping, backup, settings, migration ledger, protected run identities,
and independently verified legacy-drain evidence digest. Run
`node <candidate>/api/dist/managed-initial-operator.js --commission <root-approval> <control-dir>`.
It checks the old release process working directories and old loopback listener,
independently reads all native flat exposures twice (all before admission,
each again immediately before its claim), and atomically assigns all accounts
and the global role. The fence stays held. If any proof is uncertain, stop and
inspect, never retry a potentially committed transition. The original legacy
rollback is refused after managed ownership is created.

The protected maintenance fence-release phase additionally checks exact
managed API entrypoint, managed instance and candidate SHA, generation-one
bootstrap receipts for every nondeleted account in the exact fence window,
fresh worker heartbeat and global ownership. Start the verified global and
PAPER stream roles and private API listener explicitly; certify the external
health probes and active-session authority before the protected fence release.
Do not release the fence manually to bypass that gate.

For the public proxy, the bundled `managed-proxy-render.py` generates a private
review-only candidate against the exact old custom-config SHA-256, expected
old API port and reference count (two current API locations, three after adding
explicit Socket.IO). It refuses overwriting the live file and preserves existing
web routing, TLS/forwarded headers and the TradingView security boundary.
A separately approved operator must review the diff, verify the new local
listener, install only that verified file, test/reload Nginx, verify HTTPS
API and realtime, and then drain the old HTTP listener. Do not auto-reload
or reverse to an unverified listener.

The initial operator approval also binds the candidate loopback ingress port
and the existing configured live PAPER-stream connection (or null when there is
no current eligible PAPER binding). Use `--commission-and-start` for the
single protected initial invocation: after the all-account atomic commit it
reconfirms the fence, owner/global receipts and flat broker proofs, starts
only the approved global role and eligible PAPER stream, opens the approved
private listener and rechecks the fence. It does not release trading admission.
A lost startup acknowledgement is a HOLD, not permission to retry or restart.

For first installation on the same approved API port, the proxy renderer's
`--socket-only` option permits the exact existing port and two existing API
routes and appends only the explicit Socket.IO location. It refuses duplicate
socket routing or a modified configuration digest. Subsequent releases use a
separate new port with all three exact API/realtime routes updated together.

On the existing PM2 VPS, the managed API must use fork mode, one instance,
the exact staged `dist/managed-worker.js` script and explicit Unix-socket
arguments with `autorestart: false`. PM2 may supply an inherited Node IPC
channel; socket mode never installs a runtime-command handler on that channel
and never grants it control authority. Its loss cannot stop protection. Do not
use PM2 stop/restart/delete on an assigned worker (PM2 may force-kill after
its timeout); use verified managed ownership transfer, ingress drain and
persisted retirement instead. Do not persist an automatic restart of an old
managed UUID or the decommissioned legacy API in the PM2 startup dump.
