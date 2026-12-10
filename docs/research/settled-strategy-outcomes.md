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

## Chronological validation readiness checklist

This inventory is retrospective. Dividing previously inspected trades by date
does not make either segment an untouched test set. A historical closed-trade
sample also omits abstentions and unexecuted decisions, so its win rate cannot
be substituted for directional balanced accuracy.

Before interpreting a research validation report, record the following in a
private, immutable manifest:

| Required record | Verification |
| --- | --- |
| Model identity | Exact artifact digest and training/configuration provenance |
| Account provenance | Exact owner/account and source environment, with PAPER explicitly distinguished from broker DEMO |
| Time bounds | UTC training, validation, embargo and independent test intervals |
| Observation identity | Deduplicated observations and independent episode accounting |
| As-of evidence | Feature availability timestamps no later than prediction time |
| Outcome provenance | Outcome definition, resolution timestamp, completeness and ambiguity |
| Economics | Verified signed fees, quote provenance, cost assumptions and currency |
| Coverage | Distinct market days, instruments, direction classes and missing observations |
| Independence | Test interval was neither fitted nor inspected during model selection |
| Result status | Not assessed, insufficient evidence, or independently reviewed result |

Keep the manifest, data hashes, and all account-specific results private.
Missing provenance remains unknown; it is not replaced by an inferred value.

The historical temporal challenger report dated 2026-11-06 requires at least
12 separate market days before considering candidate promotion, in addition
to independent walk-forward, complete cost/path reconstruction and stress
validation. The 2026-11-17 candle-expert pilot reports a separate three-class
directional test. Its balanced accuracy and spread-only economics must not be
confused with settled trade profitability or a new prospective test.

Neither this checklist nor the settled-outcome inventory grants trading
authority or changes any admission criteria. An independent validation
review must be based on actual frozen evidence, not a reconstructed claim
of readiness.
