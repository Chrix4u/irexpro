# Delivery-Chain Status — 2026-12-24

## Completed today (this session)

1. **APG-002 push kit packaged**: `irexpro-apg002-complete-push-kit.zip`
   (sha256 `c10e944f03eb075e6f534665d04b85363ca58bbab0c5b0ead9490b7ba21830af`)
   — thin bundle + push script + runbook + SHA256SUMS + merged-tree evidence.
2. **Latest main retrieved** from github.com/Chrix4u/irexpro (anonymous):
   `3c318f0f` (+39 commits vs the sandbox's old base; PRs #1074–#1087 merged,
   incl. daily-loss unification #1081, settings redesign #1084, LIVE
   authorization series #1085–#1087). APG branches verified NOT yet on GitHub.
3. **APG-001/002 restored from the verified thin bundle** into the sandbox
   clone (3 branches at pinned tips; checksum-verified first).
4. **IREX-APG-003 implemented and qualified** on branch
   `feat/apg-003-regime-adaptive-protection` @ `f1288e56`:
   - integration merge vs main `3c318f0f` (1 conflict, resolved, documented);
   - shared regime layer + E2R per-regime recalibration (deterministic re-fit,
     identical to the pre-freeze report) + C15R regime-adaptive trail
     (walker↔engine 2550/2550 exact) + replay v2.1.0 + 7 unit tests;
   - fresh untouched OOS window 2026-12-21→23 (35 lifecycles, sha256 frozen
     before the single run): **no challenger qualified; C15 best policy again
     (+5.54R vs A, n.s. at n=35); C15R < C15 on every out-of-sample window;
     E-family significantly worse than baseline; E2R better calibrated than E2
     but not qualified**;
   - regression: api tsc clean + 7,415 tests passed; web tsc clean + 465
     tests passed; APG suite 33/33.

## Deliverables

- `irexpro-apg-003/` (also zipped: `irexpro-apg003-complete.zip`, sha256
  `87203bd8fe657891a03d93543990e773f06ea4b2f7dbae7174ef9de834954ce5`):
  thin git bundle, patch series, performance report, blockers, qualification
  artifacts (summary/outcomes/decisions/features/calibration audits), frozen
  fresh window, all evidence logs, SHA256SUMS.
- Preserved untouched (for GitHub import + independent verification):
  `apg002-push/` kit, `irexpro-apg-002/` full package (incl. 135.5 MB
  full-history `apg-002.bundle`), `apg002-frozen-oos/`, `apg003-fresh-oos/`.

## Operator next steps

1. Push APG-002 kit (`bash apg002-push.sh <clone>`) or APG-003 thin bundle
   (README §4) — APG-003's branch carries the full APG lineage if pushed
   alone.
2. Open the PR; CI on the branch is the accepted merge verification.
3. Owner decisions in `irexpro-apg-003/BLOCKERS.md` §B (C15 deployment path,
   APG's SHADOW-vs-DISABLE role, regime-adaptive exits).
4. Production forensics export (APG-002 `export-runbook/`) remains the
   prerequisite for any future requalification on real trade data.
