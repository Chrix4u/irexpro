# iRexPro Execution Checkpoint — Public-safe

**Last updated:** 2026-12-04
**Repository:** `Chrix4u/irexpro` (`main`)

This checkpoint records engineering state only. Broker statements, account identifiers, transaction rows, exact financial exposure, customer records, production logs, secrets and owner-specific research outputs must remain outside this public repository in owner-controlled private storage.

## Recent verified source milestones

- PR #974 merged: missing or incomplete provider close evidence remains `RECONCILIATION_PENDING`; it does not create a terminal close or downstream order/allocation side effects. Post-merge reconciliation and caller tests plus the API build passed.
- PR #976 merged: the post-merge verification and execution checkpoint were recorded. Its exact-head required CI gate passed; optional checks were explicitly skipped.
- ACC-01 source hardening is on review PR #979 (`audit/acc01-position-identity-acceptance-20261204`, head `c3e357dcd96edb9adb2827ddc2bf8659d6ae0db9`). It rejects zero and non-canonical cTrader identifier strings and extends owner/connection, entry-attribution and exact-economics tests. Local verification passed: seven Jest suites / 245 tests, focused ESLint, full API build and `git diff --check`. Independent review and exact-head hosted CI remain outstanding.

## Public repository data hygiene — current-tree sanitization candidate

- A dedicated security branch removes owner-specific research and broker-readiness reports from the current public tree, replaces the broker statement fixture with fabricated synthetic rows, and removes a statement-specific analyzer that depended on the owner dataset. Related model-research test fixtures now use fabricated values/timestamps while preserving their tested price geometry and classifications.
- Generic research and broker documentation policies remain in `docs/research/README.md` and `docs/brokers/README.md`; incident and reconciliation runbooks now describe evidence requirements without account-specific findings. CI no longer executes the account-specific historical report test.
- The removed report/statement artifacts are preserved in a VPS root-only archive; this is a source-tree cleanup candidate and requires independent review and CI before merge.
- Earlier public Git commits are unchanged. The sanitizer does not remove old Git objects, GitHub cached views, forks or third-party copies. History rewrite/cache coordination remains a separate, explicitly authorized destructive task (SEC-03); no force-push was performed.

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

1. Complete independent review and exact-head CI for PR #979; merge only after the required gate and independent approval pass.
2. Continue ACC-03 and TEL-01 on current `main`, adding regression coverage for partial-fill replay, duplicate/out-of-order provider events, crash recovery and account isolation.
3. Keep ACC-02 and BRK-03 evidence-gated; do not use live broker reads unless their precise read-only authority is explicit.
4. Keep all deployment and financial mutations behind the separate owner-controlled maintenance closeout.
5. Audit historical public documentation and repository history for owner-private analytical material. Current-tree sanitization alone does not erase content already present in earlier public Git commits.
