# Historical reconciliation — privacy-safe summary

This document supersedes the public account-specific numerical report. The
original findings and financial records are private operator evidence; do not
reproduce them in source control or public CI. Historical Git objects are not
removed by this update.

The previous review identified duplicate-economics broker deals whose attribution
cannot be established solely from timestamps, prices and lot sizes. Arithmetic
reconciliation of a statement is distinct from attribution of its native deal,
order or position identifiers. An arithmetic balance identity is not evidence
that the internal ledger is complete, or authority to settle an unmatched order.

Unrelated accounts cannot be reconciled using a different account's statement.
Keep unresolved attribution pending until account-scoped native evidence is
obtained and reviewed. Never create inferred records merely to balance a report.

The repository CSV is now generated synthetic test data, not the original
statement. The offline audit requires an explicitly supplied private file
outside the checkout for a real investigation; it reports the source as
operator-supplied unverified evidence and never claims broker identity,
settlement proof or execution authority. Tests use synthetic-only mode.
