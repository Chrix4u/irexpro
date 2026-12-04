# iRexPro — Reconciliation Evidence and Attribution Rules

**Status:** engineering guidance only. This document contains no owner statement rows, account balances, transaction timestamps, trade prices, quantities, broker identifiers or account-specific performance results. The genuine source evidence belongs in an owner-controlled private evidence store and must never be added to this public repository.

## Evidence boundary

A broker statement can corroborate account-level economics, but it does not by itself prove which internal order, strategy decision or execution request caused a provider deal. Attribution requires authenticated, account-scoped native provider evidence.

For each candidate settlement, keep these identities distinct:

- Native provider order ID: identifies the broker order.
- Native provider position ID: identifies the position.
- Native provider deal ID: identifies a particular execution/deal.
- Internal order, trade, broker-connection and owner references: identify the local records and scope.

Never substitute one provider identifier for another, infer identity from price/time proximity, or reuse one provider deal for multiple internal fills.

## Fail-closed reconciliation rules

1. Restrict every comparison to the exact owner, broker connection and account environment authorized for the evidence read.
2. Require native position/order/deal linkage from the provider when attributing a fill or close.
3. Compare instrument, side, quantity, entry/exit price and realized economics using exact-decimal arithmetic; preserve commission and swap as separate signed components.
4. Treat duplicate economic fingerprints as ambiguous even when timestamps are close. Never choose a nearest row to force a match.
5. Missing, truncated, stale or incomplete history remains unresolved. Do not infer closure from a missing open position or infer a fill from a statement balance.
6. Keep partial fills and partial closes as separate evidence-bearing events; preserve immutable fill-ledger rows and idempotent provider-deal attribution.
7. Do not create internal trades or fills to make an external statement reconcile. Record the discrepancy and request additional native evidence.

## Testing policy

Public CI uses **synthetic-only** statement fixtures with fabricated symbols/values/times and no relationship to an owner or customer account. The tests exercise exact decimal parsing, timestamp-window handling, ambiguous matches, mismatched economics, one-to-one row consumption, and read-only transaction boundaries.

The verification CLI accepts a caller-supplied private fingerprint file and explicit broker-connection scope. It must not default to a committed real statement. Outputs containing real account rows or financial performance must be stored outside Git with owner-only permissions.

## Operational boundary

A passing matcher or test suite is not approval to repair a ledger, reverse a fill, change a balance, release a maintenance fence, start a broker session, send an order, or deploy a runtime. Such operations require a separately reviewed authorization bound to fresh private evidence and an independently verified maintenance closeout.
