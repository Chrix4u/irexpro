# LIVE Reset & Resume: implementation and release gates

Baseline: PR #1074 at bb544548; production remains on e0dae426. This
follow-up does not authorize a release, an actual reset, or any orders.

## Design

- Keep Protection records the current acknowledgement and never changes admission.
- Reset & Resume requires owner confirmation plus a separate ADMIN_REVIEW approval
  scoped to the logical account, currency, risk period, deployed release and policy
  revision. The reviewer must not be the owner making the reset request. No default
  or inferred authorization. Repeated attempts may return the original receipt but
  cannot reset twice, including after reconnects or across aliases. Zero live broker
  exposure and fresh, consistent broker/local evidence are required at the reset.
- The original gross-loss calculation and P&L ledger remain intact. A single
  approved reset starts a new measurement window. Both the post-reset stop and an
  independently approved whole-day ceiling must hold, including projected
  cost-inclusive exposure. The whole-day ceiling never resets. No value is
  selected by the software or by this proposal. Missing or unverifiable evidence
  leaves the existing stop in place.
- The reset grants no order or session authority. No trade starts from the button;
  ordinary execution still requires the user-controlled session and every existing
  broker, risk, concurrency, and admission check.

## Integration and evidence checklist

1. Test and implement the exact dual-budget decision as a pure calculation.
   This calculation is not production authority and must not be called on the
   basis of unverified client-supplied inputs.
2. Add append-only grant and reset receipts. Enforce account-period uniqueness
   in PostgreSQL. Lock reset and allocation by the same canonical account scope.
   Read database period, expiry, revocation, exposure and guard state under that
   boundary; insert the single receipt and commit atomically. Verify replay,
   reconnect aliases, concurrent requests, DST, crash/retry, and cross-account
   refusal with disposable PostgreSQL.
3. Wire the reset endpoint and status projection using server-verified grant
   and receipt; make allocation revalidate the receipt and both budgets under
   its present lock. Test rejected cases against the real endpoint, confirm no
   broker calls or order/session writes on the reset click, and leave DEMO and
   all unrelated limits unchanged.
4. Run browser acceptance on both buttons and full PostgreSQL/package rehearsals.
   Prove the exact predecessor starts against the upgraded schema with records
   retained. Block deployment until independent review, approved ceiling,
   rollback proof, and protected production authorization are complete.
