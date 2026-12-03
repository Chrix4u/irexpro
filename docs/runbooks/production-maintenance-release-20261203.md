# Production Maintenance Release Runbook — V1 (2026-12-03)

This runbook documents the **exact authorized operator actions** for executing
the controlled production maintenance window: accounting adjudication of the
**258 unresolved historical DEMO orders** (248 exact market-close proof
candidates and 10 preserved exceptions) and the **three incomplete NULL-only
settlements**, the authenticated hosted runtime delivery of the certified main
revision, and the post-deployment health and DEMO/LIVE readiness verification.

Repository-side control (GitHub) and host-side execution (VPS) are strictly
separated. GitHub holds **no** VPS credentials: the protected workflow can
only authorize and verify; every production mutation is an explicit,
individually recorded operator action.

## 1. Authority model

| Layer | Mechanism | Fails closed |
| --- | --- | --- |
| Operator approval | `production-maintenance` GitHub environment with a required reviewer and protected-branch policy; the workflow additionally requires the exact confirmation string `APPROVE PRODUCTION MAINTENANCE` | Run does not start without reviewer approval |
| Exact-revision binding | Workflow verifies the dispatched SHA is still `main`, its hosted runtime build run succeeded with retained artifacts, required CI is green, and the full disposable-PostgreSQL rehearsal passed for the same SHA | Authorization job exits HOLD |
| Host phase order | `production-maintenance-orchestrator.cjs` state machine: `preverify → backup → drain → fence-acquire → adjudicate-preview → adjudicate-apply → accounting-verify → deliver-runtime → health-verify → fence-release` (+ auxiliary `rollback-verify`) | Out-of-order, replayed and premature phases are refused |
| Trading admission fence | `trading.maintenance_admission` (revision CAS, operator token, append-only history, DB triggers on new admissions) | New sessions and order commitments are impossible while held |
| Repair transactions | Independently reviewed cores (`native-demo-repair-transaction.cjs`, `ctrader-historical-settlement-repair.ts`): fence ownership, drain, exact cohort/identity/row-version premises, atomic commit, readback | Any unproven premise rolls the whole transaction back |
| Audit | Hash-chained append-only receipts (0600 files, `wx` creation, `--verify-audit`) | Tampered or reordered history breaks the chain and blocks everything |
| Rollback | Recorded pre-window backup (digest + size), retained predecessor release, receipts retained | Rollback is always available and never automatic |

Nothing in this pipeline places, closes or cancels a broker order, starts a
trading session, or activates real-money trading automatically. Session start
(DEMO or LIVE) remains a manual owner action from the application after the
fence is released.

## 2. One-time protected-environment setup (already configured)

The `production-maintenance` environment is configured on the repository with:

- required reviewer: **Chrix4u** (the owner);
- deployment branch policy: **protected branches only** (`main`).

Verify before the window (repository Settings → Environments →
production-maintenance). If the environment protection is missing, stop and
restore it first: the approval gate is meaningless without it.

## 3. Pre-window checklist (operator)

1. The certified main revision `@CERTIFIED_SHA@` (see the release
   certification document) is the head of `main`, with:
   - a successful `Hosted Runtime Build` push run for exactly that SHA;
   - all required CI checks green;
   - a successful `Production Maintenance Rehearsal` run for exactly that SHA
     (full disposable-PostgreSQL rehearsal, including the negative cases).
2. Dispatch **Actions → Production Maintenance (Protected)** with the
   certified SHA, the hosted run id, your operator label, the maximum backup
   age (default 240 minutes) and the confirmation string. The required
   reviewer approves; the workflow verifies everything again and emits the
   **authorized operator execution package** artifact (rendered from
   `docs/runbooks/production-maintenance-phase-commands.template`).
3. On the VPS, fetch and stage the authenticated runtime delivery for the
   certified SHA (existing reviewed machinery; see
   `scripts/deployment/fetch-verified-runtime-delivery.py` and
   `scripts/deployment/stage-authenticated-runtime.py`), including the
   target-ABI preflight. The release must end in
   `AUTHENTICATED_STAGED_NOT_ACTIVATED`.
4. Owner has ended all trading sessions; the strict drain audit reports only
   the historical unresolved cohort.

## 4. The maintenance window (exact authorized actions)

Execute the rendered phase-commands document from the authorization artifact
top to bottom. Summary of the irreversible points:

1. **Fresh backup** — `pg_dump` plus a recorded manifest (digest, size,
   migration count/digest, operator label). The `backup` phase refuses to pass
   on a missing, stale, or unverifiable manifest.
2. **Worker and ingress drain evidence** — stop the AI/API workers; record
   `pm2 jlist` output and ingress probe results. The `drain` phase requires
   every `irexpro-*` process stopped, ingress quiescent, zero non-ended
   sessions, zero open/pending trades, zero inflight orders, zero unexpired
   grants and confirmations, and the fence not yet held.
3. **Fence acquisition** — the orchestrator acquires
   `trading.maintenance_admission` (revision CAS), stores the private owner
   token (0600) in the audit directory, and records only the token digest in
   the receipt. From this point new trading admissions are impossible.
4. **Fresh private plans** (inside the fence, within the 60-second plan
   validity):
   - `plan-native-demo-order-repair.cjs` — read-only schema-5 native plan for
     the 258-order cohort (248 candidates / 10 exceptions) with authenticated
     account snapshots and live native market-close evidence;
   - `plan-historical-settlement-repair.cjs` — read-only plan for the three
     NULL-only settlements with complete deal/order history pages and
     commission component proof.
5. **Adjudication preview** — read-only validation of both plans against the
   current database state and the fence; records the plan digests and the
   exact counts (248/10/3). No database row changes.
6. **Adjudication apply** — the two transaction cores book the 248 proven
   fills with append-only evidence, correct the three settlements with
   append-only receipts, and preserve the ten exceptions untouched. The plan
   must be byte-identical to the previewed plan. Any failure rolls back
   atomically and the phase may be retried with a fresh plan after a fresh
   preview.
7. **Accounting verification** — read-only invariants: booked orders match
   their fill evidence exactly, no orphan or duplicate evidence, settlement
   receipts match the corrected trades, append-only triggers present, zero
   remaining NULL-economics trades, and the reconciliation residue is exactly
   the ten preserved exceptions.
8. **Rollback verification** — the recorded backup dump still exists with the
   recorded digest and size, the predecessor release is retained, and the
   audit chain is intact.
9. **Runtime delivery verification** — the staged authenticated release for
   the certified SHA exists with its installation receipt, is still
   `AUTHENTICATED_STAGED_NOT_ACTIVATED`, and the predecessor release remains
   installed.
10. **Runtime cutover (operator action, between phases)** — switch the PM2
    services to the staged release following the reviewed cutover procedure.
    The orchestrator deliberately does not perform this step; it verifies the
    result.
11. **Health verification** — all five service probes must return 200 and the
    independent DEMO and LIVE account readiness evidence must show both
    account types connected with verified credentials and no active sessions
    (the fence is intentionally still held).
12. **Fence release** — the orchestrator releases the maintenance admission
    only when every prior phase has a PASS receipt, then re-proves the
    post-release state: fence not held, drain counts zero, both DEMO and LIVE
    accounts ready. Trading admission is re-enabled; **no session starts**.
13. **Audit** — `--verify-audit` (chain intact) and `--audit-report`; attach
    the sanitized report to the maintenance tracking issue.

## 5. Disposition of the historical cohort

| Cohort | Count | Disposition |
| --- | --- | --- |
| Exact market-close proof candidates | 248 | Booked `FILLED` with provider-native evidence rows, transactionally, with readback |
| Preserved exceptions (dispatch-time unproven, missing/invalid exit price, absent close deal, mismatched economics, protective close) | 10 | Left `RECONCILIATION_PENDING`; no write without separately proven evidence |
| NULL-only incomplete settlements | 3 | Economics corrected from complete native deal/order history with append-only receipts; local closure times preserved; broker execution times recorded separately |

The accounting-verify phase enforces that the residue is exactly the ten
preserved exceptions — nothing else may remain unresolved after the window.

## 6. Abort and rollback

- Any phase HOLD stops the window. A HOLD is recorded like every receipt.
- The fence is **never** released automatically; if the window aborts, keep
  the fence held (trading admission stays closed) until the operator restores
  the predecessor release and/or restores the database from the recorded
  backup, then re-runs `health-verify` before deciding to release.
- The rollback path (predecessor release + backup dump + retained receipts)
  is verified by the `rollback-verify` phase before the cutover point.

## 7. Explicitly not automated

- Fetching the runtime delivery and staging it (reviewed scripts, operator
  executed, `AUTHENTICATED_STAGED_NOT_ACTIVATED`).
- The PM2 cutover to the new release.
- Starting any DEMO or LIVE trading session.
- Placing, closing, cancelling or modifying any broker order.
- Releasing the maintenance fence on anything but a fully PASS audit chain.

## 8. Related documents

- `docs/runbooks/production-maintenance-phase-commands.template` — rendered
  into the authorized operator package by the protected workflow.
- `docs/EXECUTION_BACKLOG.md` — production maintenance checkpoint history.
- `.github/workflows/production-maintenance.yml` — the protected
  authorization workflow.
- `.github/workflows/production-maintenance-rehearsal.yml` — the full
  disposable-database rehearsal (all phases and negative cases).
- `docs/V1_PRODUCTION_RELEASE_COMPLETION_20261203.md` — the release
  completion certification.
