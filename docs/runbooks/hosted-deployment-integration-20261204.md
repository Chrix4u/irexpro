# Hosted deployment integration — corrections and verified evidence

Status: implemented and verified on disposable PostgreSQL 16. No production
system, database, broker account or trading session was touched. Nothing in
this change weakens the maintenance fence, the risk controls or the
accounting safeguards; nothing automatically activates trading.

This document closes the deployment integration defects identified by the
independent production inspection of PR #938 (review comment 7390161076) and
builds on the layout verifier introduced by PR #940.

## 1. Hosted runtime integration (defect 1)

The authenticated runtime contains `api/dist`, `api/node_modules`,
`api/package.json`, `web/apps/web`, `admin/apps/admin`, `ai` and
`release-evidence` — it is NOT a repository checkout. The operator template
previously assumed `scripts/deployment` and `apps/api/dist` beneath the
certified release; those paths do not exist in the package.

Corrections:

- **Authenticated maintenance bundle.** The exact tracked maintenance scripts
  now travel inside the packaged api component at `api/maintenance/` with a
  digest inventory `api/maintenance/MAINTENANCE_RUNTIME.json`
  (`bundle-maintenance-runtime.cjs` assembles from the exact git revision;
  `package-node-runtime-candidate.sh` runs assemble + verify; the staged
  layout contract in `stage-runtime-candidate.py` refuses an api component
  without it). Eleven scripts are bundled: the production maintenance
  orchestrator, the verification/drain/ledger-contract modules, the shared
  path resolver, both repair transaction cores, both read-only planners, the
  service-probe measurer and the hosted layout verifier.
- **Dual-layout module resolution.** `maintenance-runtime-paths.cjs` resolves
  the API runtime root for BOTH layouts (repository checkout and packaged
  runtime) and loads private configuration from `IREXPRO_PRIVATE_CONFIG` or a
  checkout `.env` — the packaged runtime never contains secrets. The
  orchestrator, both planners, the verifier and the drain audit all use it.
- **In-window bundle authentication.** The `deliver-runtime` phase verifies
  the approved release's maintenance bundle (digest inventory, exact file
  set) and the packaged layout markers before the cutover may proceed.
- **Exact runtime identity.** `verifyActivationEvidence` now resolves every
  supervised service's working directory against the release's own launch
  plan (api, web/apps/web, admin/apps/admin, ai — canonicalized), requires a
  live process id and confines the exec path to the release tree. A
  predecessor-path or hand-written record fails closed.

## 2. Migration ledger discrepancy (defect 2)

Production has 86 applied migration records; the candidate compiled 91
migrations. The ledger record `BackfillBrokerCloseBarrierReasons1793495100000`
(the one-off broker-close barrier reason backfill executed during the
2026-12-01 historical market-close repair) has no corresponding file in any
branch, tag or historical revision of this repository — its operator-side
source was never committed. The production record is the only execution
evidence and is never deleted or fabricated.

Legitimate compatibility solution:

- `apps/api/src/database/migrations/1793495100000-BackfillBrokerCloseBarrierReasons.ts`
  is a documented, intentional NO-OP compatibility placeholder with the exact
  ledger identity. Production never re-executes it (the ledger record
  exists); fresh databases lose nothing (the original backfill targeted
  historical production rows that do not exist in fresh seeds); re-fabricating
  the unrecoverable SQL would be dishonest.
- With the placeholder, the candidate compiles 92 migrations and the
  production ledger (86 records, orphan included) is an EXACT prefix,
  leaving exactly the six reviewed pending migrations:
  `CreateHistoricalDemoSettlementReceipts1796262000000`,
  `ConcurrentAccountSessionAuthority1796270000000`,
  `ScopeConcurrentSessionGrants1796270001000`,
  `CreateHistoricalDemoClosureObservations1796270002000`,
  `CreateAccountPerformanceReportingPeriods1796270003000`,
  `AddProviderClosedUnattributedOrderDisposition1796270004000`.
- The new `migrate-apply` orchestrator phase performs the verified upgrade
  INSIDE the fence: it proves the live ledger is an exact prefix
  (`migration-ledger-contract.planUpgrade`), proves the pending set equals
  the reviewed context expectation, applies exactly those migrations through
  the packaged DataSource and re-verifies the final ledger. Ledger records
  are only ever appended.
- Verified against representative disposable PostgreSQL 16 (see §4): a
  production-like 86-record ledger (orphan record at its exact position,
  seeded by executing the real first 86 migrations) upgrades to the full
  92-record inventory with exactly the six pending migrations applied.

## 3. Operator deployment contract (defect 3)

`docs/runbooks/production-maintenance-phase-commands.template` is again an
executable contract, corrected for the packaged layout:

- fresh backup with FULL ISOLATED RESTORATION verification (restore into a
  scratch database, compare ledger count and digest, drop);
- database identity read from the approved private configuration, never
  assumed from the template;
- existing maintenance fence ownership and adoption via
  `existingFenceTokenFile` (same revision and token adopted; a wrong token
  fails closed);
- the verified `migrate-apply` upgrade before any observation/disposition
  SQL, with the reviewed pending set declared in the context;
- authentic broker-native historical evidence via the packaged read-only
  planners bound to `IREXPRO_PRIVATE_CONFIG`;
- the atomic no-fill disposition of the 248 exact-proof candidates, the
  completion of the three historical settlements and the preservation of the
  ten unresolved exceptions, all in one transaction;
- actual predecessor runtime identification with BOTH supported rollback
  shapes (`predecessorKind: packaged-release` and `legacy-checkout`, the
  currently deployed shape), verified by exact git identity and build
  presence — no `current` symlink assumption;
- private configuration and AI model compatibility preflight from the
  operator's reviewed source checkout of the certified revision;
- MEASURED service health and ingress evidence via the authenticated
  `measure-service-probes.cjs` — every recorded value is a real observation;
  literal success receipts are never used as production evidence.

## 4. Packaged deployment architecture regression (defect 4)

`packaged-hosted-layout-rehearsal.cjs` (CI job `packaged-hosted-layout-
rehearsal`) executes the real architecture end-to-end on disposable
PostgreSQL 16: a packaged release assembled from a real production
dependency deploy (`pnpm --filter @irexpro/api --prod deploy`), the
authenticated maintenance bundle, and the full phase machine executed from
`api/maintenance` — never from a source checkout. It covers:

- the complete window (all phases) with measured ingress (real 503 stubs)
  and measured health probes (real 200 stubs);
- the production-like upgrade window: 86-record predecessor ledger (orphan
  record included) upgraded to 92 through the packaged orchestrator;
- a packaged planner smoke proving module resolution from the package (the
  read-only settlement planner connects to the disposable database and
  refuses the empty cohort honestly);
- negative regressions: incomplete staged evidence (`STAGED_RELEASE_ABSENT`),
  failed rollback verification (`PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK`),
  measured degraded health refusing the release (`HEALTH_PROBE_NOT_OK`),
  migration ledger mismatch (`MIGRATION_LEDGER_NOT_EXACT_PREFIX`), wrong
  reviewed pending set (`PENDING_MIGRATIONS_MISMATCH`), missing packaged
  dependency (`PHASE_EXECUTION_FAILED` plus bundle-verification refusal),
  and hosted-layout refusals (missing frontend entrypoint, tampered
  maintenance script, missing compatibility migration).

## 5. Prerequisites and honest limitations

- The ten unproven exceptions remain preserved-unresolved
  (`RECONCILIATION_PENDING`); nothing invents fill attribution for them.
- Closure observations prove provider market closure, never which local
  request caused it; no local fill is ever recorded for dispositioned
  orders.
- The packaged rehearsal is a disposable proof of the deployment
  architecture, not production execution; production cutover requires the
  protected workflow authorization, the operator package, the fresh
  restore-verified backup, the actual predecessor and the measured live
  evidence.
- The activation evidence is operator-machine-recorded and independently
  verified fail-closed; the health proof is bound to the activated runtime
  by the audit-chain ordering.
- Trading activation remains exclusively a manual owner action after the
  fence is released. Nothing here places real-money orders.

## Follow-up: exact rebuilt legacy rehearsal
The main hosted candidate run 47211292153 rejected the independently rebuilt older source fixture: unlike production, it never ran the historical operator migration. The dedicated disposable legacy rehearsal now permits only the exact named no-op placeholder to be absent from an otherwise exact prefix. It executes that migration through TypeORM, verifies the exact final inventory and checks the rebuilt legacy rollback against the upgraded ledger. Strict production planUpgrade and assertLedger remain unchanged. The corrective PR explicitly runs the exact pinned legacy-source rehearsal before merge. No production history is synthesized or edited.

## Exact-main maintenance rehearsal trigger coverage
The migration compatibility correction changes the packaged schema rehearsal, not the production maintenance orchestrator itself. However, the protected production authorization deliberately requires a full maintenance rehearsal for the exact certified main SHA. Its previous path filters omitted the migration-ledger contract and packaged schema rehearsal, so a merge could leave no exact-SHA rehearsal record. The workflow now runs when those migration/deployment contract files or the hosted runtime build workflow change, on both pull requests and main pushes. This ensures the protected workflow's exact-SHA check is satisfiable without relying on a predecessor run.

PR #944's exact rebuilt legacy-source rehearsal passed: 82-migration predecessor to 92-migration candidate, fresh-install parity, upgraded backup/restore, and legacy rollback. The main-commit certification and production approval remain separate gates.

## Paired exact-main certification trigger
The production authorization requires two independent successful workflows for the exact main SHA: the hosted runtime build (including signed provenance) and the full production-maintenance rehearsal. Updating the rehearsal workflow alone previously triggered the latter but not the former. The hosted-runtime-build workflow now also runs when the production-maintenance-rehearsal workflow changes, on both pull requests and main pushes. This keeps the two exact-SHA release attestations synchronized.
