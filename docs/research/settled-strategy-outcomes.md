# Settled strategy outcome inventory

This offline inventory describes historical closed trades. It never imports
runtime modules, connects to a broker or database, ranks strategies, declares
qualification, trains a model, or modifies execution.

Run the tests and inventory:

```sh
node --test scripts/research/settled-strategy-outcomes.test.cjs
node scripts/research/settled-strategy-outcomes.cjs /private/redacted-trades.json
```

Provide a JSON object with `from`, `through`, `modelVersion`, and `rows`.
Each row contains a unique local `observationKey`, opaque `ownerScope` and
`accountScope`, `accountType` (LIVE/DEMO/PAPER), `currency`, `route`,
`modelVersion`, `status`, `closedAt`, and decimal-string `realisedPnl`,
`commission`, and `swap`. The signed settlement convention must be verified
at export. Net is the sum of those three recorded signed fields. Exact decimal
arithmetic preserves eight fractional digits. Missing or invalid settlement
fields remain unresolved; no values are substituted. All amounts are grouped
by owner, exact account, environment, currency and route; they are known-field
totals when coverage is incomplete.

Export only authorized historical records using a read-only transaction and
fixed cutoff. Verify intent attribution and account ownership at extraction.
Keep actual exports and reports private. Never commit identifying information
or broker data. Unit tests use synthetic fixtures.

## Acceptance limitations

Historical net outcomes are not directional classification labels, independent
market episodes or out-of-sample predictions. Cash outcomes from different lot
sizes cannot be pooled as normalized model returns. The tool does not establish
Sharpe, independent fold coverage, drawdown or model qualification. Those
require independently reviewed sample construction, complete economics and
a defined prospective or untouched validation cohort. This reporting module
does not alter any LIVE or DEMO policy.
