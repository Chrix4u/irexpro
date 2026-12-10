# Qualification evidence coverage inventory

This tool is an offline inventory of exported historical observations. It does not load
credentials, connect to a broker/database, calculate execution authority, change gates,
retrain a model or certify readiness. Do not import it into runtime execution code.

## Run

```sh
node --test scripts/research/qualification-evidence-coverage.test.cjs
node scripts/research/qualification-evidence-coverage.cjs /private/local-redacted-input.json
```

Use a fixed UTC evaluation interval and a single requested engine/model/outcome
version. Export only already recorded observations from an authorized, read-only
source. Replace owner/account/observation identifiers with stable opaque local
aliases. Do not commit input, output, account identifiers or credentials.

The JSON input contains `from`, `through`, `engineCode`, `modelVersion`,
`outcomeVersion` and `rows`. Each row has `observationKey`, `ownerScope`,
`accountScope`, `accountType` (DEMO/LIVE/PAPER), `instrument`, `direction`,
`evaluatedAt`, `engineCode`, `modelVersion`, `paperExecutionEligible`
(boolean or null), and `outcome` (null or version/status/netR/resolvedAt).
Use ISO timestamps and numeric netR, without substituting missing values.
Duplicate observation keys and out-of-window evaluations are rejected.
An outcome resolved after the cutoff is not counted as recorded at that cutoff.

Counts are grouped by owner, exact account, environment, instrument and side.
Version mismatches, unknown eligibility, absent outcomes, invalid outcome times,
and ambiguous outcomes remain visible. Eligibility here is a stored historical
flag, not a fresh assessment. The count of eligible recorded rows is **not** a
count of independent market episodes, profitable trades or qualified sleeves.
No monetary totals or simulated gains are inferred.

## Source-review boundary

The M1 scheduler calls the ensemble governance evaluator without providing the
sleeve evidence input. The separate collector loads account- and version-scoped
historical outcomes and collapses overlapping episodes. A missing input is distinct
from an evaluated but failing sample. The scheduler's shared DEMO-focused scan
scope and DEMO reliability diagnostics also warrant independent review.
This inventory deliberately does not modify any of these runtime paths.

Further evidence review must verify provenance, chronological coverage, independent
episodes and complete after-cost economics without pooling accounts, model versions
or unresolved outcomes. Any model qualification conclusion is outside this tool.
