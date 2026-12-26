# iRexPro — Delivery-Chain Status (2026-12-23)

Consolidated state of every workstream, cross-referenced against GitHub as of
2026-12-23 (anonymous read-only). Nothing was pushed from the sandbox; an
actual push attempt failed at authentication exactly as designed.

## 1. GitHub state (verified anonymously, 2026-12-23)

- `origin/main` = `b77de92a`
- **PR #1074** (daily-loss, `feat/daily-loss-protection-owner-workflow` @ `bb544548`) — **MERGED 2026-12-22**. The APG-001 "CI confirmation" blocker is resolved by the merge.
- All three 2026-12-17 deliveries are on GitHub: `research/v1-strategy-reconciliation` @ `d9b6cab7`, `research/v1-qualification-remediation` @ `f36c4f57` (exact tips), and `policy/live-concurrent-positions` — which the owner advanced to `ea4541b7` (r3; delivered r2 `2ac5baf4` is an ancestor).
- `review/live-admission-20261212-r2` @ `a2afa575` — pushed.

## 2. The only unpushed work: IREX-APG-001 + APG-002

| Branch | Tip | Status |
| --- | --- | --- |
| `feat/adaptive-profit-guardian` | `2fc72e1dfc11a9bee63ebb418f893d20f5266018` | APG-001, 7 reviewed commits — not on GitHub |
| `feat/apg-002-predictive-remediation` | `9bbf7da1fb4872ef02874c761096b3314d3605fe` | APG-002, +9 reviewed commits — not on GitHub |
| `feat/apg-002-predictive-remediation-merged` | `b8d7afc6debe4614aafb161f12282c850dc0bb4d` | the 16 commits merged with main `b77de92a`, conflicts resolved, suites verified — **recommended PR head** |

Both reviewed branches conflict with current main in exactly 2 files
(`trading.module.ts`, `trade/page.tsx`). The merged branch resolves them and
fixes two latent web bugs found during the merge (adjacent-JSX syntax error;
stale `LiveAllocationLossNotice` import after main's daily-loss replacement).
Full disclosure and evidence: `apg002-push/PUSH-RUNBOOK.md`.

## 3. Merge verification (sandbox, 2026-12-23)

| Check | Result |
| --- | --- |
| `apps/api` tsc | clean (exit 0) |
| `apps/api` jest src/modules | 475/477 suites (2 skipped), 7,343 tests, 0 failed |
| `apps/web` tsc | clean (exit 0) |
| `apps/web` jest | 49/49 suites, 459 tests, 0 failed |

Logs: `apg002-push/evidence/`.

## 4. Delivery channel

Site (live, health-checked): **https://irexpro-apg002-atjr.zai-ai.site**
— push kit (thin bundle 4.2 MiB, sha256 `e9739bd389c376573fc4f85c2113ed61abd3a4d8c244c8d29aa29a180f666828`),
the full APG-002 package minus the 135.5 MB full-history bundle (over the
site's 25 MB per-file limit; it remains in `irexpro-apg-002/source/`), and
site-level checksums (`SHA256SUMS-SITE.txt`).

End-to-end operator simulation passed: download from site → checksum verify →
import at pinned tips into a clean clone → all exact; the only step that
cannot run in the sandbox is the authenticated `git push` (no credentials by
design; no chat token is ever used).

## 5. Owner action (one command)

```bash
curl -fsSLO https://irexpro-apg002-atjr.zai-ai.site/apg002-push/apg-thin.bundle
curl -fsSLO https://irexpro-apg002-atjr.zai-ai.site/apg002-push/apg002-push.sh
curl -fsSLO https://irexpro-apg002-atjr.zai-ai.site/apg002-push/PUSH-RUNBOOK.md
curl -fsSLO https://irexpro-apg002-atjr.zai-ai.site/apg002-push/SHA256SUMS
bash apg002-push.sh /path/to/your/irexpro-clone
```

Then open: `https://github.com/Chrix4u/irexpro/compare/main...feat/apg-002-predictive-remediation-merged`
(conflict-free). CI green → independent review → merge. All APG models stay
SHADOW/DISABLED; the push activates nothing.

## 6. Still outstanding (unchanged)

1. Production forensics export (runbook delivered in `irexpro-apg-002/export-runbook/`).
2. Owner decisions: C15 trailing-stop exit policy, APG's SHADOW-vs-DISABLED role,
   re-qualification protocol — see `irexpro-apg-002/BLOCKERS.md` §B.
3. Revoke the previously exposed chat tokens (carried over from the 2026-12-17 audit).
