# iRexPro execution checkpoint — 2026-12-04

## Repository and verified V1 identity

- Canonical repository: `Chrix4u/irexpro`.
- Main baseline at latest checkpoint refresh: `f57f18187cab400ac2bf470e0f27862b0c9bbb62` (PR #970 merged).
- V1 trading intelligence is the existing NestJS Plan-B/M1 engine in `apps/api`, identified by persisted versions `external-provider/irexpro-multimodel-ensemble-v1/demo-v1` and `external-provider/irexpro-m1-tactical/m1-tactical-v2-m5-lifecycle`.
- The Python `baseline-xgboost-v0.1.0` registry fallback is a separate heuristic scaffold, not V1. V4/V85 are separate shadow-only challengers with no execution authority.
- The authenticated staged candidate `f57f18187cab400ac2bf470e0f27862b0c9bbb62` remains staged, not activated; its runtime manifest still says `CANDIDATE_ONLY_NOT_DEPLOYABLE`.

## Recent verified delivery

- PR #953 recorded exact V1 lineage and exact-main source comparison.
- PR #954 added digest-pinned PostgreSQL 18.1 packaged-layout rehearsal; PostgreSQL 16 and 18.1 full maintenance/package rehearsals passed.
- PR #956 added connection-scoped approved LIVE M1 risk-policy regression coverage; API lint/tests/build, PostgreSQL concurrency, CodeQL, security, hosted runtime candidate and required CI passed. Merged as `b0a72a03ae01a4ad96cd3e25a8e8fee45fbda9d0`.
- PR #957 updated the persistent backlog with PostgreSQL 18.1 and exact-main evidence.
- PR #958 fixed the prospective outcome summary CLI's missing canonical-root argument and added a regression; all required checks passed.
- Current-main exact checks for `fe33079bd5da2abbd1b8f8566c5957d8a79bd083` were still running when this checkpoint was prepared. Re-query before using this SHA as a release identity.

## Model validation status

- The V1 Plan-B/M1 engine remains implemented and present in the staging runtime; do not confuse it with the Python scaffold.
- Owner-scoped DEMO research shows negative realized net expectancy after broker commission/swap despite a positive raw forecast mean. Reversal routes remain negative; Trend Continuation is small and near-flat. Shadow calibration improves forecast error modestly but does not prove profitability.
- Weak-reversal advisory has false positives on actual winners; do not turn it into a hard entry veto.
- V4 broker scoring previously returned `WAITING_FOR_BROKER_DATA` and the configured scanner OHLCV probe returned HTTP 403. Do not guess a different connection or alter broker/session authority.
- Targeted Node research regressions reported 23/23 passing. Python AI-engine pytest was unavailable on the VPS because pytest is not installed; no runtime packages were installed.

## Runtime and operational state

- Public staging API live/ready and login endpoints returned HTTP 200.
- API, web, admin and AI staging PM2 processes were online with zero restarts during the latest health check. No core service was restarted.
- A read-only owner loss-pattern shadow watcher showed repeated graceful restart history and an observed RSS snapshot above its 140 MiB PM2 ceiling. A 256 MiB source config change is proposed in PR #960; it has not been applied to the running process. Do not restart/reload this watcher as part of the current investigation.
- The staging maintenance admission fence remains held at revision 2; all recorded sessions were ENDED at the last read-only audit. The public host currently serves the staging checkout, not a proven production runtime.
- The catalog-visible `lightworld_irexpro_db` is an unverified candidate only. Do not connect to it or treat it as production without approved private configuration and owner proof.

## Owner rollout direction

- Prepare a production-ready release for a small invited customer pilot before broad rollout.
- Do not disable existing broker connections, strategies, models, trading capabilities or the current LIVE configuration as a precautionary shortcut.
- Internal verification and pilot must use the same immutable source/build/runtime/model/API/migration release. Only environment secrets, tenant/account credentials, entitlements and explicit account risk profiles may vary.
- Preserve route-specific broker certification, tenant isolation, consent/authorization, risk grants, final-dispatch controls, broker-native reconciliation, monitoring, incident response, backups, rollback and support runbooks.

## Blocking prerequisites and next actions

1. Establish approved production private configuration and exact production database identity/purpose.
2. Establish retained maintenance-fence owner token and independently prove predecessor supervisor/ingress ownership and worker/ingress drain.
3. Complete fresh backup plus isolated restore verification, then use the protected maintenance workflow in exact phase order.
4. Complete exact account-scoped broker-native uncertain-order and position reconciliation; preserve unresolved evidence as pending.
5. Complete atomic maintenance admission/final-dispatch drain, tenant-isolation and operational pilot gates.
6. Run prospective model evaluation by instrument, side, session and independent time fold; keep V4/V85 shadow-only until their own evidence gates pass.
7. Deploy only a verified immutable candidate after exact-head CI, migration compatibility, rollback and measured health evidence pass.

No production DB mutation, broker order, LIVE/DEMO session start, trading configuration change, PM2 restart or runtime activation was performed by this checkpoint.


## 2026-12-04 session continuation — current read-only evidence

- Rechecked the staging maintenance drain: 258 unresolved historical orders; zero non-ended sessions, open/pending trades, unexpired grants or pending confirmations. The staging fence remains held at revision 2. This does not certify broker/worker drain.
- Paper terminal allocation dry run: 435 eligible exact terminal allocations; 2,964 orphan allocations excluded. No rows changed.
- Completed a fresh authenticated, read-only native DEMO history plan for all 258 unresolved orders across two exact owner-scoped cTrader accounts. Both accounts had zero open positions and zero working orders; all 142 history windows completed. The private owner-only receipt verified all 248 candidate identity/version snapshots after provider reads and passed its digest/scope integrity check.
- Current classification: 248 exact native-market-close candidates and 10 exceptions: 1 invalid local exit price, 4 unproven close-dispatch timestamps, 1 non-market native close, 2 absent closing deals, and 2 native/local economics mismatches. Exceptions remain pending. The receipt is stored under the restricted iRexPro secure-artifacts root; no account IDs, credentials or receipt payload were committed.
- No repair transaction was executed. The accounting apply path still requires independent approval bound to the exact receipt, owner, held maintenance revision/token and fresh locked cohort. No production or staging financial rows changed.
- PR #961 merged as `5767c26218c2de94723e6c39f57bd0e66957388f`; PR #965 merged as `5f51d617ec8050c7561eac8bc3e095e2f481fb3c`. The 256 MiB PM2 ceiling is applied to the isolated read-only loss-pattern watcher only; post-reload stability monitoring is in progress. No core API/web/admin/AI service was restarted.
- Next: independently review the 10 exceptions; obtain separately approved exact-receipt accounting authorization before booking the 248 candidates; maintain the staging/production maintenance hold; continue owner-scoped broker/session binding and prospective V1/Plan-B model evaluation. No production activation, broker order, LIVE/DEMO session start, PM2 restart or runtime switch occurred.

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


## 2026-12-04 hosted staging delivery continuation

- The owner confirmed the repository variables `STAGING_CD_ENABLED=true`, `STAGING_SSH_PORT=22` and `STAGING_SSH_USER=root` are already configured. The staging deploy job is skipped because the checked-in workflow condition starts with hard-coded `false &&`; the old path is held because it builds on the VPS. This is not a missing-variable problem.
- Exact main SHA: `f57f18187cab400ac2bf470e0f27862b0c9bbb62`. Hosted runtime build run `47310489192` and release gate run `47310489265` passed. The three exact-revision artifacts were authenticated, digests verified, and signed provenance checked.
- Inactive immutable candidate installed at `/home/lightworld/releases/irexpro-hosted/f57f18187cab400ac2bf470e0f27862b0c9bbb62`; receipt status `AUTHENTICATED_STAGED_NOT_ACTIVATED`. Target ABI preflight passed (AlmaLinux 9, x86_64, glibc 2.34, Node 22.23.5, Python 3.11.13). Manifest still says `CANDIDATE_ONLY_NOT_DEPLOYABLE`.
- Read-only staging DB inspection: `irexpro_staging`, PostgreSQL 18.1, ~6.8 GB, 86 applied migrations and six pending migrations. Migration preflight found no duplicate non-ended sessions, active risk grants or pending confirmations. No migration was applied.
- Read-only quiescence check passed; API live/ready and AI health returned 200, public login 200, admin 307. This is not worker/ingress drain evidence.
- Critical admission hold: `trading.maintenance_admission` remains held at revision 2 under `owner-authorized V1 maintenance`. The original owner token file was not found. Do not read the DB token, reconstruct it, or release the fence. The previous checkpoint explicitly requires the retained token and maintenance closeout evidence.
- No PM2 service was restarted, no runtime was activated, no broker request/order was sent, and no DEMO/LIVE session was started. Existing Plan-B/M1 and shadow workers remain untouched.
- Next: recover the original owner-only fence token file and closeout evidence through the authorized operator; then complete restore-verified backup, exact migration, runtime activation/rollback and measured health sequence. Keep the candidate inactive and staging admission fenced until then.

- Staging backup evidence: root-private custom-format backup `/root/irexpro-staging-backups/irexpro_staging_before_f57f1818.dump` (776,068,133 bytes), SHA-256 verified, `pg_restore --list` passed. It has NOT been restored into an isolated database because the staging role lacks `CREATEDB`/superuser and local postgres peer authentication is unavailable; do not call this restore-verified.

### 2026-12-04 maintenance-token recovery and exact-main CI refresh

- [x] Supersedes the earlier statement that the original owner token file was not found: a retained root-private operator artifact in the pre-maintenance recovery bundle was located. Its file mode is owner-only (0600), and its metadata aligns with the revision-2 fence installation record.
- [x] Verified the retained artifact against the current staging fence using a parameterized, read-only database comparison that returned only a Boolean match, revision and owner label. The token value was not selected from the database, printed, copied into GitHub or exposed in output.
- [x] The retained artifact matches the current revision-2 fence and expected owner label. Preserve the original artifact; do not replace it, reset the fence, release admission or treat token recovery alone as maintenance closeout.
- [x] Exact current-main commit `4e422b5db4b47cc0f2ae059ea3c5bceaa818d905`: Hosted Runtime Build Candidate run `47332440107`, Main Staging Release Gate `47332440449`, Release Security `47332440181`, and Production Maintenance Rehearsal `47332440442` all completed successfully. Security checks include lock integrity, VPS production dependency audit, tracked-source secret scan, CodeQL and CycloneDX SBOM. Maintenance rehearsal passed packaged PostgreSQL 18.1 compatibility, end-to-end regression, full disposable-PostgreSQL phase rehearsal and pure maintenance contracts.
- [ ] These CI successes are candidate/rehearsal evidence, not production activation or proof that the VPS has been migrated. The existing staged runtime remains inactive until the exact current-main candidate is authenticated and the protected maintenance sequence is independently satisfied.
- [ ] Maintenance closeout remains blocked: the installation record explicitly reports worker drain unverified; the 258-order cohort still has 10 evidence exceptions; the recovery backup is archive-verified but not isolated-restore-certified; supervisor/ingress ownership and quiescence remain unproven. Keep revision 2 held, preserve unresolved evidence and do not run migrations, financial repairs, service restarts, runtime activation or broker session/order actions.

- Recovery-bundle clarification: its separate `FRESH_SELECTIVE_RESTORE_EXACT_MIGRATION_REHEARSAL_PASS` record confirms a selective restore and exact migration rehearsal with financial records unchanged and maintenance refusal behavior preserved. It explicitly does **not** certify a full database restore; the full restore remains pending.


## 2026-12-04 — broker evidence and premature-close guard continuation
- Refreshed schema-5 authenticated read-only native DEMO history for the complete 258-order cohort across two owner-scoped cTrader DEMO connections. Both account snapshots had zero open positions and zero working orders; all 142 history windows completed, 248 exact candidates had current order/trade/account identity and version verification, and the 10 exception rows remained explicitly unadjudicated. Private receipt and account identifiers remain outside Git.
- Cross-checked the uploaded cTrader statement against the Pepperstone USD subset. Matched trades reconcile realised P&L + commission + swap exactly. Statement fingerprints corroborate selected exception economics, but do not prove which local close request caused each provider deal. The separate EUR account is not covered by that CSV.
- Created review branch fix/closed-demo-close-economics-guard-20261204 from main 42c68315db02d0cb398fefb56a508d9d32d61e6a. Corrected closeTradeFromProvider() so absent or incomplete close economics keep trades RECONCILIATION_PENDING rather than falsely terminal; added dedicated audit action and regression cases.
- Verification: reconciliation service Jest 81/81 passed after final formatting; adjacent state-reconciliation caller Jest 79/79 passed; full Nest API build passed; ESLint, Prettier and git diff --check passed. Exact-head GitHub API CI, Required CI Gate, Release Security (including CodeQL), Risk Execution Concurrency, Production Maintenance Rehearsal, Hosted Runtime Build Candidate and protected-runner regression workflows all passed. PR #974 reports mergeable/clean with zero CI failures.
- The source branch is not deployed. No financial rows, order fills, account balances, broker positions, sessions, maintenance fence, runtime services or production/staging activation were changed by this workstream.
- Current blocker: PR #974 awaits independent review (none requested or submitted yet). Do not self-approve or merge this accounting-state correction. No deployment, runtime activation or historical financial repair occurred. Keep the ten historical evidence exceptions unresolved; require a separately reviewed approval bound to a freshly collected private receipt before any append-only closure archive or order disposition.

### Post-merge verification — PR #974 — 2026-12-04

- PR #974 (`fix(execution): keep unproven provider closes pending`) was independently approved by `agbotah` and merged into `main` at `d1c37b8e187fc3e848fd28a586b7098a511996fa` (merge time 16:46:51 UTC). This supersedes the earlier pre-merge blocker note above.
- A clean detached checkout of the exact merge commit was created at `/home/lightworld/dev/irexpro-postmerge-20261204`; fetched `origin/main` resolves to the same SHA. `pnpm install --frozen-lockfile` completed from the committed lockfile.
- Post-merge local verification: `reconciliation-resolution.service.spec.ts` passed 81/81; `state-reconciliation.service.spec.ts` passed 79/79; `pnpm --filter @irexpro/api build` passed; `git diff --check` passed. These checks ran against the exact merge commit.
- Exact merge-commit GitHub check-runs endpoint reports 26 checks: 20 successful, 6 skipped, zero failures. The skipped jobs are optional research/UAT jobs and the staging deployment job; the latter remains intentionally skipped. Required build/test, CodeQL, full API lint, PostgreSQL concurrency, hosted packaging and disposable maintenance rehearsal checks passed.
- The source correction is merged and verified, but it is not deployed. Hosted artifacts remain candidate-only; the staging maintenance admission fence remains held at revision 2. The retained owner token is not by itself maintenance closeout. Worker drain, full isolated restore certification, supervisor/ingress quiescence, and adjudication of the 10 historical evidence exceptions remain outstanding. Do not run migrations, financial repairs, service restarts, runtime activation, broker orders or session starts until the separately authorized maintenance closeout is complete.
- Historical reconciliation remains unadjudicated for the 10 evidence exceptions. Do not infer broker causality or write settlement from statement arithmetic alone.
- Next unblocked work: update the module acceptance matrix for the merged close-proof guard; continue independent API/web/mobile/broker contract acceptance and read-only release verification. Keep staging deployment and all financial mutations gated by the existing owner-controlled maintenance process.
- BRK-03 follow-up inspection: existing draft PR #841 is 184 commits behind `main` and diverged by two commits; do not merge or cherry-pick its stale branch. Current `CTraderAdapter.getClosedTrades()` still advances from the last returned timestamp under an ascending-order assumption, while a separate strict single-page DEMO helper correctly rejects truncated pages for its narrower recovery use. PR #841 proposes bounded millisecond-window subdivision and duplicate/account/range checks, but its synthetic tests assume inclusive provider time bounds. The PR itself records that inclusive-bound behavior still needs authorized, non-mutating DEMO verification. Rework from current `main` only after that provider contract is established; until then keep truncated history untrusted and do not use it to settle trades.


### Full isolated restore and six-migration rehearsal — 2026-12-04

- [x] Supersedes the earlier statement that a full isolated restore had not been completed. A separate isolated PostgreSQL 18 instance was populated from the verified custom-format staging backup; all 74 application tables were present, including the maintenance admission, admission history and LIVE relative-protection receipt tables that were absent from the first incomplete restore attempt.
- [x] The isolated restore's `pg_amcheck` structural check passed after installing the extension only in the isolated database. Heap tables and B-tree indexes were checked with exit code 0.
- [x] TypeORM `migration:show` against the isolated restore identified exactly six pending migrations after the 86 already applied. The exact current-main migration runner applied all six in a single transaction and committed successfully; the isolated migration ledger now contains 92 rows.
- [x] Post-migration checks verified all 56 historical session rows received a logical account key; both new session uniqueness indexes and both account-scoped grant/confirmation indexes exist; all three historical evidence/reporting tables exist; six append-only triggers and both new order constraints exist; zero non-ended sessions were present.
- [x] Post-migration `pg_amcheck` completed with exit code 0. The concurrent account-session authority migration regression suite passed 4/4 tests, including duplicate refusal and fail-closed rollback behavior.
- [ ] This is isolated restore and migration-rehearsal evidence only. No staging migration, staging financial mutation, runtime activation, service restart, worker stop, broker order/session action or maintenance-fence release occurred.
- [ ] Maintenance closeout remains blocked. Read-only PM2 inventory currently shows 23 iRexPro processes (19 shadow workers plus four staging services) online. Two separate Nginx master processes are present; ownership, upstream routing and quiescence must be established before any drain. The 10 historical reconciliation evidence exceptions remain unresolved.
- [ ] Next: preserve the held revision-2 fence; finish owner/supervisor/ingress ownership and worker-drain evidence, resolve or explicitly retain the 10 reconciliation exceptions under their evidence policy, then perform separately authorized staging migration and immutable release activation only after all closeout gates pass.

### Read-only ingress, supervisor and live maintenance-fence verification — 2026-12-04

- [x] Identified the active public ingress owner: Apps Nginx master PID 1216516 uses `/usr/local/apps/nginx/etc/nginx.conf` and the active Webuzo vhost include. The public `irexpro.lightworldtech.com` HTTP/HTTPS vhosts include `/var/webuzo-data/nginx/custom/domains/irexpro.lightworldtech.com.conf`; its web fallback and static assets proxy to `127.0.0.1:3005`, while `/api/v1/` and the exact TradingView callback route proxy to `127.0.0.1:3010`. The Nginx configuration syntax test passed. No Nginx reload or configuration edit occurred.
- [x] Confirmed both public upstream listeners are processes launched from `/home/lightworld/webapps/irexpro-staging`: Next web on 3005 and the Nest API on 3010. The staging AI service runs on loopback 8011. The public production hostname therefore currently serves the staging checkout/runtime; this is an explicit release-lineage and environment-isolation blocker, not a production release verification.
- [x] The four iRexPro PM2 application services (API, AI, web, admin) and all 19 `irexpro-*` shadow processes are supervised by the root PM2 daemon. The 19 shadow entries resolve to named periodic audit/collection scripts under the staging checkout, use PM2 autorestart, and are not Bull/Redis queue consumers. Several write private, bounded evidence beneath `/home/lightworld/webapps/irexpro-research`; preserve these files and each collector's final state before any separately authorized drain. No process was stopped or restarted.
- [x] Runtime flag inspection (names/Boolean values only; no secrets emitted) found the API's scanner and broker-native M1 quote collection enabled, with AI scheduler flags enabled. Source confirms the M1 scheduler wakes periodically when the scanner binding is present; the separate AI-engine signal scheduler is documented as paper-mode-only and never directly executes trades.
- [x] Read-only query against the actual staging database (not the isolated restore) found maintenance admission revision 2 with the owner-authorized maintenance label; all 56 trading sessions are `ENDED` (35 historical `FULL_AUTO`, 21 `PAPER_ONLY`); no orders were created in the prior 24 hours. Two active database queries were observed at the instant of the snapshot, so database/process quiescence is not certified.
- [x] Inspected the installed database trigger function definitions. `trading.enforce_maintenance_admission()` fails closed when the maintenance row is missing or its operator token is non-null, and rejects transition to `trading_sessions.status='ACTIVE'` or `orders.status='DISPATCH_COMMITTED'`. Session ending, close/CANCEL, fill booking and reconciliation are deliberately not blocked. Both triggers are installed on the actual staging database. The token value was never selected or printed.
- [ ] Do not infer full quiescence from the absence of active sessions or recent orders: the M1 scanner/quote collector is enabled, PM2 research collectors remain live, and active DB queries were observed. Preserve the held revision-2 fence. No migration, fence release, worker drain, service restart, Nginx reload, broker request/order or runtime activation occurred.
- [ ] Before any release, resolve the public-host-to-staging runtime mismatch through a reviewed immutable release plan; record collector artifact/state preservation and process-specific drain evidence; recheck DB activity and active sessions immediately before closeout; retain the 10 historical reconciliation evidence exceptions as unresolved until causal proof exists.

### Release lineage and collector shutdown-depth audit — 2026-12-04

- [x] Inspected the only existing root-owned immutable release directory: `irexpro-releases/5828054df88a6f5a308977fcbfdc68dd8e1f117e`. Its `SOURCE_SHA` is `5828054df88a6f5a308977fcbfdc68dd8e1f117e`; its `STATUS` and launch plan explicitly say `CANDIDATE_ONLY_NOT_DEPLOYABLE`. Its installation evidence references an older CI run and says staged/not activated; its schema rehearsal is a disposable packaged restore, explicitly not production backup/rollback certification. Do not repurpose or activate this candidate.
- [x] Confirmed the current public web/API runtime is PM2 `irexpro-web-staging` and `irexpro-api-staging` from the staging checkout, while the immutable candidate is separate and no production symlink/cutover was found. The nominal production roots `/home/lightworld/webapps/irexpro`, `/home/lightworld/webapps/irexpro-admin`, and `/home/lightworld/webapps/irexproadmin` are empty directories. Public traffic still routes to the staging listeners. This is a critical deployment topology gap requiring a new reviewed release and cutover plan, not an in-place pointer flip.
- [x] Expanded the 19-collector shutdown review: eight scripts have no explicit SIGTERM/SIGINT handler; some of the remaining handlers clear timers but immediately call `process.exit(0)` without awaiting an in-flight scan; other scripts do wait for `busy` before closing PostgreSQL. A signal handler alone is not proof of graceful drain. Do not PM2-stop these processes until each script is classified, its last durable watermark and open transaction state are captured, and safe drain/timeout semantics are implemented and tested on a separate build.
- [x] Updated PR #985 head CI snapshot: SBOM, secret scan, dependency audit, Python lock audit, full disposable-PostgreSQL rehearsal, packaged PostgreSQL 18.1 compatibility, packaged E2E and maintenance contracts passed; CodeQL, Node runtime compilation and required aggregate gate were still pending at this observation. This is a moving check snapshot; re-query before review/merge.
- [ ] Do not treat the historical candidate or its disposable schema fixture as a production-ready release, production backup restore, or rollback certification. Rebuild the exact current reviewed main SHA through the hosted artifact pipeline, verify all component digests and target ABI, then rehearse clean-host integration, configuration/model compatibility, production backup restore, service supervision, health and rollback without cutover.
