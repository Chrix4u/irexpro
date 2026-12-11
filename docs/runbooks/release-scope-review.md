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
