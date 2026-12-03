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
- [ ] TEL-01 Review #821 read-only diagnostic; validate closure/path evidence coverage in authorized non-production environment; distinguish missing telemetry from missing settlement. Add regression fixtures, including partial/absent paths and native ID mismatch.
- [ ] EXEC-01 Review order lifecycle, retries, timeouts, duplicate prevention, provider disconnect and stale quotes. Validate independent DEMO/LIVE session isolation without expanding execution authority.

## P1 — Research and model governance

- [ ] RES-01 Review stacked #810/#818 and CI-only #819 against current main; identify duplicate tests, rebase safely, document gate semantics and counterfactuals without changing live admission.
- [ ] RES-02 Review #811/#812/#813 expert observation provenance, offline evaluation, integration and leakage prevention. Verify reproducible chronological splits, costs and uncertainty.
- [ ] RES-03 Build offline evaluation datasets from authorized historical evidence: entry decisions, exit paths, realized P&L, fees, maximum favorable/adverse excursion, missingness. Hold out independent time windows.
- [ ] RES-04 Compare session and position profit-protection hypotheses offline against unchanged baseline, including missed winners, loss tails, transaction costs, drawdown and sample uncertainty. Do not activate unvalidated policy.
- [ ] RES-05 Review model registry, versions, data quality, promotion tests, drift detection, rollback and operator-visible provenance.

## P1 — Cross-strategy intelligence and reversal rehabilitation (2026-12-02)

Evidence: docs/IREXPRO_CROSS_STRATEGY_INTELLIGENCE_REVERSAL_REHAB_20261202.md. The November
corpus reproduction (net-basis PF 0.6348; gross-basis PF 0.9577 — commissions destroyed a
near-breakeven gross edge) and the owner-supplied private reversal audit motivated a decision-
architecture rebuild rather than threshold tuning.

- [x] XSI-01 Independently reproduce the public November corpus economics from raw deal prices (exact decimal arithmetic; 0 mismatches; balance chain exact).
- [x] XSI-02 Fail-closed quarantine of DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE and every equivalent reversal-family path (explicit registry; default ON; no disable flag; strict M1_CONFIRMED_REVERSAL or arbitration-only passage; research evidence and position protection preserved).
- [x] XSI-03 Six independent evaluators over ONE immutable multi-window snapshot (60/120/240/480 M1 + M5 structure + production feature view), full mandated assessment contract, no order path.
- [x] XSI-04 Cross-strategy arbitration engine implementing the eight mandated rules, cost floor and one final authority per instrument decision; shadow-only unless IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled.
- [x] XSI-05 Rebuilt reversal confirmation: BOS/CHoCH, divergence, failed-breakout vs sweep discrimination, displacement, exhaustion; a weak opposing trend alone can never confirm a reversal; no look-ahead/repainting/unfinished-candle leakage (test-pinned).
- [x] XSI-06 Cost-aware metrics + variants A-F replay harness with provenance tagging, no-lookahead proof and double-counting prevention; authentic third-party replay report committed.
- [x] XSI-07 Read-only Strategy Intelligence dashboard panel + GET /ai/strategy-intelligence with per-strategy after-cost economics and honest (null-when-uncalibrated) probabilities.
- [ ] XSI-08 Controlled DEMO qualification of the arbitration authority: enable the flag on the VPS DEMO scope, observe via the Strategy Intelligence panel and the persisted governance, and evaluate against the qualification gates. No LIVE promotion without it.
- [ ] XSI-09 Variant-F trained entry models: requires a qualified streaming-tick dataset and chronological, purged walk-forward training against the established gates (never optimized on November outcomes).
- [ ] XSI-10 Reproduce the owner-supplied private 282-trade cohort and its 156/282 opposite-direction coverage against the private ledger; the earlier 126 trades remain explicitly unverified until then.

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
- [ ] P0 BRK-03: Validate read-only position/order/deal synchronization, pagination, stale snapshots, duplicate provider events, and missing or ambiguous evidence; retain pending states where proof is insufficient.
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

### Cross-strategy independent-review corrections — PR #917 (2026-12-01)

- [x] Fix all exact-head CI failures: 228 API lint errors (prettier + unused vars), VPS dependency audit (ws GHSA-37g9-w4hg-h9qr -> 6.2.7/7.5.14/8.23.0, tar GHSA-25mm-r35j-6hgm -> 8.0.0 overrides), Web Playwright spec defect (blanket route interception starved the auth fixtures; URL-specific interception + role-scoped locators, 9/9 viewports).
- [x] Finding 2: bind the Strategy Intelligence connection filters as real uuid parameters (never uuid = text / 42883), validate input before the database, owner-scope through broker.broker_connections; 17-test real-PostgreSQL proof (valid/omitted/invalid/foreign).
- [x] Finding 3: rework loadStrategyEconomics — authoritative executed-intent attribution (earliest decision per intent; shadow arbitration never relabels), trade-identity dedup, all qualifying trades, per-currency grouping (never summed across currencies), gross-vs-net corrected with separate commissions/swaps, closed_at reporting window, incomplete settlements counted unsettled and never zero-filled, exact reconciliation to ledger totals; panel contract carries currency + swaps.
- [x] Finding 4: decision-time authority binding (exact verified DEMO scope, instrument, direction, family, snapshot fingerprint, one-slot freshness); PAPER/LIVE/unverified never bind (negative tests); quarantine checks quarantined paths FIRST (no revival via authorization); new authority flows only via the dedicated CROSS_STRATEGY_ARBITRATION path; strict route requires the positive whitelist (PRIMARY_PLAN_B / HIGH_CONVICTION_RESCUE) — unknown authority fails closed; persist + submit re-derive the binding; records labeled shadow/authorized.
- [x] Finding 5: deep broker-native M1 history (480 bars) fetched from the same source with requested/available/used + latency recorded and no fabrication; per-window contiguity validation (gaps mark windows unavailable); staleness across ALL timeframes incl. H1/H4; SHA-256 snapshot fingerprint over every candle of every timeframe + spread + provenance + policy; snapshot owns frozen candle copies and deep-freeze recurses through pre-frozen containers.
- [x] Finding 6: replay declares the candle price basis (BID/MID/ASK) with correct-side executable prices (BUY enters at ask, SELL exits at ask) and explicit missing-spread bias notes; every report carries the frozen parameter manifest and seven mandatory simulation caveats; committed authentic November report preserved unchanged (D=118/2238 stands); later untouched periods must use the frozen manifest — no retrospective promotion.

### Cross-strategy checkpoint — 2026-12-02

- Branch `feat/cross-strategy-intelligence-20261202` from main `8d259736` (contains #914/#915). All XSI-01..07 slices committed with green suites (api 7,388 tests, web 341 tests, cross-strategy 77 + replay 20 + integration 291) and clean typechecks.
- Quarantine is fail-closed ON by default: reversal-family pilot execution authority is revoked; the November evidence and protective management of existing positions are preserved; continuation paths are unaffected.
- Arbitration is shadow-only until IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled; enabling it is a runtime DEMO decision that must be followed by XSI-08 qualification. No LIVE authority was added or extended.
- Genuine blockers: private-ledger access for the owner cohort (XSI-10), broker-native candles for Nov 14–Dec 1 replay, and a streaming-tick dataset for variant F (XSI-09). None are bypassed.
- Next task: XSI-08 controlled DEMO qualification after review and merge.

### Second independent review corrections — 2026-12-02

All four remaining merge blockers of the second review (comment 7329246456) are resolved on the same branch:

- Canonical admission/dispatch plan: the ORIGINAL legacy execution authority path is retained end to end (persist record, quarantine input, submit metadata, dispatch contract) — the cross-strategy authority never replaces or renames it; quarantine precedence evaluates BOTH the original and the resolved route (a caller cannot hide a banned route); legacy alternate/bridge/fallback/handoff/scout concessions refuse the binding (LEGACY_CONCESSIONS_ACTIVE); the arbitration family must EXACTLY match the admission geometry (FAMILY_MISMATCH otherwise); submit metadata carries the RESOLVED path and truthful mode/authority labels from the binding (never the raw arbitration verdict).
- Authorization expiry + account revalidation: the 90s one-slot freshness is measured against the REAL clock at submit (injected-clock seam, integration-tested) and at the final dispatch boundary; the submit path re-reads a FRESH connection scope (status + credential generation required) and enforces REBIND continuity against the decision-time binding (rotation/disconnect/scope change fails closed); the flag gates ONLY the exact approved DEMO owner+connection scope (IREXPRO_CROSS_STRATEGY_DEMO_USER_ID + IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID) — non-DEMO legacy path behavior is preserved and explicitly tested; protective exits untouched.
- Final dispatch boundary: new StrategyExecutionContractService + ExecutionOrchestrator.assertStrategyExecutionContract enforce the persisted-intent binding verification at the ACTUAL final broker dispatch boundary (inside the per-account dispatch critical section, before the market-safety gate and the provider-dispatch commitment, NEW_EXPOSURE PLACE only). Forged (no/shadow/mismatched record), expired (queued/retried/restarted), revoked (disconnect/LIVE flip) and rotated (credential generation change) evidence is a typed STRATEGY_EXECUTION_CONTRACT_INVALID FinalDispatchBlockedException with ZERO provider calls; a positive end-to-end authorized DEMO synthetic case proves the full path (persisted decision → claiming intent → executeTrade → synthetic DEMO adapter FILLS) on real PostgreSQL.
- Economics: attribution prioritizes the AUTHORITATIVE IMMUTABLE INTENT metadata (ti.strategy_code) over earliest-decision governance with an exact owner+connection join (decisions join through broker_connections ownership AND the intent's connection); CLOSED trades WITHOUT closed_at are an EXPLICIT missing-close-time exception cohort — counted as unsettled AND reported separately (closedMissingCloseTime across the types/api/web contract), never silently excluded, never zero-filled; real-PG assertions pin all of it.

### Independent release and native wire checkpoint — 2026-12-02

- [x] Verify prior PR #917 revision 5174b461 descended from consolidated V1 main 94558e36 and all 15 recorded workflows completed successfully.
- [x] Add post-authentication native account identity and first-attempt freshness checks (b42d6099), including fail-closed claimed identity handling; add cTrader synchronous wire fence and refuse deferred guarded frames or unsupported adapter capability (af8bb0cc). Regression fixtures added; exact-head tests not yet verified.
- [ ] Validate exact current authorization/credential revision at final send and retry, independently confirm actual grant/order geometry binding, and test negative and protective-close paths on PostgreSQL and transport fixtures. No synthetic result constitutes broker qualification.
- [ ] Register a reviewed iRexPro Central CI profile with isolated Node/pnpm and PostgreSQL testing, resource limits, reproducible dependencies and signed artifact provenance. Current central executor has Python-only profiles and no registered iRexPro project; existing GitHub Actions checks are not available for the newly pushed private-repo heads.
- [ ] Complete exact-head release gates and guarded startup/rollback rehearsal. Consolidated V1 main is staged but not activated; do not restart while trading sessions or exposure are active. Historical native and PAPER repair remains subject to exact settlement proof and maintenance verification. No new LIVE execution authority.

### Fourth review corrections — PR #917 (2026-12-02, reconciled with b42d6099/af8bb0cc/4cc0cb28)

All three remaining integration gaps of the fourth review (comment 7347135816,
review of exact head 5174b461) are resolved, reconciled WITH the verification
bot's overlapping post-authentication/wire-fence commits so nothing from either
side was lost:

- **DI (finding 1):** `StrategyExecutionContractService` injects the REAL
  `ConfigService` by its CLASS token as a MANDATORY constructor dependency —
  the previous `@Optional() config?: ContractConfigReader` interface token was
  erased at runtime, so Nest could never provide it and the dispatch-boundary
  config re-validation could only ever run against a manually-constructed
  double. Proven by a REAL Nest TestingModule provider-resolution test (the
  module resolves and verifies end to end; a module WITHOUT a ConfigService
  provider fails to instantiate — never silently optional) plus config
  revocation proofs on the real ConfigService; the PG integration spec flips
  real values via `ConfigService.set` on the same instance the service reads.
- **Post-connect + wire fences (finding 2, union of both corrections):** the
  authenticated `adapter.connect` is awaited I/O running AFTER the
  POST_COMMITMENT fence, and the retry fence previously ran only before
  RETRIES — the FIRST `placeOrder` could fire past expiry, past a failed
  connect, or against a credential authenticating a DIFFERENT native account.
  The reconciled boundary now enforces, for every contract-claiming dispatch:
  (0) the adapter must support the synchronous wire fence (`supportsWireGuard`,
  from af8bb0cc — deferred/unguarded transports refuse claimed orders);
  (1) the authenticated connect SUCCEEDED (typed AUTHENTICATION_FAILED
  refusal); (2) the AUTHENTICATED native account id equals the contract's
  verified native account, the authenticated session is the DEMO environment,
  and the DECRYPTED credential's own account reference carries the same
  identity (typed ENVIRONMENT_MISMATCH refusal — not merely the stored row or
  environment label); (3) one-slot freshness re-checked immediately after the
  connect (expiry-during-connect never places); (4) the withRetry loop-top
  fence guards EVERY provider call including the FIRST (a suppressed retry
  propagates the ORIGINAL provider error); (5) the cTrader transport
  ADDITIONALLY invokes `assertWireFreshness` at its wire boundary
  (`beforeWireSend`, from af8bb0cc). All fences throw with
  DEFINITELY_NOT_SENT — zero provider writes, honest committed-but-unsent
  accounting. Unit matrix (failed connect / foreign account / expiry during
  connect / expired before first call / wire-guard refusal) + real-PG
  end-to-end proofs (zero provider calls, persisted DEFINITELY_NOT_SENT
  certainty and reason).
- **Exact identifiers + linkage uniqueness + authorization allowlist (finding
  3):** a dispatch that CLAIMS the authority but carries NEITHER a signal id
  nor a trade-intent id fails closed (INTENT_IDENTITY_UNRESOLVED — the early
  return checks the claim hint first, matching b42d6099's both-identifiers
  requirement); ordinary unclaimed legacy/manual dispatches keep their
  existing behavior. `loadTradeIntent` and `loadPersistedDecision` read ALL
  matching rows and the caller requires EXACTLY ONE
  (INTENT_IDENTITY_AMBIGUOUS / DECISION_IDENTITY_AMBIGUOUS) — LIMIT 1 was a
  choice, not a uniqueness proof, and the schema allows multiple linked
  decision rows. The automation authorization state is checked by EXACT
  ALLOWLIST (only ACTIVE permits execution — every other state including
  ERROR, DISCONNECTED, AUTHORIZATION_REQUIRED and unknown values fails
  closed), replacing the REVOKED/SUSPENDED-only denylist; an ACTIVE state
  carrying a revocation timestamp still fails.
- Reconciliation note: the stale native order-ID vs position-ID warnings are
  being resolved on the SEPARATE V1 stabilization PR (#926, off main 94558e36)
  per the operator's priority split — the V2 branch's regression spec
  documents the two durable identity populations without resolving production
  warnings itself.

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

## P1 — V2 Challenger strategy intelligence (2026-12-02, PR #917)

Evidence: docs/IREXPRO_V2_CHALLENGER_INTELLIGENCE_20261202.md. V1 stabilization,
reconciliation and deployment are owned separately on PR #926 and are untouched
by this workstream. No LIVE or DEMO authority was added, extended or activated.

- [x] V2I-01 Market regime and liquidity context: pure classification over the shared immutable snapshot (TRENDING / RANGING / COMPRESSION / VOLATILE_EXPANSION / ILLIQUID / UNAVAILABLE), spread-vs-ATR and quote-freshness hard gates, regime-aware directional permission per family.
- [x] V2I-02 Continuation intelligence: weighted MTF alignment, pullback depth/duration/retracement, momentum persistence and acceleration, breakout follow-through vs failure, volatility regime; verdict can downgrade a confirmation to PENDING; heuristic probability explicitly advisory and UNCALIBRATED.
- [x] V2I-03 Early-transition discrimination: CONTINUATION_AFTER_PULLBACK / TEMPORARY_RETRACE / EMERGING_REVERSAL / CONSOLIDATION / VOLATILITY_EXPANSION / UNCERTAIN, with earlier-entry benefit vs false-positive risk and rejected competing hypotheses.
- [x] V2I-04 Arbitration v2: BUY / SELL / ABSTAIN / WAIT_FOR_CONFIRMATION; every evaluated strategy retained as a competing hypothesis with an explicit rejection reason; regime/liquidity hard gate; noForcedTrade (inactivity is not an input).
- [x] V2I-05 Reversal forensics on genuine M1 history: 6,045 signals (2024 H1, 4 instruments); 74.2% fired with an unexhausted old trend, 24.2% inside a strong trend, 21.2% against the HTF, 40.3% late, 17.1% premature, 66.3% in an illiquid regime, 28.6% win rate, −0.156R average, calibration gap 0.1535. Rebuilt V2 confirmation fired zero times (dormant, reported as a limitation).
- [x] V2I-06 V1 vs V2 matched comparative replay: identical snapshots, observed spread + commission + slippage, monthly walk-forward folds 2024-01..09 and untouched holdout 2024-10..12. V1 11,224 trades / PF 0.4985 / −0.132R; V2 305 trades / PF 0.5496 / −0.077R. Both lose; V2 cuts capital at risk per decision by ~97%.
- [x] V2I-07 Qualification gates evaluated honestly: V2 fails balanced accuracy (0.4961), Sharpe (−4.94), profit factor (0.5495), max drawdown, positive folds (2/9) and positive instruments (0/4); the confidence gate passes only as coverage, and actual calibration fails.
- [x] V2I-08 Feature ablation: full-policy AUC 0.4817 (below chance); every continuation feature has no measurable incremental value and mtfAlignment is negative (−0.0119). Reported as an unsuccessful experiment.
- [x] V2I-09 Independent challenger runtime contract: independent engine/model/strategy version ids, matched snapshot fingerprint, CHALLENGER-only attribution, independent paper ledger with no V1 allocation reference, LIVE refused at the boundary, duplicate-decision ownership refused, no promotion path.
- [ ] V2I-10 Wire the challenger comparison projection into the read-only Strategy Intelligence dashboard (data model and projection are ready; UI surface pending).
- [ ] V2I-11 Calibrate a continuation/reversal probability on a qualified streaming-tick dataset (XSI-09) with purged walk-forward training; only then may a probability influence authorization.
- [ ] V2I-12 Re-run the forensic and comparative harnesses on a second untouched year before any qualification claim is reconsidered.

### V2 challenger checkpoint — 2026-12-02

- Branch `feat/cross-strategy-intelligence-20261202` at the V2 intelligence
  commit; PR #917 open, not merged; no LIVE or DEMO authority activated.
- Suites: cross-strategy 11 suites / 162 tests, replay 3 suites / 12 tests, API
  typecheck clean; research scripts run read-only over the genuine M1 corpus.
- Honest status: the challenger is NOT qualified. It reduces capital at risk and
  removes the illiquid-trade cohort, but it has no positive expectancy after
  realistic costs on 2024 data, and its heuristic probability is not predictive.
- Genuine blockers: streaming tick data (XSI-09), private owner cohort
  (XSI-10), swap/financing modelling, and a second untouched evaluation year.

### V2 challenger: trained directional model and cost-hurdle gate — 2026-12-03

- [x] V2P-01 Shared directional feature extractor (22 features, completed candles only, train/serve parity by construction; no-look-ahead pinned by spec).
- [x] V2P-02 Trained logistic directional model with purged walk-forward (2024 monthly folds, 1-day + label-window embargo; L2 selected on validation only): 2025 holdout AUC 0.5190 (n=56,962, touched once), 2026 AUC 0.5202 (n=68,310); honest calibration (mean predicted 0.513 vs actual 0.513 on 2025).
- [x] V2P-03 Frozen artifact committed at src (one file shared by trainer and runtime) with provenance and holdout metrics.
- [x] V2P-04 Model wired into all six evaluators as calibratedProbability (HISTORICAL_COHORT basis, model version recorded; explicit null disables).
- [x] V2P-05 MODEL_EDGE_VS_HURDLE arbiter rule: model-informed candidates are refused (ABSTAIN_EDGE_BELOW_COST_HURDLE) until a measured, independently verified positive after-cost edge is recorded; hurdle and model probability traced on every decision.
- [x] V2P-06 Edge-vs-hurdle study on 2024 validation: the model's directed edge (~4% R, real) is NEGATIVE after costs in every conviction decile, session and geometry (M1 scalp / intraday swing / multi-day swing); edge ~0.2-0.3 pips vs hurdle ~1.9-2.7 pips.
- [x] V2P-07 Corrected comparative study (USDJPY pip-value bug fixed: 1000/price, not 10/price — 2024 report regenerated; earlier figures superseded): V1 −$201,580 (11,224 trades), V2 ungated −$4,568 (305), V2 + model gate 0 trades / $0 on both 2024 validation and the 2025 holdout run once.
- [ ] V2P-08 A genuine trading edge requires either round-turn costs below ~0.5 pips or a stronger alpha source (tick/order-flow data — the standing XSI-09 blocker). Until one is independently verified, the gated challenger correctly refuses to trade; this is the measured-profitable behaviour at the current cost structure.

No LIVE or DEMO authority was added or activated; the quarantine, arbitration
scope and execution-contract boundaries are unchanged.
