# iRexPro execution backlog

Public-safe engineering checkpoint. Do not commit broker statements, customer information, credentials, account identifiers, exact financial exposure, production logs or sensitive operational evidence. Keep private verification evidence in authorized storage.

## Execution contract

- Work on one independently reviewable vertical slice at a time, then immediately pick the next unblocked task within the active session.
- GitHub is the source of truth. Use review branches, CI, test evidence and versioned artifacts; deploy only verified runtime artifacts after required operator and quiescence checks.
- Never infer settlement, fabricate provider IDs, bypass risk or authorization controls, or mark an item complete without evidence.
- Separate research, paper/DEMO testing, and production or LIVE changes. No automatic promotion or execution authorization from this backlog.
- At each checkpoint record commit/PR, tests, remaining blockers, next task and runtime verification status. Do not publish private diagnostics.

## P0 — Broker accounting and execution integrity

- [ ] ACC-01 Review merged #822 identity correction against existing reconciliation and partial-fill contracts; verify unique durable entry identity, opposite side, native position, account scope, exact decimals and ambiguity refusal.
- [ ] ACC-02 Diagnose closed-trade statement discrepancies using authorized read-only comparison of economic fields and timestamp precision; classify price, quantity, identity, time or P&L mismatch; record sanitized findings. Do not rewrite ledger from statement alone.
- [ ] ACC-03 Review #803 and #805 for overlap with #822; integrate only compatible evidence-backed corrections after independent review; cover idempotency, partial fills, reconnect, duplicate/out-of-order events, crash recovery and cross-account isolation.
- [ ] ACC-04 Reconcile outstanding orders only with authentic provider evidence; unresolved/ambiguous evidence remains pending. Prove settlement totals, fees, swaps and realized P&L across API/database/UI.
- [ ] ACC-05 Test migrations on representative non-production PostgreSQL, rollback and recovery; require CI, operator review, deployment guard and post-release reconciliation checks.
- [x] ACC-06 Enforce provider-evidenced close completeness: missing/incomplete close deals remain RECONCILIATION_PENDING, do not emit TRADE_CLOSED or release allocations, and do not converge linked orders. Verified by #974 merge `d1c37b8e` plus post-merge 81/81 reconciliation tests, 79/79 caller tests and API build; historical evidence exceptions and deployment remain separate open gates.
- [ ] TEL-01 Review #821 read-only diagnostic; validate closure/path evidence coverage in authorized non-production environment; distinguish missing telemetry from missing settlement. Add regression fixtures, including partial/absent paths and native ID mismatch.
- [ ] EXEC-01 Review order lifecycle, retries, timeouts, duplicate prevention, provider disconnect and stale quotes. Validate independent DEMO/LIVE session isolation without expanding execution authority.

## P1 — Research and model governance

- [ ] RES-01 Review stacked #810/#818 and CI-only #819 against current main; identify duplicate tests, rebase safely, document gate semantics and counterfactuals without changing live admission.
- [ ] RES-02 Review #811/#812/#813 expert observation provenance, offline evaluation, integration and leakage prevention. Verify reproducible chronological splits, costs and uncertainty.
- [ ] RES-03 Build offline evaluation datasets from authorized historical evidence: entry decisions, exit paths, realized P&L, fees, maximum favorable/adverse excursion, missingness. Hold out independent time windows.
- [ ] RES-04 Compare session and position profit-protection hypotheses offline against unchanged baseline, including missed winners, loss tails, transaction costs, drawdown and sample uncertainty. Do not activate unvalidated policy.
- [ ] RES-05 Review model registry, versions, data quality, promotion tests, drift detection, rollback and operator-visible provenance.

## P1 — Platform modules

- [ ] BRO-01 Audit direct broker OAuth, account selection, refresh/revocation, broker capabilities, precision, health and reconnect; test sandbox contracts and credential isolation. Review optional connectors separately against infrastructure cost and support constraints.
- [ ] API-01 Audit authentication, RBAC, tenant isolation, request schemas, idempotency, rate limiting, audit logs, API pagination, error semantics and contract tests.
- [ ] DB-01 Audit migrations, transaction invariants, indexes, backup/restore, retention and account-scoped queries; test representative concurrent workflows.
- [ ] WEB-01 Review responsive trading dashboard, broker connection state, accessible charts, recent activity, clear order/position states and consistent equity/P&L display. Validate with API fixtures and browser E2E; do not display simulated values as actual.
- [ ] WEB-02 Review account/settings, risk configuration display, confirmation flows, session state, error recovery, keyboard navigation, contrast and mobile layouts.
- [ ] MOB-01 Inventory existing native Android/iOS clients and supported scope. Implement or repair approved screens using secure token storage, typed APIs, accessible navigation, compact cards, reliable reconnect and store-ready builds; test on device before release.
- [ ] DESK-01 Inventory desktop client and supported broker integrations; verify packaging, update signing, session security, telemetry and explicit supported-platform boundaries.
- [ ] BILL-01 Audit subscriptions/performance-fee accounting, currency display, payout provider integration and authorization; test duplicate notifications, reversals and ledger invariants in sandbox.
- [ ] ADMIN-01 Review operator dashboards, access controls, audit trails, support workflows, privacy, incident runbooks and rollback procedures.

## P1 — Delivery and production readiness

- [ ] OPS-01 Review #809 GitHub-first runtime consolidation pilot; inventory builds/releases and preserve uncommitted work before cleanup. Never remove active or rollback artifacts.
- [ ] OPS-02 Validate CI required checks, secret scanning, dependency lock integrity, SBOM, static analysis, build reproducibility, migrations and automated smoke tests.
- [ ] OPS-03 Verify immutable versioned artifacts, staging rehearsal, backup/rollback, guarded release approval, runtime revision and health checks; retain minimal runtime-only VPS footprint.
- [ ] SEC-01 Review authorization boundaries, encryption, token redaction, dependency remediation, audit retention and least privilege.
- [ ] QA-01 Maintain regression matrix across backend, database, web, mobile and desktop as applicable; include accessibility, load, fault injection and recovery.
- [ ] DOC-01 Maintain architecture, setup, support guides, data dictionary, operational runbooks, release notes and this checkpoint.

## Checkpoint — 2026-11-26

- Source baseline: main merge commit dd9fe50e41e1af79bab88a72aad90e84b84a42bb; #822 merged and required CI succeeded. Runtime deployment and reconciliation completion are not established by merge status.
- #821 is a draft with successful reported CI checks; diagnostic runtime evidence remains outstanding.
- #803/#805/#809/#810/#811/#812/#813/#818/#819 remain review candidates, not deployed changes.
- Current active task: ACC-02, then ACC-01/ACC-03 and TEL-01; proceed with independent documentation, tests and review while runtime work is blocked.
- Completion gate: exact evidence-based reconciliation, passing tests, appropriate authorization and verified runtime state. No production changes from this documentation.

### Integration checkpoint — after #823

- #823 merged after seven successful reported CI checks; backlog now on main (`ed5749fd`).
- ACC-01/ACC-03 source comparison: #803 and #805 predate the ownership-bound FILLED entry proof reused by #822. Review requirements recorded in [#803](https://github.com/Chrix4u/irexpro/pull/803#issuecomment-7192471120) and [#805](https://github.com/Chrix4u/irexpro/pull/805#issuecomment-7192471816). Integration and regression validation remain open.
- TEL-01: #821 SQL reviewed statically; runtime verification and tenant-scope review remain open.
- Next: build an independently reviewed integration candidate against main, preserving #822, then validate with synthetic and non-production fixtures. ACC-02 remains unresolved; do not infer missing financial evidence or bypass release gates.

## Detailed module delivery matrix — repository inventory 2026-11-26

All items below are open engineering work unless explicitly supported by a linked passing test and applicable runtime evidence. This is a source-directory inventory, not a claim that the corresponding feature works. Parent workstreams above remain open until their dependent subtasks and acceptance criteria are verified. P0 denotes integrity/security or release blockers; P1 denotes core product delivery; P2 denotes non-blocking polish or conditional platform scope.

### Identity, customer lifecycle and security — auth, users, audit

- [ ] P0 IAM-01: Audit sign-in, registration, verification, reset and appeal API contracts; verify token expiry, refresh rotation/revocation, password hashing, throttling, enumeration resistance and negative tests.
- [ ] P0 IAM-02: Verify user/broker connection ownership at query, service, controller and websocket boundaries; add cross-tenant and unauthorized role regression tests.
- [ ] P1 IAM-03: Verify profile, KYC/identity status (where required), security settings, account recovery and administrative decisions; add schema constraints, API contracts, web/mobile UI states and E2E tests.
- [ ] P0 IAM-04: Verify audit log redaction, actor attribution, correlation IDs, access scope and retention; test that credentials and financial identifiers are not leaked into public logs.
- [ ] P1 IAM-05: Document authentication, recovery, privacy and support workflows; verify user-visible errors and release smoke tests.

### Broker and account management — broker, broker-reconciliation, live-account, admin-live-account

- [ ] P0 BRK-01: Inventory supported broker adapters and capability matrix; test direct OAuth token lifecycle, callback validation, account selection and separate DEMO/LIVE mapping against sandbox fixtures.
- [ ] P0 BRK-02: Verify connection ownership, currency, account-mode, provider identity and precision handling; add fixtures for reconnects and multiple connections without cross-account state leakage.
- [ ] P0 BRK-03: Validate read-only position/order/deal synchronization, pagination, stale snapshots, duplicate provider events, and missing or ambiguous evidence; retain pending states where proof is insufficient. cTrader `getClosedTrades()` still has an ascending-timestamp cursor assumption; draft #841 is 184 commits behind main and its proposed subdivision depends on unverified inclusive time-bound semantics. Rework from current main only after authorized non-mutating DEMO contract verification.
- [ ] P0 BRK-04: Review administrative account controls and authorization with negative tests; verify that the web/mobile account view accurately reflects the selected connection and actual provider state.
- [ ] P1 BRK-05: Document broker prerequisites, account selection, provider limits, supported features and sandbox verification evidence; no new paid infrastructure or live execution authority implied.

### Order lifecycle and accounting — execution, trading, reconciliation, execution-authority, execution-control, risk

- [ ] P0 EXE-02: Audit order/trade state transitions, idempotency keys, transactional uniqueness, partial fills, cancellation and broker response normalization with synthetic events.
- [ ] P0 EXE-03: Integrate ACC-01/03 without losing #822 proof; verify duplicate/mismatched identity rejection and exact economic comparisons in both recovery paths. Re-run targeted and PostgreSQL concurrency tests.
- [ ] P0 EXE-04: Verify fee, swap, realized/unrealized P&L, lot/volume and currency conventions across database, API, web and mobile using authoritative fixture totals.
- [ ] P0 EXE-05: Verify start/stop, session isolation, operator authority, exposure and fail-closed invariants using simulated broker fixtures; no expansion of approved real-money authority.
- [ ] P0 EXE-06: Audit uncertain-order recovery, stale market snapshots, retries, disconnect and process restart; confirm no duplicate submissions or fabricated provider identifiers.
- [ ] P0 EXE-07: Validate API order/history/portfolio pagination, consistent lifecycle labels and reconciliation warnings; test missing and partial evidence across web/mobile clients.
- [ ] P0 EXE-08: Verify risk-policy boundaries, configuration validation, concurrency and auditability with non-production tests; document rollback and fail-safe behavior.
- [ ] P0 EXE-09: Verify migration and rollback compatibility, ledger evidence integrity and release gates; require authorized post-release checks before declaring settlement complete.

### Market data, events and realtime — market-data, realtime, events, metrics, notifications

- [ ] P1 DAT-01: Inventory streaming/REST sources, market clocks, instrument mapping, timeframes and timestamp conventions; test delayed, duplicate, incomplete and out-of-order samples.
- [ ] P1 DAT-02: Audit storage retention, deduplication, indexing, provider reconnect and backfill coverage; verify freshness indicators and explicit unavailable-data state.
- [ ] P1 DAT-03: Validate event/websocket authentication, subscription isolation, reconnect replay and rate limiting; test consistent dashboard updates and visible stale-state warnings.
- [ ] P1 DAT-04: Audit notification delivery, preferences, authorization, retries, idempotency and failure reporting; add API/client and background-delivery tests without production sends.
- [ ] P1 DAT-05: Verify health and metrics endpoints, bounded labels, monitoring thresholds and sensitive-data redaction; document data source status and recovery.

### AI research — ai, ai-engine-client, strategy, services/ai-engine

- [ ] P1 ML-01: Inventory model artifacts, features, data lineage, registry and strategy versions; validate data provenance and feature-time boundaries.
- [ ] P1 ML-02: Verify API-to-engine schema, timeout, version mismatch and unavailable-model handling using deterministic non-production fixtures.
- [ ] P1 ML-03: Review existing research branches and independent expert observations; preserve attribution and distinguish exploratory from qualified evidence.
- [ ] P1 ML-04: Evaluate historical candidate models offline using chronological holdouts, transaction costs, calibration, drawdown and uncertainty; report failed as well as successful candidates.
- [ ] P1 ML-05: Assess path telemetry completeness before evaluating profit-retention hypotheses; do not infer intratrade peaks from closed statements.
- [ ] P1 ML-06: Verify research reproducibility, deterministic seeds where applicable, dependency locks, artifact integrity, model provenance and reviewable reports.
- [ ] P1 ML-07: Review existing promotion governance and rollback evidence; keep new research separate from authorized execution. Verify no accidental model activation from CI.

### Billing, subscriptions and global configuration — payments, subscriptions, performance-billing, performance-fees, global-config

- [ ] P0 PAY-01: Audit monetary types, currency conversion boundaries, subscription state, fee calculations and exact ledger totals using synthetic fixtures.
- [ ] P0 PAY-02: Verify provider callback signature, replay prevention, duplicate handling, authorization, idempotent reversal/refund and failure states in sandbox.
- [ ] P1 PAY-03: Review billing invoices, payment history, subscription plans and status across API/web/mobile/admin; never show a pending or failed payment as settled.
- [ ] P1 PAY-04: Validate global configuration schemas, restricted edit permissions, versioning, auditability and rollback; test configuration defaults and environment separation.
- [ ] P1 PAY-05: Document provider setup, fees, payout limitations, reconciliation and customer-support flows; retain sensitive configuration outside GitHub.

### Web portal — apps/web

- [ ] P1 UI-01: Inventory all routes (landing, login/register, verification/recovery, dashboard, AI, market, trading, portfolio, strategy lab, onboarding, live account, payments, profile, security, settings); verify route/auth and API contract coverage.
- [ ] P1 UI-02: Standardize responsive shell, compact navigation groups, accessible typography, clean cards, spacing, consistent loading/empty/error states and keyboard support.
- [ ] P1 UI-03: Verify charts, timeframes, pan/zoom, quote timestamps, scanning/session status and distinction between broker-confirmed data and predictions; test responsive layouts.
- [ ] P0 UI-04: Verify order history, realized versus unrealized P&L, position/account currency, fees, pending status and reconciliation warnings against shared deterministic fixtures.
- [ ] P1 UI-05: Verify account settings, broker selection, onboarding, authentication, security and billing flows with role-based browser E2E.
- [ ] P1 UI-06: Run browser E2E across supported viewports, accessibility and performance checks; document screenshots, build artifact and deployment smoke-test evidence.

### Admin portal — apps/admin, admin-system

- [ ] P0 ADM-02: Inventory admin routes and API endpoints; enforce operator role and permission boundaries, including deny-by-default and audit tests.
- [ ] P1 ADM-03: Verify customer, broker status, subscription/payment, configuration, incident and reconciliation read views against API fixtures.
- [ ] P1 ADM-04: Standardize accessible desktop/mobile layouts, search, pagination, filter states, error handling and safe confirmation flows.
- [ ] P0 ADM-05: Verify privileged action attribution, redaction, safe exports and separation of administrative versus customer credentials; run admin E2E and release smoke tests.

### Native mobile — apps/mobile

- [ ] P1 MOB-02: Inventory React Native/Expo screens and shared API client contracts; verify Android/iOS feature coverage and document unsupported functions.
- [ ] P0 MOB-03: Test secure token storage, logout/revocation, tenant/account switching, network recovery and sensitive-data handling.
- [ ] P1 MOB-04: Refine compact native screens: clear cards, readable metrics, bottom navigation, safe-area handling, accessibility and useful empty/loading states.
- [ ] P1 MOB-05: Verify dashboard, trading/history, broker/account, notification and settings flows using mocked API and on-device testing; clearly indicate stale or offline data.
- [ ] P1 MOB-06: Verify mobile-ci and mobile-apk workflows, environment config, signed release artifacts, installation, upgrade and rollback on supported test devices; distinguish Android build from iOS distribution readiness.

### Desktop and connectors — services/mt5-connector

- [ ] P1 DESK-02: Confirm the existing Windows connector scope; do not claim a separate native desktop trading app exists without source evidence.
- [ ] P1 DESK-03: Audit local connector authentication, secure configuration, connection status, errors, recovery, logging and supported operating systems using simulated connections.
- [ ] P1 DESK-04: Verify Windows packaging/signing, installation, upgrade and uninstall in test environments; document that always-on hosting requirements are distinct from direct broker OAuth.
- [ ] P2 DESK-05: Clarify native desktop client versus optional connector scope before introducing a separate application or additional infrastructure.

### Shared client, database and delivery

- [ ] P0 SHARED-01: Verify packages/api-client and packages/types against backend DTOs, error contracts, money/precision conventions, account-mode and pagination; add compatibility tests across consumers.
- [ ] P0 DB-02: Inventory PostgreSQL schema/migrations, foreign keys, uniqueness and ownership constraints; test upgrade from supported releases, concurrent transactions and backup/restore with synthetic data.
- [ ] P0 DB-03: Review migration safety, least-privilege credentials, recovery and retention; confirm restored database integrity and record release/rollback rehearsal evidence.
- [ ] P0 REL-01: Inventory CI triggers and required checks for API, engine, web, admin, mobile, connector, database and security; ensure targeted regressions actually execute on affected paths.
- [ ] P0 REL-02: Audit GitHub Actions pinning, checkout credentials, permissions, dependency locks, SBOMs, artifact provenance and publication controls; do not weaken gates to make builds pass.
- [ ] P0 REL-03: Verify versioned release artifact manifest, checksums, migration compatibility, staging rehearsal, operator review and deployment guard before any runtime change.
- [ ] P0 REL-04: Inventory authorized VPS runtime directories and rollback references read-only; preserve uncommitted work in the correct repository after secret review, and remove obsolete artifacts only after explicit safety verification.
- [ ] P1 REL-05: Verify service health, runtime commit identity, logs/alerts, backup checks, rollback and non-trading smoke tests; document actual verification evidence.
- [ ] P1 QA-02: Maintain a module-by-module acceptance matrix with test IDs, PR/commit, artifact digest, environment, runtime evidence and open blockers. Mark source implementation, CI and deployment separately.
- [ ] P1 DOC-02: Maintain architecture, installation, operator runbooks, API documentation, customer help, accessibility and incident recovery; update checkpoint before ending each active work session.

### Checkpoint — source update after #825

- #824 merged (`a4f83b209`), recording compatibility review.
- #825 merged (`47f60698`) after eleven reported successful checks (full API lint audit skipped). ACC-02 verifier now requires an explicit broker connection and applies a shared UTC window to both queries. Actual settlement discrepancies remain unresolved; no production record was changed.
- #821 synthetic PostgreSQL test passed on an earlier candidate; current draft requires fresh CI following explicit checkout credential-privacy correction (`ae7abc5c`). Do not represent the corrected revision as passing until results are available.
- Next actionable: verify #821 CI and review its synthetic fixture/SQL, then proceed to ACC-01/03 compatibility integration on current main. Account-specific runtime checks require an authorized connection and appropriate read-only access.
- Scope audit: eight top-level application/service/package directories identified; native mobile and Windows connector source exist, standalone desktop application not verified.
- Repository is currently public. Keep backlog sanitized; do not publish private evidence or change repository visibility without explicit review of access, CI and cost implications.

### Latest active-session checkpoint

- #821 current head `69e13e12`: synthetic PostgreSQL, tracked source scan and dependency checks reported success; required CI and CodeQL still pending after the container digest was pinned. No runtime diagnostic executed.
- #827 current head `e268f56b`: added aggregate-only economic mismatch classification and synthetic regression coverage; CI running. Exact matching, ambiguity refusal and reconciliation status remain unchanged.
- Resume: verify #821, #826 and #827 at their latest heads; merge only after required CI and review gates pass. Then perform ACC-02 authorized read-only verification or proceed with ACC-01/03 independent integration review if that access is blocked. No deployment or financial mutation occurred.

### Checkpoint — accounting and diagnostic integration

- #826 merged (`23a54514`): 91-task module delivery matrix on main after seven successful checks.
- #821 merged (`ee8d6479`): all eight checks passed, including synthetic PostgreSQL regression and security checks.
- #827 merged (`392d745c`): eleven executed checks passed; optional full API lint skipped. Aggregate single-field diagnostics are not settlement proof.
- GitHub compare against `392d745c` verified that the #803 and #805 head commits are already ancestors of main (43 and 18 commits behind, zero ahead). Main contains the fill-evidence entity, hardening migration and newer verified-position-reference helper. Do not re-merge the stale branch heads simply because their original PRs remain open. ACC-01/03 acceptance tests and deployment verification remain outstanding; ancestry alone is not full correctness proof.
- #828 extends the synthetic diagnostic fixture to closed trades with complete, partial, absent and audit-only path evidence and pending settlement; CI required before merge.
- Read-only staging quiescence guard passed at this checkpoint. This is a time-specific prerequisite result, not release approval or proof of historical reconciliation; recheck immediately before any authorized release.
- Resume: verify #828 CI, review actual main integration and ledger regression results, then authorized read-only account-scoped reconciliation and release review. No production records or trading controls changed.

### Checkpoint — statement ingestion and identity tests

- #829 lint found formatting errors in the new test fixture; corrected in `f1c41b6`. PostgreSQL concurrency and four existing exit/protection regression checks passed on the preceding candidate; latest CI must pass before merge.
- #830 introduces strict direct ingestion of the supported USD UTC Deals CSV, validating exact total, timestamps, positive prices/lot sizes and section boundaries. Tests use synthetic values only; normalized CSV compatibility retained. No provider calls, settlement writes or runtime deployment.
- Next: verify #829 and #830 required CI and merge only after review. Continue ACC-01/03 acceptance and ACC-02 authorized read-only review; if runtime evidence remains inaccessible, work on independent platform acceptance tasks. Do not treat diagnostic matches as settlement authority.

### Checkpoint — direct statement ingestion and independent mobile work

- #830 merged (`59fa6087`) after eleven executed CI checks passed (full lint audit skipped). Native USD UTC Deals CSV input now validates the supported layout and exact net total; historical verification remains outstanding.
- #829 functional tests passed on `f1c41b6`; final lint annotation corrected in `b3a86f50`. Latest checkpoint overlap with #830 resolved in `2ce3488c`. Verify latest required CI and mergeability, not earlier check status.
- MOB-04/05: #831 implements a compact dashboard and explicit unavailable/checking/conflicting readiness display, discards superseded refresh responses and adds pure presentation tests. Current candidate `210d9fb7`; mobile CI and physical device verification remain outstanding. No server trading authorization changed.
- Resume: verify #829/#831 latest CI, account for unresolved historical reconciliation, then continue independent mobile/web acceptance and release review. No deployment performed.

### Checkpoint — verified accounting tests and mobile acceptance

- #829 merged (`82ec173f`) after 15 executed CI checks passed, including API tests/build and PostgreSQL concurrency; full API lint audit skipped. ACC-01 source contract regression verified, historical settlement/runtime validation remains open.
- #831 merged (`87a58926`) after nine CI checks passed, including native mobile typecheck/bundle and installable Android preview APK ([CI run](https://github.com/Chrix4u/irexpro/actions/runs/45842396552)). MOB-04/05 dashboard presentation correction verified in CI; physical-device verification remains open. APK is a preview build, not a store-certified release.
- #832 shared dialog accessibility candidate: scrollable content, bounded height, wrapping action buttons, busy-state semantics and reduced-motion support. Mobile CI pending. Test on small Android/iOS screens, landscape and enlarged system text; verify long details scroll, buttons remain reachable, busy dialogs cannot be dismissed, and reduced motion disables transition. Do not mark on-device acceptance complete without evidence.
- Resume: verify #832 latest CI; continue MOB-04/05 and MOB-03 acceptance. Historical statement reconciliation and release authorization remain outstanding; no financial record or trading authority changes, and no VPS deployment in this session.

### Reconciliation recovery checkpoint — 2026-11-26

- [ ] P0 ACC-06: Review #841 complete-history retrieval. CI passed; verify inclusive time bounds with authorized non-mutating DEMO provider evidence before any runtime use. Incomplete/ambiguous history must remain unproven.
- [ ] P0 ACC-07: Review #842 per-run diagnostic counts. Confirm reason taxonomy, selected-candidate accounting, no change in proof or execution authority, and regression results.
- [ ] P0 ADMIN-02: Integrate scoped read-only latest-run diagnostics in Admin Live Operations; verify authorization, connection isolation, invalid metadata, legacy/missing runs, and independent panel failure handling.
- [ ] P0 ADMIN-03: Design operator-triggered read-only broker-versus-statement comparison; distinguish financial evidence from settlement authorization, ensure explicit account scope, private evidence handling, and bounded execution. Do not trigger the existing execution-capable worker from the diagnostic UI.
- [ ] P0 OPS-04: Review a separate evidence-based maintenance-lock design for current exposure versus historical journal drift, without weakening existing release checks; require independent review and guarded staging validation.
- [ ] P0 ACC-08: Verify authenticated DEMO reconciliation outcomes and the dashboard with the deployed exact revision before marking the incident resolved.

Next: finish CI/review of diagnostics and UI, then the read-only statement comparison slice. Runtime and account-specific verification remain open. No financial records or release safeguards were modified by this checkpoint.

### Reconciliation incident execution checkpoint — 2026-11-26

- ACC-07 and ADMIN-02: #842/#843 merged and deployed as part of `b70ba5bb` ([successful guarded deployment](https://github.com/Chrix4u/irexpro/actions/runs/45906916326)). Operator confirmed that the diagnostics panel renders and reports recovery failures. Authenticated settlement acceptance remains open.
- ADMIN-03: #844/#845 merged and deployed; browser-only statement arithmetic works in operator UAT. This is not broker-versus-ledger comparison or settlement evidence; account-scoped comparison remains outstanding.
- ACC-08: Operator UAT showed generic local-economic proof rejection and historical recovery exceptions. #847 splits these into precise local-premise and exception-stage codes without altering settlement predicates. Initial stage-only candidate CI passed; latest expanded candidate requires fresh CI, guarded deployment and operator verification. No private statement rows or account IDs are included here.
- Next: use the specific failure category to obtain authorized, account-scoped source evidence; establish root cause, test an independently reviewed remedy against synthetic regression cases, and verify unresolved counts and financial invariants. Do not infer a settlement from an arithmetic match or bulk-clear warnings. ACC-06 remains gated by provider contract validation. Do not deploy another diagnostic slice merely to accumulate features.

### Closure integrity and reporting checkpoint — 2026-11-27

- #849 test/docs regression merged and deployed in `b9b3d296`; #851 recorded-close presentation merged at `2f59fc74`, guarded release pending at checkpoint.
- Reporting candidate: closed history retains all rows, but financial aggregates and outcome counts require the same complete settlement cohort (gross P&L, commission, swap, exit price and currency). Unknown all-incomplete aggregate remains null. Existing gross outcome filters and gross profit-factor convention are unchanged. Added mocked-query regression and disposable PostgreSQL test; fresh CI and guarded release review required. No financial writes or trading control changes.
- P0 ACC-09: independently review #850 snapshot validation across shared reader consumers, especially close/SL/TP paths; distinguish uncertain provider position status from proven terminal closure. Do not treat absence alone as full close evidence.
- P0 ACC-10: authorized account-scoped close provenance review; correlate opening/closing native IDs, dispatch audit and provider execution time, distinguish local observation versus broker execution; produce historical correction proposal for independent accounting review. Actual records remain unverified. No raw private IDs in public repository.
- P0 ACC-11: prove complete lifecycle with synthetic and authorized DEMO evidence; verify no duplicate fills, no artificial warning clearance, no missing fees treated as zero, accurate timestamps and broker history agreement. Do not certify LIVE from CI alone.
- Resume: verify reporting CI, review #850 independently, and obtain original internal audit evidence for the premature closure incident. Do not widen timestamp tolerances as a substitute for proof.


### Consolidated reconciliation candidate — 2026-11-27

- Integrate the source changes from #850, #852–#856 into a single review candidate based on main. Reporting changes retain the stacked #852–#854 implementation; adapter changes were checked against unchanged main file blobs; #855/#856 contain their CI formatting corrections.
- Individual reporting browser checks and prior #850/#852 CI passed; #855/#856 rerun and integrated CI remain pending. Require whole-candidate API build, tests, PostgreSQL integration, browser checks, review and guarded deployment before release.
- ACC-02/ACC-04 remain open. No historical records have been corrected by this integration. Native broker evidence, close-time provenance, historical deal completeness (#841/#848), and protective-order causality remain outstanding. Do not replay uncertain orders or change LIVE authorization.
- Next: review integrated CI, address failures, validate authorized read-only broker evidence and release prerequisites. No deployment or runtime mutation from this candidate.


### Outcome-filter consistency follow-up

- #857 passed all applicable checks; #858/#859 passed their narrower triggered checks. Apply the same stored-field completeness predicate to WIN/LOSS/FLAT report filters as to the financial summary, while ALL retains unresolved rows. Preserve gross P&L classification rather than silently switching to net outcomes. Add SQL fixture and query-level regressions for incomplete winning, losing, flat and blank-currency records.
- Recheck combined API/DB/UI CI on this review candidate. Historical financial evidence and guarded release authorization remain outstanding; no runtime or broker mutation.


### Integrated candidate verification checkpoint

- Original #857 revision `6d392368` passed all 20 executed checks, including required CI, PostgreSQL, API build and nine browser viewports. #858 and #860 passed their narrower checks, not full combined API/DB verification.
- Incorporate the disjoint #858 diagnostic split and #860 outcome-filter/blank-currency correction into #857 itself. Require a fresh exact-head main-target CI run; do not treat prior green checks as evidence for the new revision.
- Keep #859/#841 history-boundary change separate until the authenticated read-only DEMO contract is established. No historical settlement has been proven or repaired by this integration. Independent review, release gate and quiescence remain required.


### Native identity recovery checkpoint

- Aged DEMO recovery previously lacked the authenticated entry-order fallback already used by the recent settlement path. #861 adds the bounded read-only fallback, explicit unresolved-identity outcome and order-details account/order validation. Regression tests distinguish stored linkage, distinct broker-returned position ID and missing evidence; mismatch continues to fail closed.
- Retarget #861 to main for full integrated CI, preserving #857 as the prior independently green candidate. Do not merge both independently. #841/#859 remain separate pending authenticated history-boundary evidence.
- Source changes do not establish provider availability, settle historical records or authorize execution. Require exact-revision CI and independent review, then operator-gated deployment and account-scoped evidence.


### P0 native position regression — opening record identity

- Source comparison proves the Nov 24 identifier separation (02614a97) changed the mapped provider order ID from the legacy position ID to the native ORDER ID, but the OPEN trade transition kept copying only that ID. The persisted order already holds providerPositionId, so the trade row lost the separate position reference even though downstream position readers prefer externalPositionId.
- Correct the OPEN transition to persist the already-recorded provider position ID in the same existing status CAS when available; preserve the legacy absent-ID behavior. Add distinct-ID and absent-ID regressions. No broker request, authority, risk, or historical-record repair is introduced by this patch.
- Require CI and independent review. Account-scoped operational evidence remains necessary to establish actual affected records and to verify new valuation and closure behavior. Existing historical rows require separately verified native linkage, not blanket ID copying.


### Consolidated regression release candidate — 2026-11-27

- Combine #866 responsive cards, #867 informational quote refresh, #868 native OPEN trade position identity, and #869 recent settlement recovery into one candidate based on aea3d637. The four source change sets occupy distinct files. Preserve individual reviewed-source blobs, except #869 lint formatting corrections and this checkpoint.
- Individual #866/#867/#868 required checks passed; #869 API tests passed but formatting prevented its build. Require full exact-head integrated API/DB/UI CI and independent review before merge. Do not merge the component PRs separately after integration.
- Latest runtime guard still reports active sessions and recent uncertain broker orders. No release or financial record change performed. No authority or risk gate relaxation. Independent review and quiescent guarded deployment required. Operator UAT supplied a broker-confirmed close with missing app economics; no private broker identifiers or account figures in this public repository. Verify scoped native evidence, financial fields, separate provider and observation timestamps, and new lifecycle telemetry before incident closure.

### Post-release offline verification checkpoint — 2026-11-27

- #870 independently reviewed and merged at 30cfdff1. All 20 applicable PR checks passed; exact-main release gate passed. Guarded staging deployment run 46068443703 attempt 2 succeeded; runtime exact SHA and API/public login health verified. Runtime guard subsequently passed. This does not prove affected account settlements or LIVE readiness.
- Add a mocked multi-symbol display regression covering distinct native positions, shared-symbol quote deduplication, independent broker P&L (including observed zero), sequential cold-cache recovery, and absence of new orders. Fresh CI pending. Test-only change, no execution or ledger mutation.
- Continue ACC-06/ACC-10/ACC-11: independently verify complete native history boundaries and scoped settlement provenance; keep unresolved historical records explicit. Market-closed testing uses synthetic fixtures; real broker lifecycle acceptance remains open until controlled DEMO verification. Do not promote LIVE on offline evidence alone.

### Offline settlement and valuation follow-up

- #872 exact corrected head 5d7da488 passed all 13 applicable checks. #873 exact head 2b85fb87 API tests passed, formatting check failed; correct the two reported wraps and integrate the disjoint changes into one candidate. Require fresh CI and independent accounting review, not direct deployment.
- Add settlement regressions for preserving observation time while auditing the actual broker close timestamp, and for not inventing peak/trough/giveback without samples. Existing duplicate-deal guards and full-profit-path test coverage remain in place. No tolerance, risk authority or order-attribution changes.
- ACC-06 remains blocked by authenticated read-only provider boundary evidence (#841/#848). Historical ledger repair and actual closure/valuation acceptance remain open; no actual records were mutated by offline work. Keep LIVE uncertified.

### Product delivery checkpoint — 2026-11-28

Keep this workstream separate from the V2 Challenger historical research track. No new trading authority, production model, risk or broker setting changes.

- #874 independently reviewed and deployed at ce447f47; exact release and public-route UAT smoke succeeded (46083292381, 46083691171). Subsequent runtime identity, health/live, health/ready, public login and unauthenticated route protection rechecked. These are operational checks, not proof of account reconciliation. #872/#873 are integrated components, not separate deployment candidates.
- ACC-04/08/10/11: #876 (8d9b2c05) fair keyset rotation for bounded DEMO-only late settlement recovery, 16 applicable checks passed. Independent review and guarded release outstanding. Verify actual provider-native entry/exit identity, full fee/swap settlement, no duplicate fills, actual vs observed close time and sample-derived peak/MAE/giveback. No blanket historical correction. #841/#859 remain separate pending authenticated history-boundary evidence. Outcome filtering from #860 is already in deployed source; do not re-merge its stale stack.
- OPS-02/03: #875 (14f1017e) 12 checks passed, including isolated AlmaLinux 9 Node ABI smoke. Follow-up 2216ec74 adds binary-only hash-locked Python wheelhouse, network-isolated offline install, native imports and paper/scheduler-disabled AI health smoke. Hosted Python packaging job passed; whole revised PR CI still pending at checkpoint. #877 (1b68ccb0) integrates exact-revision binding and synthetic manifest corruption/mixed-revision tests; CI pending. Do not merge the two overlapping integration candidates independently. Both are candidate-only; no artifact-only production deployment is certified.
- OPS-03/REL-03: next: preinstall relocatable AI dependencies in hosted artifact, bind all component digests, verify ABI plus exact runtime/model/config compatibility, rehearse clean installation and rollback with disposable database, then obtain independent review and operator approval. Preserve existing release safety and avoid merging an infrastructure hold before an operational replacement is verified.
- REL-05: fresh public route health/auth checks pass. Manual workflow dispatch for backup rehearsal was refused by repository authorization; do not bypass that permission. Add a reviewable isolated rehearsal through existing PR CI trigger. Actual customer data restore and deployment rollback remain unverified.
- REL-04: prior worktree inventory identified unique local changes and unverified source/ignored content; no further removal authorized until source preservation is verified and destructive paths independently reviewed. Keep active runtime and essential backups. Do not publish local history or financial evidence.
- WEB-01/UI-03/04: verify active position quote freshness, native-position P&L/settlement, gross-vs-net report coverage and responsive browser acceptance. Real DEMO opening/closing/valuation acceptance requires market availability and authorized account evidence; synthetic fixtures remain useful but are not production proof.
- DOC-02: customer handover acceptance checklist in docs/runbooks/runtime-customer-handover.md. Distribution scope, supported installation target, release manifest, private configuration/model provenance, verified restoration/rollback and customer-specific acceptance must be complete before release labeling.

Continue the next unblocked item in the active session. All parent workstreams remain open until evidence supports completion.

### Integrated product candidate — 2026-11-28

- Consolidate exact reviewed-for-integration heads #876 8d9b2c05 (fair DEMO settlement), #879 7ebe554f (missing path telemetry), #880 e0f60a88 (unverified exposure UI), and #878 f0cc230e (handover/restore evidence). No intersecting component file paths. Independent release review and integration CI still required; individual checks are not combined-release approval. API/web compatibility must be checked together; prior Android failure was an external dependency rate limit, not a waived gate.
- Hosted packaging #877 29f64963: 14 applicable checks pass, bound-artifact compiled PostgreSQL migration and restore rehearsal verified all 82 migrations. #881 e58d1f94: 8 checks pass, synthetic pointer switch and rollback only. Keep these infrastructure changes separate from the product candidate until the complete artifact-only deployment path is independently verified; #875 is incorporated into #877.
- Do not merge component PRs separately after their integrated successor is approved. Do not merge or deploy the integration merely because source CI is green. Require independent review, an approved compatible delivery route, quiescence, exact release identity and post-release health. Actual broker lifecycle and historical settlement convergence require authorized DEMO evidence; no LIVE changes or model promotion.

### Operator decision — 2026-11-29: direct DEMO → LIVE qualification

- Customer-facing qualification path is broker-connected DEMO → LIVE; PAPER is optional diagnostic/research functionality, never a prerequisite or intermediate promotion stage. Do not remove historical paper records, weaken paper isolation, or automatically change the user's active execution mode.
- P0 DEMO-QUAL-01: verify the existing V1 deployed revision, current broker-account environment and eligibility, risk controls, market feed freshness, position ownership, order idempotency, reconciled net P&L, fees/swaps and stop/close lifecycle before the next DEMO session. Use authorized, non-mutating checks until explicit account execution authorization is present.
- P0 DEMO-QUAL-02: test the exact candidate revision/model/strategy on the real DEMO broker connection. Promotion evidence must be account-scoped, after-cost, representative, and bound to model, risk policy and release identity. No paper balance reset or paper session history required. Establish broker connectivity/authorization and execution eligibility separately for LIVE; preserve existing fail-closed LIVE gates and account-specific risk limits.
- P0 DEMO-QUAL-03: audit UI/API/certification paths for accidental mandatory paper prerequisites; add regressions where found, including rejection of paper/synthetic evidence as broker-DEMO certification, no cross-account authority inheritance, and no automatic LIVE activation. Explicit operator action remains required for LIVE activation.
- Market-open target is a readiness priority, not an automatic promotion deadline. SIG #885 remains research-only (missing confirmation runner, failed CI, corpus/holdout provenance issues). Do not promote V2 or change production model/risk gates on the basis of offline findings or a deadline. Product #882 and runtime #877 require combined reviewed delivery evidence and guarded deployment; no unverified deployment.

### UI stability and calibrated readiness gauge — operator follow-up

- Implemented on the product integration candidate: four-color numbered SVG dial (0, 20, 40, 60, 80, 100), actual model score pointer, separate scanner activity, and explicit distinction between visual bands and execution eligibility.
- Reserved scrollable space for live notices, model signal strip, readiness text, scanner copy, entry evidence and DEMO diagnostic text; stable numeric figures and responsive sizes. Long messages remain readable, not discarded.
- Added desktop/mobile Playwright regression for numbered dial and short/long text geometry. Require fresh exact-revision UI CI, visual acceptance and guarded release; no production deployment or trading-policy changes from these commits alone.

### Follow-up — restore readiness scanner tongue (2026-11-30)

- Restored the short green SVG sweep driven by the existing one-second scanner frame, independent of the actual score pointer and six calibration labels. Hidden when stopped or evidence is delayed; reduced-motion supported.
- Added active/stopped browser regression coverage. Require exact-head CI, normal guarded release and runtime health verification. Initial VPS guard detected active trading; do not restart or bypass it.

### Follow-up — simplified everyday AI Trader dashboard (2026-11-30)

- Prioritize broker controls, financial KPIs, readiness, performance, market chart and open/closed positions; preserve available and committed allocation. Technical model, research, scanner and execution diagnostics are collapsed by default, accessible on demand. Keep actionable errors, loss warnings, risk protections, real P&L and confirmation dialogs.
- Reserve stable positions/history/notice/status regions; remove hover card movement and decorative runtime sweep. Preserve numbered dial and green activity tongue. Add default-layout geometry regression and revise tests for opt-in details. Require fresh UI CI and verified runtime release; guard reports active sessions and open/pending trades at initial check. No automatic stop or exposure change.

**Owner clarification:** Recent Performance (gross gains/losses, costs, win rate, all-in losses, net P&L and chart), Open Positions (table/grid, prices, path metrics, costs, protection levels and close actions), Closed Trades and Recent AI Activity must remain visible by default. Keep both history panels side by side on desktop and stacked on mobile, with independently bounded scroll regions. Only technical model/research explanations are optional disclosures. Browser acceptance explicitly requires these four sections visible without expansion.

### Native M5 context recovery — 2026-11-30

- Add bounded native history recovery on incomplete account-scoped M5 continuity. Use 160 bars for recovery instead of 40, with per-source/instrument cooldown; retain the existing request schedule, independent quote lane, provenance and fail-closed execution checks. No synthetic prices or model/risk/authority changes.
- Local isolated collector suite: 38/38 passed at d8506dfe; require exact-head CI, independent review and guarded deployment before operational verification. Confirm actual provider history completeness without assuming requested count equals returned count.
- Stop geometry: #893 reproduces the LIVE sub-minimum executable stop scenarios; preserve original stop/target and mandatory protection. Next: audit pre-submission diagnostics and identical-snapshot DEMO/LIVE parity in test fixtures; distinguish ordinary risk rejections from data defects. Do not force trades or weaken capital limits. No production changes made.

### Integrated recovery and risk-evidence candidate — 2026-11-30

- Integrate exact CI-green source blobs from #894, #895 and #896 (includes #893). Disjoint file paths. Require fresh combined CI, independent review and quiescent release; do not separately merge overlapping candidates afterward.
- Read-only audit matched two rejected LIVE decisions to their original model candidates and stored intent protection prices; both model stop distances were exactly the configured minimum, but executable quote validation rejected shorter distances. Historical risk records do not preserve the executable quote; new evidence is prospective only. Do not re-anchor or widen LIVE protective levels or force execution on the basis of this audit.
- Continue account-scoped research on feature parity and model admission using contemporaneous evidence, not raw cross-session comparisons. Runtime release guard currently blocks restart on active sessions and open/pending trades; do not bypass. V2 remains a read-only observation engine with incomplete native M5 context; no broker-connected V2 execution comparison certified.

### Lot policy checkpoint — 2026-12-01 (PR #914)

- [x] Reconstruct independent volume constraints from persisted allocation evidence, add offline preview regression coverage.
- [x] Implement authenticated historical sizing diagnostics in API and both dashboard layouts; isolated tests passed (9 offline, 50 API, 3 UI); exact ownership query verified read-only.
- [x] Repair candidate formatting and the two deployable dependency advisories reported by CI; local VPS-scoped audit and frozen lockfile validation passed.
- [x] Verify provider-native expected-margin reads on the exact authorized DEMO account without submitting orders.
- [ ] Design and independently validate account-specific risk authority, version binding and consistent model/risk/portfolio/margin policy. Separate desired volume from maximum permitted risk; preserve existing daily-loss and drawdown controls unless explicitly revised and validated.
- [ ] Complete exact-head required CI, code review, full release gates and guarded deployment; no LIVE limit change or promotion from this checkpoint.

### Account-local policy proposal follow-up — PR #914

- [x] Add scoped, validated non-executable policy proposal persistence, API and dashboard editor; distinguish active versus proposed limits.
- [x] Expose recorded pre/post scheduler volume in historical sizing explanations; share existing daily-loss and exposure constants without changing their values.
- [x] Targeted tests: 65 API, 5 web, 9 offline preview; additional 11-test policy rerun passed.
- [ ] Full migration and exact-head CI verification, independent review, and guarded release.
- [ ] Implement and validate unified executable policy authority across scheduler, sizing, allocation, grant and dispatch boundaries; no active LIVE limit change in this proposal slice.

### Executable account risk policy candidate — PR #914

- [x] Implement revision-bound policy resolver and integrate scheduler, position sizing, allocation and final risk validation; preserve legacy limits absent approval.
- [x] Implement scoped proposal acknowledgement/review fingerprint, disabled-by-default privileged approval, new-session revision binding, and owner revocation API. Preserve existing provider/order/risk authority and independent safeguards.
- [x] Run overlapping targeted suites (75, 345, 18, 5 and 127 tests passed at intermediate checkpoints); synthetic fixtures are not broker certification.
- [ ] Independently review approval/revocation races and broker-native manual pending-order proof; verify final exact-head migration, full CI, web UAT and DEMO replay. Do not enable approval or alter existing LIVE positions before verified release and explicit owner-selected daily and currency-exposure limits.

- [x] Fix PAPER ledger lot display regression found in the nine-viewport web CI; preserve exact lot string and guard unbound diagnostic links. Seven targeted component tests passed. Rerun full required CI without weakening the failing browser assertion.

- [x] Add strict native cTrader position and pending-order counts to the policy review; refuse unverifiable account identity, unrecognized working orders and nonempty native reconciliation. Three targeted suites passed (237 tests). External manual broker activity after the observation and independent concurrency verification remain release-review considerations.


### OPS-03 / REL-03: exact predecessor schema upgrade rehearsal correction (2026-12-01)

- Main #915 candidate failed the hosted rehearsal on the restored predecessor schema before the appended migration was applied. Preserve exact-source provenance and the legacy CD hold; test the actual old-to-new migration, fresh-install ledger equivalence, upgraded backup restoration, old runtime rollback and candidate recovery in isolated hosted CI. Require the exact predecessor branch rehearsal before merging this correction. The production database, runtime and trading authority remain untouched.

### V1 LIVE native warning repair checkpoint — 2026-12-02

- [x] Independently authenticate the owner-scoped Pepperstone LIVE account and prove all seven CLOSED trades linked to eight historical warnings against six complete bounded native-history pages. Require unique full opening/closing deal evidence, exact economics, current USD account scope, no native exposure or working orders.
- [x] Implement default-dry-run warning-only repair in scripts/deployment/live-native-warning-repair.cjs; exact plan hash, private receipt before write, current credential/account scope, exact trade/warning row versions and advisory lock, transactional all-or-nothing warning updates. Fresh production reread and exact apply resolved 8/8 warning rows (7 POSITION_CLOSED_EXTERNALLY, 1 UNRESOLVED_EXECUTION_RESULT); zero broker writes, zero trade/order/fill/capital/P&L changes. Reconciliation status reread confirmed zero remaining OPEN LIVE warnings at 17:44 UTC. Private receipt retained on VPS; never publish native identifiers or receipts.
- [x] Remove unsafe blanket settlement-ledger suppression from #926; actual fee/settlement ledger is empty and cannot establish terminal identity. Reject zero order/position and nonpositive geometry in the stored-order bridge. Do not allow arbitrary equal SL/TP offsets within 1% to qualify as original protection; only storage-scale numeric differences are accepted.
- [ ] Add exact immutable submitted-relative-protection receipt bound to the filled native account/order/position and risk allocation; verify actual fill-relative SL/TP geometry. Implement complete native terminal-close convergence for future LIVE rows; the candidate conservatively defers LIVE closure from unproven best-effort history and must not be deployed without reviewed terminal proof and tests.
- [ ] Exact-head CI (including native-history and real PostgreSQL negative tests), Central CI isolated Node/pnpm/PG profile and resource admission, deployment rehearsal, maintenance and quiescence. Prior signed V1 main remains staged but not active. No trading authority or LIVE activation changed.

### V1 strict native terminal-close candidate — 2026-12-02 21:36 UTC

- [x] Add read-only exact cTrader LIVE terminal proof for one explicit native position ID, one complete opening and one complete full close deal, exact account currency, positive native IDs, full volume/side/symbol/entry-price/fees/swap/time proof, bounded complete history and a fresh raw reconciliation snapshot. Reject duplicate, incomplete, partial, foreign, or still-open evidence. Pin the authenticated session through the reads; DEMO strict history remains DEMO-only.
- [x] Integrate the strict proof with existing terminal trade convergence only when a unique durable trade claims the position, account/credential scope remains current, and no linked reconcilable order exists. Guard terminal trade update by exact owner, connection, native IDs, observed trade version, economics and state; do not infer the execution of a separate pending order. Exact trade warning references use the native position and legacy entry-order identity; warning SQL requires CLOSED ownership-bound trade, warning severity/type and last_seen cutoff.
- [x] Lightweight source-executed synthetic validation: 24 pure assertions, 6 scripted adapter scenarios, 11 mock resolution/CAS scenarios passed (41 total). No real broker network/order calls and no real DB writes in these tests. First fake-adapter harness credential mismatch was corrected using repository synthetic fixtures. Additional full Jest integration tests authored but not executed; no full typecheck or PostgreSQL gate certified.
- [ ] Review strict terminal convergence on real PostgreSQL, including timestamp precision, account scope/duplicate native identity across connections, concurrent execution/order creation and allocation-release/audit crash recovery. Long or paginated history, multiple fills/partial closures, unknown position identity and pending local close orders still defer; extend only with complete distinct evidence. Do not hide remaining unresolved orders.
- [ ] Exact immutable dispatch-relative SL/TP receipt and final risk-bound proof remain outstanding; no profit-protection authority change. Central CI Node/pnpm/PG profile and capacity remain blockers. No V1 deployment or restart while active trading sessions exist.

### V1 maintenance window checkpoint — 2026-12-02 21:44 UTC

- [x] Owner ended trading session. Actual predecessor runtime 975eb2 reports ready and original release guard PASS. Strict read-only drain audit confirms zero non-ended sessions, zero open/pending trades, zero unexpired grants and confirmations; 258 historical DEMO orders remain RECONCILIATION_PENDING; production maintenance admission table absent. Do not treat a passed legacy guard as strict drain certification.
- [x] Reverify signed consolidated V1 main 94558e36, hosted run 46855146208, authenticated staged-not-activated installation, target ABI pass; latest separate V1 stabilization candidate 5467abc0 is not signed/merged/activated.
- [x] Re-run complete native DEMO historical cohort audit with the exact authenticated accounts. 142/142 bounded history windows complete, no incomplete pages, zero broker positions/working orders on both accounts. 249/258 exact fill-proof candidates (47 generic cTrader, 202 Pepperstone); nine exceptions remain (4 dispatch-time unproven, 1 missing/invalid exit price, 2 absent close deal, 2 mismatched economics). No production order/financial mutation. Private evidence retained on VPS.
- [x] Rehearse exact maintenance-admission migration SQL on the isolated restored PostgreSQL 18 database under non-superuser application role. Initial harness omitted the single-quoted singleton INSERT; corrected extraction includes all eight exact up statements. Transactional create, acquire, held session/order trigger rejection, foreign-owner release refusal, stale acquire refusal, exact release and two audit-history rows passed; rollback verified table absent; isolated server stopped. This is migration SQL proof, not actual production runtime start/rollback or concurrency certification.
- [ ] Rehearse exact 249 identified order fills through OrderService.applyFill with immutable ledger and replay assertions in restored DB; remote execution safety checks blocked the planned isolated transaction test before execution. Do not bypass tool policy, fabricate fill evidence, or modify the nine exceptions. Require supported test environment and complete independent proof before production order changes.
- [ ] Complete strict drain, maintenance migration/revision ownership and ingress/worker isolation, verified actual runtime switch and rollback. Current central scheduler has no admissible slots; do not run heavy builds outside admission. Preserve the closed session until owner decides otherwise; never start real-money execution as part of release.

### V1 exact relative-protection receipt — 2026-12-02 22:08 UTC

- [x] Capture the actual cTrader LIVE atomic relative SL/TP request geometry (account/symbol, provider quote and timestamp, relative integer distances, request handoff time) only when the original correlated response contains a complete matching opening order, full native deal and position echo. Refuse missing, partial, mismatched or off-grid evidence; no reconstructed historical receipts.
- [x] Add prospective append-only receipt migration and scope persistence to the existing FILLED entry, trade, exact account, credential generation and unique ACTIVE original risk allocation; preserve the ordinary fill path when receipt is unavailable. Read-side proof requires matching current native position and exact original request/fill geometry, unchanged allocation snapshot and submitted stop distance no larger than the originally sized distance. Legacy exact barrier verification and owner opt-in remain unchanged; no new execution authority.
- [x] Lightweight source-executed 40 pure receipt assertions and 10 mock writer assertions passed. Full Jest/typecheck and end-to-end native dispatch/accounting tests not yet certified. Exact migration and both writer/reader SQL statements prepared under the non-superuser application role in isolated restored PostgreSQL 18; initial parameter-type ambiguity corrected, retry passed; rollback verified table absent and isolated server stopped. This is DDL and SQL preparation, not full positive-row transaction or concurrency verification.
- [ ] Review immediate full fill and delayed ACK/partial-fill coverage, native account generation races, complete original risk evidence and cross-connection identity; add real PostgreSQL positive/negative/immutability/concurrency tests and full exact-head CI. Missing receipts continue to defer shifted barrier verification; do not retroactively fabricate evidence. No production migration, runtime deployment, or LIVE authority change.
- [ ] Maintenance drain remains held by 258 historical DEMO orders and absent barrier; owner session remains ended. Prior 249 exact candidate receipt audit does not authorize booking without independently verified accounting rehearsal. Remaining nine exceptions require separate exact proof.

### V1 real PostgreSQL receipt fixture — 2026-12-02 22:17 UTC

- [x] Implement reproducible transaction-only SQL fixture scripts/deployment/rehearse-live-protection-receipt-sql.py extracting exact candidate receipt migration, writer and reader SQL, with synthetic IDs and separately named schemas. Refuses databases outside the named isolated rehearsal/CI contexts.
- [x] Executed on isolated restored PostgreSQL 18 under non-superuser app role. All 17 fixture assertions passed: exact insertion/read, five negative writer cases, duplicate replay, five negative reader cases, immutable update/delete, changed/restored allocation evidence, rotated credential. Rollback confirmed both synthetic schemas absent; isolated server stopped. Production financial rows untouched.
- [ ] Remaining source review: validate order type/status in native fill echo, handoff timestamp chronology, reconstruct original gross stop-risk arithmetic from contract size and quote-currency conversion, and add fixture to approved CI profile. Attempted source-hardening/CI edit was blocked before execution by remote safety checks; no changes from that command are claimed. Do not circumvent restrictions.
- [ ] Exact-head workflow list still empty; Central CI has no iRexPro profile/admissible slots. Full regression, typecheck, real PG order-accounting cohort rehearsal, ingress/worker drain and actual signed runtime activation remain outstanding. Read-only production check 22:13 UTC: zero active sessions/open trades/grants/confirmations; 258 unresolved DEMO orders; maintenance barrier absent. Prior 249 native proof candidates are not booked fills.

### V1 exact PostgreSQL row-version reconciliation — 2026-12-02 22:30 UTC

- [x] Independent read-only production audit: all 9 LIVE and 1105/1106 DEMO trade rows have submillisecond updated_at values; JavaScript Date equality would reject genuine terminal convergence. Capture the full trade and PostgreSQL xmin in the same SELECT before native proof, then require exact ownership, state, identity and MVCC version in the guarded write. Missing/changed version defers, without rounding the timestamp or weakening compare-and-swap.
- [x] Five source-executed mock resolution assertions passed, including successful exact version, lost race, missing/zero/malformed version. Four actual PostgreSQL 18 synthetic temporary-table checks passed under non-superuser app role in isolated restored database: old truncated timestamp misses, exact row version matches, same-millisecond concurrent update invalidates prior version, stale writer leaves state unchanged. Isolated server stopped. Full Jest/typecheck and real end-to-end repository transaction remain outstanding.
- [ ] Central CI remains an infrastructure dependency: installed trusted executor supports Python profiles only, with network-disabled sandbox and no admitted build capacity. Requires separately reviewed offline Node/pnpm and isolated PostgreSQL profile plus exact-head release attestation. No relaxation of shared-host admission.
- [ ] Production still quiescent: legacy guard PASS, strict HOLD (258 unresolved historical DEMO orders and missing maintenance barrier). No changes to broker, financial records, or active runtime.

### V1 exact-main release staged — 2026-12-02 23:45 UTC

- [x] PR #926 exact candidate 408097eb: 16/16 workflows successful, 7,322 API tests passed (13 skipped), 109/109 real PostgreSQL tests. Merged to main 0fe79cea7478b082482fac37c4cb8a0a0c8d219c. Main push: 8/8 workflows successful including signed hosted run 46994808383 and main staging gate.
- [x] Authenticated exact main delivery and inactive runtime installation on AlmaLinux 9 target: target ABI PASS, installation status AUTHENTICATED_STAGED_NOT_ACTIVATED. No change to current runtime pointer.
- [x] Exact signed packaged migration classes (maintenance admission and append-only LIVE protection receipts) executed together as non-superuser on restored isolated PostgreSQL 18 database; acquire/held session and order refusal/release and append-only trigger existence passed. Transaction rollback verified both tables absent; isolated server stopped. Not a production upgrade or complete host startup rehearsal.
- [x] Read-only native DEMO plan: 249/258 exact proof candidates across 142 complete windows, zero broker exposure at each final account snapshot. Initial recheck revealed health updates changed both account row versions despite unchanged order/trade economics and credential generation. Planner now binds exact security/authorization fields and encrypted credential identity via private digest, and rechecks both durable row versions after native history. Schema 3 plan validated 249/249 current identity and versions at completion. Private receipt remains on VPS; no private records in GitHub.
- [ ] Transactional actual cohort accounting repair through OrderService, using freshly revalidated native evidence and held exact maintenance revision, still not executed. Nine unproven local order attributions remain exceptions; do not equate broker position closure with an unproven local close order fill. Existing isolated actual-data accounting rehearsal was refused by remote execution safety controls; synthetic PostgreSQL cohort passed, not a replacement for exact operational transaction verification.
- [ ] Actual host ingress and worker drain, fresh backup and reviewed cutover/rollback, production maintenance barrier and schema upgrade, actual repair and activation. Runtime predecessor still ready; zero active sessions, exposure or grants/confirmations; strict guard HOLD 258 unresolved DEMO orders and missing fence. VPS now 87% utilized, 43 GiB available; no additional duplicate releases or builds. Only verified inactive staged files installed this round.

### V1 maintenance transaction draft — 2026-12-02 23:51 UTC

- [x] Re-established VPS access. Exact main 0fe79cea remains staged and predecessor healthy; strict drain HOLD, 258 outstanding orders, zero active sessions/trades/grants/confirmations, no maintenance fence. No further build required for staged revision.
- [x] Draft transaction core scripts/deployment/native-demo-repair-transaction.cjs: no executable production CLI; validate private candidate plan, age and maintenance ownership, lock proof relations, revalidate order/trade row versions and DEMO credential identity, use existing OrderService.applyFill within a common outer transaction, verify fill ledger and exact exception cohort before commit. Syntax and formatting checked only.
- [ ] NOT APPROVED FOR EXECUTION. Full private receipt digest (including timestamps, account snapshots and exception rows) must also be bound to approval, and real PostgreSQL positive/negative and rollback tests plus independent review must pass before any operational use. Planned hardening and synthetic test command was blocked before execution by remote tool safety controls. No tests or production accounting changes claimed for this draft. Prior actual native evidence is time-limited; reacquire it under reviewed maintenance conditions. Production ingress/worker drain and exact maintenance barrier remain unproven.

### V1 native repair certification — 2026-12-03 00:04 UTC

- [x] Bind the full private receipt digest (including exceptions, timestamps and account snapshots) to exact maintenance approval. Eleven network-free synthetic validation assertions passed, including stale or tampered evidence rejection.
- [x] Add dedicated disposable PostgreSQL fixture with the actual OrderService and migrations: 258 synthetic orders, 249 eligible, nine exceptions; wrong maintenance token refusal, injected mid-transaction failure rollback, exact atomic booking/ledger readback, unchanged trade economics, exception preservation and stale replay refusal. Fixture is restricted to the named empty local test database and GitHub-hosted risk-concurrency workflow. No private broker data or production connection. Pending actual hosted test results.
- [ ] Independent review and real operational qualification of receipt/repair transaction, then fresh evidence under held maintenance and verified ingress/worker drainage. No production repair, migration or activation yet. Existing signed main remains staged; do not rebuild or alter authority.

### Native DEMO repair receipt account-scope hardening — 2026-12-03

- Require schema 4: every row, including exceptions, maps to a unique authenticated account snapshot with exact per-account cohort count and matching credential identity. Verify snapshot chronology and recheck the complete account identity set after history collection and in the locked transaction. Keep private connection identifiers and identity digests out of logs.
- Old schema-3 receipts are ineligible for apply. Generate fresh private evidence; never relabel old receipts. Eight independently rehashed negative fixtures exercise snapshot scope, identity, cohort, chronology and old-schema rejection (19 total pure assertions).
- Source hardening only: exact-head hosted PostgreSQL and independent review required. Preserve all unresolved orders until the fresh approved receipt, backup, owned fence, ingress/worker drain and operational qualification are verified.

### Production maintenance checkpoint — 2026-12-03 02:28 UTC

- [x] Apply exact signed main additive migration suffix (83 → 86) and acquire production maintenance admission revision 2 in the same PostgreSQL transaction. Financial rows unchanged; zero sessions/open trades; strict audit now reports only historical unresolved orders. Existing runtime remains operational, trading admission held.
- [x] Inspect native order details for all 249 prior candidates: 248 MARKET, one protective; both authenticated DEMO accounts flat. Reclassify the protective close as an exception, bringing the unresolved exception cohort to ten. No local client-order reference was found; independently review whether the complete unique market proof suffices for attribution. Native records remain private.
- [x] Prepare schema-5 receipt planner and transaction guard requiring matching native MARKET order details and fresh authenticated snapshots across accounts; reject old schema and protective execution. Synthetic regression fixture updated to 248/10. CI pending.
- [ ] Fresh schema-5 private plan, exact independent review and actual worker/ingress drain required before any accounting write. Production drain command blocked by execution safety controls before invocation. No service/scheduler change from that command. Do not bypass safety controls. Review three NULL-only settlement records separately under #929 and preserve all ten unresolved order requests unless their disposition is proven.

### Historical DEMO settlement evidence — 2026-12-03

- [x] Recover all nine previously unresolved native terminal position histories using position-specific order/deal history. Exact diagnostic replay: five protective, four market closes; three trades have all four economics absent, six agree with native economics, zero non-null conflicts. No local close-request attribution established.
- [x] Prepare independent NULL-only settlement transaction core and append-only receipt schema: retain original local closure time, record broker execution time and native identities separately, bind exact receipt digest and row versions, reject stale/foreign/duplicate/partial evidence and held-fence mismatch. No order status, balance, or authority changes. Synthetic validation tests added; CI and real PostgreSQL transaction review pending.
- [ ] Independent review of cost completeness (including opening commission), actual private plan scope, ledger and receipt uniqueness, transactional rollback and readback, plus performance-billing effects. Add real PG fixture covering races and failure injection. No production invocation until certified. Re-evaluate all 249 original order repair candidates for protective versus market provenance; preserve unresolved local request states where attribution is not proven.
- [ ] Signed runtime cutover remains HOLD pending reviewed maintenance ownership, actual ingress/worker drainage, production accounting disposition and release approval. No live trading activation. Shared VPS at storage threshold; hosted CI only.

### Historical settlement cost proof — 2026-12-03 03:15 UTC

- [x] Read-only native cost audit across all nine exceptional positions: each position-level commission exactly equals its opening-deal plus closing-deal commissions (account-specific decimal exponents); both components were present and nonpositive, and conversion fees were zero. No private monetary values published.
- [x] Require these three independent commission values and exact-decimal equality before historical settlement proof; preserve component evidence in append-only settlement receipts. Add missing, contradictory and mixed-exponent regression cases. No financial write or order attribution implied.
- [ ] Exact revised hosted CI and independent review, private fresh settlement plan and actual worker drain before repair. Production fence remains held; no bypass or automatic trading activation.

### V1 integrated release candidate — 2026-12-03 08:20 UTC

- Owner explicitly authorizes V1 production maintenance, accounting reconciliation and concurrent DEMO/LIVE enablement, with LIVE as the primary objective; retain separate account routing, risk controls, ledgers and all mandatory integrity and safety gates. No arbitrary DEMO waiting period. This is owner authorization, not independent technical approval or an instruction to place orders.
- Integrate exact individually CI-clean PR heads #927 5b8235d11cacec0f4b68b690ab44dbbb38283d8b, #928 4094a5bc783aec4944723b78c496ea06d1214246, #929 a8623ba206217e68d09d8b313c4181bcbc80b61b into one review-only candidate; preserve both protocol additions and backlog histories. No V2 development or promotion. Combined CI and independent exact-head review required.
- Production still HOLD: revision 2 fence held, zero active sessions/open trades/grants/confirmations, 258 historical unresolved orders. API health 200. No production accounting mutation or new runtime activation in this pass.
- Review unique market closure evidence for 248 candidates, correct disposition of ten exceptions, three NULL-only settlements, and actual worker/ingress drain. Refresh private receipts before any approved write. Previously restricted drain operation has not been rerun or bypassed.
- Before cutover, verify exact signed release, target-role migration/rollback, private config/model parity, independent scoped DEMO and LIVE readiness and safe supervisor continuity. Do not release maintenance solely because CI passes.

### V1 independent source review — 2026-12-03 09:37 UTC

- z.ai review document: cert/v1-release-certification-20261203 at a9cf472ce0d9a2e2b3a4721a337d824d58e1bef4. Reported 7,322 API tests and targeted suites passed. Verified independently on GitHub: #927 and #929 unchanged and CI clean; #928 advanced to f601f9ab317b6a6e5929d6cc889c202d6dda0cd2 and CI clean. Integrated #928 polling correction without other source changes. Request combined CI and exact integrated-head review.
- Review approves #927/#929 machinery only, not actual production writes. Correct stale reviewer counts: actual schema-5 receipt has 248 market candidates and ten exceptions, not 249/nine. A matching native market close is not necessarily exact local request attribution. Private time-limited receipts must be refreshed and explicitly reviewed; do not fabricate fills.
- Same-owner concurrent DEMO/LIVE remains a release requirement, not yet implemented. Single active session per user and singleton session consumers must be redesigned together; do not simply remove the unique constraint. Account-bound session authority, independent generations, scheduler routing, risk and capital accounting, stop semantics, UI and migration/rollback tests required.
- V1 only. No financial writes, deployment, fence release or trading activation from source integration. Operator drain verification remains restricted; preserve current maintenance fence and existing runtime.

## P1 — Concurrent DEMO/LIVE account session authority (2026-12-03)

Directive: the owner requires simultaneous DEMO and LIVE trading under the SAME
user account, with LIVE as the primary objective. The previous authority model
allowed only one ACTIVE session per user, which made concurrent operation
impossible and forced an ambiguous "current session" lookup throughout the
schedulers, collectors, orchestrators, risk engine, execution engine,
reconciliation and webhook paths.

- [x] Migration `1796270000000-ConcurrentAccountSessionAuthority`: adds
  `trading_sessions.logical_account_key` (server-derived from the exact
  connection), backfills it, refuses to proceed on pre-existing duplicates, and
  enforces one NON-ENDED session per `(user_id, logical_account_key)` and per
  `(user_id, broker_connection_id)`. The old one-ACTIVE-per-user index is
  dropped. The down migration refuses while any user still holds more than one
  non-ended session.
- [x] Suspension protection: PAUSED and both SUSPENDED states still own the
  account, so Stop/Start cannot manufacture a fresh session and reset the
  account's daily-loss, drawdown or exposure limits.
- [x] Execution authority is account-scoped: connection-scoped active/open
  lookups, exact-session reads, open-session listing, per-account pause/resume
  with authority-generation invalidation, and a typed conflict when two
  connection rows reach the same logical account.
- [x] Stop is account-scoped: stopping one account closes only that account's
  AI positions and marks only that session; the other account's session, grant
  and positions are untouched (proven on real PostgreSQL).
- [x] Schedulers, signal collector, webhook, exit/strategy orchestrators, parity
  and readiness services resolve the session for the exact account or the exact
  session id. The webhook targets an account explicitly, or falls back only
  when exactly one ACTIVE session exists.
- [x] Control plane: `GET /trading/sessions/active` returns every open session
  (`sessions`), and `POST /trading/sessions/:id/pause` / `resume` act on one
  account only. The web terminal carries `sessions` per account.
- [x] cTrader client: per-request timeout. The #928 close-proof poll is now
  bounded to its 5-second window instead of 5 seconds plus the 10-second
  transport timeout, while preserving exactly one close dispatch.
- [x] Real-PostgreSQL concurrency spec: simultaneous DEMO/LIVE start, one
  session per logical account across two connection rows, suspension
  protection, independent termination and per-account grant isolation.
- [x] Historical evidence correction: 248 market-close candidates and 10
  exceptions (supersedes 249 and nine).

Not claimed here: same-account concurrent sessions are intentionally refused;
per-account scheduler instances remain a deployment configuration concern (the
scheduler follows the session bound to its configured account and never adopts
a second account's session).

### V1 integrated concurrent-account and historical-settlement qualification — 2026-12-03

- Follow-up #933 on #931: exact scoped risk authority, account/session grant slots and confirmation binding, multi-account M1 scan routing; legacy nullable confirmation reference corrected after hosted TypeScript failure.
- Combine CI-clean #932 historical settlement receipt immutability and disposable PostgreSQL fixture at dae4965f7abab952e4f0d634313f09c46404a03a with this candidate. Added real PostgreSQL grant/account isolation checks and scan routing regression; combined CI still required.
- Do not infer production execution readiness from these fixtures: verify all signal/idempotency routing, account-specific risk policy, strategy eligibility, actual native reconciliation and operational drain before deployment. No accounting mutation, fence release, broker order or V2 promotion.

## V1 GitHub-first production release completion — 2026-12-03

Directive: complete every remaining repository-side production release
requirement with GitHub access but no direct VPS access. Nothing may expose
credentials, bypass operational restrictions, fabricate broker evidence or
release the maintenance fence prematurely; real-money trading is never
activated automatically.

- [x] Survey of the existing deployment surface on certified main
  96201f06: hosted runtime build (signed provenance), authenticated delivery
  fetch/stage/ABI preflight, maintenance admission barrier (CAS fence,
  append-only history, admission triggers), strict drain audit, schema-5
  native DEMO planner and transaction core (248/10), historical settlement
  core with append-only receipts (3 NULL-only), staging/rollback scripts and
  the read-only VPS ops control. No self-hosted runner is currently
  registered and no SSH private key secret exists, so production execution
  correctly remains operator-side.
- [x] `scripts/deployment/maintenance-verify.cjs` — five fail-closed
  read-only verification domains with self-tests: backup freshness and
  integrity (recorded manifests with digest/size/migration binding), worker
  process and ingress drain, fence ownership plus strict drain counts,
  accounting integrity invariants (booked-order ledger equality, orphan and
  duplicate evidence, settlement receipt/trade equality, append-only
  triggers, NULL-economics residue), and post-deployment health with
  independent DEMO and LIVE account readiness.
- [x] `scripts/deployment/production-maintenance-orchestrator.cjs` —
  controlled phase machine: preverify → backup → drain → fence-acquire →
  adjudicate-preview → adjudicate-apply → accounting-verify → deliver-runtime
  → health-verify → fence-release (+ rollback-verify). Hash-chained
  append-only audit receipts (0600, wx creation, chain verification),
  out-of-order and replay refusal, apply bound to the previewed plan digest,
  fence token kept private (digest-only in receipts), release blocked until
  every prior phase passed, post-release re-proof of drain, fence and both
  account types. Never activates a runtime, contacts a broker or starts a
  session.
- [x] `scripts/deployment/plan-historical-settlement-repair.cjs` — read-only
  producer for the three-settlement plan from live authenticated native
  history (position-history pages, NULL-only premise, entry-price proof,
  self-validation against the real settlement validator before writing the
  private plan file).
- [x] `scripts/deployment/production-maintenance-rehearsal-fixture.cjs` and
  the disposable-PostgreSQL rehearsal workflow: seeds 258 unresolved orders
  (248 exact candidates, 10 preserved exceptions incl. the 3 settlement
  targets), a LIVE and DEMO account, fence, backup manifests, worker/ingress
  states, staged and predecessor releases, then executes the entire window —
  including the negative proofs: stale backup HOLD, running worker HOLD,
  premature release refusal, tampered plan refusal with zero database change,
  replayed apply refusal, readiness HOLD while fenced, wrong owner token
  failure with recovery, tampered audit receipt chain detection.
- [x] `.github/workflows/production-maintenance.yml` — protected
  production-maintenance environment (required reviewer, protected branches
  only) plus an exact-confirmation dispatch gate; verifies certified main
  binding, hosted runtime run success with retained artifacts, green required
  CI and a successful full rehearsal for the exact revision; emits the
  authorization receipt and the rendered operator execution package.
  Repository-side only; no VPS credentials exist in GitHub by design.
- [x] Operator documentation: runbook
  `docs/runbooks/production-maintenance-release-20261203.md` and the rendered
  phase-command template with the exact authorized actions, the 248/10/3
  disposition table, rollback safeguards and the explicitly manual trading
  activation.
- [x] Combined CI on the release branch, protected-environment application,
  and independent source certification: code head 53b97df4 fully green
  (15 checks: 13 success, 2 non-applicable skips, 0 failing) including the
  complete disposable-PostgreSQL rehearsal with an INTACT fourteen-receipt
  audit chain and all eight negative proofs; the protected
  production-maintenance environment (required reviewer Chrix4u, protected
  branches only) is applied; certification in
  docs/V1_PRODUCTION_RELEASE_COMPLETION_20261203.md records the requirement
  traceability and the five CI-proven defects fixed during certification.
  Production execution (backup, drain, fence, repairs, cutover, health,
  release) remains an operator action under the protected workflow's
  authorization; the current production fence (revision 2) is untouched by
  this work.

## 2026-12-04 — Hosted deployment integration completion (PR pending)

- [x] Hosted runtime integration corrected for the ACTUAL packaged layout
  (api/dist + api/node_modules + api/maintenance + web/apps/web +
  admin/apps/admin + ai + release-evidence, not a repository checkout): the
  exact tracked maintenance scripts now ship INSIDE the release as an
  authenticated digest-inventoried bundle (api/maintenance/
  MAINTENANCE_RUNTIME.json; eleven scripts), assembled and statically
  verified by bundle-maintenance-runtime.cjs during candidate packaging and
  re-verified inside the window by the deliver-runtime phase.
- [x] Dual-layout module resolution (maintenance-runtime-paths.cjs) for the
  orchestrator, both planners, the verifier and the drain audit; private
  configuration via IREXPRO_PRIVATE_CONFIG or a checkout .env — secrets are
  never packaged.
- [x] Migration ledger discrepancy resolved legitimately: the applied
  production record BackfillBrokerCloseBarrierReasons1793495100000 (source
  never committed anywhere in the repository history; the record is the only
  execution evidence and is never deleted or fabricated) now has a
  documented no-op compatibility placeholder in the tree, making the
  86-record production ledger an exact prefix of the 92 compiled migrations
  with exactly the six reviewed pending migrations.
- [x] New migrate-apply orchestrator phase: verified, fail-closed database
  upgrade inside the fence (exact-prefix proof, reviewed pending-set
  expectation, packaged DataSource execution, final ledger re-verification;
  append-only).
- [x] Activation evidence verification hardened to resolved exact runtime
  identity (launch-plan-bound canonical working directories, mandatory live
  process ids, exec path confined to the release tree).
- [x] Predecessor runtime contract supports BOTH actual rollback shapes:
  packaged-release and legacy-checkout (the currently deployed shape),
  verified by exact git identity and build presence; no current-symlink
  assumption.
- [x] Operator deployment contract corrected: fresh backup with FULL ISOLATED
  RESTORATION verification, private-config-derived database identity,
  existing-fence ownership and adoption, explicit verified upgrade before
  any disposition SQL, broker-native evidence planners, atomic 248/3/10
  no-fill disposition accounting, measured (never synthetic) health and
  ingress evidence via measure-service-probes.cjs, private configuration and
  AI model compatibility preflight.
- [x] Packaged deployment architecture regression (packaged-hosted-layout-
  rehearsal.cjs, new CI job): the complete window executed from the packaged
  api/maintenance bundle against disposable PostgreSQL 16, the
  production-like 86-to-92 upgrade with the orphan record at its exact
  ledger position, a packaged planner module-resolution proof, and nine
  negative regressions (incomplete staged evidence, failed rollback
  verification, measured degraded health, migration ledger mismatch, wrong
  pending set, missing packaged dependency, and three hosted-layout
  refusals). Verified end-to-end locally against a real production
  dependency deploy before push.
- [x] Documentation: docs/runbooks/hosted-deployment-integration-20261204.md
  (corrections, evidence and honest limits) and the corrected executable
  operator template.

### Hosted legacy migration certification correction — 2026-12-03
- [x] Diagnose main hosted runtime run 47211292153: rebuilt legacy fixture lacks the exact no-op compatibility migration that production already records.
- [x] Add dedicated disposable legacy upgrade and rollback verifier allowing only the reviewed placeholder omission; production prefix checks unchanged. Run the full exact-predecessor hosted rehearsal on the corrective PR, not only after merge.
- [x] Verify corrective PR #944 exact legacy-source hosted rehearsal: 82→92 migrations, fresh-install parity, upgraded backup/restore, and rebuilt legacy rollback all PASS.
- [x] Verify exact-main signed runtime, exact-main full maintenance rehearsal and release gate; protected maintenance authorization completed for the exact certified SHA. Operator deployment remains a separate gated action.


### Exact-main maintenance rehearsal trigger coverage — 2026-12-03
- [x] Ensure changes to the migration-ledger contract, its tests, the packaged-schema rehearsal and legacy-source contract trigger the full production-maintenance rehearsal on both PR and main push. This is required because protected production authorization checks the full rehearsal against the exact main SHA, not an earlier PR or predecessor commit.
- [x] Add hosted runtime build trigger coverage for changes to the production-maintenance rehearsal workflow itself; this closes the paired exact-main dependency (the protected approval requires both exact-SHA workflows).
- [x] Verify exact-main maintenance rehearsal, hosted signed candidate and staging release gate for certified SHA `5828054df88a6f5a308977fcbfdc68dd8e1f117e`; protected production approval completed for that exact SHA.

### Paired exact-main production certification triggers — 2026-12-03
- [x] Ensure changes to `.github/workflows/production-maintenance-rehearsal.yml` trigger the hosted runtime candidate workflow on both PR and main push. The protected authorization requires a successful exact-main hosted build as well as the full maintenance rehearsal; both must run for the same SHA.
- [x] Verify both exact-main workflows, release security and main staging release gate after the trigger correction merged: hosted runtime build #47221214486, full maintenance rehearsal #47221214780, release security #47221214477, and main staging release gate #47221214523 all succeeded for `5828054df88a6f5a308977fcbfdc68dd8e1f117e`.


### VPS runtime identity and exact-main certification — 2026-12-03

- [x] Re-verified exact-main GitHub runs on `5828054df88a6f5a308977fcbfdc68dd8e1f117e`: hosted runtime build #47221214486, production-maintenance rehearsal #47221214780, release security #47221214477, main staging release gate #47221214523, and protected production-maintenance authorization #47226137237 all completed successfully.
- [x] Re-verified protected authorization jobs: exact revision, retained hosted artifacts, exact-main release gate, green required CI and exact-main maintenance rehearsal all passed; the second job explicitly renders an operator package with **no VPS access**. Approval is not evidence that production maintenance commands ran.
- [x] Read-only VPS identity audit: public `irexpro.lightworldtech.com` routes API traffic to port 3010 and web traffic to 3005; `irexproadmin.lightworldtech.com` routes to 3006. Those listeners and the corresponding PM2 processes run from `/home/lightworld/webapps/irexpro-staging` and its staging subdirectories. Current public application health probes returned API 200, web login 200 and admin redirect 307.
- [x] Read-only private-config inventory of the known iRexPro staging, delivery, release and private-inventory roots found the candidate staging API config with `DB_NAME=irexpro_staging`; no approved production private config or retained `fence-token.json` was found in those scoped roots. No iRexPro production systemd unit was present. Secret values were not read into output or published.
- [x] Re-ran maintenance runtime path, maintenance verifier, orchestrator and drain-audit self-tests; all passed. Packaged release layout verification remains `PACKAGED_LAYOUT_PASS_NOT_DEPLOYMENT_APPROVAL`.
- [ ] Production maintenance remains HOLD: identify and independently authorize the actual production database/configuration, prove the predecessor runtime and ingress/worker ownership, and locate/adopt the exact existing maintenance-fence token with ownership proof. Do not source the staging configuration, apply migrations, adjudicate the 248/10/3 historical cohort, switch runtime or release the fence until every runbook precondition is satisfied.
- [ ] Keep the signed candidate `5828054df88a6f5a308977fcbfdc68dd8e1f117e` staged and inactive; preserve the current staging runtime and maintenance fence. No broker orders or live trading activation were performed.


### PR #947 documentation and certification closure — 2026-12-04
- [x] Record public ingress/runtime identity findings and private-config/fence-token search scope without publishing secrets.
- [x] PR #947 merged as `82be090f2044929f6b6b95b18d62c9438fdc07d1`; CodeQL, CodeQL static analysis, CycloneDX SBOM, VPS dependency audit, Python lock audit, tracked-source secret scan and Required CI Gate all succeeded.
- [x] Preserve production HOLD: no approved production DB configuration, exact predecessor supervisor ownership or adoptable fence token has been established. Public domains still serve the staging checkout; do not treat this as proof of production runtime activation.
- [ ] Next operator prerequisite: provide/identify the approved production private config and retained fence-owner evidence, then independently prove production predecessor runtime and ingress/worker drain before running the authorized maintenance runbook.


### Independent V1 staged-package and runtime verification — 2026-12-04
- [x] Re-read the V1 production maintenance and hosted-deployment runbooks against the exact staged package; verified installation receipt binds hosted build run 47221214486 to source SHA `5828054df88a6f5a308977fcbfdc68dd8e1f117e` and status `AUTHENTICATED_STAGED_NOT_ACTIVATED`.
- [x] Re-ran the packaged hosted-layout verifier on the VPS: `PACKAGED_LAYOUT_PASS_NOT_DEPLOYMENT_APPROVAL`, 92 compiled migration files, 11 authenticated maintenance bundle entries, six required pending migration files present; database migrations not applied and production activation not verified.
- [x] Re-ran staged-package self-tests: maintenance verifier, production-maintenance orchestrator and maintenance drain audit all returned PASS.
- [x] Re-verified public API liveness/readiness HTTP 200 and the live PM2 supervision identity. Public API/web/admin and the Plan B/M1 strategy source processes are currently rooted in the staging checkout; the V1 packaged release is a separate inactive directory. Existing strategy and shadow services were not stopped or restarted.
- [ ] Production maintenance remains HOLD: the only discovered iRexPro API private config is staging-only (`DB_NAME=irexpro_staging`); no approved production private config or retained `fence-token.json` was found in the checked deployment/release roots. Do not source staging config, run production migrations or repairs, cut over, or release the maintenance fence without independently proven production DB identity, fence ownership, predecessor ownership and quiescence.
- [ ] The exact-main release-gate run for `82be090f` failed because main advanced to `55cad63f` during that run; the run's own checkout became stale. The later `55cad63f` direct-push gate also failed the merged-PR provenance policy. Preserve the gate; restore provenance through a reviewed PR rather than bypassing it.
- Next: retain the staged candidate and existing staging runtime; resolve the production configuration/fence-owner evidence through the established private deployment inventory, then execute the protected operator package in exact phase order. No production DB mutation, broker action, runtime activation or fence release occurred in this verification.


### Plan-B/M1 regression and V1 AI-component identity follow-up — 2026-12-04
- [x] Re-ran the complete `m1-tactical-scheduler.service.spec.ts` suite alone: **144/144 passed**. The previously failing 350ms research-timeout assertion passed at 651ms in the full isolated scheduler suite; a focused run also passed at 578ms. The earlier combined five-spec invocation had 223/224 passing and one latency assertion at 3,742ms; classify as an aggregate-run timing flake pending a stable CI run, not a confirmed production-path defect.
- [x] The other four targeted suites passed: high-conviction broker expert, M1 tactical evidence, Plan-B multimodel shadow and M1 reversal timing fusion.
- [x] Distinguished the V1 product release from the separate legacy Python AI-engine scaffold. The packaged Python service registry defaults to `baseline-xgboost-v0.1.0`; absent a verified `XGBOOST_MODEL_PATH` artifact plus matching metadata, its documented fallback is `heuristic_placeholder`. No approved trained weights were found in the V1 release's unpacked AI component. This is NOT the active Plan-B/M1 strategy engine in the NestJS API and must never replace or be used to characterize it.
- [x] The V1 `runtime-manifest.json` itself explicitly declares `CANDIDATE_ONLY_NOT_DEPLOYABLE` and lists unresolved artifact authenticity/approval, target ABI/OS compatibility, approved external models/configuration, database compatibility, clean-host service integration and verified rollback. This is an explicit package gate, not an inference from the legacy sidecar defaults.
- [ ] Do not activate this candidate or route production traffic to the Python sidecar until its external model/configuration requirements are reconciled with the approved production model inventory. Preserve existing Plan-B/M1 trading services and the staged package unchanged.


### V4/V85 challenger integrity and broker-data readiness — 2026-12-04
- [x] Verified the active staging Python service's pinned V4 and V85 challenger manifests against the private artifact inventory. V4 pin matches and all 26 referenced files exist with matching SHA-256; V85 pin matches and all five referenced files exist with matching SHA-256.
- [x] Queried the running AI service's authenticated status endpoints: V4 is configured/loaded with no load error (128 features); V85 is configured/loaded with no load error (41 features). Both explicitly remain `PROSPECTIVE_SHADOW_ONLY`; V4 reports execution authority `NONE` and paper-promotion eligibility `false`; V85 reports execution authority `NONE` and paper-promotion eligibility `false`.
- [x] Queried the active-model endpoint separately: the unrelated default registry entry remains `baseline-xgboost-v0.1.0`, `heuristic_placeholder`, `loaded=false`, `scaffold_only_not_validated`. This is the legacy default registry and is NOT the NestJS Plan-B/M1 strategy engine or the loaded V4/V85 challengers. Do not promote or substitute it.
- [ ] V4 broker scoring is currently not data-ready. A read-only EURUSD score request returned `WAITING_FOR_BROKER_DATA / BROKER_MARKET_DATA_UNAVAILABLE`; the direct internal OHLCV probe using the configured VPS scanner connection returned HTTP 403 `Broker connection is not active`. The AI service logs repeated broker-data-unavailable warnings across the monitored major pairs. This proves the configured scanner connection is not an active market-data source; it does not establish which different connection, if any, is the current FULL_AUTO session target.
- [ ] Resolve the owner-scoped active broker/session binding and restore broker-native OHLCV availability before claiming V4 shadow scoring is operational. Do not guess or substitute a broker connection ID, rotate credentials, or alter account/session authority. No broker order was sent and no trading service was restarted.
- [x] Repaired main-branch provenance by merging documentation-only PR #950. The resulting main commit `afe892a873b378d80380b37c0bcdaa539649386e` passed Main Staging Release Gate and Release Security (CodeQL, CycloneDX SBOM, VPS dependency audit, Python lock audit and tracked-source secret scan).
- [ ] Production V1 activation remains blocked by the signed package's own `CANDIDATE_ONLY_NOT_DEPLOYABLE` runtime-manifest status and the unresolved production configuration/maintenance-fence ownership checks recorded above. The existing staging runtime, Plan-B/M1 services and shadow challengers remain unchanged.


### Exact-main certification rerun — 2026-12-04
- [x] Compared the staged candidate source SHA `5828054df88a6f5a308977fcbfdc68dd8e1f117e` with exact-main SHA `946de8508f072f54550e40731dcd9bcee3cdca1d` through GitHub's commit comparison: main is ten commits ahead, and the complete diff is limited to `.github/workflows/hosted-runtime-build.yml`, `.github/workflows/production-maintenance-rehearsal.yml` and `docs/EXECUTION_BACKLOG.md`. No application/runtime source files changed in that interval; the candidate's V1 runtime code is therefore unchanged by the post-candidate documentation and workflow-trigger commits.
- [x] Re-queried GitHub Actions for main commit `946de8508f072f54550e40731dcd9bcee3cdca1d` (push event): Hosted Runtime Build Candidate run `47249334973`, Production Maintenance Rehearsal run `47249334887`, Main Staging Release Gate run `47249334989`, and Release Security run `47249335056` all completed with conclusion `success` for this exact SHA.
- [x] Verified job-level results: hosted runtime build (5/5 jobs), production maintenance rehearsal (3/3 jobs), main staging release gate (1/1 job), and release security (5/5 jobs) all succeeded. Release security includes Python lock integrity/audit, CycloneDX SBOM, CodeQL static analysis, VPS production dependency audit and tracked-source secret scan.
- [x] Rechecked VPS candidate receipt read-only: staged release `5828054df88a6f5a308977fcbfdc68dd8e1f117e` remains bound to hosted build run `47221214486`, status `AUTHENTICATED_STAGED_NOT_ACTIVATED`; its runtime manifest remains `CANDIDATE_ONLY_NOT_DEPLOYABLE`.
- [x] Rechecked live PM2 identities read-only: the public-facing API, web, admin and AI staging processes remain rooted in `/home/lightworld/webapps/irexpro-staging` and its staging subdirectories. No process was restarted and no broker action was taken.
- [ ] Additional database-compatibility verification before production activation: the VPS `irexpro-postgresql.service` is running the PostgreSQL 18 server binary and its live process list includes connections to `irexpro_staging`; this does not establish the production database identity/version. The disposable hosted maintenance rehearsal currently targets PostgreSQL 16. Resolve the approved production database identity and major version, then run the full backup/restore, migration and maintenance rehearsal against that exact supported major before any production cutover. No database password was requested or used; a read-only TCP inventory attempt was stopped at the authentication prompt.
- [ ] Production activation remains HOLD. The successful exact-main CI and disposable PostgreSQL rehearsal do not establish approved production private configuration, maintenance-fence ownership/adoption, production predecessor ownership and worker/ingress drain, a fresh restore-verified production backup, or measured production activation/health evidence. Keep the staged candidate inactive and preserve existing Plan-B/M1 and shadow services until every operator prerequisite is independently proven.
- Next: resolve the approved production configuration and retained fence-owner evidence through the authorized private deployment inventory; independently prove the actual predecessor and drain contract. Do not source staging config, apply production migrations, adjudicate historical records, switch runtime or release the fence on the strength of CI success alone.


### PostgreSQL 18.1 compatibility and production target inventory — 2026-12-04
- [x] Queried the active staging API's existing configured connection read-only (credentials remained in-process and were not printed): database identity is `irexpro_staging`, PostgreSQL server version `18.1`, server port `5432`. This establishes staging's major version only; it does not identify or authorize a production database.
- [x] Verified `irexpro-postgresql.service` is active and its PostgreSQL 18 server process uses `/var/lib/pgsql/data` (cluster reports PostgreSQL 18). The service's configured socket requires password authentication for general database inventory; no password was requested, exposed, or guessed.
- [x] Read-only runtime inventory confirms all iRexPro API/web/admin/AI PM2 app services and the collected shadow workers remain rooted in `/home/lightworld/webapps/irexpro-staging`. The intended `/home/lightworld/webapps/irexpro` directory currently has no child entries. The scoped secure-artifacts root contains only the source-recovery manifest; the scoped ops-artifacts root yielded no production config or fence token.
- [x] CI compatibility coverage: PR #954 added a separately digest-pinned PostgreSQL 18.1 packaged hosted-layout end-to-end job while preserving PostgreSQL 16 coverage. PR #954 exact-head checks passed: required CI `47292323583`, release security `47292323629`, production maintenance rehearsal `47292324173` (including the PostgreSQL 18.1 packaged compatibility job), and hosted runtime build candidate `47292323521`. This is cross-version compatibility evidence, not production DB identification.
- [ ] Additional production database candidate discovery: the staging DB role can see a second catalog entry named `lightworld_irexpro_db` owned by `postgres` on the same PostgreSQL 18.1 cluster. This is only a catalog-visible candidate, not proof it is the approved production database. No connection to that database was attempted; an expanded metadata query was denied by database permissions. Resolve its owner/purpose through the approved private configuration and authorization process before any connection or maintenance action.
- [ ] Staging pilot admission is separately fenced: read-only query of `irexpro_staging` shows `trading.maintenance_admission` revision 2 held, token present, operator label `owner-authorized V1 maintenance`, changed 2026-12-03; history contains the corresponding ACQUIRE event. All recorded staging trading sessions are ENDED (46 DEMO, 10 LIVE). No token value was read and no fence action was taken. Do not release this staging fence without the retained owner token and explicit maintenance closeout evidence; API HTTP 200 health does not imply trading admission is open.
- [ ] Production target remains unidentified: no approved `IREXPRO_PRIVATE_CONFIG`, production database identity, retained fence-owner token, or predecessor production supervisor has been established. Do not use the staging config or assume the shared PostgreSQL service/database is the production target.


### V1 pilot readiness audit — 2026-12-04
- [x] Confirmed the V1 identity remains the NestJS Plan B/M1 engine; the Python `baseline-xgboost-v0.1.0` sidecar remains a scaffold and is not a replacement. The staged candidate `5828054d` compared with main `a3863998` has no application-source differences: the 12 intervening commits touch only `.github/workflows/hosted-runtime-build.yml`, `.github/workflows/production-maintenance-rehearsal.yml` and `docs/EXECUTION_BACKLOG.md`.
- [x] Rechecked all PM2 instances on the VPS: active iRexPro API/web/admin/AI services and shadow collectors run from `/home/lightworld/webapps/irexpro-staging`; the `lightworld` PM2 service is inactive and the `lbmsdeploy` PM2 instance contains only LBMS. The intended `/home/lightworld/webapps/irexpro` production directory is empty. Public iRexPro health/login endpoints currently resolve to the staging runtime.
- [x] Confirmed the active API process is named `irexpro-api-staging`, rooted in the staging checkout and connected to `irexpro_staging`. An archived root-owned API environment backup dated 2026-11-23 also names `irexpro_staging`; it is not an approved production private configuration and was not used. No secrets were printed.
- [x] Read-only staging database probe confirms PostgreSQL 18.1. The cluster catalog also exposes `lightworld_irexpro_db` owned by `postgres`; it is an unverified database candidate only. No connection to it was attempted, and metadata access beyond catalog visibility was denied.
- [x] Read-only staging fence audit: `trading.maintenance_admission` is held at revision 2, token present, owner label `owner-authorized V1 maintenance`, with the corresponding ACQUIRE history entry on 2026-12-03. All recorded staging sessions are ENDED. No retained `fence-token.json` was found in the searched deployment, release, secure-artifact, ops-artifact, root or system-config locations. Do not read the DB token, reconstruct a token file, or release this fence.
- [x] Read-only LIVE readiness diagnostics report provider certification evidence attested, broker linkage and authorization active, fresh account snapshot, zero open positions, completed reconciliation with zero errors/discrepancies, DEMO validated, and no active sessions. The diagnostic still reports `LIVE_ALREADY_ENABLED_WITHOUT_THIS_DIAGNOSTIC_CERTIFICATION`; it is not an activation grant and does not independently prove that the current account identity is the exact account in the historical certification evidence.
- [x] Read-only LIVE entry-funnel audit found no active session and no recent LIVE decisions in its 30-minute window; the latest LIVE session ended on 2026-12-02. No broker requests, orders, or trading-control changes were made by these probes.
- [x] The dedicated DEMO protected-runner no-order preflight exited before database/broker connection with `RUNNER_SWITCH_ENABLED` because a protected runner switch is enabled. It made no broker calls and sent no orders. Do not toggle runner switches as part of V1 deployment; this is a separate stop-amendment UAT gate, not proof that the V1 Plan B/M1 engine is disabled.
- [ ] Production/pilot activation remains HOLD: approved production private configuration, verified purpose/ownership of `lightworld_irexpro_db`, retained maintenance-fence token file and predecessor production supervisor/ingress ownership remain unproven. The existing protected authorization workflow is repository-side only and does not access the VPS; a new exact-main authorization requires the designated operator approval.
- [ ] After those owner-controlled prerequisites are supplied and independently verified, follow the existing phase order: isolated backup restore proof, exact database identity, fence adoption, reviewed 86-to-92 migration ledger upgrade, broker-native 248/3/10 adjudication, authenticated candidate delivery, predecessor rollback proof, measured health/ingress checks, then fence release. Start DEMO/LIVE sessions manually only after the maintenance window is closed; never auto-start a LIVE session.


### Exact-main and PostgreSQL 18.1 compatibility checkpoint — 2026-12-04
- [x] Merged PR #954 added the digest-pinned PostgreSQL 18.1 packaged hosted-layout rehearsal; exact PR-head required CI, release security, maintenance rehearsal (including both PostgreSQL 16 and 18.1 jobs) and hosted runtime candidate checks all passed.
- [x] Merged PR #953 recorded V1 source-lineage and exact-main evidence. No application/runtime source changes were introduced by that evidence-only PR.
- [x] Re-ran current main `3dde3e1c484279a96b16ce4af3600d0c80c7df59`: Production Maintenance Rehearsal `47294254802`, Release Security `47294254793`, Main Staging Release Gate `47294254864`, and Hosted Runtime Build Candidate `47294254839` all completed successfully. Hosted candidate is still candidate-only and does not authorize VPS activation.
- [x] PR #956 merged as `b0a72a03ae01a4ad96cd3e25a8e8fee45fbda9d0`. The test-only LIVE M1 policy coverage passed API lint, API tests, API build, PostgreSQL 16 execution-concurrency, CodeQL, Python lock audit, SBOM, VPS dependency audit, tracked-source secret scan, hosted runtime candidate compilation/binding and Required CI Gate. It adds regression coverage only; no runtime trading policy or execution authority was changed.
- [ ] Production/pilot activation remains HOLD. PostgreSQL 18.1 compatibility is now rehearsed, but the approved production DB identity, private config, retained maintenance-fence owner token, predecessor runtime/supervisor ownership and production quiescence/backup evidence remain unproven. Preserve the staging fence and all Plan-B/M1 and shadow services.


### Owner rollout direction and V1 pilot parity — 2026-12-04
- [x] Record the owner objective: prepare a production-ready release for a small invited customer pilot before broad rollout. The pilot must use the same immutable release candidate as the verified production release; it is not a permanently DEMO-only or feature-disabled fork.
- [x] Preserve existing broker connections, strategies, models, trading capabilities and the current LIVE configuration. No precautionary disabling or silent trading-configuration mutation is authorized. This is not permission to bypass route-specific broker certification, execution authority, risk grants, final-dispatch checks or reconciliation safeguards.
- [x] Release parity contract: same source commit, build/runtime digest, model artifacts, API contract and migration set across internal verification and invited pilot. Environment-specific secrets, broker credentials, tenant entitlements and explicit per-account risk profiles may vary; strategy/model behavior must not be weakened or forked for pilot.
- [ ] Pilot admission must prove allowlisted cohort controls, tenant/account isolation, auditable consent and authorization, per-account risk profiles, provider-route certification, broker-native positions/orders/deals reconciliation, observable order lifecycle, monitoring/alerts, incident response, backup/restore, rollback and support runbooks.
- [x] Record the latest owner-scoped 30-day DEMO model evaluation as research evidence only: actual broker-settled net economics remain negative after signed commission/swap despite a positive raw forecast mean; shadow calibration reduces forecast error modestly but does not establish positive expectancy. Reversal routes remain negative; Trend Continuation is a small near-flat cohort; weak-reversal advisory has false positives on actual winners. Do not promote these advisories to hard entry vetoes or expand execution authority from this evidence.
- [x] Targeted Node research regressions reported 23/23 passing for settlement economics, day-purged leakage prevention, missing-data abstention, false-positive accounting and non-promotion guarantees. Python AI-engine pytest was not run on VPS because pytest is absent; no runtime package was installed.
- [ ] Next order: exact account-scoped broker-native reconciliation of uncertain DEMO orders and positions; complete atomic maintenance admission/final-dispatch drain; expand model evaluation by instrument/side/session/independent time fold with prospective holdouts; complete tenant-isolation/security/operational pilot gates; then deploy one unchanged immutable candidate only after exact-head CI, runtime identity, production config, backup, predecessor rollback and quiescence are proven.
- [ ] Production/pilot activation remains HOLD until approved production private config, production DB identity/purpose, retained maintenance-fence owner token, predecessor supervisor/ingress ownership and worker/ingress drain are independently proven. Existing staging fence and all Plan-B/M1 and shadow services remain untouched.


### Read-only shadow collector memory/restart investigation — 2026-12-04
- [x] Rechecked public staging health endpoints (API live, ready and login all HTTP 200) and core PM2 services (API/web/admin/AI online, zero restarts). No core or shadow process was restarted by this investigation.
- [x] Investigated the owner loss-pattern read-only watcher. PM2 history shows repeated graceful SIGINT stop/start cycles; its config had a 140 MiB memory ceiling, while one read-only RSS sample reached approximately 174 MiB (a later sample was 123 MiB); PM2 reports zero unstable restarts and stderr contained no error signatures. No matching root/lightworld cron entry or systemd timer was found. This makes the low memory ceiling a plausible recycle contributor, not a proven sole cause.
- [x] Raised the source PM2 memory ceiling from 140 MiB to 256 MiB, preserving single-instance, autorestart and the watcher's read-only/no-trading-authority contract. This config change has NOT been applied to the running PM2 process; no process reload/restart was performed.
- [ ] Verify stable RSS and restart cadence after a future approved staging deployment/reload; if the process still grows toward 256 MiB, profile journal/baseline allocations and fix the memory growth rather than raising the ceiling again. Do not restart the existing watcher as part of this investigation.

### Follow-up RSS confirmation for owner loss-pattern shadow watcher — 2026-12-04
- [x] Follow-up RSS sampling strengthened the memory-restart diagnosis: at 08:25:57 UTC PM2 reported watcher RSS 144 MiB against its 140 MiB ceiling; by 08:26:29 UTC the PM2 restart counter had increased from 4499 to 4500 and the replacement process was 12 seconds old. This is direct temporal evidence consistent with PM2's memory-restart threshold causing at least one observed recycle.
- [x] The watcher remained online with zero unstable restarts. No cron/systemd restart schedule was found in the scoped search and no application error output was present in the inspected root PM2 log paths.
- [ ] The 256 MiB adjustment is a conservative ceiling change, not a memory-leak fix. If RSS continues to grow toward the new ceiling after an approved reload, profile/trim journal and summary allocations rather than repeatedly raising the ceiling. No running process was reloaded or restarted during this investigation.

- [x] Inspected the correct PM2 daemon log path from live process metadata (`/root/.pm2/pm2.log`). It contains repeated explicit notices: `Process 24 restarted because it exceeds --max-memory-restart value`, with sampled RSS values 148,627,456–174,309,376 bytes against a 146,800,640-byte (140 MiB) limit, followed by graceful SIGINT and immediate restart. This definitively confirms PM2 memory-ceiling recycling, rather than a cron/systemd schedule or application crash, as the observed restart mechanism.
- [x] Checked bounded research-file inventory without reading sensitive contents: the loss-pattern research root totals approximately 1.3 MiB; frozen baseline is approximately 327 KiB; largest journal file approximately 368 KiB. This does not indicate an oversized journal as the obvious sole cause. Current watcher anonymous private memory sample was approximately 61 MiB, RSS approximately 111 MiB.

### Exact-main verification after PostgreSQL 18.1 and prospective CLI merges — 2026-12-04
- [x] PR #957 merged as `f82fd508ed6a17de581ccb9c1e9faf14dbd52be9`, recording PostgreSQL 18.1 production-target inventory and exact-main verification evidence.
- [x] PR #958 merged as `fe33079bd5da2abbd1b8f8566c5957d8a79bd083`, repairing the prospective outcome summary CLI and adding its entrypoint regression test.
- [x] Exact-main push workflows for `fe33079bd5da2abbd1b8f8566c5957d8a79bd083` all completed successfully: API CI `47297093093`, Risk Execution Concurrency `47297093017`, Release Security `47297092998`, Main Staging Release Gate `47297092992`, and Hosted Runtime Build Candidate `47297093026`. Hosted candidate remains non-deployable until the operator-side production prerequisites are met.
- [ ] Production V1 activation remains HOLD for the already documented missing approved production private configuration/database identity, retained fence ownership, and predecessor runtime/ingress/drain proof. No production migration, runtime cutover, fence release, broker action or LIVE session start is authorized by successful CI.


### Authenticated DEMO reconciliation refresh and maintenance drain — 2026-12-04
- [x] Re-ran the all-age read-only maintenance drain audit against the staging database: 258 unresolved historical orders remain; zero non-ended sessions, open/pending trades, unexpired grants or pending confirmations. The maintenance admission fence remains held at revision 2. This is a database preflight only, not broker/worker drain certification.
- [x] Re-ran the paper terminal allocation planner in repeatable-read read-only mode: 435 exact terminal PAPER allocation candidates; 2,964 orphan allocations excluded. No allocation or financial row was changed.
- [x] Re-ran authenticated native DEMO history collection for the complete 258-order unresolved cohort across two exact owner-scoped cTrader connections. Both accounts returned zero open positions and zero working orders; all 142 history windows were complete, and 248 candidate order/trade/account identities and row versions were rechecked after provider reads. The private receipt passed digest, scope-count, version and owner-only file-mode integrity checks.
- [x] Current proof classification: 248 exact native-market-close candidates; 10 exceptions remain unadjudicated (1 invalid local exit price, 4 unproven close-dispatch timestamps, 1 non-market native close, 2 missing closing deals, 2 broker/local closing-economics mismatches). Preserve all exceptions as unresolved; do not infer closure or economics.
- [ ] Apply no repairs until a separately reviewed accounting approval binds the exact private receipt digest, complete receipt hash, owner identity, current held fence revision/token and fresh locked cohort. The native repair transaction is designed to use the canonical order fill/evidence ledger atomically; no such transaction was run.
- [ ] Production maintenance remains HOLD: the staging-only config and fence are not production authorization. Independently prove production DB identity, predecessor/worker/ingress ownership, actual drain and backup/rollback before any production operation. No broker order, financial mutation, session start, runtime activation or PM2 restart occurred.

### Plan-B/M1 session-attributed independent time-fold audit — 2026-12-04
- [x] Extended the owner-scoped, repeatable-read, read-only prospective audit with exact temporal session attribution: a decision is assigned only when exactly one session for the same owner and broker connection covers its evaluated timestamp. Ambiguous/unmatched rows remain explicit; no nearest-time inference or raw session IDs are emitted. The 30-minute first-observation episode spacing now resets at session boundaries.
- [x] Added regression coverage for session-boundary episode independence, matched/ambiguous/unmatched session groups, ID-free summaries and the read-only session join. Targeted Node suite: 8/8 passed.
- [x] Evaluated nine contiguous 48-hour folds from 2026-11-15 through 2026-12-03 using owner-scoped broker-native M1 quote candles and recorded fee evidence: 94,269 valid frozen-shadow rows, 281 mismatch decisions, 180 episode leaders, 155 observable outcomes, 25 unobservable outcomes and only 4 prospectively eligible observations.
- [x] Session attribution across those mismatch decisions: 180 uniquely matched, 101 unmatched, zero ambiguous and zero unverified-time rows. Unmatched decisions remain separate and are not assigned to a session.
- [x] Fold results: seven negative-mean folds, one near-flat positive fold (+0.0181R across 11 observations on one UTC day), and one fold with no observable outcomes. Every fold remains below the minimum maturity gate of 60 observed episodes and 10 distinct UTC days. All results are M1 midpoint-candle proxies, not executable bid/ask prices or broker fills.
- [x] The latest 48-hour window contains zero new tactical scans, so there is no fresh prospective holdout. The shadow observer remains non-executing; broker order authority and automatic promotion remain NONE/false.
- [ ] Continue fresh prospective observation after separately approved maintenance/session admission; validate against broker-settled fills, actual spread/commission/swap and independent time folds. Do not promote a model or alter execution gates from midpoint proxies or immature samples.


### Actual DEMO entry-settlement breakdown — 2026-12-04
- [x] Extended the append-only owner DEMO entry journal report with actual settled P&L grouped by instrument/side and UTC trading day. The report explicitly marks session attribution unavailable because the original journal does not record a stable session identifier or boundary; no nearest-time inference is performed.
- [x] Recomputed the private journal: 278 captured entries, 276 settled trades, 10 settled trading dates, net settled result -$6,956.49 (approximately -$25.20 per settled trade). Both original routes were negative; all eight instrument/side groups were negative; nine of ten settled dates were negative.
- [x] Every frozen 60-second decision group's submitted mean net-R forecast was positive, while actual mean net-R was negative in eight of nine groups. This is a material calibration/selection gap; actual original trade P&L is not a simulated delayed-entry result.
- [x] The journal began 2026-11-18 and currently covers only 16 calendar days and 10 settled trading dates, not a completed 30-day sample. Qualification remains NOT_QUALIFIED. Combined targeted research tests: 28/28 passed.
- [ ] Preserve the no-promotion/no-risk-change decision; continue the full 30-day prospective sample and broker-settled evaluation by instrument, side, session where recorded, and independent time fold. Do not use post-entry price paths as pre-entry features or alter execution from this immature evidence.


### V1/Plan-B, M5 and USDJPY V4 readiness snapshot — 2026-12-04 00:17Z
- [x] The latest consolidated read-only model-evaluation report records the same 278-entry/276-settled owner DEMO cohort at -$6,956.49; prospective entry qualification remains NOT_QUALIFIED.
- [x] M5 training remains HOLD: 12/20 required independent UTC days; 1,194/1,000 distinct market slots; per-instrument matured rows EURUSD 127/200, AUDUSD 1,054/200, USDJPY 1,139/200 and USDCAD 1,083/200. EURUSD and the independent-day gate remain insufficient. The 180-minute native M1 quote-quality snapshot had zero verified minutes for all four instruments. No model training or automatic promotion.
- [x] USDJPY V4 frozen future holdout (2026-09-22 onward; excluded from training) failed its final gate: balanced accuracy 0.4947 versus 0.52 minimum; opportunity balanced accuracy 0.5549; profit factor and Sharpe unavailable; no executable trades. Not approved for paper or LIVE.
- [x] Recovery-risk probability model remains uncalibrated and unqualified. Consolidated verification at report time: 159 AI test suites / 1,755 tests passed and 98 research-script tests passed, zero failures; Python training tests were NOT_RUN because pytest was absent (no packages installed into the running environment).
- [ ] Re-run native M1 freshness and maturity checks when new owner-authorized data is available; retain all no-promotion and execution gates until independent history, after-cost outcomes and broker-settled validation pass.


### Latest after-cost calibration, weak-reversal and lot-trial evidence — 2026-12-04 09:00Z
- [x] Prior-only purged walk-forward calibration report: 383 evaluated trades across 15 independent days; settled net -$8,147.77; initial raw forecast mean +0.2848R versus actual net-R mean -0.2120R. Bias adjustment modestly reduced compared-cohort MAE (0.7155 to 0.7015) and MSE (0.8547 to 0.6177), but does not prove causality or profitability. The proposed advisory threshold still leaves a losing retained cohort (-$1,810.71), would reject 122 winners and retain 35 losers; `causalSavingsProven=false`, `executionGateQualified=false`, and execution authority remains NONE.
- [x] Weak-reversal forward report: 100 tracked trades, 98 settled across 8 independent days, net -$3,693.67, profit factor 0.51. Weak confirmed-reversal capped cohort: 27/27 settled, -$1,500.10, PF 0.24. Unchanged confirmed-reversal cohort: 41/43 settled, -$1,900.23, PF 0.51. Other-route cohort: 30/30 settled, -$293.34, PF 0.82. These are observational cohorts, not randomized counterfactuals; the cap is not proven beneficial.
- [x] Pre-dispatch shadow has 76 causal broker-fill links out of 100 tracked trades; 24 provenance links remain missing/invalid. Five false warnings touched actual winners worth $271.58. No automatic veto, close, pause or promotion is enabled; the shadow is not calibrated for LIVE.
- [x] The historical noon lot trial expired automatically: 46/46 settled, net -$412.71 after -$1,129.68 commission. The 4+ lot bucket was +$164.32 on 20 trades, while below-four was -$577.03 on 26 trades; this small, nonrandom trial does not authorize a lot-size increase or any execution change.
- [ ] Continue calibration and risk research only; preserve existing lot sizing, stops, route gates and broker authority. Require more independent days, complete provenance, causal controls and positive after-cost broker-settled evidence before any approval.

### Prospective Plan-B audit CLI and private-report hardening — 2026-12-04
- [x] Fixed the prospective audit CLI's default time window: it now selects a rolling, prospective window no longer than the audit's 48-hour bound, while preserving explicit caller-supplied folds. Regression tests cover the default, activation boundary and explicit overrides.
- [x] Fixed private report replacement: write to a temporary file, atomically rename, and enforce owner-only directory (`0700`) and report (`0600`) permissions even when replacing a previously group-readable file. Regression test starts with a permissive existing file and verifies the tightened result.
- [x] Executed the corrected command against the authorized staging database using a repeatable-read, read-only transaction. The latest 48-hour interval returned `NO_SCANS_YET` (zero tactical decisions and zero prospective outcomes). This is consistent with the separately verified staging maintenance hold and all sessions ENDED; it is not evidence of model failure or a reason to bypass admission. No broker request, order, financial write, session start, fence release or runtime restart occurred.
- [x] The generated private aggregate report is owner-only (`0700` directory, `0600` file); no account identifiers or raw rows were emitted.
- [x] Verification on the updated branch: 31/31 targeted Node tests, 8/8 M1 causal-outcome Jest tests and `git diff --check` passed. API build had already passed on this branch; exact-head CI must rerun after this follow-up commit.
- [ ] Fresh prospective model evaluation remains blocked until the owner-controlled staging maintenance/session admission process is separately completed. Preserve the held fence and do not start DEMO/LIVE sessions or promote a model from an empty sample.

### Verified native position fallback geometry guard — 2026-12-04
- [x] Independently reviewed the verified stored order-to-position telemetry fallback. Added a fail-closed requirement that the current broker snapshot independently matches the stored trade's instrument, direction, filled lot size and opening fill price before recovered identity can update path telemetry. Existing explicit `external_position_id` resolution is unchanged.
- [x] Expanded service regressions with realistic numeric cTrader order/position IDs and mismatch cases for instrument, direction, lot size and opening price. Every mismatch abstains from telemetry persistence; no close/amend path is entered.
- [x] Targeted `LiveDemoProfitProtectionService` Jest suite: 110/110 passed. API ESLint: zero errors (nine pre-existing `no-explicit-any` warnings); API build passed; `git diff --check` passed.
- [x] The recovered identity remains telemetry-only; no new DEMO/LIVE exit authority, broker order, stop/TP amendment, DB migration or runtime deployment was added.
- [ ] Re-run exact-head CI after commit and keep PR review/merge separate from runtime activation.

### Owner loss-pattern watcher memory allocation reduction — 2026-12-04
- [x] Fresh PM2 log review disproved a durable stabilization claim: after the earlier eight-minute observation at restart counter 4516, the 256 MiB worker ceiling was exceeded again at 03:57:46, 04:17:46 and 04:27:47 UTC (observed RSS 269,160,448; 278,847,488; 269,312,000 bytes). Current worker remained online, but the restart counter had advanced to 4519. No reload or limit increase was performed during this review.
- [x] Reproduced allocation pressure with 40 repeatable-read, read-only watcher cycles against staging. The old query transferred 7,319,567 bytes of metadata/candidate/governance JSONB for 274 CLOSED trades and zero OPEN trades; the process reached 280,576,000 bytes RSS.
- [x] Changed the watcher query to return entry-time JSONB and execute decision/allocation lateral lookups only for OPEN trades not already enrolled in immutable `ENTRY` or `ENTRY_MISSED` journal stages. Closed or already-enrolled trades receive empty JSON objects and do not reload large decision payloads; new OPEN entries still receive full pre-entry evidence.
- [x] Repeated the same 40-cycle read-only profile on the patched branch: selected JSONB payload fell to 1,644 bytes for the same 274 CLOSED / 0 OPEN cohort, and peak sampled RSS was 147,800,064 bytes. This is a branch-only diagnostic, not a production/staging deployment claim.
- [x] Watcher regression suite: 23/23 passed, including owner scope, read-only transaction, frozen entry, idempotent capture, and the new closed/already-enrolled payload guards. `node -c` and `git diff --check` passed.
- [ ] Merge and run exact-head CI, then separately authorize a staging-only reload of this one read-only research worker and observe memory/restart counters over a sustained interval. Do not raise the memory ceiling or restart core services.

### Hosted staging runtime handoff investigation — 2026-12-04
- [x] Corrected the prior false diagnosis: owner confirmed `STAGING_CD_ENABLED=true` and the SSH port/user variables are configured. The actual `.github/workflows/staging-deploy.yml` deploy condition on main commit `f57f18187cab400ac2bf470e0f27862b0c9bbb62` contains a hard-coded `false &&` migration hold. This deliberately prevents the legacy deployment script from compiling on the VPS; do not remove the hold or route it to `deploy-staging.sh`.
- [x] Verified exact-main Hosted Runtime Build Candidate run `47310489192` and Main Staging Release Gate run `47310489265` succeeded for `f57f18187cab400ac2bf470e0f27862b0c9bbb62`. Node, offline AI, bound manifest, migration/backup-restore rehearsal and signed provenance jobs passed. All three exact-revision artifacts were retained and their GitHub artifact digests and attestations verified.
- [x] Authenticated delivery was fetched to the root-private delivery area and staged with the target's Python 3.11 interpreter at `/home/lightworld/releases/irexpro-hosted/f57f18187cab400ac2bf470e0f27862b0c9bbb62`. Installation receipt status is `AUTHENTICATED_STAGED_NOT_ACTIVATED`; target ABI preflight passed on AlmaLinux 9 x86_64, glibc 2.34, Node 22.23.5 and Python 3.11.13. The candidate manifest remains explicitly `CANDIDATE_ONLY_NOT_DEPLOYABLE`.
- [x] Read-only staging probes: database is `irexpro_staging` (PostgreSQL 18.1, approximately 6.8 GB); 86 migrations are applied and exactly six reviewed migrations remain pending. The read-only migration preflight found zero duplicate non-ended logical-account/connection sessions, zero duplicate active risk grants and zero duplicate pending confirmations. Existing order states remain 1,302 FILLED, 258 RECONCILIATION_PENDING and 2 REJECTED.
- [x] Read-only staging quiescence check passed: zero active sessions, open/pending trades, in-flight orders and recent uncertain orders. API live/readiness and AI health returned HTTP 200; public login returned 200 and admin returned its expected 307 redirect. This is not a strict worker/ingress drain certificate.
- [x] Created a root-private (`0700` directory, `0600` file) custom-format backup of `irexpro_staging` at `/root/irexpro-staging-backups/irexpro_staging_before_f57f1818.dump` (776,068,133 bytes); SHA-256 `846e4d72191754fec0bcdcc769be236bb4e4cb48923c0a308c0a3705040d0eee` verified and `pg_restore --list` passed. This is archive-integrity evidence only, NOT an isolated restore test: the staging DB role has no `CREATEDB`/superuser privilege and local postgres peer authentication is unavailable.
- [x] Confirmed the staging database's `trading.maintenance_admission` fence is HELD at revision 2, owner label `owner-authorized V1 maintenance`, with an ACQUIRE history entry. The exact owner token is present only in the database; no retained owner token file was found in the searched private deployment locations. The existing backlog/runbook explicitly forbids reading the database token, reconstructing a token file, or releasing this fence without the retained original token and maintenance closeout evidence.
- [ ] Do not apply the six pending migrations, restart/replace PM2 services, activate the staged release, or release the admission fence until the original fence-owner token file and closeout evidence are recovered and ownership is verified. Preserve all existing API/web/admin/AI and shadow worker processes.
- [ ] After valid owner evidence is restored: complete a restore-verified staging backup, execute the approved maintenance/drain sequence, apply the exact six migrations, activate the authenticated immutable runtime with verified predecessor rollback, measure all health/ingress probes, and only then request owner-controlled DEMO pilot admission. No LIVE session or broker order is authorized by this deployment work.


### Premature close with missing provider economics — 2026-12-04
- [x] Confirmed the source defect: closeTradeFromProvider() previously marked a trade CLOSED and wrote a local observation timestamp even when the provider supplied no closing deal. That path emitted TRADE_CLOSED, allowed allocation release and could trigger linked-order convergence without provider close economics.
- [x] Implemented a fail-closed correction on review branch fix/closed-demo-close-economics-guard-20261204: only a positive close price, parseable realised P&L, commission and swap, and valid chronological provider open/close timestamps can enter the terminal close path. Missing or malformed evidence leaves the trade RECONCILIATION_PENDING, emits TRADE_CLOSE_UNCONFIRMED and the existing pending domain event, and performs no close/order/allocation side effects.
- [x] Already-pending trades are idempotent under further absent close snapshots. Strict LIVE native terminal close uses the same completeness gate in addition to its existing ownership/version proof. Legacy settlement backfill remains a separate evidence-gated path.
- [x] Focused ReconciliationResolutionService suite: 81/81 passed after final formatting; adjacent StateReconciliationService caller suite: 79/79 passed. Full API Nest build passed. ESLint, Prettier and git diff --check passed.
- [x] Committed as eda164b9f7e7cd22a6b9e5cf9c04a6bf341cf88b, pushed, and opened PR #974. Exact-head API CI, Required CI Gate, Release Security, Risk Execution Concurrency, Production Maintenance Rehearsal, Hosted Runtime Build Candidate and protected-runner regression workflows all passed.
- [x] Preserved all 10 native DEMO evidence exceptions as unresolved. Statement-level economic corroboration was not used as native order attribution or proof that a particular local close request caused a deal.
- [ ] Obtain independent review of PR #974 before merge. This source correction remains undeployed; no historical financial repair or runtime activation is authorized by CI.

### New release security blocker — cross-spawn GHSA-w3gc-668g-rf8f (2026-12-04)
- [x] Remediate the API deployable path `typeorm > glob > foreground-child > cross-spawn`: update targeted pnpm override to patched `7.1.1` and regenerate lockfile on isolated branch `fix/cross-spawn-7.1.1-security-20261204`.
- [x] Verify only `cross-spawn@7.1.1` resolves, filtered VPS production audit reports zero high/critical deployable advisories, API build passes, and concurrent-session migration regression passes 4/4.
- [ ] Complete exact-head CI and obtain independent review for the security PR; rerun the production dependency audit on merged main before producing a new hosted release candidate. Full workspace `pnpm audit` still reports non-VPS-scope advisories; keep the scope distinction explicit.

### Engine.IO high-severity advisory remediation — 2026-12-05
- [x] Exact-head Release Security on the synchronized PR branches exposed a second high VPS-deployable advisory: `engine.io` GHSA-c8pq-854x-25q2 / CVE-2026-144306, affecting versions before 6.6.13. The currently resolved runtime graph used 6.6.12.
- [x] Created isolated branch `fix/engine-io-6.6.13-security-20261205`; raised the existing `engine.io@6.6.9` pnpm override to 6.6.13 and updated the lockfile package resolution, npm integrity and all snapshot references to 6.6.13.
- [ ] Complete exact-head install/lock integrity, API/Web/Admin builds and realtime/socket.io regression tests; confirm no affected `engine.io` version remains in deployable graphs and rerun the filtered VPS production dependency audit.
- [ ] Obtain independent review and merge only after all required CI gates pass. No staging installation, service restart, Nginx reload, production deployment or trading action is authorized by this dependency patch.


### Public ingress / staging-runtime isolation and guarded drain — 2026-12-04
- [x] Read-only ownership audit identified Apps Nginx as the public HTTPS ingress owner for `irexpro.lightworldtech.com`; the active custom include routes web/API traffic to ports 3005/3010, whose processes run from `/home/lightworld/webapps/irexpro-staging`. Nginx syntax test passed; no reload or edit was made.
- [x] Confirmed the root PM2 daemon supervises four iRexPro staging app services and 19 named shadow audit/collection scripts. The scripts are not queue consumers; several append bounded private evidence to `/home/lightworld/webapps/irexpro-research`. PM2 autorestart is enabled. Do not stop/restart them until their evidence watermarks and preservation plan are recorded and the separately authorized drain is executed.
- [x] Actual staging DB snapshot: all 56 sessions ENDED; no order rows were created in the previous 24 hours; maintenance admission revision 2 remains held. The database trigger independently rejects transition to ACTIVE session or DISPATCH_COMMITTED order while the owner token remains held. Two active DB queries were observed in the snapshot, so this is not a quiescence certificate.
- [ ] P0 — Resolve public-host-to-staging-runtime mismatch using a reviewed immutable production release plan. Establish exact production artifact, runtime directory, API/web/admin/AI upstreams, TLS host mappings, environment-specific secrets and rollback target. Keep current routes unchanged until a reviewed cutover plan, exact-head CI, backups and predecessor rollback are proven.
- [ ] P0 — Complete per-process worker inventory and evidence preservation for all 19 collectors: identify output roots, last successful watermark, in-flight DB query state, restart policy and safe SIGTERM behavior. Then execute the owner-authorized drain with PM2 restart resurrection prevented only as part of that approved procedure; verify zero workers, active sessions, dispatch commitments and DB transactions before migration/activation.
- [ ] P0 — Recheck the revision-2 maintenance row and trigger behavior immediately before closeout; never read/reconstruct the token or release the fence until original owner token and required closeout evidence are verified. Preserve all 10 historical reconciliation exceptions as unresolved absent causal proof.
- [ ] Keep PR #985 open until its updated-head CI completes and independent review is obtained. Documentation evidence does not authorize staging migrations, worker stops, service restarts, Nginx reload, runtime activation, financial repair or broker/session actions.

- [ ] P0 — Retire the old `5828054df88a6f5a308977fcbfdc68dd8e1f117e` release candidate from consideration for activation: its own status is `CANDIDATE_ONLY_NOT_DEPLOYABLE`, its evidence is an older CI run and disposable DB restore, and it is not a production backup/rollback certification. Rebuild from the exact reviewed current main SHA.
- [x] P0 — Implement SIGTERM/SIGINT-aware graceful-drain behavior across all 19 identified shadow collectors: stop future timer work, await active scans/audits, close PostgreSQL clients and the forming-candle scorer child where applicable, and emit final per-process drain watermarks. Added inventory/source-order tests, fixed four DB-startup signal races plus the forming-candle initial-yield race, and verified all 19 scripts with `node --check`.
- [x] Complete isolated verification so far: focused drain contract suite 6/6 and full API research-script suite 984/984 pass; a real child-process test sends SIGTERM during native-quote PostgreSQL startup and verifies DB close plus final watermark.
- [ ] P0 — Finish child-process integration for active-query drain and remaining collector-specific DB/child-process paths; capture and validate durable final watermark/output for each collector in an isolated runtime harness. Do not stop/restart any live PM2 worker until this is complete.
- [ ] P0 — Replace the public host's staging checkout routing with a separately reviewed immutable release topology only after clean-host/production-backup restore, ABI, private config/model, service supervisor, health and rollback evidence are complete. Existing production root directories are empty; do not point them at the historical candidate or current staging checkout as a shortcut.


### ACC-02 statement evidence revalidation — 2026-12-04
- [x] Reverify original private 11-column Pepperstone DEMO USD CSV custody/hash and read-only matcher: 480 internal closed trades, 478 unique matches, 478/478 matched-row P&L composition checks with zero mismatches, four statement deals unmatched and two internal closed trades lacking close economics; no settlement was booked.
- [x] Reverify schema-5 two-account receipt: 258 rows, 248 exact proof candidates, ten exceptions; 201 Pepperstone candidates have exact statement order/deal ID agreement, while 47 cTrader EUR candidates are outside the USD statement.
- [x] Classify all ten exceptions without repair: one invalid exit price, four unproven close-dispatch times, one non-market/protective close, two missing closing deals and two broker/local economics mismatches. Fingerprint matches and arithmetic corroborate some economics but do not prove native identity or local close-request causality.
- [ ] Keep all ten unresolved until exact provider-native identity, close reason, complete economics and durable local dispatch evidence are available; do not write ledger settlement or financial repair from this statement.
- [x] ACC-02 follow-up read-only crosscheck of all ten exception order/trade rows against `trading.trades` and `audit.audit_logs`: all ten remain order `RECONCILIATION_PENDING` / trade `CLOSED`, no stored native close order/deal/position or position ID; nine dispatch-certainty values are `SENT_RESPONSE_RECEIVED`, one null. Audit event counts and metadata coverage are documented in the checkpoint. This is not sufficient to infer exact dispatch time or close causality.
- [ ] Preserve the ten exceptions as unresolved; require native close identifiers and trustworthy provider close-time/reason provenance plus exact dispatch telemetry before financial repair or settlement.
- [ ] Resolve V2 shadow runtime provenance: live oneshot wrapper is absent from main but tracked in open PR #905 (runtime hash matches); its `SOURCE_COMMIT` belongs to open stacked PRs #891 → #899 → #904 → #905, none merged at audit. Obtain independent reviews and merge the complete stack only after tests; commit the wrapper source, build it through GitHub CI, and attest exact artifact provenance before production packaging.
- [ ] Add SIGTERM/SIGINT-aware V2 oneshot drain, read-only transaction rollback/client close tests, and report-file plus directory fsync/atomic-rename tests. The live unit currently uses `KillSignal=SIGTERM`, `TimeoutStopSec=90s`, but wrapper has no signal handler.
- [ ] Merge reviewed PR #988 (V2 oneshot graceful-drain source/tests) after its PR #905 base stack; only then build and activate a trusted exact-main V2 runtime through the approved maintenance process.

### Shadow collector graceful-drain hardening (2026-12-04)

- [x] Implement graceful SIGTERM/SIGINT admission stop and in-flight scan drain for `watch-owner-demo-low-peak-profit-shadow.cjs`, `watch-owner-demo-usd-crosspair-forward.cjs`, and `watch-owner-demo-usd-trade-alignment.cjs`, `audit-pepperstone-main-counter-virtual.cjs`, `audit-pepperstone-forward-direction-calibration.cjs`, `collect-pepperstone-native-quote-snapshots.cjs`, `audit-owner-demo-prospective-candle-outcomes.cjs`, `run-owner-demo-m5-quote-context-readiness.cjs`, `audit-pepperstone-sampled-exit-path.cjs`, `watch-owner-demo-loss-pattern-shadow.cjs`, and `watch-owner-demo-recovery-risk-shadow.cjs` on isolated branch `fix/shadow-collector-graceful-drain-20261204`.
- [x] Ensure signal handlers are registered before the initial scan; stop future interval ticks; await the active scan and its PostgreSQL client close; emit a final research-only drain watermark; keep shutdown idempotent; avoid immediate `process.exit()`.
- [x] Validate syntax for all 19 scripts and run all 18 available focused test files together: 201/201 passing. One collector (recovery-risk shadow) has no dedicated adjacent `.test.cjs` file; its syntax check passed. Added `shadow-collector-graceful-drain.test.cjs` with two inventory-wide static contract tests; 2/2 pass (203 total passing tests).
- [x] Extend SIGTERM/SIGINT admission-stop and drain behavior to all remaining eight collectors: forming-candle snapshot collector, forming-candle forward scorer (including awaited scorer-child exit), M5 as-of context, prospective-entry timing, net-R walkforward, entry-blocker monitor, drawdown-guard post-exit audit, and weak-reversal ceiling watcher.
- [ ] Add child-process SIGTERM/SIGINT integration tests for all 19 collectors, including scorer/diagnostic child lifecycle, active-query completion, bounded shutdown, and evidence-watermark assertions. The existing 201 tests validate collector domain contracts, not all live signal paths.
- [ ] Capture fresh per-process output watermarks, prove durable append/rename completion and PM2 restart policy behavior, and obtain independent review before authorizing any collector shutdown.

Safety: this code change is isolated and not deployed. No staging PM2 configuration/process, database, Nginx, broker, or maintenance fence was changed. All 19 scripts now have SIGTERM/SIGINT handlers or equivalent synchronous stop behavior, but source-level implementation and unit tests are not yet production drain certification. A signal handler alone is not accepted as proof of graceful drain.

### New blocker from 2026-12-04 PM2 watermark audit
- [ ] Attribute `irexpro-owner-loss-pattern-forward-shadow` PM2 restart counter (4,589): 276 current-day events are verified clean SIGINT/exit-0 restarts; identify their external initiating controller and preserve missing current log-file watermarks without restarting or editing the live process.
- [ ] Diagnose `irexpro-forward-direction-shadow` (13 restarts; repeated `NOT_OWNER_PEPPERSTONE_DEMO_USD` and `NO_VERIFIED_RECENT_RESEARCH_SNAPSHOT`, plus historical DB statement timeouts). Establish correct account scope and freshness prerequisites in a reviewed build, or retire it through a reviewed maintenance plan; do not change staging PM2 now.
- [ ] Validate PM2 log socket/bus and rotation watermarks plus research output file ownership/append durability before collector shutdown. Current PM2 stdout/stderr FDs are sockets and owner-loss current log files are stale/empty; old rotated logs are not final drain evidence.
- [ ] Attribute the 276 same-day clean SIGINT/exit-0 PM2 restarts for the owner-loss collector to their initiating controller; do not classify them as application crashes without evidence. Review external PM2 orchestration/maintenance hooks and the scheduled iRexPro V2 shadow service in a read-only audit.
- [ ] Account for the disk guard's conditional deletion of rotated PM2 logs older than one day in the evidence-retention plan; retain verified immutable per-process shutdown watermarks before any drain.
- [ ] Add the enabled `irexpro-v2-shadow.timer` and oneshot service to the maintenance drain inventory (20th research workload). In the approved maintenance sequence, stop timer admission first, await any active oneshot, and capture report/ledger watermarks; do not disable it during this audit.
- [ ] Add isolated SIGTERM/cancellation and report atomicity tests for the V2 oneshot runner; confirm DB rollback, `fsync`/rename durability, stale temporary-file handling, and a bounded systemd `TimeoutStopSec` before maintenance certification.
- [x] Write a future-only research drain runbook covering the 19 PM2 collectors, the V2 systemd timer/oneshot, preconditions, external restart controllers, durable watermarks, and the separate M1/application drain boundary: `docs/SHADOW_COLLECTOR_DRAIN_RUNBOOK.md`. It explicitly states NOT AUTHORIZED FOR EXECUTION and preserves the revision-2 maintenance fence.
- [x] Correct forming-candle scorer shutdown ordering: await active scoring stage first, then terminate/wait for scorer child, then close PostgreSQL; add a static regression guarding that order (3/3 drain-contract tests pass).
- [x] Close the startup signal-registration race on four DB-backed collectors (`collect-pepperstone-native-quote-snapshots`, `owner-demo-forming-candle-forward-shadow`, `collect-owner-demo-prospective-entry-timing`, and `watch-owner-demo-loss-pattern-shadow`): capture SIGTERM/SIGINT before opening PostgreSQL, then close any connection and emit a drain watermark if a signal arrives during startup. Inventory contract now asserts handler-before-connect and startup connection closure.
- [ ] Continue child-process signal integration across all 19 collectors; current inventory contract is not a substitute. Full ad-hoc script-test sweep in this clean worktree could not load three unrelated tests because `dotenv` is not installed here; focused collector contract test passed 4/4 and the four changed scripts pass `node --check`. Exact-head CI remains required.

### Pilot account-snapshot consistency guard — 2026-12-04
- [x] On isolated branch `fix/pilot-portfolio-truth-ui-20261204`, make the Positions & Activity view fail closed when any part of its combined account refresh fails: clear overview, financial snapshot, positions, orders and activity together rather than retaining stale values that appear current.
- [x] Add regression coverage asserting the all-or-nothing failure boundary and selected-connection scoping for positions/orders.
- [ ] Complete web typecheck/build and exact-head CI; obtain independent review before merge.
- [ ] Validate the read-only account view in staging after a separately authorized runtime release. No broker orders, session changes, database writes, PM2 restarts or production deployment are part of this slice.


### Provider close-proof acceptance matrix — 2026-12-04
- [x] Converted merged PR #974's provider-close guard into a repository-backed acceptance matrix at `docs/reconciliation/PROVIDER_CLOSE_PROOF_ACCEPTANCE_MATRIX.md`, covering missing closing deal, malformed/zero close price, missing P&L/commission/swap, invalid/chronologically impossible timestamps, idempotent pending state, conditional-update race, audit/event semantics, suppression of terminal side effects, positive complete-evidence close, strict LIVE native proof, and separate legacy DEMO backfill.
- [x] Bound every acceptance row to source-level/unit evidence; explicitly distinguished unit/CI evidence from live provider contract and production runtime certification.
- [x] Preserved the ten historical reconciliation exceptions as unresolved; no ledger repair, provider request, session start, migration, service restart, or deployment was performed.
- [ ] Run the matrix against any future close-path/provider-adapter changes and separately obtain authorized non-mutating provider-native identity/economics/dispatch evidence before adjudicating historical exceptions.

### 2026-12-05 — integration of approved readiness work
- PR #991 merged; exact-main `316d5f5e` passed all 12 push workflows. PR #985 merged as `00fa8026` after 4/4 workflows passed and independent approval.
- PRs #986, #989 and #990 received independent exact-head approvals and passed all 15 applicable workflows before shared append-only documentation conflicts arose after #985 merged.
- Integrate their exact approved non-documentation blobs and retain the engineering record additions together; require fresh integrated CI and independent review. No runtime authority, drain certification, financial reconciliation, or deployment is implied by source integration.

### Multi-engine trading runtime — 2026-12-31
- [x] Foundation branch `feat/multi-engine-runtime-20261231`: engine registry (STANDARD_AI / RAPID_SCALPING / EXTENDED_SCALPING, per-user per-account-type configs, drain semantics), durable engine ownership on trading.trades (additive), race-free engine-slot reservations under the allocator's advisory lock, deterministic exit arbitration (append-only evidence), shared ExactDecimal net-profit cost model.
- [x] Engines branch `feat/scalping-engines-and-recovery-20261231`: tick-aware RSE (30/60s windows, explicit no-trade outcomes, cost-aware harvest), M1-finalized ESE (60–300s windows, confirmation entries, adaptive targets, virtual protective stops), Smart Recovery Manager (bounded, no martingale/averaging by construction, restart-safe state).
- [x] APG branch `feat/apg-multi-engine-20261231`: strategy-aware APG profiles (STANDARD frozen C15 / MICRO / EXTENDED), micro-horizon APG research candidate (tick-based, SHADOW-only, pre-registered protocol doc 40 with G1–G6 gates).
- [x] UI branch `feat/trading-engines-ui-20261231`: web /trade/engines (three independent toggles + Configure + status + per-engine performance), mobile TradingEnginesSection, GET /trading/engines/performance per-strategy reporting, api-client + shared types.
- [ ] RSE/ESE model qualification (§12): requires historical bid/ask tick data (not available in this environment); pre-registered protocols define the path; engines remain SHADOW/DEMO research status — NOT QUALIFIED for LIVE.
- [ ] RSE native streaming tick source (pluggable provider today); ESE broker-side stop amend path (virtual stops today).
- [ ] Merge order: #1 foundation → #2 engines → #3 APG → #4 UI (stacked bases); each PR's CI must be green at its exact head.
