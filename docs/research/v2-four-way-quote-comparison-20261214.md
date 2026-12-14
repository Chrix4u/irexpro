# Four-way V2 quote comparison (offline research only)

This component extends the research-mirror comparison, not the production V1
engine. Do not treat its output as broker executions, a trading recommendation,
a qualified model, or a reason to change execution authority.

Freeze the exact original registered DECISION records before their forward
horizon. Each exported record must contain the original decision, first and last
quote envelopes with the exact same account type, scope hash and instrument, and
an explicit nonnegative roundTripExtraPips assumption. The quote payload uses the
same native M1 exact-bucket and final-15-second mark contract as the existing
30-minute prospective study. Independently verify quote provenance and original
registration timestamps before running. The module validates structure, not
cryptographic authenticity of exports. No DB queries or broker calls are added.

For each original V1 mirror and V2 direction, evaluate the exact opposite on
the same entry and exit bid/ask, with original stop distance for normalization.
Charge spread through the actual bid/ask marks and additional assumed round-trip
commission/slippage once per directional result. An abstaining policy remains
abstaining in both arms. Missing or invalid quote evidence excludes the entire
opportunity. Duplicate keys are excluded; account types, scopes and instruments
are not pooled.

Keep exploratory historical results distinct from future preregistered holdout
observations. Use the existing frozen 2024/2025 HistData replay (PR #934) for a
separate stop/target study; never combine its economics with fixed-horizon quote
marks. The recovered older aggregate reports alone cannot produce reversed
returns because spread and exact bid/ask marks are missing. Export original
registered decisions and matched source quotes independently where available.
No actual market-data results are asserted by synthetic tests.

Report signals, abstentions, common opportunities, net assumed-cost pips, R,
positive rate and pip profit factor separately by arm. Do not report portfolio
drawdown, Sharpe or qualification on overlapping quote marks; those require
time-aligned capital/equity and execution-cost evidence. The eventual dashboard
must label research mirror versus actual V1 and DEMO versus LIVE market source,
and never claim actual broker profit from this component.


## Deterministic study plan

`runPlannedFourWay(records, plan)` accepts a fixed study window (UTC epoch
milliseconds), source commit, explicit scope hashes/account types, instrument
list and per-instrument extra round-trip costs. A forward holdout requires
`preregisteredAt < startAt`; a historical run must be labelled EXPLORATORY.
The normalized plan hash supports independent retention; the module cannot
authenticate a supplied preregistration timestamp or source export.

Select the first chronological registered opportunity per scope/instrument
whose full mark horizon fits the window, then skip overlapping horizons.
A missing mark or cost mismatch consumes its selected time slot rather than
allowing a later outcome to replace it. Return selection exclusions separately
from selected quote exclusions. For an independent future test, preserve the
plan and source revision before the window begins, and acquire the complete
registered ledger and quotes from the authorized read-only source afterwards.


## Offline browser-readable performance dashboard

Use a privately prepared JSON object containing `records` and `plan`, with
the existing frozen-input and independent provenance requirements:

```sh
umask 077
node apps/api/scripts/research/v2-prospective-shadow-four-way-report.cjs --json < research-input.json > four-way-report.json
node apps/api/scripts/research/v2-prospective-shadow-four-way-report.cjs --html < research-input.json > four-way-report.html
```

Open the HTML locally in a browser. The report has no external dependencies,
network calls, executable scripts, or broker integration. It shows four arms
per account scope and instrument, sample coverage, exclusions, explicit costs,
and plan/source provenance. Input export remains private; do not commit it
or upload it as a public CI artifact. No production UI route or deployment is
introduced by this research component.
