# Production activation checkpoint — 2026-12-04

## Decision

**Production activation: HOLD.** This checkpoint records verified facts and the remaining release gates. It does not authorize a maintenance-window outage, runtime restart, database promotion, or LIVE trading.

## Verified recovery evidence

- The archive `/home/lightworld/backups/irexpro-db-recovery/premaintenance-20261203-1Ve9Pl/database.dump` completed at `2026-12-03T00:41:08.346Z` and identifies its source as `irexpro_staging`.
- It was restored into an isolated PostgreSQL 18 cluster at `/var/tmp/irexpro-fullrestore-20261204`, database `irexpro_full_restore`, socket-only on port 55479.
- `pg_amcheck` completed with exit code 0. The restored database contains 71 user tables across 13 schemas and zero invalid indexes.
- One constraint remains explicitly `NOT VALID`: `market_data.provider_quote_candles.ck_provider_quote_last_positive_tick`. It was preserved, not silently altered.
- Private evidence is stored on the VPS at `/root/irexpro-deliveries/full-restore-20261204/`; `FULL-RESTORE-STATUS.json` is mode 0600 and SHA-256 is `a0d7225e7bcc20a7d41dd514f6274dc06198b4ce85876485597ae10bfa29051f`.

## Why this is not a current production recovery certificate

The restored archive is older than the live staging database:
- Migration rows: restored 83; current staging 86.
- Reconciliation runs: restored 437,810; current staging 451,190.
- Orders 1,562, trades 1,115, sessions 56, broker connections 19, order-fill evidence 219 and M1 tactical decisions 405,332 matched in the comparison.

Therefore, the archive restore is verified as an isolated restore of that archive only. It is not certified as the current staging snapshot or as a production database backup.

## Runtime and ingress findings

- PM2 IrexPro API, web, admin and AI services observed online are running from `/home/lightworld/webapps/irexpro-staging`.
- The public IrexPro Nginx vhost routes requests to the active upstream; the staging host is publicly serving. The named production roots `/home/lightworld/webapps/irexpro`, `irexpro-admin` and `irexproadmin` were empty at inspection.
- The staging API environment identifies its database as `irexpro_staging` on localhost port 5432.
- No process was stopped or restarted and no ingress route was changed. Public service remains up; a worker/ingress drain has not been certified.
- The maintenance fence remains held.

## Remaining P0 gates

- [ ] Identify and independently verify the authoritative production database and deployment target. Do not infer production identity from directory names.
- [ ] Take a fresh consistent backup of that authoritative database; verify archive hash/size; restore to a separate isolated PostgreSQL cluster; run integrity checks; compare migration digest and critical table counts against a consistent source snapshot.
- [ ] Investigate and disposition the 10 outstanding reconciliation evidence exceptions from the 258-order cohort using authentic broker/provider-native evidence. Do not fabricate evidence, force-close orders, or rewrite accounting ledgers. If evidence cannot be obtained, retain pending status and obtain a documented authorized disposition.
- [ ] Certify maintenance drain independently: all required IrexPro workers stopped and all required API/web/admin/AI ingress probes in the verifier's accepted maintenance state. This requires a specifically authorized maintenance window because public ingress currently serves users.
- [ ] Enforce the main-branch protection policy. GitHub API read returned an empty repository rulesets list. The integration cannot read the branch-protection endpoint (403 Resource not accessible by integration); enforcement is not established.
- [ ] After all preceding gates pass, run the release gate, deploy only the immutable verified artifact, execute smoke tests and accounting/reconciliation checks, verify runtime revision and health, then follow the approved maintenance-fence release procedure.

## Safe work already completed

- Full isolated restore of the Dec 3 staging archive and successful `pg_amcheck`.
- Private machine-readable restore status evidence generated and JSON-validated.
- Existing main CI/release-security gates were reported passing after PR #972 merge (merge commit `42c68315db02d0cb398fefb56a508d9d32d61e6a`).

## Next execution order

1. Establish authoritative production database/deployment identity without exposing credentials.
2. Capture and verify a fresh production backup and isolated restore.
3. Resolve or formally disposition the outstanding reconciliation exceptions.
4. Obtain the maintenance window and independently certify drain.
5. Apply and verify branch protection, then release through CI with post-deploy evidence.

No item is marked complete merely because the older staging archive restored successfully.
