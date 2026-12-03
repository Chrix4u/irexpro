# iRexPro VPS storage and release policy

Owner directive, 2026-12-03. This is a public-safe engineering policy, not
production deployment approval or a record of private host details.

## Authority and isolation

- GitHub is authoritative for source, immutable release tags, checksums,
  installers, CI-built runtime packages and rollback documentation.
- VPS serves verified runtime artifacts. Do not compile/package full
  application trees on the shared VPS. Keep the current deployed version
  and exactly one verified previous version per environment, plus narrowly
  documented migration/investigation/recovery exceptions.
- Never change repository visibility or publish credentials, private model
  assets, database dumps, customer records, operational receipts, broker
  statements or financial data.
- Retain source with untracked/unpushed changes. A clean-looking worktree
  without a reachable remote commit is not a removal candidate.
- No automatic pruning of financial databases, database backups, models,
  datasets, reconciliation/audit evidence, private configuration, customer
  media, active dependencies or other projects. No global Docker pruning.

## Thresholds

| Root utilization | Action |
| --- | --- |
| <65% | Healthy |
| 65–75% | Monitor |
| 75–85% | Warning / proactive cleanup |
| 85–90% | Mandatory verified cleanup |
| >=90% | Critical incident; preserve data and respect shared capacity gate |

The existing central storage monitoring and capacity guard remain authoritative.
Use the artifact capacity preflight before downloading or staging runtime
packages; do not lower thresholds to force a build.

## Retention protocol

1. Inventory exact resolved paths, Git status and remote commit reachability,
   mounts, symlinks, PM2/systemd/Nginx/Webuzo/cron references and /proc
   cwd/exe/fd/maps/command-line references. Inspect deployment/build activity.
2. Serialize maintenance with the existing project cache-prune lock and
   hosted staging lock. Deployment, runtime switch and cleanup must share
   the agreed exclusive maintenance boundary; absence of a lock holder is
   not itself proof that all deployment mechanisms cooperate.
3. A release may be retired only after the current and previous known-good
   revisions are independently confirmed, the candidate has no active
   dependency, and its exact immutable GitHub Release tag and all required
   public-safe runtime assets have been downloaded and verified against
   authenticated provenance and checksums. Expiring Actions artifacts,
   a source tag alone, or a matching filename are not sufficient.
4. Record exact per-path sizes and reason, recheck activity immediately
   before removal, use Git-aware removal for registered clean worktrees,
   and retain unique evidence and any unverified release.
5. After successful deployment and rollback/health verification, run the
   project retention review; automatic release removal is not enabled until
   durable runtime publication, reference inventory and shared deployment
   lock enforcement are verified. Do not treat candidate-only staging as
   a verified production release.

## Implemented bounded maintenance

The existing weekly project cache-prune timer remains the only scheduled
project cleanup. Use its existing lock; no new server-wide timer is introduced.
The new `scripts/deployment/irexpro-storage-retention.py` is a bounded,
dry-run-default temporary packaging/cache maintenance utility. It validates
fixed project-specific temporary directory name patterns, owner/age, process
and mount references, exact installed distribution names, pip RECORD hashes,
and all files within the candidate. Empty packaging trees must contain only
directories. It does not remove a release, source tree, model or financial
file. Its output is a private audit receipt; do not commit host paths/results.

Use `python3 scripts/deployment/irexpro-storage-retention.py --help` and
review the dry run before applying the same reviewed candidates under the
shared lock. The utility deliberately requires explicit candidate basenames
instead of sweeping all /tmp. Integrate the verified utility into the
existing project maintenance workflow after host-side review; keep existing
PM2 log rotation and preserve all accounting/audit logs.

## Durable runtime archives

The new **Durable Runtime Candidate Archive** workflow accepts the exact main
SHA and the successful hosted build and main-gate push run IDs. It verifies
GitHub artifact digests, signed manifest and schema evidence, re-extracts the
candidate on a disposable hosted runner, and publishes a versioned prerelease
only after downloading its assets and comparing every byte. Existing assets
are never overwritten. The verifier can revalidate downloaded archives without
relying on the original Actions artifact retention. No host configuration,
private models or production records enter this workflow. Archive publication
is not deployment approval. After an approved deployment, archive its exact
revision and verify the predecessor archive before reviewing retirement.

## Outstanding release engineering

- Merge and execute the durable archive workflow for retained revisions with
  available signed artifacts; prove recovery before any release removal.
- Exact installed-release recovery verification including private model and
  configuration parity, retained predecessor and actual rollback rehearsal.
- Shared cutover/cleanup lock enforcement for all deployment paths, then
  integration of proven release retirement after verified health.
- Independent backup and restore evidence before any backup expiration;
  no backup expiry authorized by this policy.
- Preserve locally unique worktrees securely; no source removal until remote
  recovery proof or approved private backup exists.

Production operational details belong only in authorized private records.
