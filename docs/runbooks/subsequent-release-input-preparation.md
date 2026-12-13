# Review-only preparation of subsequent release inputs

Use the existing protected production-maintenance workflow. This helper eliminates
manual transcription of the exact main SHA, hosted run ID and reviewed baseline.
It does not grant permission, dispatch a workflow, access the VPS or start trades.

Supply a private JSON file with `candidateSha`, `predecessorSha`, `dispositions`,
`exceptions`, `settlements`, and `pendingMigrations`. The operator independently
reviews these for the exact candidate, using the completed predecessor audit and
reviewed migration inventory. Never derive approval counts from mutable database
state or blindly reuse a previous release's pending migration list.

Run `python3 scripts/deployment/prepare-subsequent-release-inputs.py --reviewed-baseline /private/reviewed-baseline.json --operator-label 'Human operator'` with an existing read-only GitHub login. The output contains the workflow input values, the baseline file digest and review requirements. It deliberately omits `confirmation`. A human reviews the results, enters the explicit confirmation and submits through the existing protected workflow; all attestation, CI, backup, operational review and maintenance checks remain mandatory. This is input preparation, not a replacement for the independent production operator or a single-approval cutover implementation.
