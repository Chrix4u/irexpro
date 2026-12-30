# Open-position handover implementation plan

**Goal:** replace fleet-wide broker-flat requirement with safe, verified per-account handover, without changing positions.
**Architecture:** warm read-only candidate, strict persisted generation and operation reservation; old retains authority until a CAS transfers it. Existing deployment gate remains the only live path until all integration and rehearsal gates pass.
**Spec:** docs/superpowers/specs/2026-12-30-open-position-handover-design.md.

- [x] A. Test database contract using independent connections before implementing additive migration. Validate one operation, generation isolation, prepare/drain/cancel/transfer, stale evidence, crash/no timeout takeover, account isolation; no broker calls. Twelve real PostgreSQL concurrency assertions passed. Seven synthetic native-exposure proof tests passed; no real broker certification.
- [ ] B. Wire worker-generation authority centrally to every provider mutation including all close/cancel/amend/repair paths and native/hosted adapters. Fail closed on missing or changed authority; existing single-worker legacy mode remains until migration and bootstrap complete.
- [ ] C. Separate candidate startup/readiness from active schedulers, producers, queue consumers, broker connection actions and HTTP write routes; implement runtime handover runner, native per-account reconciliation proof and restoration.
- [ ] D. Rehearse two real runtime processes with fake provider, multiple active/open-position accounts, failure matrix, duplicate/unknown broker calls, readback proof, bounded protection gap, partial rollback; enforce precise CI evidence before release.
- [ ] E. Review full change and CI, certify compatible schema and exact protected release; bootstrap ownership using existing flat-only maintenance. Only after separate exact approval and successful rehearsal enable open-position deployment. Do not exercise real-money broker operations as tests.

Each behavior must have red/green tests before implementation, review of actual call sites, and no production mutation pending complete certification.
