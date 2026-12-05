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

### VPS production dependency audit — cross-spawn high advisory remediation — 2026-12-04

- Exact-head Release Security workflow identified high advisory GHSA-w3gc-668g-rf8f / CVE-2026-137197 in `cross-spawn@7.1.0`, reachable through `apps__api > typeorm > glob > foreground-child > cross-spawn`. Advisory patched version is 7.1.1. Its described command-injection condition concerns Windows `cmd.exe` batch-file invocation; the production VPS is Linux, but the enforced VPS dependency policy blocks all high/critical findings in API/Web/Admin regardless.
- On isolated branch `fix/cross-spawn-7.1.1-security-20261204`, raised the existing targeted pnpm override `cross-spawn@7.0.6` from `7.1.0` to `7.1.1` and regenerated `pnpm-lock.yaml` with `pnpm install --lockfile-only --ignore-scripts`.
- Verified `pnpm why cross-spawn -r` resolves one version only: `cross-spawn@7.1.1`. `scripts/security/filter-vps-production-audit.mjs` returned `blockingAdvisoryCount: 0` and `VPS production dependency audit passed: no high/critical deployable advisories`.
- Full `pnpm audit --prod` still exits 1 because the complete workspace has other advisory entries outside the VPS API/Web/Admin high/critical policy scope; the filtered deployable report is clean. Do not describe the entire workspace as vulnerability-free.
- `pnpm --filter @irexpro/api build` passed. Targeted migration regression `1796270000000-ConcurrentAccountSessionAuthority.spec.ts`: 4/4 passed. `git diff --check` passed. No staging install, runtime restart, or deployment occurred.
- Remaining: exact-head CI and independent review for the security PR; then re-run the production dependency audit on merged main and regenerate a fresh exact-main hosted runtime candidate. This patch does not authorize production activation.

### 2026-12-05 — Engine.IO security finding and remediation candidate
- Exact-head Release Security on synchronized PR branches now reports one remaining high advisory: `engine.io` GHSA-c8pq-854x-25q2 / CVE-2026-144306, fixed in 6.6.13. The advisory concerns unbounded chunk buffering on polling POST requests; the repository's current resolved version was 6.6.12.
- Created isolated branch `fix/engine-io-6.6.13-security-20261205`; package override now targets 6.6.13 and lockfile package/integrity/snapshot references were updated using the published npm 6.6.13 integrity value. This is a source candidate only; lock integrity and CI still need independent verification.
- Next: complete install/lock validation, builds, socket.io/realtime tests and filtered VPS audit; open/merge the security PR only after independent review and all required checks. No runtime deployment or service operation occurred.

## 2026-12-04 — isolated shadow collector drain implementation

- Created clean worktree from `origin/main` at `1e7e684bbf831ee9599ce2b957105ddbbccf4526`; branch `fix/shadow-collector-graceful-drain-20261204`.
- Updated `watch-owner-demo-low-peak-profit-shadow.cjs`, `watch-owner-demo-usd-crosspair-forward.cjs`, and `watch-owner-demo-usd-trade-alignment.cjs`: handlers register before initial scan, stop future scheduling, await the active scan and per-cycle PostgreSQL client close, emit research-only drain watermarks, and use idempotent stop promises without forced exit.
- Validation: syntax checks passed; test suites passed 12/12, 10/10, and 11/11 respectively; `git diff --check` passed.
- Commit: `765af714` (`fix(research): drain low-peak shadow scan on shutdown`), pushed to origin.
- This is three of 19 collector scripts. The other 16 remain unmodified and unqualified for graceful drain. No PM2 process was stopped/restarted, no staging source or config was edited, and no runtime deployment occurred.
- PR #985 CI: 12 checks passed; off-VPS runtime compilation remained pending at the last check. PR #985 still requires independent review; do not self-approve or merge.
- Release and maintenance controls remain unchanged: candidate-only artifacts are not deployable; the public host still points to staging runtime; production roots are empty; maintenance fence remains held; no database migration, financial repair, broker order, or trading session start was performed.


### Additional collector drain implementation — 2026-12-04

- Extended graceful signal handling to eight more read-only workers: Pepperstone main-counter virtual audit, forward-direction calibration, native quote snapshots, prospective candle outcomes, M5 quote readiness, sampled exit-path audit, loss-pattern shadow, and recovery-risk shadow.
- Each async worker stops new scheduling, awaits its active cycle, closes its own DB client where applicable, and emits a final research-only drain watermark. Native quote and loss-pattern watchers no longer force immediate `process.exit(0)` on normal SIGTERM/SIGINT. The recovery-risk watchdog retains its intentional timeout/repeated-failure restart behavior but is disabled during graceful shutdown.
- Validation: all eight `node --check` passed; grouped focused tests passed 52/52 and 35/35. Existing ESLint binary is absent from this clean worktree (`pnpm --filter @irexpro/api exec eslint ...` reports command not found); CI remains authoritative for lint.
- Total collector scripts hardened: 11/19. Eight remain. Changes remain isolated and not deployed; no PM2 process was stopped or restarted.


### Completion of collector source-level graceful shutdown pass — 2026-12-04

- Completed isolated source-level SIGTERM/SIGINT drain handling across all 19 identified research collectors. This includes stopping future timer ticks, waiting for in-flight scans/audits, closing PostgreSQL clients, waiting for the forming-candle scorer child to exit on intentional shutdown, and emitting final research-only drain watermarks. Normal graceful shutdown no longer calls immediate `process.exit(0)` in the affected watchers. Intentional watchdog restart behavior remains for genuinely stalled/repeated-failure cases and is disabled while a graceful drain is in progress.
- Final additional changes cover `collect-owner-demo-forming-candle-snapshots.cjs`, `owner-demo-forming-candle-forward-shadow.cjs`, `collect-owner-demo-m5-asof-context.cjs`, `collect-owner-demo-prospective-entry-timing.cjs`, `watch-owner-demo-entry-blockers.cjs`, `watch-owner-demo-net-r-walkforward.cjs`, `watch-owner-demo-weak-reversal-ceiling-forward.cjs`, and `audit-owner-demo-drawdown-guard-postexit.cjs`.
- Validation: `node --check` passed for all 19 named scripts. Combined focused `node --test` run across 18 available test files passed 201/201. Recovery-risk watcher has no dedicated adjacent test file; syntax check passed. `git diff --check` passed. ESLint executable was not installed in this clean worktree; CI changed-file lint must provide that independent check.
- Important remaining qualification: 201 existing tests do not equal 19 child-process SIGTERM/SIGINT integration tests. Still required: prove signal delivery, in-flight operation completion, DB close, child exit, durable evidence flush, bounded escalation, and final per-process watermarks. No PM2 process was stopped or restarted.
- All 19 source changes are isolated on `fix/shadow-collector-graceful-drain-20261204`; no staging runtime was modified and no deployment occurred. PR #986 has a prior exact-head CI pass, but this amended head must complete a fresh CI run and receive independent review. PR #985 remains clean with substantive checks passed and independent review outstanding.
- No production release, public ingress change, maintenance-fence release, database migration, financial repair, broker order, or trading session start occurred. Existing revision-2 maintenance admission fence remains held.

- Added `shadow-collector-graceful-drain.test.cjs`: two inventory-wide tests assert every one of the 19 collectors declares SIGTERM and SIGINT handling, emits a final `DRAINED` watermark, and contains no forced `process.exit(0)` normal-shutdown path. Both pass. This is a static source-contract test, not a substitute for pending real child-process signal integration tests.

### Fresh PM2 process and output-watermark audit — 2026-12-04

- Read-only PM2 inventory confirms 19 research collectors remain online alongside the four staging application processes. All 19 collector command paths resolve under `/home/lightworld/webapps/irexpro-staging/apps/api/scripts`; they remain supervised by PM2 with autorestart enabled. No process was stopped, restarted, signalled, or reconfigured.
- Two collectors need elevated attention before any drain: `irexpro-owner-loss-pattern-forward-shadow` reports PM2 `restart_time=4589` (current PID 3166001, observed process age about four minutes at audit), and `irexpro-forward-direction-shadow` reports 13 restarts (PID 1310954). The latter's current error log repeatedly reports `NOT_OWNER_PEPPERSTONE_DEMO_USD` and `NO_VERIFIED_RECENT_RESEARCH_SNAPSHOT`; the last 200 lines contained 65 occurrences of each. Earlier rotated logs also show database statement timeouts. Treat this as a stale/mis-scoped research collector and operational churn, not evidence of broker connectivity or trade authority.
- The owner-loss process's current PM2 output/error log paths exist but are zero bytes with older modification times; `/proc/<pid>/fd/1` and `/proc/<pid>/fd/2` resolve to PM2 sockets, not direct log files. Historical rotated logs contain normal shadow output, but they do not provide a current final watermark. This confirms the current PM2 output watermark is not yet trustworthy enough to authorize shutdown.
- The other 17 collector processes reported zero PM2 restarts at this snapshot. This is a point-in-time PM2 inventory, not proof of healthy work, DB quiescence, or durable evidence.
- Required before drain: investigate the 4,589-restart owner-loss history without restarting it; correct or formally retire the mis-scoped forward-direction collector only in a reviewed immutable build; prove PM2 log-bus/rotation capture and durable research-file watermarks; then exercise the new graceful shutdown in a disposable environment and collect final watermarks. Existing staging checkout and all PM2 processes remain untouched.
- Follow-up PM2 daemon-log attribution refined the 4,589 counter: the root PM2 daemon log contains 276 `Stopping app` events for `irexpro-owner-loss-pattern-forward-shadow` on 2026-12-04, and all 276 matching exits are code 0 via SIGINT followed by PM2 starting the process online. This is evidence of repeated external/managed clean restarts, not 276 application crashes. The initiating controller remains unidentified; no matching restart command was found in the bounded systemd/cron/project script search. The current staging script still contains watchdog/repeated-failure `process.exit(1)` paths, so natural failures remain possible outside this observed set.
- The iRexPro disk-guard service is configured to prune rotated PM2 logs older than one day when disk free falls below 8 GiB. This explains why historical PM2 app-log evidence may be incomplete; it does not establish the trigger for the clean restarts. The CPU guard only applies cgroup CPU throttling/renice/ionice to a specific Python training process; it does not stop the Node collector.

### Additional systemd research workload discovered — 2026-12-04

- The 19 PM2 collectors are not the complete research-worker inventory. An additional `irexpro-v2-shadow.service` is triggered by enabled/active `irexpro-v2-shadow.timer` every minute (calendar at second 15). It is a oneshot Node runner under `/home/lightworld/webapps/irexpro-staging/.cache/v2-shadow-runtime`, guarded by `flock`; runtime `SHA256SUMS` verification passed.
- Source review confirms the runner opens PostgreSQL with `default_transaction_read_only=on`, a 5-second statement timeout, repeatable-read read-only transaction, then rolls back; it writes a private append-only observations ledger with `fsync` and atomically renames a report. Its output repeatedly reports `authority=NONE`, `researchOnly=true`, `sourceStatus=NO_UNIQUE_ACTIVE_SOURCE`, and empty `perInstrument`; no active source is selected at the observed runs. The timer remains enabled/active and the oneshot service was inactive after each run at audit. No service or timer was stopped or modified.
- This is a 20th research workload to include in maintenance/drain orchestration. The timer must be stopped only in the reviewed maintenance sequence, then any in-flight oneshot must be observed to completion before DB backup/migration/restore or other maintenance. It currently has no explicit SIGTERM handler; read-only transaction safety limits DB impact, but termination can still interrupt a report/leave a temporary file. Add an isolated cancellation/atomic-report test and bounded systemd stop policy before treating it as fully drain-certified.
- Additional current process snapshot: owner-loss collector restart counter advanced to 4,590; PM2 reports `unstable_restarts=0` and current RSS about 176 MB. This is cumulative PM2 restart accounting; 276 same-day daemon events are verified clean SIGINT/exit-0 stops. No causal controller is identified. CPU guard script only throttles/renices the Python training process; disk guard can prune old rotated PM2 logs when free space is below 8 GiB.
- Follow-up source review found and corrected a shutdown-order issue in the forming-candle scorer: graceful stop now waits for the active scoring stage to finish before sending SIGTERM to the scorer child, then closes PostgreSQL and emits the final watermark. Added a regression asserting this order. The expanded static contract suite passes 3/3; with the 201 existing focused tests, the verified total is now 204/204. This still does not replace real child-process signal integration tests.

### Shadow collector startup-drain race follow-up — 2026-12-04

- A source-order audit found four DB-backed long-running collectors registered SIGTERM/SIGINT only after the first PostgreSQL connection (and, for the forming-candle scorer, the owner connection lookup). A stop during initial connection establishment could therefore bypass the graceful drain watermark.
- Fixed all four by capturing SIGTERM/SIGINT before connection startup, retaining an early signal until the database is connected, closing the connection, and emitting a final research-only drain watermark. For the scorer collector, an early signal during the owner connection lookup closes the DB before starting the scorer child.
- Extended `shadow-collector-graceful-drain.test.cjs` with a source-order contract across these four scripts. Focused contract suite passed 4/4; `node --check` passed for all four changed scripts; `git diff --check` passed.
- A broad ad-hoc `find ... '*.test.cjs' | xargs node --test` sweep reached 485 individual tests but exited 123 because three unrelated test files could not load the `dotenv` dependency in this intentionally clean worktree. This is an environment limitation, not a passing full-suite result; exact-head GitHub CI is still required.
- No PM2 process was stopped or restarted. The revision-2 maintenance fence and all research-only/no-order constraints remain unchanged.
