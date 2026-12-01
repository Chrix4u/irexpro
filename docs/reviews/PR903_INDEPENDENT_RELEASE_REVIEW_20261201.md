# PR #903 — Independent Release Review

**Candidate:** `7d86ad7feaf426d4c87992c5c3b7651fb87beecb` (`origin/pr/903`)
**Base:** `main` at `64a6dc1a88c1a7691637f0a7487bf488524871a7`
**Review date:** 2026-12-01
**Reviewer:** z.ai (independent research/release review)
**Verdict:** **NO INDEPENDENT APPROVAL.** The implementation is a
candidate-only packaging and diagnostics change. It does not modify broker
execution authority, LIVE permissions, risk limits or promotion gates. It is
**not deployable as-is**: the artifact is explicitly marked
`CANDIDATE_ONLY_NOT_DEPLOYABLE` and several release-evidence gates remain
open. The blockers below must be closed before any VPS deployment. Merging
the tooling itself is low-risk; deploying the produced artifact is not
approved.

## 1. What was reviewed

The review read the full diff (`41 files, +3,337/-31`) and the surrounding
production code, then executed the locally runnable verification:

| Check | Result |
|---|---|
| `python3 scripts/deployment/test-bind-runtime-candidates.py` | 15 tests OK |
| `python3 scripts/deployment/test-stage-runtime-candidate.py` | 8 tests OK |
| `python3 scripts/deployment/test-candidate-service-contract.py` | 7 tests OK |
| `python3 scripts/deployment/test-private-runtime-preflight.py` | 9 tests OK |
| `python3 scripts/deployment/test-render-runtime-supervision.py` | 8 tests OK |
| `python3 scripts/deployment/test-runtime-switch-rehearsal.py` | 13 tests OK |
| `node scripts/security/check-workflow-supply-chain.mjs --self-test` | passed |
| `node scripts/security/check-workflow-supply-chain.mjs` | passed, 53 workflows / 195 external action refs |
| `node --test scripts/deployment/test-bundle-observation-runtime.cjs` | 5 tests OK |
| `node --test apps/api/scripts/audit-owner-demo-weak-reversal-ceiling-forward.test.cjs apps/api/scripts/owner-demo-forming-candle-forward-shadow.test.cjs` | 19 tests OK |
| Jest: `ctrader-quote-collector.service.spec.ts`, `risk.service.spec.ts` | 136 tests passed |

The hosted `hosted-runtime-build.yml` workflow was not re-executed here
(no GitHub token in this environment). Its logic was reviewed statically,
including the YAML `on:` filters (confirmed by byte dump: `branches: [main]`),
artifact naming, `bind-runtime` verification and the main-only attestation
jobs.

## 2. Implementation assessment

### 2.1 Native M5 context recovery — sound, bounded

`contextRequestCount()` in
`apps/api/src/modules/market-data/services/ctrader-quote-collector.service.ts`
inspects the account-scoped stored M5 series (150 bars, native source,
exact 5-minute spacing, newest bar at or before the last closed bucket).
Only an incomplete series triggers a 160-bar request; a complete series
keeps the ordinary 40-bar request. A 15-minute per-connection/instrument
cooldown prevents repeated recovery requests. The inspection is wrapped in
`try/catch` and falls back to the ordinary count, so a read failure cannot
stop collection. No synthetic prices, no frequency increase, no execution or
authority change. The tests cover recovery, complete context, a single
missing newest bar, an internal gap, and inspection failure. This is a
careful, fail-closed change.

### 2.2 Dashboard session truthfulness and Stop — safer, one UX edge

`loadVerifiedTradingSession()` performs an independent
`GET /trading/sessions/active` read with `Cache-Control: private, no-store,
max-age=0` on the server. `page.tsx` marks the state `unverified` when the
authoritative read is older than 15 s, when a refresh fails, or while the
Stop confirmation is in flight. Stop pins the confirmed session id, re-reads
the session, refuses if the id changed or the read failed, and refuses to
claim a new state until a post-stop authoritative read. This closes the
"stale STOPPED claim" and "stop the wrong session" failure modes.

One non-blocking edge: when `sessionStateKnown` is true, a session exists,
but `controlStateReady` is false (risk read unavailable), the button shows
"Stop AI Trading" even if that session is `ENDED`. Clicking it fails the
fresh-session identity check and shows an error; it cannot stop the wrong
session, so this is a UX-only issue.

### 2.3 Risk geometry diagnostics — correct but narrow

`marketProtectionGeometry` is written into the rejection `riskContext` for
`INVALID_SL_DISTANCE` and `INVALID_TP_DIRECTION`, carrying direction,
executable entry, stop, target, minimum stop and account type. The code path
already has a non-null `connection` (it is used earlier for the DEMO
rebase), so the diagnostic cannot throw. The tests assert the exact payload
and that the original stop/target are preserved. Optional improvement: the
same evidence is not recorded for other geometry rejection stages
(`INVALID_TP_DISTANCE`, `STOP_LOSS_REQUIRED`, etc.).

### 2.4 Read-only evidence scripts — fail-closed

`closed-trade-reference-evidence-ro.cjs`, `drift-route-cohort-ro.cjs` and
`native-context-continuity-ro.cjs` use read-only transactions, bounded
windows, fixed UTC argument validation and explicit exclusion reasons. The
closed-trade script explicitly reports
`independentBrokerStatementVerified: false` and
`certificationEligible: false`; it does not infer missing identifiers. The
continuity script reports `authority: 'NONE'`. These are diagnostics, not
certification.

### 2.5 Hosted packaging — strong engineering, explicit non-deployability

The packaging chain is fail-closed and well tested:

- `package-node-runtime-candidate.sh` builds from the exact SHA with
  `pnpm install --frozen-lockfile`, `pnpm deploy --prod`, copies compiled
  `dist`, rejects absolute/escaping symlinks and dotenv files, verifies the
  observation-worker static closure, smoke-tests `argon2`/NestJS/typeorm/pg,
  and starts both standalone frontends from the artifact.
- `package-ai-runtime-candidate.sh` uses `git archive` of tracked runtime
  source, `--require-hashes --only-binary=:all:` wheel downloads, an
  AlmaLinux 9 build image, a relocated no-network verification, and records
  the base image digest.
- `verify-node-runtime-almalinux.sh` runs the exact Node binary inside
  AlmaLinux 9 (glibc 2.34) with no network and checks `argon2`, framework
  imports and both frontends.
- `bind-runtime-candidates.py` recomputes every component digest, rejects
  extra/missing files, binds `SOURCE_SHA`/`STATUS`/`TARGET_ABI_SMOKE`, and
  requires exact rehearsal evidence keys.
- `stage-runtime-candidate.py` extracts with `tarfile` `filter="data"`,
  rejects traversal, dotenv, `.git`, absolute links and escaping links.
- `rehearse-packaged-schema.sh` runs the packaged compiled migrations on a
  fresh PostgreSQL 16 database, dumps/restores, boots the packaged API/AI/
  web/admin concurrently in an isolated no-egress network, checks protected
  routes return 401, restarts auxiliary services, and (when `PRIOR_SHA` is
  set) compares prior compiled migrations byte-for-byte and rehearses a
  pointer switch and rollback.

The workflow pins all external actions to full commit SHAs, sets
`persist-credentials: false`, uses explicit least privilege, and is
validated by the repository supply-chain policy. `attest-main-candidate`
and `verify-main-provenance` only run on `push` to `main`, which is the
correct trust boundary.

## 3. Release blockers (must close before deployment)

These are not code defects in the candidate tooling; they are missing
release evidence. They block **deployment**, not merging the PR.

### B1 — Rollback against the actual prior production revision is not rehearsed

`hosted-runtime-build.yml` sets `PRIOR_SHA` only when the head branch is
`ops/runtime-candidate-binding-rehearsal-20261128`. For PR #903 `PRIOR_SHA`
is empty, so `rehearse-packaged-schema.sh` skips the entire prior-package
rollback block (`prior_runtime_rollback=PASS` and
`prior_compiled_migrations_identical=PASS` are never produced). The only
rollback evidence for this candidate is the synthetic fixture in
`runtime-switch-rehearsal.py`, which uses synthetic roots and cannot prove
that the real previous package starts against the real database.

**Required before deployment:** run the binding rehearsal on the release
branch with the exact previous green SHA and its retained artifacts; attach
the prior rollback and migration-identity evidence to the bound manifest;
verify the prior package boots against the restored schema with the
candidate's migrations already applied (forward-compatibility direction).

### B2 — Database upgrade from the current production schema/data is not tested

`rehearse-packaged-schema.sh` creates a **fresh** database, runs the full
migration chain, adds a synthetic `ci_runtime_restore_probe` table, dumps
and restores it, and boots the candidate. It does not restore a sanitized
production backup, does not test an in-place upgrade from the currently
deployed schema, and does not verify that existing rows, constraints and
indexes survive the candidate migrations. The manifest's `outstanding` list
still names "database compatibility".

**Required before deployment:** restore a sanitized production backup into
the disposable rehearsal, run the candidate migrations, verify row counts and
critical invariants, then boot the candidate against it. Record the backup
digest and the migration inventory in the evidence file.

### B3 — Target interpreter/OS compatibility is asserted, not certified

The Node candidate does **not** bundle a Node interpreter. The rehearsal
mounts the hosted runner's Node 22 binary into AlmaLinux 9 and proves that
binary works there. The AI candidate targets `python3.11` on AlmaLinux 9.
The bound manifest records `BUILD_ABI` and `TARGET_ABI_SMOKE`, but no
deployment gate compares the actual VPS `node --version`, glibc, Python
minor version and `libgomp` presence against those records. A VPS running
Node 20 or a different glibc would load `argon2`/native addons differently.

**Required before deployment:** a read-only deployment preflight that reads
`BUILD_ABI`/`TARGET_ABI_SMOKE` and refuses unless the VPS interpreter and
OS libraries match; include the check in the release runbook and the
supervisor proposal's `requiredOperatorChecks`.

### B4 — PR candidate artifacts have no signed provenance

`attest-main-candidate` and `verify-main-provenance` run only on `push` to
`main`. The PR's artifacts are downloaded from the same run by name, which is
trustworthy inside that run but is not a signed, independently verifiable
provenance record. `bind-runtime-candidates.py` explicitly documents that a
local digest match proves consistency, not provenance.

**Required before deployment:** merge only after the main-branch build
produces the attested manifest; verify it with
`gh attestation verify --signer-workflow ... --source-ref refs/heads/main
--source-digest <sha> --deny-self-hosted-runners` on the deployment host.

### B5 — Docker base images are floating tags

`package-ai-runtime-candidate.sh` pulls `docker.io/library/almalinux:9`;
`rehearse-packaged-schema.sh` pulls `docker.io/library/almalinux:9` and
`docker.io/library/redis:7-alpine` by tag. The resolved digest is recorded
after the pull, but a later pull can resolve to a different image. The
repository supply-chain policy covers GitHub Actions, not Docker base
images.

**Required before deployment:** pin the base images by `@sha256:` digest in
the scripts and record the pinned digests in the bound manifest; add a
policy check that refuses floating Docker tags in deployment scripts.

### B6 — The candidate is explicitly not deployable

`bind-runtime-candidates.py` writes
`status: CANDIDATE_ONLY_NOT_DEPLOYABLE` and lists outstanding items
("artifact authenticity and approval", "target interpreter and OS-library
compatibility", "approved external models and configuration", "database
compatibility", "clean-host service integration", "verified release
rollback"). `stage-runtime-candidate.py` writes the same status into the
release root. This is correct honesty, not a defect, but it means the PR
cannot be treated as a release approval. A separate operator approval and
deployment runbook are required.

## 4. Optional improvements (non-blocking)

1. **Extend risk-geometry evidence to all rejection stages.** Add
   `marketProtectionGeometry` for `INVALID_TP_DISTANCE`,
   `STOP_LOSS_REQUIRED`, `TAKE_PROFIT_REQUIRED` and any other geometry
   rejection, with the same `stage` label. Today only stop-distance and
   target-direction rejections carry the evidence.
2. **Add recovery telemetry.** Emit a structured counter/log when the 160-bar
   recovery request is issued, when the provider returns fewer than 160
   bars, and when the cooldown expires. This would detect a provider that
   cannot satisfy the request and would make the "38/38" local evidence
   reproducible in production.
3. **Fix the ended-session Stop label edge.** When `sessionStateKnown` is
   true and the session is `ENDED`, the button should not offer "Stop AI
   Trading" merely because risk status is unavailable. Gate the label on
   `session.status === 'ACTIVE'` as well as `verifiedSessionExists`.
4. **Wire the new read-only validation scripts into CI.** Add
   `node --check` and `--self-test` for
   `closed-trade-reference-evidence-ro.cjs`,
   `drift-route-cohort-ro.cjs` and `native-context-continuity-ro.cjs` to the
   API CI job. They are currently only manually runnable.
5. **Pin `pg`/`dotenv` for the shadow runtime artifact.** The
   `v2-shadow-runtime.yml` artifact ships five CJS files and relies on
   `NODE_PATH` pointing at the canonical app dependencies. Record the exact
   `pg`/`dotenv` versions (or vendor them) so the deployed observer cannot
   silently change behavior.
6. **Record the resolved Node binary digest.** `BUILD_ABI` records
   `node --version` but not the binary hash. Add the SHA-256 of the mounted
   `node` binary to `TARGET_ABI_SMOKE` so the deployment preflight can
   compare the exact interpreter, not just the version string.
7. **Add a schema-upgrade fixture.** The current rehearsal proves fresh
   install + dump/restore. Add a fixture that starts from the previous
   schema's migration inventory and applies only the new migrations, to
   catch destructive or non-idempotent migrations.

## 5. Explicit non-claims

- This review did **not** deploy anything, did **not** restart the VPS, did
  **not** change LIVE authority, and did **not** approve the candidate for
  release.
- The hosted workflows were reviewed statically and the locally runnable
  tests were executed; the seven hosted workflow runs were not re-executed
  in this environment because no GitHub token is available.
- No profitability, execution-quality or broker-reconciliation claim is
  made. PR #903 contains no trading-performance evidence.
- The candidate remains `CANDIDATE_ONLY_NOT_DEPLOYABLE` by its own marker.

## 6. Recommended disposition

1. **Merge the tooling PR** after the maintainers confirm the hosted checks
   are green on `7d86ad7f`; it adds no production authority and the local
   tests pass. The merge itself is low-risk.
2. **Do not deploy the artifact** until B1–B6 are closed and a separate
   release approval is recorded.
3. **Before the next release candidate**, run the binding rehearsal with the
   exact prior green SHA, restore a sanitized production backup, add the
   target-ABI preflight, pin the Docker base images, and require the
   main-branch attestation.
