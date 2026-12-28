# IREXPRO — APG-006 Security Closure and F6B Preparation

**Authorization:** Lightworld Technologies Limited
**Implementation engineer:** Z.ai · **Principal architect / independent reviewer:** ChatGPT
**Branch:** `feat/apg-006-ati-002` (continues PR #1098; base of this round: `8791b2f7d658c7585c3bcf1864ab6276e203ca97`)
**Date:** 2026-12-26 · **Status:** security closure implemented and proven on a representative database; production posture unchanged (SHADOW only; no deployment, no trades, no LIVE/DEMO risk changes, no merge)

---

## 0. Assignment items → where each is closed

| # | Assignment item | Where |
| --- | --- | --- |
| 1 | Mandatory owner and authorized broker-connection scoping for actual-trade exports | §1, §2 (SC-1) |
| 2 | Identical scope restrictions on summary queries and exported lifecycle records | §2 (SC-2) |
| 3 | Replace broad research-table permissions with restricted views / least privilege | §3 (SC-2) |
| 4 | Pseudonymize exported trade identifiers | §4 (SC-3) |
| 5 | Adversarial tests proving unauthorized accounts cannot appear in exports | §5 (A1–A10) |
| 6 | Verify export compatibility with the currently deployed database schema | §6 |
| 7 | Secure operator-local export command + complete regression evidence | §7 |
| 8 | Document F6B's exact algorithm, thresholds, trailing parameters, exit behavior | §8 (doc 23) |
| 9 | Separate F6B × TD30 preregistration proposal without touching the frozen Dec 28 protocol | §9 (doc 24) |
| 10 | Push to PR #1098; commit SHA, test results, remaining blockers | §10–§12 |

## 1. The security model (SC-1: mandatory owner + authorized-connection scoping)

Two independent, mandatory controls now govern EVERY actual-trade export
(ati1, apg4, apg002 02/03, legacy APG-001 CSV — all five rewritten):

1. **Server-side connection authorization.** A new operator-managed registry,
   `trading.apg_research_export_scope` (created by the rewritten
   `01-create-readonly-role.sql`, managed through the new
   `01a-register-export-scope.sql`), records exactly which broker connections
   the owner authorizes for research export — per owner user, revocable
   (`revoked_at`), optionally time-boxed (`expires_at`). Every view the export
   role can read filters each row through it; unregistered, revoked, expired
   and soft-deleted connections are invisible. Registration REFUSES a declared
   owner who does not actually own the connection (`-1` single-transaction so
   a failed check rolls back).
2. **Mandatory owner allow-list.** Every export script embeds a byte-identical
   MANDATORY SCOPE GUARD that (a) refuses to run without
   `-v owner_user_ids=<uuid[,uuid...]>`, (b) refuses when the scope is empty,
   and (c) refuses when any in-scope connection belongs to a user outside the
   allow-list — verified through salted pseudonyms, so raw user ids never
   leave the database. Refusals are hard errors (psql exit 3, ON_ERROR_STOP),
   not warnings.

There is no unscoped path: even a direct SQL session as
`apg_research_export` sees only the scoped views (§3), and the VPS wrapper
(section 4.2 path) passes `OWNER_USER_IDS` from its root-owned config through
to the same guard.

## 2. Identical scoping everywhere (SC-2)

The stderr summaries and the exported lifecycle records read the SAME
restricted views (`trading.apg_export_trades`,
`trading.apg_export_broker_connections`,
`market_data.apg_export_quote_candles`, …), so scope cannot differ between
the summary and the body. The summaries additionally self-document the
authorization state (`scope_registered_total / revoked_total / expired_total /
connections / demo / live` from `trading.apg_export_scope_report`). The
validation harness asserts the summary counts equal the ground truth — an
unauthorized trade is not even COUNTED (fixture proof: with four complete,
in-window, fully-exportable adversarial trades present, the summary still
reports `closed_trades_in_window = 32`, `exported = 26` — the pre-closure
design would have reported 36/30).

## 3. Least privilege (SC-2: broad grants replaced by restricted views)

The previous script granted SELECT on eight raw research tables (every
user's rows). The rewritten `01-create-readonly-role.sql`:

* REVOKEs all base-table grants (upgrade path for deployments that ran the
  old script);
* creates TEN column-minimal, scope-filtered views (`trading.apg_export_`
  trades / trade_intents / capital_allocations / post_entry_shadow_observations
  / ensemble_post_entry_shadow_observations / apg_decision_evidence /
  ati_decision_evidence / broker_connections / scope_report +
  `market_data.apg_export_quote_candles`);
* grants SELECT on the views ONLY; raw `user_id`s are replaced by HMAC
  pseudonyms inside the views; broker-side identifiers
  (external_order/position ids, idempotency keys, session/grant ids) are not
  exposed at all;
* self-verifies at the end: a DO block raises if any non-view SELECT grant
  remains.

The role cannot read the scope registry, the `broker` schema, or any base
table — proven adversarially (§5, A1–A3). The scope predicate includes the
soft-deleted-connection exclusion (a live registration on a soft-deleted
connection authorizes nothing — this exact defect was caught by the
adversarial battery during this round and fixed in the views).

## 4. Pseudonymized trade identifiers (SC-3)

* JSONL lifecycle exports: `lifecycleId = 'actual-' ||
  encode(hmac(trade_id::text, apg.export_salt, 'sha256'), 'hex')` — 64 hex
  chars, deterministic at the default salt (stable cross-run lifecycle
  identity), per-run override via `-v export_salt`.
* CSV exports (02/03, legacy): `trade_id` is the same HMAC pseudonym
  (within-run stable — position-grouped training still works);
  `user_pseudonym` replaces the raw `user_id` the legacy script used to emit.
* The packager and the operator-local command both REFUSE to ship any file
  containing a raw uuid-shaped token; the research-side verifier
  (05-verify-export.py) rejects non-64-hex trade ids and uuid-shaped tokens.
* The validation harness scans the export bytes against the ground truth's
  87 raw identifiers (trade / connection / intent / allocation / decision /
  observation uuids) — zero leaks (§5).

## 5. Adversarial proof battery (`scripts/apg/apg006s-adversarial-scope-proof.sh`)

Fixture (`ati1-export-fixture.py`, deterministic seed 20261226) adds: a
second user (owner B) with a complete, in-window, fully-exportable cTrader
trade + candles; revoked / expired / soft-deleted registrations each with a
complete trade; a priority-window (Dec 21–22) trade with three checkpoint
observations. Results on the representative database (all 29 checks PASS):

| Group | Proof | Result |
| --- | --- | --- |
| A1 | role cannot read any of the 8 base research tables | permission denied ×8 |
| A2 | role cannot read the scope table or the broker schema | permission denied ×2 |
| A3 | role can read exactly the 10 restricted views | 10/10 |
| A4 | other user's connection/candles/trades invisible through every view; trades-view count == exact owner-A count | 0 / 0 / 34=34 |
| A5 | revoked / expired / soft-deleted registrations invisible | 0 / 0 / 0 |
| A6 | every export refuses without `-v owner_user_ids` (no file written) | exit 3 ×4 |
| A7 | every export refuses on an owner allow-list mismatch | exit 3 ×2 |
| A8 | every export refuses on an empty scope (then exact scope restore) | exit 3 ×2, restored 2/2 |
| A9 | the MANDATORY SCOPE GUARD is byte-identical in all five export scripts | 1 distinct hash |
| A10 | legacy APG-001 CSV export scoped + pseudonymized (0 raw uuids, 0 adversarial trades) | PASS |

## 6. Deployed-schema compatibility (item 6)

Verified on a representative PostgreSQL 17.12 running the COMPLETE
production migration chain (98 migrations applied through the repo's
TypeORM migration files — the same chain CI validates) initialized with the
production `init.sql` schema set. Production deploys `postgres:15-alpine`
(docker-compose); every SQL construct used (views, `hmac()` from pgcrypto,
`FILTER`, `percentile_cont`, custom GUCs, psql `\if/\warn/\o` meta-commands)
is PG 14+ / psql 12+ compatible — the representative instance is a superset.
The role script's column lists are validated against the deployed chain at
creation time (step [1] of the regression prints the deployed-column proof);
any schema drift surfaces as a loud CREATE VIEW failure, not silent
misbehavior. All 12 regression steps green (§7).

## 7. Operator-local export command + regression evidence (item 7)

New `scripts/apg/secure-forensics-export/export-actual-trades.sh` — the
PREFERRED data path: requires `READONLY_DATABASE_URL` + `OWNER_USER_IDS`,
runs the scope self-check, the enriched ATI-001 export (+ optional APG-004),
the DEMO/LIVE split, local leak scans (raw-uuid / email / credential tokens),
and writes SHA256SUMS + a MANIFEST recording the scope, window, salt mode and
row counts. Master regression `scripts/apg/apg006s-security-regression.sh`
(reported exit 0; generated run log is local-only at `artifacts/apg006s/evidence/apg006s-security-regression.log` and must not be tracked):

| Step | Result |
| --- | --- |
| [2] role + scope table + 10 views + self-verification | 10 view grants, 0 base grants |
| [3]+[4] operator registration path (list / idempotent upsert / owner-mismatch rollback) | PASS |
| [5] ATI-001 export (owner-scoped) + validation | **7,442 checks, 0 failures** (22 groups) |
| [6] MODE 1 / MODE 2 byte-identity | PASS |
| [7] window-predicate mutation proof P1–P4 | ALL PROOFS HOLD (6/4 sites) |
| [8] adversarial scope proof A1–A10 | **29 passed, 0 failed** |
| [9] APG-004 export + validation (`--apg4`) | **5,454 checks, 0 failures** |
| [10] 02/03 CSV family (per-run salt) + content assertions + 05-verify | PASS (1 trade + 3 checkpoints, linkage OK; adversarial absent; verifier exit 0) |
| [11] legacy APG-001 CSV export | 0 raw uuids |
| [12] VPS wrapper functional test (verify / export / summary / expiry + no-owner refusals) | PASS |

Carried forward unchanged: the §2 lifecycle-window regression battery (P1–P4
mutation proof, b-cases), the §3 enrichment fields, the VPS security model
(expiring authorization, resource limits) — now with `OWNER_USER_IDS` added
to the wrapper's root-owned config (functional test included above).

## 8. F6B exact algorithm (item 8) — `docs/research/apg/23-f6b-exact-algorithm.md`

Reference document with line-cited definitions from the pinned engine
(`apg-replay-v2.ts`, sha256 `f0fec3a0…`, unchanged since APG-004): the
1.5 × ATR(15-bar mean-range) peak-following trail, minute-14 warmup
(activation threshold — no profit condition), the three-consecutive-closing-
bar confirmation against each bar's own recomputed stop (counter resets on
any non-breaching close), barriers-first exit precedence, stop-priced fills
(`R(stop) − exitCostR`), the exit-cost formula and per-instrument cost table,
and the explicit distinctions from F6A / C15 / C15R / TD30.

## 9. F6B × TD30 preregistration proposal (item 9) — `docs/research/apg/24-f6bxtd30-fresh-window-pre-registration-PROPOSAL.md`

A DRAFT PROPOSAL, clearly marked NOT-REGISTERED: the frozen December 28 F6B
protocol (doc 19) is untouched, and the pinned engine is NOT modified (the
proposal specifies a dedicated mirrored-semantics research script so doc 19's
content-hash pin stays intact). It freezes: the exact combined policy (F6B
confirmation with k = 1.5 → 1.0 at minute 30, single a-priori variant, no
grid), a window STRICTLY disjoint from doc 19's (starts at the first weekly
block after the doc-19 single run executes) and from all consumed windows,
the single-run command, the decision rule (paired F6B×TD30 − F6B with
trade-level AND day-clustered bootstrap CI95; not-confirmed including wide-CI
is an acceptable outcome), an explicit statistical-power disclosure, and a
4-step owner registration checklist.

## 10. Migration and rollback

* **No production migrations.** All new database objects (scope table +
  views) are created by the OPERATOR-run `01-create-readonly-role.sql`
  (idempotent; re-runnable). Rollback: `REVOKE`s are permanent anyway;
  `DROP VIEW` ×10 + `DROP TABLE trading.apg_research_export_scope` +
  `DROP ROLE apg_research_export` restores the pre-round state exactly
  (one command each, in 01's header comment).
* **No production `src/` code changed.** Changes are confined to
  `scripts/apg/**` (export SQL, test tooling, wrapper), `docs/`,
  `artifacts/apg006s/`. The pinned engine / builder / fetcher files are
  byte-identical to the previous round (verified: `apg-replay-v2.ts` sha256
  unchanged).
* **Export scripts** remain operator-run, read-only; outputs are additive
  JSON/CSV keys — earlier consumers ignore unknown keys. Pseudonymized
  `trade_id` values change the CSV *values* (documented in RUNBOOK §1/§5 and
  enforced by the verifier) — any research consumer that joined on raw trade
  uuids must re-key on the pseudonym; no such consumer exists in the repo.
* **VPS package (if ever installed):** config gains the mandatory
  `OWNER_USER_IDS`; §6 of its README remains the full revocation sequence.

## 11. Remaining blockers

1. **Actual-trade export execution (owner decision D1, standing).** The
   secure, scoped, pseudonymized operator-local command is ready (§7). Until
   it runs on production data, no actual-trade evidence is claimed anywhere.
2. **F6B fresh-window confirmation (owner decision D4, standing).** Opens
   2026-12-28; protocol frozen (doc 19); untouched by this round (verified
   byte-identical); ≥100 lifecycles trigger, single run, no interim
   evaluation.
3. **F6B × TD30 registration (NEW, owner decision D7).** The proposal
   (doc 24) awaits the owner's 4-step registration; nothing is implemented
   or run against any fresh window before that.
4. **28 pre-existing AI-engine test failures** — documented pre-existing
   baseline, unchanged by this branch (no `src/` changes).
5. **CI parity.** The required CI gate and Release Security run for the
   follow-up PR. The release policy prohibits tracking generated `.log`
   artifacts. Keep the raw master log local; validate the four committed
   deterministic evidence files via `SHA256SUMS`.

## 12. Evidence package checksums

The four committed deterministic evidence files are in
`artifacts/apg006s/evidence/` (integrity file: `SHA256SUMS`). An independent
re-run (§13) regenerated all four byte-identically. The master regression
log embeds its run timestamp and repo head; it is a local-only generated
artifact and must not be force-added to Git. Generate it again using the
master regression script when a complete run log is needed.

```
ed2b5cc7167ae3561dc33f552c0106288ed378971e47028e217ba75298801da9  ati1-validation-full.txt
05b8fb0b4c51d64beee3dae524ad9b24cdbaf21b9e8c475ce7785d0f36e11070  apg4-validation-full.txt
9133348ddeaa0c7fff82e77e531931f7268ee3d68267793ecad40810ed7053c5  fixture-ground-truth.json
99320aab4c16f990db8d180f486263fccadc2a09e4b9654deddf18dee87e63c1  apg4-replay-bridge-summary.json
```

Pinned-file integrity (unchanged this round, verified):
`apps/api/scripts/apg-replay-v2.ts`
`f0fec3a07d6a0ab0a170686de388dd672633c473e0c6c3438a476ba15bb8677f`.

## 13. Independent reproducibility verification (post-recycle re-run)

After a full sandbox recycle (a fresh clone of the branch at `6dece0c3`, a
rebuilt user-space PostgreSQL 17.12 with the full 98-migration production
chain, no reused state), the ENTIRE battery was re-executed by a second,
independent implementation session on 2026-12-26:

* **Master security regression** `apg006s-security-regression.sh` — exit 0,
  all 12 steps green: role + 10 restricted views + self-verification;
  operator registration path incl. owner-mismatch rollback; ATI-001
  validation **7,442 checks / 0 failures**; MODE 2 byte-identity OK;
  window-predicate mutation proofs P1–P4 hold; **adversarial scope proof
  29 passed / 0 failed**; APG-004 validation **5,454 checks / 0 failures**;
  02/03 CSV family + content assertions + verifier PASS; legacy CSV 0 raw
  uuids; VPS wrapper functional test incl. both refusal paths PASS.
* **Lifecycle-window regression battery** `apg006-lifecycle-window-
  regression.sh` — exit 0 (all groups PASS, incl. adversarial-scope,
  scope-summary, cross-mode).
* **Replay-engine bridge** — the pinned engine (`apg-replay-v2.ts` v2.2.0,
  sha256 `f0fec3a0…`) consumed the re-run's freshly exported, scoped,
  pseudonymized APG-004 JSONL (26 lifecycles) and produced summary +
  outcomes, exit 0 (synthetic-fixture bridge correctness only; the numbers
  are economically meaningless).
* **Deterministic artifacts reproduced byte-identically (4/4):** the fresh
  run's `ati1-validation-full.txt`, `apg4-validation-full.txt`,
  `fixture-ground-truth.json` and `apg4-replay-bridge-summary.json` hash
  exactly to the pins in §12 — same HEAD + deterministic seed ⇒ identical
  evidence. The master log differs by run timestamp and is intentionally
  kept local rather than committed (§12).
* **Frozen-protocol integrity re-verified:** `docs/research/apg/19-…-pre-
  registration.md` and the pinned engine are byte-identical to the
  instruction base `8791b2f7d658c7585c3bcf1864ab6276e203ca97` (`git diff`
  empty); the implementation report recorded 0 secret-pattern matches
  in the fresh local run log.

## 14. Research-integrity statement

Evidence classes in this round: **synthetic-fixture evidence** (the
representative-database regression battery — its only claims are scoping,
pseudonymization, window parity and bridge correctness, all proven with
7,442 + 5,454 checks and 29 adversarial proofs) and **market-replay
evidence** (the APG-006 §6/§7 numbers cited by doc 24's motivation — consumed
windows only). **Actual broker evidence: none** (blocked on D1, unchanged).
No production qualification is claimed; all intelligence remains SHADOW; no
trades were placed, closed or altered; no LIVE/DEMO risk settings,
daily-loss protection, broker authorization or execution authority changed;
The security-closure commits are reviewed separately in PR #1099; original
PRs #1097 and #1098 have been merged. No production deployment is claimed.

---

# Round 2 — 2026-12-26 (PR #1099, base `25db8f99`): query-time consistency, minimization, operator E2E

## R2.0 Assignment items → where each is closed

| # | Round-2 item | Where |
| --- | --- | --- |
| 1 | Run `export-actual-trades.sh` end-to-end against the representative database (incl. the `25db8f99` operator-script corrections) | §R2.1 + regression step [13] |
| 2 | Owner-to-connection consistency in EVERY restricted view at query time, incl. ownership changes after registration | §R2.2 (SC-4) |
| 3 | Strict date + connection scoping, inherited permissions, sensitive metadata minimization | §R2.3 (SC-5) + §R2.2 |
| 4 | Adversarial regression tests for these conditions | §R2.4 (B1–B4) |
| 5 | Exact production migration + schema compatibility + backup + rollback evidence for PostgreSQL 18.1 | separate package `scripts/apg/secure-forensics-export/production-pg18/` + §R2.5 |
| 6 | Independent F6B stop-priced fill sensitivity study (frozen protocol untouched) | doc 25 + `apg006s-f6b-fill-sensitivity.ts` |
| 7 | Preserve the Dec-28 F6B protocol and pinned engine | re-verified byte-identical (§R2.6) |

## R2.1 Operator command end-to-end (item 1)

`export-actual-trades.sh` (with the `25db8f99` corrections: calendar-date
validation, 1–45-day window, private output dir `umask 077`, auto-generated
256-bit per-run salt, fatal DEMO/LIVE split with accountType whitelist,
strict SHA256SUMS) was run EXACTLY as an operator runs it against the
representative database (full 98-migration chain, deterministic fixture,
2 authorized connections). Result: scope self-check PASS → ATI-001 export
26 rows → APG-004 export 26 rows (identical shared lifecycleId set, 26/26)
→ DEMO/LIVE split 16 + 10 = 26 → leak scans clean → SHA256SUMS verified →
MANIFEST written (local-only per the release policy — generated run
artifacts are not tracked; the provenance facts are recorded here: 26+26
rows, 16 DEMO + 10 LIVE, per-run salt, 2 authorized connections). The run
is now a PERMANENT regression step (master pipeline
step [13]) so the operator path cannot regress silently. One integration
defect was found and fixed during this round: the regression harness must
NOT pre-create the output directory — the hardened script correctly refuses
an existing one.

## R2.2 Owner-to-connection consistency at query time (item 2, SC-4)

Every restricted view now ALSO requires
`broker_connections.user_id = apg_research_export_scope.owner_user_id`
(SC-4 predicates in all ten views). Registration is bound to the
(owner, connection) PAIR: an ownership change after registration makes the
connection and every related row invisible AT QUERY TIME — without waiting
for the next export guard check — until the operator re-registers the
connection under the new owner (`01a` upsert; proven as the documented
remediation path). Defense in depth: write-time owner check (01a, `-1`
rollback) + query-time view predicate (SC-4) + export-time allow-list guard
(salted pseudonyms) remain all in force.

## R2.3 Scoping, inherited permissions, metadata minimization (item 3, SC-5)

* Date scoping: the window predicate `closed_at >= from_date AND
  closed_at < to_date` (half-open) is proven at BOTH boundaries with
  dedicated boundary trades (B2 below).
* Connection scoping: unchanged, layered (scope registry in every view +
  soft-delete exclusion + ownership consistency).
* Inherited permissions: the role is a member of NO other role, holds no
  privileged attributes, cannot write through any view (PostgreSQL rejects
  multi-table view writes outright), cannot forge scope registrations, and
  cannot `SET ROLE` to any other role (all adversarially proven, B3).
* Metadata minimization (SC-5): a new pure IMMUTABLE function
  `trading.apg_redact_jsonb()` guards the free-form jsonb columns.
  `trade_intents.metadata` and `capital_allocations.sizing_inputs` are
  exposed through it in the restricted views: credential-named keys
  (password/secret/token/api_key/credential/authorization/cookie) are
  DROPPED; any string value containing a uuid-shaped or email-like token
  becomes `"[REDACTED]"`. Production writers embed run/decision uuids in
  these columns (verified in `apps/api/src/modules/execution/reconciliation/…`),
  so the raw columns were a real leak vector the uuid-scan could not see.
  The diagnostic keys the exports read
  (`finalRiskAtStop`, `riskAmount`, `multimodel_plan_b_route`,
  `m1_tactical_route`, `signalModelVersion`) survive unchanged — fixture
  exports are byte-identical to the pre-round outputs. EXECUTE is revoked
  from PUBLIC and granted to the export role only (function-EXECUTE checks
  apply to the QUERYING user even inside non-security_invoker views —
  caught and fixed during this round's integration).

## R2.4 Adversarial regression battery B1–B4 (item 4)

The adversarial battery extends from 29 to **59 checks** (all PASS):

| Group | Proof | Result |
| --- | --- | --- |
| B1 | post-registration ownership transfer: connection/trades/candles/allocations/intents invisible in EVERY view; scope report drops; 01a re-register under the new owner re-authorizes; export refuses on ownership drift; exact restore | 9/9 |
| B2 | strict half-open window: trade closed exactly AT from_date admitted; exactly AT to_date excluded; interior window == clean baseline; exact cleanup | 6/6 |
| B3 | role privilege surface: no memberships, no privileged attributes, no INSERT/UPDATE/DELETE via any view, no scope-table writes, no SET ROLE escalation, redactor granted to role only | 8/8 |
| B4 | SC-5 minimization with hostile payloads: uuids → `[REDACTED]` (4), emails redacted, credential keys dropped, benign diagnostic keys survive, hostile rows removed | 7/7 |

## R2.5–R2.7 Items 5–7

The PostgreSQL 18.1 production migration, backup and rollback evidence
package lives at `scripts/apg/secure-forensics-export/production-pg18/`
(`PRODUCTION_MIGRATION_PG18.md`; drill exit 0 on exact 18.1: full 98-migration
chain deploys clean, backup sha256 `5769ba59…`, restore-drill inventory
54 = 54, rollback/re-apply machine-verified). The F6B stop-priced fill
sensitivity study is doc 25 (`docs/research/apg/25-f6b-stop-fill-sensitivity.md`)
with its research script `apps/api/scripts/apg006s-f6b-fill-sensitivity.ts`,
run ONLY on the two consumed windows (DEV = APG-003 fresh, EVAL = R2 eval).
Headline result: the engine's stop-touch fill assumption is worth
**≈ +0.22 R/trade** to F6B (F1 − F0: −0.2230 [−0.2905, −0.1604] on DEV;
−0.2151 [−0.2699, −0.1637] on EVAL) — larger than the F6B − C15 edge
itself; under realistic fills the edge inverts on DEV (−0.064) and
compresses ≈ 6× on EVAL (+0.011). Mirror faithfulness proven: F0
reproduces the pinned engine EXACTLY (C15 +0.0208 / F6B +0.0351 DEV;
+0.1251 / +0.1907 EVAL). Doc 19 and the pinned engine are NOT modified
(`apg-replay-v2.ts` sha256 `f0fec3a0…` re-verified at this round's head;
doc 19 byte-identical to `25db8f99`); the study is mandatory disclosure
context for the December-28 read, not a protocol change.

## R2.8 Round-2 test results (master regression, exit 0)

Master pipeline (13 steps incl. the new operator E2E step) exit 0;
lifecycle-window regression exit 0; adversarial battery 59/59; ATI-001
validation 7,442 / 0; APG-004 5,454 / 0; mutation proofs P1–P4 hold;
CSV family + verifier PASS; legacy CSV 0 raw uuids; VPS wrapper refusals
fire. SHADOW-only posture unchanged.
