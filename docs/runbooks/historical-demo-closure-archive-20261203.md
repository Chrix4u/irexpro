# Historical DEMO closure archive — evidence only

This additive layer stores authenticated historical provider closure facts
separately from local order attribution. No history is deleted or rewritten.
A receipt says PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN; it does not say that
the original local close request executed. The original unresolved order
remains RECONCILIATION_PENDING and is still included in strict readiness
checks. No maintenance fence, trading authorization, risk setting, balance,
profit/loss or fee is changed.

The shared native schema-5 proof validator and locked database-premise checker
enforce owner, connection, position, side, quantity, price, fresh account
snapshots, native IDs, no competing fills and exact row versions. The evidence
table has unique native IDs per connection and append-only UPDATE/DELETE/
TRUNCATE protection; rollback refuses to remove retained evidence. A
separately reviewed operator and genuine private proof are still required
before production writes. This is not a new execution entry point.

Disposable PostgreSQL rehearsal demonstrates the 248 candidates can be
recorded independently of the ten unproven cases, checks replay and wrong
fence refusal, verifies the original 258 orders and trade records are
untouched, and rolls back the fixture before the existing synthetic
maintenance rehearsal. It does not certify any particular production order.

For a fresh performance reporting period use explicit account/date filters
on the existing Closed Trade History report; historical risk accounting,
billing and broker balances remain unchanged. A persistent report-only
baseline can be added independently of operational readiness.

Next dependency: review how to resolve the remaining ten historical closure
exceptions based on complete provider history and prove account-specific
operational readiness. Do not infer local fills or remove the production
admission fence from this archive. No production change has been executed.
