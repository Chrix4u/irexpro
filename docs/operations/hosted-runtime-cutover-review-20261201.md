# Exact installed release: operational cutover review checklist

Revision: `68b4a2cae8a5205b83318543dbd6158cf2a2de06` (signed hosted run 46576703168).

**HOLD: independent operational review outstanding.** This is a review checklist, not an executable deployment or approval. Do not advance main or use legacy source-compilation workflows while installing this exact revision.

## Evidence from the authorized target host

- Authenticated delivery and inactive installation passed. ABI, native imports, actual V4/V8.5 loaders, private configuration and effective settings parity passed.
- Current PostgreSQL 18.1 schema and migration ledger restoration verified; historical full backup checksum and November 25 restore report verified. No fresh full-data restore or ownership/grants rehearsal. Migration source trees and lockfile are unchanged. Do not run migrations merely as part of this switch.
- All four core processes and nineteen auxiliary workers remained online; V2 timer active. No session, open/pending position, in-flight order or recent uncertainty at the last guard check.
- Isolated network namespace rehearsal of a separate nftables ingress table blocked all four application ports (3005, 3006, 3010, 8011), including loopback, without affecting unrelated fixture listener. Recovery passed. No host firewall changes.
- PM2 7.0.1 fixture: stopping an existing named app then starting a new ecosystem definition with the same name did **not** update the actual script/cwd, even though the environment changed and status was online. Do not use that operation as a cutover.
- A second isolated PM2_HOME fixture explicitly stopped and removed only its disposable supervisor record, recreated it from the next definition, verified both supervisor path and actual process cwd, then restored the previous definition. Old → new → old exact path verified. This is not a production rollback test.

## Required reviewed operational sequence

1. Verify exact signed current main, installed evidence, independent approval for this revision and the actual cutover implementation, current private environment/config/model integrity, previous launchers and state snapshot, adequate disk and tested backup plan. Confirm the original and staged migration inventory is compatible. Never publish private config, model paths or broker evidence.
2. Obtain exclusive operator/supervisor coordination. Review all ingress and internal session-start paths, any other automation that can alter PM2, and the effect of blocking application ports. The maintenance fixture is not proof that existing in-flight application handlers or internal workers are drained. Establish an exclusive maintenance admission barrier, confirm no new sessions can begin, then recheck read-only quiescence. Do not continue on uncertainty.
3. Keep original runtime files, private configuration, observer ledgers and model assets intact. Prepare and validate reversible exact service definitions with the effective environments, original process identities, args, log paths and startup settings reconciled. No default changes to risk/authority or scheduler settings.
4. Stop existing core services in a reviewed order. Confirm original parent and child processes terminated and listeners released before creating replacements. No duplicate scheduler. Check quiescence once the original execution-capable API and AI are fully stopped; fail closed on exposure or any broker uncertainty.
5. Replace only the intended stopped supervisor records using the reviewed, reversible procedure; do not delete source, data or rollback files. Start the signed runtime using exact new definitions. Independently verify process executable/cwd and revision, not just PM2 online status. Preserve observer paths and state; do not duplicate or relaunch unrelated processes. Check admission and health in a manner that cannot accept trading session starts while maintenance is in force.
6. Verify local and public health, auth protection, model/settings parity, broker/risk authority unchanged, all worker identities and continuity, database migration ledger unchanged and quiescence. Save reviewed supervisor state only after acceptance; reopen normal ingress only when the boundary is safe. Do not automatically start trading.
7. On failure, keep maintenance in effect. Stop candidate processes, confirm quiescence and rollback compatibility, restore original definitions and verify actual paths, previous service health and observation continuity before reopening ingress. If rollback cannot be verified, remain in maintenance and escalate. Never close positions or fabricate reconciliation to satisfy a deployment guard.

## Remaining independent review

The existing independently reviewed #903 was a non-deployable candidate. Request independent review of the exact merged signed revision, #910 evidence comments and this operational procedure; verify whether the current-schema plus prior full restore evidence is sufficient for a no-migration release, or specify a fresh full restore requirement. A new full-data copy on the VPS must account for disk pressure. No independent approval is inferred from this document or passing CI.

## Superseding source changes (2026-12-01)

The above signed-candidate observations are historical evidence for revision 68b4a2ca only. Main has since advanced through #914 and #915, including a new append-only migration and security dependency corrections. Do not activate the superseded staged candidate or treat the historical no-migration checklist as approval for a schema-changing release. Require fresh exact-main signed evidence, actual predecessor-to-candidate schema upgrade/rollback rehearsal, authenticated staging, target-specific private parity, and a reviewed maintenance and supervisor-switch procedure for the new revision. This PR remains a disposable network-fixture test, not that operational approval.
