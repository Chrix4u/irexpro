# iRexPro Execution Checkpoint — Public-safe

**Last updated:** 2026-12-04
**Repository:** `Chrix4u/irexpro` (`main`)

This checkpoint records engineering state only. Broker statements, account identifiers, transaction rows, exact financial exposure, customer records, production logs, secrets and owner-specific research outputs must remain outside this public repository in owner-controlled private storage.

## Recent verified source milestones

- PR #974 merged: missing or incomplete provider close evidence remains `RECONCILIATION_PENDING`; it does not create a terminal close or downstream order/allocation side effects. Post-merge reconciliation and caller tests plus the API build passed.
- PR #976 merged: the post-merge verification and execution checkpoint were recorded. Its exact-head required CI gate passed; optional checks were explicitly skipped.
- ACC-01 source hardening is on review PR [#979](https://github.com/Chrix4u/irexpro/pull/979) (`audit/acc01-position-identity-acceptance-20261204`, head `c3e357dcd96edb9adb2827ddc2bf8659d6ae0db9`). It rejects zero and non-canonical cTrader identifier strings and extends owner/connection, entry-attribution and exact-economics tests. Local verification passed: seven Jest suites / 245 tests, focused ESLint, full API build and `git diff --check`; exact-head hosted CI passed 23 checks with 3 optional skips and no failures. Independent approval remains outstanding; source change is not yet merged.
- ACC-03 fill-evidence input hardening is on review PR [#981](https://github.com/Chrix4u/irexpro/pull/981) (`audit/acc03-order-fill-evidence-acceptance-20261204`, head `8e949640cfae886b9550098bdd1174877f648522`). It rejects whitespace-only, padded, control-character and oversized native provider identifiers before database access, and normalizes empty/blank optional identifiers to SQL `NULL` without overwriting retained pointers. Nine Jest suites / 349 tests, focused ESLint/Prettier and full API build passed locally. At checkpoint time hosted CI was still running; independent approval remains outstanding.

## Public repository data hygiene — current-tree sanitization candidate

- The current-tree sanitization is on review PR [#980](https://github.com/Chrix4u/irexpro/pull/980), head `5b58f756ab05c83b34f45b388b900793e162b451`. It removes owner-specific research and broker-readiness reports, replaces the broker statement fixture with fabricated synthetic rows, and removes a statement-specific analyzer that depended on the owner dataset. Related model-research test fixtures use fabricated values/timestamps while preserving tested price geometry and classifications. Local tests passed (21/21 Node and 16/16 model Jest), including the matcher CLI self-test; exact-head hosted CI passed 18 checks with 3 skips and zero failures. Independent approval is still outstanding.
- Generic research and broker documentation policies remain in `docs/research/README.md` and `docs/brokers/README.md`; incident and reconciliation runbooks now describe evidence requirements without account-specific findings. CI no longer executes the account-specific historical report test.
- The removed report/statement artifacts are preserved in a VPS root-only archive; this is a source-tree cleanup candidate and requires independent review and CI before merge.
- Earlier public Git commits are unchanged. The sanitizer does not remove old Git objects, GitHub cached views, forks or third-party copies. History rewrite/cache coordination remains a separate, explicitly authorized destructive task (SEC-03); no force-push was performed.

## Additional reconciliation and broker-history hardening — 2026-12-04

- PR [#977](https://github.com/Chrix4u/irexpro/pull/977) adds malformed provider close-economics/time regressions and verifies the caller does not release allocations or resolve discrepancies from incomplete close evidence. Two focused suites / 166 tests passed locally; hosted CI and independent review remain separate gates.
- PR [#978](https://github.com/Chrix4u/irexpro/pull/978) makes the TEL-01 aggregate SQL explicitly owner-scoped and rejects missing/blank owners and non-canonical native order/position identifiers. A disposable PostgreSQL 18 fixture matched the expected aggregate output; missing/blank owner produced no cohort rows. The temporary cluster was destroyed.
- PR [#981](https://github.com/Chrix4u/irexpro/pull/981) validates provider fill identifiers and preserves existing pointers for empty legacy sentinels. Local evidence: nine suites / 349 tests, full API build, plus 24/24 real PostgreSQL 18 integration tests including synthetic replay/concurrency and the new provider-ID boundary cases. Temporary test database was destroyed.
- PR [#983](https://github.com/Chrix4u/irexpro/pull/983) hardens cTrader closed-deal history reads: explicit `hasMore: false` is required for completion; malformed, empty, descending, non-advancing and page-budget-exhausted continuations fail closed. Local focused pagination regressions passed 5/5, full cTrader adapter suite passed before the final completion-flag case, the final focused case passed, ESLint/Prettier and API build passed. The adapter still uses its prior timestamp-plus-one cursor; inclusive/exclusive provider boundary semantics remain unverified and BRK-03 remains open. No broker history request was made.
- PR [#984](https://github.com/Chrix4u/irexpro/pull/984) hardens the unique settlement matcher against undefined, null, non-Date and invalid-Date provider close timestamps. They return `INVALID_PROVIDER_CLOSE_TIME` instead of throwing. Settlement proof suite 19/19, lint/Prettier, diff check and full API build passed locally.
- Independent reviewer `agbotah` is requested on these open candidates. Do not self-approve or merge until independent approval and exact-head required CI pass. CI progress is tracked on each PR.

## Accounting and execution work still open

- ACC-02: statement discrepancies may be diagnosed only from authorized, owner-scoped read-only evidence. No statement-only ledger reconstruction or financial repair is allowed.
- ACC-03: review the historical reconciliation and partial-fill correction series against current `main`; retain only changes that are already integrated or independently accepted, and keep idempotency, concurrency, reconnect and cross-account controls covered.
- ACC-04: unresolved orders require authentic provider evidence and exact settlement economics; ambiguous cases remain pending.
- TEL-01: verify diagnostic/path-evidence coverage without confusing missing telemetry with missing settlement.
- BRK-03: complete cTrader history pagination remains unproven until provider time-bound semantics are independently verified. Do not use a truncated history page to settle a trade.

## Maintenance and runtime gate

- The staging maintenance admission fence remains held. The original owner-controlled admission artifact is preserved; recovering it is not equivalent to completing maintenance closeout.
- Worker drain and ingress/supervisor ownership must be independently demonstrated. The available backup has archive-integrity evidence but is not a full isolated-restore certification.
- Do not apply pending migrations, alter accounting rows, activate a runtime, restart services, release admission, start DEMO/LIVE sessions or submit broker orders until the separately approved maintenance closeout and rollback sequence is complete.
- Historical evidence exceptions remain unresolved. Preserve them as unknown; do not infer provider attribution from similar prices, timestamps or statement balance arithmetic.

## Research and model qualification

Owner-specific strategy reports, broker-settled outcomes and model-evaluation datasets are private evidence. Public source documentation may describe methods and acceptance criteria, but must not publish account-level performance figures or raw account activity. No model promotion or execution-risk change is authorized by this checkpoint.

## Next execution order

1. Complete independent review and exact-head hosted CI for PRs #977–#981 and #983–#984. All are open and have `agbotah` requested; do not merge without the independent approval and required gate.
2. Continue ACC-03 caller/replay and ACC-04 settlement acceptance on current `main`; extend crash-recovery, malformed provider evidence and cross-account tests where existing contracts show gaps. Do not merge the stale #803/#805 branches.
3. Review TEL-01 diagnostic/path evidence against sanitized synthetic fixtures; do not equate missing telemetry with proof of settlement or non-settlement.
4. Keep ACC-02 and cTrader history-boundary semantics evidence-gated; #983 only prevents false completeness and does not prove the provider cursor boundary. Do not use live broker reads unless their precise read-only authority is explicit.
5. Keep all deployment and financial mutations behind the separate owner-controlled maintenance closeout.
6. Historical public Git objects, cached views, forks and third-party copies remain outside PR #980's current-tree scope. SEC-03 requires separate destructive-change authorization; no force-push or history rewrite has occurred.
