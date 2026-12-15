# Release scope review (advisory)

Use the actual running release's immutable source SHA as the baseline, not
the last PR or the previous main push. The entire accumulated release range
must be reviewed. On a trusted checkout containing both commits:

```sh
node scripts/deployment/review-release-scope.mjs DEPLOYED_SHA CANDIDATE_SHA
```

The report is read-only, includes every path and mode from the full local
ancestor diff, and has no deployment, broker, database or service authority.
It does not accept short SHAs, branches, divergent histories or incomplete
diffs. Moves include the old and new paths; deletion, creation, mode changes,
unknown paths, mixed scopes and executable changes default to the full
existing release review.

| Proposed review bucket | Meaning |
| --- | --- |
| Presentation review candidate | Existing regular CSS files only; independent review must check visibility of warnings, risk controls, accessibility, and responsive behavior. |
| Documentation review candidate | Existing Markdown documentation only; check operational implications. |
| Full existing release review | Frontend logic, mixed changes, new/deleted files, trading engine, risk, database, infrastructure, configuration, dependencies, workflows and unknown scope. |

A CSS-only report is not proof that a change is cosmetic. In particular, CSS
can conceal warnings and controls. Frontend logic can change how users see
account status or initiate requests. No report changes the required CI,
protected production approval, signed runtime verification, private
configuration review, backup, fence, drain, rollback or activation gates.

## Future deployment architecture

Review a separately versioned web presentation delivery path using an
isolated non-production environment first. It should have authenticated
frontend artifacts, an independently reviewed scope boundary, compatibility
tests against the running API, tests for visible trading/risk controls,
version-specific health probes, and a verified frontend rollback.
Existing trading runtime and maintenance protection remain in force.
This proposal is not a production fast lane or an authorization mechanism.

## Consolidated release preparation

Run `node scripts/deployment/plan-release-review.mjs DEPLOYED_SHA CANDIDATE_SHA`
against the complete immutable ancestor range. This emits an ordered advisory
checklist and distinguishes an isolated presentation rehearsal candidate from a
full release. Reuse completed CI and delivery verification only for the exact
revision, while still valid. Prepare supervision and the operator window before
creating the time-limited backup. Documentation-only changes should be reviewed
for whether a runtime deployment is necessary at all. This tool does not create
an automatic production fast lane; it cannot waive an existing requirement.

## Backup retention review

On the trusted host, use `python3 scripts/deployment/review-backup-retention.py
--root /root --active-sha ACTIVE_SHA --rollback-sha ROLLBACK_SHA`. The tool
checks private dump files against the original restore proofs, matching manifests
and SHA-256 hashes. It retains at least three verified recovery points for each
database identity and any backups explicitly bound to either retained runtime.
If either active or rollback recovery evidence is missing, older backups are
held. Incomplete evidence is held rather than assumed redundant. Candidate
bytes are not guaranteed recoverable: review legal/operational retention,
external references, and independent backup availability before explicit
operator deletion approval. Keep audit receipts even when a dump is retired.
No file is removed by this report or by CI.
