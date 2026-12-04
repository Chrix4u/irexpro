# Premature local closure and delayed provider settlement — response runbook

This document is a generic incident-response procedure. It contains no account identifiers, trade records, transaction amounts, timestamps or owner-specific findings.

## Immediate containment

1. Preserve the current runtime and database state; do not restart services or run a repair while the incident scope is unknown.
2. Keep any affected order/trade in a non-terminal reconciliation state until authoritative provider evidence is complete.
3. Do not infer a close from a position disappearing, a local observation timestamp, a protective-order label, or statement balance arithmetic.
4. Preserve audit records and provider request/response correlation metadata in the authorized private evidence store.

## Evidence required

- Exact owner, broker connection, account environment and internal order/trade scope.
- Native provider order, position and deal identifiers kept as separate fields.
- Complete opening and closing lifecycle, including all partial fills and protective executions.
- Chronological provider execution timestamps, fill quantity, entry/exit prices, realized P&L, commission and swap.
- Local intent/dispatch/observation timestamps recorded separately from provider execution time.
- Row versions and idempotency/concurrency evidence proving that a reconciliation cannot double-book a fill.

## Fail-closed acceptance

A settlement is accepted only when identity and economic evidence are unique, complete, account-scoped and exact-decimal consistent. Duplicate or merely similar economic fingerprints remain ambiguous. Truncated, stale or incomplete history remains unresolved. Never fabricate an internal order, trade or fill to make a broker statement reconcile.

## Repair and release boundary

Any historical correction must be append-only or otherwise explicitly audited, bound to a fresh private evidence receipt and independently reviewed. Require a separately approved maintenance window, verified backup/restore, worker and ingress quiescence, migration/rollback plan and post-change reconciliation before changing runtime or financial state.

The incident-response tests use synthetic fixtures only. Passing tests do not authorize a broker action, ledger repair, balance change, migration, session start, service restart or deployment.
