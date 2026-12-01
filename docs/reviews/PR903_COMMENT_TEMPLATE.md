## Independent release review of `7d86ad7f` — no approval

I reviewed the full 41-file diff and ran the locally runnable verification:
60 deployment tests, 5 observation-bundle tests, 19 audit tests and 136 Jest
tests — all green. The hosted workflows were reviewed statically (no GitHub
token in this environment). Full review:
`docs/reviews/PR903_INDEPENDENT_RELEASE_REVIEW_20261201.md`.

**Verdict: no independent approval.** The implementation is a candidate-only
packaging and diagnostics change. It does not modify broker execution
authority, LIVE permissions, risk limits or promotion gates. The artifact is
correctly marked `CANDIDATE_ONLY_NOT_DEPLOYABLE`. Merging the tooling is
low-risk; deploying the produced artifact is not approved.

### What is sound

- **Native M5 recovery** (`contextRequestCount`) is bounded, account-scoped,
  source-checked and fail-closed; a complete 150-bar native context keeps the
  ordinary 40-bar request, an incomplete one triggers a single 160-bar request
  with a 15-minute cooldown, and an inspection failure falls back to the
  ordinary count. No synthetic prices, no frequency increase.
- **Session truthfulness / Stop** marks the state unverified when the
  authoritative read is stale or fails, pins the confirmed session id,
  re-reads before POST, refuses on identity change, and refuses to claim a new
  state until a post-stop authoritative read.
- **Risk geometry diagnostics** record direction, executable entry, stop,
  target, minimum stop and account type on the two rejection paths; the
  original stop/target is preserved.
- **Read-only evidence scripts** use read-only transactions, bounded windows
  and explicit exclusion reasons; they explicitly report
  `independentBrokerStatementVerified: false` and `certificationEligible: false`.
- **Packaging** is fail-closed: exact-SHA checkout, frozen lockfile, digest
  binding, safe extraction, no dotenv, no network in verification, and a
  full fresh-schema migration/restore rehearsal.

### Release blockers (before any VPS deployment)

- **B1 — Prior-version rollback is not rehearsed for this PR.** `PRIOR_SHA` is
  gated to `ops/runtime-candidate-binding-rehearsal-20261128`, so this
  candidate's `rehearse-packaged-schema.sh` skips the prior-package rollback
  and migration-identity checks. The only rollback evidence is the synthetic
  fixture in `runtime-switch-rehearsal.py`.
- **B2 — No production-schema upgrade test.** The rehearsal creates a fresh
  database and dump/restores a synthetic table; it does not restore a
  sanitized production backup or test an in-place upgrade from the deployed
  schema.
- **B3 — Target interpreter/OS compatibility is asserted, not gated.** The
  Node candidate does not bundle a Node interpreter; the rehearsal mounts the
  hosted runner's Node 22 into AlmaLinux 9. A VPS with a different Node
  major/glibc can load `argon2`/native addons differently. Add a deployment
  preflight that refuses unless the VPS matches `BUILD_ABI`/`TARGET_ABI_SMOKE`.
- **B4 — PR artifacts have no signed provenance.** `attest-main-candidate`
  and `verify-main-provenance` only run on push to `main`. Require the
  main-branch attestation and `gh attestation verify` before deployment.
- **B5 — Docker base images are floating tags.** `almalinux:9` and
  `redis:7-alpine` are pulled by tag; the digest is recorded after the pull
  but not pinned in the script or manifest. Pin by `@sha256:`.
- **B6 — The candidate is explicitly not deployable.** The manifest and
  release root carry `CANDIDATE_ONLY_NOT_DEPLOYABLE` and list the outstanding
  items. A separate operator approval and deployment runbook are required.

### Optional improvements

- Extend `marketProtectionGeometry` to all geometry rejection stages, not
  only `STOP_DISTANCE` and `TARGET_DIRECTION`.
- Add recovery telemetry (request issued, provider returned fewer than 160,
  cooldown expired).
- Fix the ended-session Stop label edge (show "Stop" only when
  `session.status === 'ACTIVE'`).
- Wire `closed-trade-reference-evidence-ro.cjs`,
  `drift-route-cohort-ro.cjs` and `native-context-continuity-ro.cjs` into CI
  (`node --check` + `--self-test`).
- Pin `pg`/`dotenv` versions for the shadow artifact; record the mounted
  `node` binary digest.

**Non-claims:** no deployment, no VPS restart, no LIVE authority change, no
profitability or execution-quality claim. The candidate remains
`CANDIDATE_ONLY_NOT_DEPLOYABLE`.
