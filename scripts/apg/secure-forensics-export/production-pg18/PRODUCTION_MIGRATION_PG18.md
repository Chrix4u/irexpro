# IREX-APG-006 — Production Migration, Schema Compatibility, Backup and Rollback Evidence for PostgreSQL 18.1

**Status:** evidence package, drill executed and green (exit 0) on 2026-12-26 ·
**Branch:** `feat/apg-006-ati-002` (PR #1099) · **Author:** Z.ai implementation engineer
**Constraint honored:** SHADOW only — this package touches NO production system; everything below ran on a sandbox representative instance. The migration files here create TABLES/VIEWS ONLY — no trades, no execution authority, no risk settings.

---

## 1. What production currently lacks (per the 2026-12-26 instruction)

| Group | Objects | Produced by |
| --- | --- | --- |
| APG evidence stores | `trading.apg_decision_evidence` (+ append-only trigger/fn, 3 indexes), `trading.apg_model_registry` | TypeORM migration `1796300000000-CreateApgDecisionEvidence.ts` |
| ATI evidence stores | `trading.ati_decision_evidence` (+ trigger/fn, 2 indexes), `trading.ati_runtime_preferences` (+ index) | TypeORM migration `1796400000000-CreateAtiStores.ts` |
| Export registry | `trading.apg_research_export_scope`, `trading.apg_redact_jsonb()`, the 10 `trading.apg_export_*` / `market_data.apg_export_quote_candles` views, role `apg_research_export` | OPERATOR script `01-create-readonly-role.sql` (+ `01a` registrations) — deliberately NOT a TypeORM migration (least-privilege objects belong to the operator runbook, not the app migration chain) |

## 2. Package contents (`scripts/apg/secure-forensics-export/production-pg18/`)

| File | Purpose |
| --- | --- |
| `00-preflight.sql` | Refuses to run unless: server is 18.x, `uuid-ossp` + `pgcrypto` installed, base objects present, target tables ABSENT (partial-migration stop, same semantics as `migration:run`) |
| `10-apg-evidence-stores.sql` | EXACT mirror of migration `1796300000000` (column-for-column, index-for-index, trigger-for-trigger) |
| `20-ati-stores.sql` | EXACT mirror of migration `1796400000000` |
| `30-export-registry-and-views.sh` | Runs the CANONICAL operator script `../01-create-readonly-role.sql` — zero-drift by construction (single source of truth) |
| `verify-migration.sql` | [V1] all 15 objects present; [V2a–c] both append-only ledgers reject UPDATE **and** DELETE (probe rows roll back via the exception subtransaction — no trace); [V3] SC-5 redactor semantics; [V4] grant surface = exactly 10 restricted views, zero base-table grants; [V5] TypeORM bookkeeping rows |
| `rollback.sql` | EXACT reverse (views → redactor → registry → role incl. schema-usage revokes → ATI stores → APG stores → TypeORM bookkeeping rows) |
| `verify-rollback.sql` | [R1] every migrated object gone; [R2] base schema intact |
| `backup-evidence.sh` | `pg_dump -Fc` whole-database backup + sha256 + `pg_restore --list` TOC verification + FULL restore drill into a scratch database + object-inventory comparison (live vs restored) |
| `run-evidence.sh` | The master drill (§4) — orchestrates all of the above |

## 3. Schema compatibility with PostgreSQL 18.1

* The representative instance is **exact PostgreSQL 18.1** (built from the
  official 18.1 source tarball — the PGDG pool no longer ships 18.1 binaries;
  `postgres (PostgreSQL) 18.1 on x86_64-pc-linux-gnu (gcc (Debian 14.2.0-19))`).
* The FULL production schema deploys on it: production `init.sql`
  (uuid-ossp + pgcrypto) + the complete TypeORM chain — **98 migrations
  applied, 0 errors**. The two evidence migrations were then surgically
  removed (exact `down()` + bookkeeping delete) to reproduce production's
  CURRENT state (96 migrations, evidence groups absent).
* Every construct in the package (`CREATE TABLE/INDEX/TRIGGER/FUNCTION`,
  `DROP ... IF EXISTS`, `REVOKE/DROP ROLE`, plpgsql exception subtransactions,
  recursive jsonb redaction) is exercised ON 18.1 by the drill — compatibility
  is demonstrated, not argued.

## 4. The executed drill (exit 0, 2026-12-26)

| Step | Result |
| --- | --- |
| [0] environment | PostgreSQL 18.1, 96 migrations recorded (production-as-is state) |
| [1] pre-migration inventory | 54 objects (tables/views/functions in trading+market_data+broker) |
| [2] backup evidence | `pg_dump -Fc` whole DB — sha256 `5769ba59fb5fa1105109404f0a341809eadc2cb6646a3133f59520c1b2bab2c4` (326,096 bytes); TOC parses, **594 entries**, schema-data sections present; RESTORE DRILL into a scratch DB: `pg_restore` clean; inventory match **54 = 54**; restored state == pre-migration snapshot |
| [3] preflight | ALL CHECKS PASSED (18.x, extensions, base objects, targets absent) |
| [4] migrations 10+20 | applied clean + TypeORM bookkeeping rows inserted |
| [5] registry/views (30 → canonical `01`) | applied clean |
| [6] verify-migration | ALL CHECKS PASSED ([V1] 15 objects; [V2] ledgers append-only on 18.1; [V3] redactor; [V4] grants; [V5] bookkeeping) |
| [7] rollback drill | `rollback.sql` + [R1]/[R2] PASSED; post-rollback inventory == pre-migration snapshot (54 objects) |
| [8] re-apply + verify | applied clean; verify-migration ALL CHECKS PASSED (final state = migrated) |

The raw drill log is a generated run artifact and stays LOCAL per the release
policy (`run-evidence.sh` regenerates it; the pins above are the recorded
results of the drill executed at branch head `c1f7b66e`).

## 5. Exact production rollout order (owner-run)

1. **Backup** — `bash backup-evidence.sh /secure/backups/apg-2026xxxx` on the
   production host with `ADMIN_DATABASE_URL` (superuser). Verify the printed
   sha256 + TOC + restore drill (the script does all three; a drill that
   restores into a scratch DB on the SAME instance is safe — it creates one
   throwaway database and drops it).
2. **App migrations** — deploy the API image at this branch and run
   `pnpm migration:run` (applies `1796300000000` + `1796400000000` exactly as
   mirrored in 10/20; additive-only, no existing object touched).
3. **Operator path** — `01-create-readonly-role.sql` (role password via
   `-v export_password="$(openssl rand -hex 24)"`, rotate after use), then
   `01a-register-export-scope.sql` per authorized connection, with explicit finite UTC `data_from` and `data_to` covering only the owner-approved close-date interval. Old unbounded registrations are inert.
4. **Verify** — `psql ... -f verify-migration.sql` on production: every check
   must print PASSED ([V1]…[V5]).
5. **Smoke** — `export-actual-trades.sh` self-check prints the scope report
   and REFUSES unless the scope is registered (safe by construction).

## 6. Rollback

* App-side: `pnpm migration:revert` twice — OR the exact SQL in
  `rollback.sql` (identical to the TypeORM `down()`s + bookkeeping rows).
* Operator-side: the registry/views/role section of `rollback.sql`
  (documented also in the RUNBOOK §7.9).
* Post-condition, machine-checked: `verify-rollback.sql` ([R1] nothing left;
  [R2] base schema intact) + object inventory equals the pre-migration
  snapshot taken in step 1.
* The pre-migration dump (§4 step 2) is the last-resort restore point.

## 7. Scope and integrity notes

* `10/20` are byte-mirrors of the repo's own migrations — production's real
  path is `migration:run`; the mirrors exist for drill determinism and as a
  documented manual fallback. The drill inserts the TypeORM bookkeeping rows
  explicitly so the post-drill state equals a real `migration:run` state.
* `30` has zero independent DDL — it execs the canonical operator script, so
  the audited SC-1..SC-5 definitions cannot drift.
* No production connection was used anywhere in this evidence; every command
  ran against the sandbox representative 18.1 instance.
* SHADOW-only preserved: no deployment, no trades, no LIVE/DEMO risk changes,
  no execution authority granted.

## Round 3 evidence limitation

The original 18.1 drill results above predate the historical-owner and bounded-date view changes. They are not certification of the new revision. Re-run the exact-version migration, backup/restore, rollback, and adversarial proof before any production rollout. Hosted PostgreSQL 16 scope regression is additional proof, not an 18.1 substitute.
