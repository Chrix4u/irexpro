# Post-deployment observation and single-approval design

A successful maintenance receipt establishes runtime and accounting integrity at the
observed cutover, not market-data freshness, profitability or permission to start a
session. Preserve the existing operator and trading authorization boundaries.

## Runtime binding review

The inert supervision renderer accepts explicit independently reviewed bare bind
hosts with `--api-host`, `--web-host`, and `--admin-host`. It rejects URLs,
scheme fragments, malformed addresses and host:port inputs rather than silently
normalizing them. Loopback defaults and the non-deployable status are retained.
Review actual service interfaces, reverse-proxy routing, firewall exposure,
local health paths, owner, environment, private configuration and rollback
before a production switch. A syntax check is not a DNS or network test.

## Independent observation after cutover

Record process identity, start time, restart counter deltas and categorized
startup errors. Compare successive observations; cumulative restart counters
are not a measurement of ongoing instability. Do not print PM2 environments.

Record M1 quote timestamps and M5 closed-bar timestamps separately, per exact
broker connection and configured instrument. Report missing/stale evidence as
unknown/unavailable; never substitute DEMO candles for LIVE or change freshness
thresholds to obtain a pass. The existing collector selects one exact source;
concurrent coverage is a separate engineering and provider-capacity review.
Check session/market calendar before interpreting freshness. A connected broker
is not a fresh market feed. Keep market-data observation separate from admission.

Run isolated signal-identity, exactly-once, sizing, protection, account-boundary
and reporting tests. A missing native test dependency is an environment failure,
not a passed test. Repeat on the supported hosted runner; do not modify runtime
libraries or test expectations to force success. Observe model accuracy against
held-out outcomes, and preserve original costs, currency, account identity,
missing outcomes and reconciliation exceptions. Do not combine DEMO and LIVE
or treat raw realised P/L as independently verified after-cost profitability.

## Proposed next stage: a single reviewed production change record

The current protected approval is repository-side only. Automate preparation
without expanding the authorization: resolve the exact successful hosted build,
verify its attestation and release manifest, prefill the reviewed exact baseline
from the predecessor's evidence (not a database-derived approval count), validate
private inventory and supervised launch plan, and generate a reviewable change
record. Produce fresh isolated restore evidence inside the maintenance window.
Bind the production operator's independent review to the exact change record,
with explicit authorization for the software cutover. The existing orchestrator
must still enforce all phases, preserve rollback, stop on HOLD, and retain the
actual post-switch health and accounting receipts. Never start a trading session.
This document describes the target design, not a deployed automation.
