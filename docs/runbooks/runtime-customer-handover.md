# iRexPro customer runtime handover — acceptance checklist

Status: engineering checklist, not a certified release or customer installer.

## Distribution scope

One versioned release, one canonical application runtime path per installation, and at most one independently verified compatible rollback. Keep persistent configuration, model assets, data and backups distinct from replaceable application files. Do not deliver historical worktrees, research folders, source caches, build tools, credentials or customer records.

| Component | Required evidence |
| --- | --- |
| API, web, admin | Exact source SHA; hosted build, tests, ABI smoke and artifact digest |
| AI engine | Locked dependencies; offline/native smoke; installed relocatable runtime and compatible interpreter |
| Models | Approved model identity, version, digest, provenance and compatibility; no unauthorized model promotion |
| Database | Supported schema version, migration compatibility, isolated restore rehearsal and recovery plan |
| Mobile | Independently verified Android/iOS release where supported; signed distribution and platform-specific acceptance |
| Windows integration | Separate optional connector, documented supported broker/platform boundaries, signed installer where applicable |

The Node and AI candidates are not a deployable product yet. A wheelhouse that passes offline installation is not the same as a preinstalled runtime. A checksum manifest alone is not release approval or authenticity proof.

## Handover gates

- [ ] Exact candidate source and required CI/review approved; version and artifact manifest pinned.
- [ ] Clean-host installation with no compilation or dependency resolution on customer VPS.
- [ ] Private configuration provisioned separately; authorization, encryption and operator access tested without exposing secrets.
- [ ] Approved model registry and asset hashes verified without changing trading authority.
- [ ] Database restore, migration and compatible rollback tested in a disposable environment.
- [ ] Deployment guard verifies no active sessions, positions or recent uncertain orders; maintenance lock and operator approval enforced.
- [ ] Runtime identity, web/API/AI health, authorization and responsive UI verified.
- [ ] Controlled DEMO lifecycle acceptance: open, observe, close and reconcile using native broker evidence; distinguish unavailable metrics from zero.
- [ ] Backup retention, restore instructions, incident response, support contacts and customer-specific configuration guide delivered privately.
- [ ] Versioned release and rollback retained; old source copies removed only after verified preservation and authorized cleanup.

## Rollback contract

A failed health check must not silently enable trading, discard data, retry uncertain broker orders or roll back schema without compatibility evidence. Preserve the previous approved runtime and its digest; require compatible database/model state and guarded quiescence. Verify the restored revision and health before allowing any subsequent session. A simulated rollback is not proof of customer-host recovery.

## Evidence boundaries

Do not put customer data, credentials, account identifiers, real statements or raw operational logs into public artifacts. Use synthetic tests and aggregate verification evidence. The existing Champion remains unchanged; Challenger research is not a supported trading release.

## Staged installation candidate

The hosted runtime rehearsal now stages verified component archives into one
revision-specific disposable directory, rejects unsafe archive paths, escaping
links, special files and embedded configuration, and checks required launch
entrypoints before recording the source marker and candidate-only launch plan.
The four services boot from that extracted layout. This is not an authorized
customer or VPS installer: the launch plan deliberately omits private settings,
models, supervision, live execution and production service-control commands.
A production deployment must verify trusted-main attestation and separately
approved configuration/model compatibility, enforce the shared lock and
quiescence, and preserve approved observation-worker placement and rollback.

## Private compatibility preflight

Use the read-only `scripts/deployment/private-runtime-preflight.py` under the
intended service identity with a canonical, service-owned, mode-0700 private
directory. An independently approved inventory (schema 1, exact sourceSha,
configuration mapping with api and ai, and nonempty models list) identifies
each private regular file by its relative file and SHA-256 digest. All inventory
files must be owner-only, nonempty, distinct and free of symlink traversal.
The check emits only counts, source revision and LOCAL_INTEGRITY_ONLY_NOT_DEPLOYABLE.
Keep the inventory and assets off GitHub; never generate a new approved digest
simply to accept a changed model or configuration. This check does not certify
the model registry, configuration semantics, attestation, authorization,
compatibility with the live database, or production service readiness. No
production permission changes are implied by a failed check.

## Previous-version package recovery rehearsal

The unified candidate's branch-scoped hosted rehearsal uses a pinned prior
successful run and exact SHA, compares every compiled migration module, boots
both four-service runtime layouts against the same synthetic restored database,
injects a disposable frontend failure, restores the previous runtime pointer,
and verifies all four services and the synthetic data probe. This is stronger
than a pointer-only fixture, but it is not certification of a production
PM2 cutover or rollback. The baseline is retained only for its artifact
retention window; never silently select an unverified replacement. Main
attestation does not depend on that temporary PR artifact.
