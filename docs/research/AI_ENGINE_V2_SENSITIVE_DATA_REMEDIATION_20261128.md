# iRexPro AI Engine V2 — sensitive-data remediation record (2026-11-28)

Status: research-only governance record for the V2 research line
`research/ai-engine-v2-champion-challenger-20261127` (PR #846). This document
inventories the broker-statement details that entered public research
artifacts, applies sanitization, and proposes — but does NOT unilaterally
execute — a secure history remediation plan (shared history is not rewritten
without the owner's explicit decision). `executionAuthority: NONE`.

---

## 1. Exposure inventory (what entered the public repo)

| Item | Introduced by | Content | Status now |
| --- | --- | --- | --- |
| `apps/api/scripts/research/fixtures/v2-broker-evidence-statement-09-20261110.csv` | commit `b940a9d7` (2026-11-28), LF-normalized in `fdb33b24` | 19 real cTrader DEMO deal rows: real deal IDs (`DID…`), real order IDs, ms-precision timestamps, symbols, prices, quantities, per-deal net USD, running balance chain, account summary block (real balance/equity at export — value redacted here; retained offline) | **removed from the repository in the RH-9 completion** (replaced by the fully synthetic structure-preserving fixture; see §6) |
| `runs/v2-demo-evaluation-20261128/results.json` | commit `91c7e644` | embedded copy of the 19 real deal records + the split-second pair IDs | **regenerated from the fully synthetic fixture in the RH-9 completion (see §6)** |
| `runs/v2-demo-evaluation-20261128/comparative-dashboard.html` | commit `91c7e644` | inline mention of the split-second pair by real deal ID | **regenerated (RH-9)** |
| `apps/api/scripts/research/v2-broker-evidence-window.test.cjs` | commits `b940a9d7`/`fdb33b24` | pinned the two real deal IDs as the split-second-pair expectation | **re-pinned to synthetic IDs, then to the fully synthetic fixture (RH-9)** |

Reach: the branch is pushed to `origin` (public to everyone with repo read
access) and is attached to open PR #846. PR comments were audited: **no raw
identifiers were posted in PR comments** (checked 2026-11-28; the comment
evidence cites aggregate window statistics only).

## 2. What was NOT exposed

- No account holder name, login, account number, broker server name, or
  credentials — the trimmed CSV the operator supplied contains none of
  these, and none were committed.
- No LIVE-account data: the statement is a Pepperstone **DEMO** account
  extract (window 2026-11-10; export 2026-11-28). No funds are at risk.
- No API keys, tokens, or private datasets from any other V2 artifact.

## 3. Sanitization applied (this commit)

- Deal IDs and order IDs are replaced with deterministic synthetic sequence
  IDs (`DID-S00001..DID-S00019`, `ORD-S00001..ORD-S00019`).
- Historically (first pass, 2026-11-28): every economic field stayed
  byte-identical to the operator upload, so the four-way reconciliation, the
  friction analysis and the window-vs-account gap kept their real validated
  values (real net, real gap and median friction — values redacted here;
  retained offline).
- **RH-9 completion (later the same day): the economic fields themselves
  were replaced by fully synthetic economics** (see §6) — no original
  broker financial values remain in any public fixture, parser or
  generated artifact.
- The real-to-synthetic identifier mapping is retained **offline only** by
  the operator (`scripts/sanitization-id-mapping.txt` in the working
  environment, never committed). The original upload itself
  (`statement-09_44 28.11.2026.csv`) and the identifier-sanitized
  intermediate fixture stay offline (value redacted here; retained by the
  operator).
- Regression guards added: the evidence test now refuses any non-synthetic
  deal/order ID pattern in the fixture (`/^DID-S\d{5}$/`, `/^ORD-S\d{5}$/`)
  and fails if a raw `DID3…` identifier reappears.
- The offline sanitizer (`scripts/sanitize-statement-fixture.py` in the
  working environment) verifies field-by-field that only identifiers
  changed (first pass). The RH-9 generator
  (`apps/api/scripts/research/v2-synthetic-broker-statement-fixture.cjs`)
  produces the replacement fixture deterministically; the evidence test
  pins the committed file byte-identical to the generator output.

## 4. Residual Git-history exposure and remediation options

The raw fixture remains reachable in the pushed branch's Git history
(commits `b940a9d7`, `fdb33b24`, and the artifacts of `91c7e644`), and in
PR #846's head refs, until purged. Deleting the file now does not rewrite
history. Options, in escalating order of disruption:

- **R-A (default, recommended): squash-merge + branch delete.** PR #846 is
  merged with a squash commit (the house merge pattern already used for
  #870/#874), so `main` receives only the sanitized tree; immediately after
  merge, delete the remote branch `research/ai-engine-v2-champion-challenger-20261127`
  and the PR head refs. GitHub retains unreachable objects internally for a
  period (dangling-ref retention; cached PR diffs may persist until the PR
  is closed and garbage-collected) — this reduces but does not zero
  exposure.
- **R-B (operator decision required): coordinated history rewrite.**
  `git filter-repo` (text replacement of the 19 deal IDs / 19 order IDs
  across history) + force-push by the owner, applied to this branch only,
  plus a GitHub support request to purge cached views. This is the only
  complete purge. It rewrites SHAs and requires re-opening PR #846;
  **not executed unilaterally** — shared-history rewrite needs the owner's
  explicit go-ahead (per directive: "propose a secure remediation plan
  without rewriting shared history unilaterally").
- **R-C (cheap, effective for linkage): DEMO account rotation.** Re-provision
  a fresh Pepperstone DEMO account for all future broker-connected
  evidence windows (P5 provisioning is already planned to use fresh,
  isolated accounts). Published identifiers then cannot be linked to any
  future account activity even while old objects linger in history.
- **R-D (operational hygiene): keep the original statement offline-only**
  going forward; any future evidence fixture enters the repo only through
  this sanitizer (IDs replaced; economics preserved), or fully synthetic.

Recommendation: apply R-A + R-C now; treat R-B as optional owner decision
weighing the low residual sensitivity (DEMO identifiers, no PII, no
credentials) against the disruption of a shared-history rewrite.

## 5. Standing constraints reaffirmed

- V2 stays research-only (`executionAuthority: NONE`); no LIVE authority, no
  broker provisioning, no production changes.
- No private datasets in the public repo; fully synthetic fixtures only
  (RH-9 completion: economic values too, not just identifiers).

## 6. RH-9 completion record (directive 2026-11-28 item 9)

Directive: *"Complete the removal of original broker financial values and
statement provenance from public fixtures, parsers and generated artifacts.
Keep real account evidence securely offline."*

Applied:

1. **Statement-09 fixture → fully synthetic.**
   `fixtures/v2-broker-evidence-statement-09-20261110.csv` (19 real deal
   rows + real account summary block) is REMOVED from the repository and
   replaced by `fixtures/v2-synthetic-broker-statement-2026.csv`, generated
   deterministically by
   `apps/api/scripts/research/v2-synthetic-broker-statement-fixture.cjs`:
   structure-preserving (19 deals, split-second EURUSD micro-lot pair with
   identical economics first, total row, Summary/Balance blocks,
   window-vs-account gap, per-deal commission model) with fully synthetic
   dates, prices, commission and balances. The identifier-sanitized
   original fixture is preserved offline at
   `scripts/offline-original-broker-evidence-statement-09.csv` (working
   environment, never committed) alongside the raw upload in the offline
   upload area.
2. **Parser de-provenanced.** `v2-broker-evidence-window.cjs` no longer
   references the upload name, the upload SHA-256, the export account
   balance, or the real window dates; `EVIDENCE_PROVENANCE` now describes
   the synthetic generator and the offline retention of originals.
3. **Tests re-pinned to synthetic values** (window net, win counts, balance
   chain, gap, friction — all now generator-derived), with guards that the
   original account economics never reappear in the fixture.
4. **Generated artifacts regenerated** (`runs/v2-demo-evaluation-20261128/`:
   results.json, comparative-dashboard.html, attribution-ledger.jsonl,
   REVIEW-CHECKLIST.md — all now synthetic-economics-based; new SHA-256s
   recorded in the run log). The paired simulator's default starting
   balance moved from 50000 to 100000 (eliminating the echo of the real
   account's opening deposit) and its cost model is now labeled a frozen
   research cost model, not broker-calibrated.
5. **Dashboard labels de-provenanced** (no "REAL data — not simulation"
   claims; the evidence block is explicitly a synthetic fixture).
6. **Frozen hash-pinned artifacts left intact (documented decision):**
   `runs/v2-e10-campaign-20261128/e10-results.json` and
   `runs/v2-pi-campaign-20261128/pi-results.json` are pinned inside the
   V2-G1 immutable baseline (PI-0 freeze guard, `v2-baseline-freeze.cjs`)
   and contain **no account financial values** (audited: the only
   statement-provenance-adjacent text is the historical cost-model label
   "frozen broker-calibrated", whose values are generic ECN parameters
   0.8 pip / $3/lot/side / 0.1 pip slippage — published-range assumptions,
   not account measurements). Regenerating those artifacts would tamper
   with the frozen baseline; instead the label is corrected in the live
   code (`v2-e10-campaign.cjs`, `v2-e10-run.cjs`) so every future run
   carries the corrected research-cost-model label, and this record
   documents the audit + decision.
7. **Pepperstone fingerprints corpus (statement-18-derived, 424 rows)** —
   see §7 (the same completion applied).

## 7. Pepperstone fingerprints completion (statement-18 corpus)

`apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv` (424
real DEMO deal fingerprints, real prices/nets/balances/timestamps) is
replaced by a fully synthetic structure-preserving corpus generated by
`apps/api/scripts/fixtures/README.md`-documented deterministic generator
(`v2-synthetic-pepperstone-fingerprints-fixture.cjs`): 424 rows, one
duplicated-economics pair (the structural property the reconciliation
research used), the same residual/commission family structure, an exact
balance chain, and mixed lot sizes. Consumers
(`verify-closed-demo-statement-match.cjs`,
`audit-unmatched-deal-historical-reconciliation.cjs`, their tests) are
re-pinned to the synthetic corpus, and the real-corpus investigation
conclusions remain documented (as conclusions, without the raw account
values) in the research docs. The original fingerprint CSV is preserved
offline (`scripts/offline-original-pepperstone-fingerprints.csv`).
