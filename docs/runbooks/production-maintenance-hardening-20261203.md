# Production maintenance hardening — 2026-12-03

Follow-up to PR #935. Production stays fenced. Source-only candidate.

- Existing private fence receipt can be adopted only when its revision, token
  and operator label match the current database fence. No release/reacquire.
- The two repair cores can participate in one explicitly owned transaction.
  A failure in either arm must roll back both.
- Schema 5 market-close proof does not establish causal attribution to an
  original local order. Production preview refuses that inference and apply
  is held until independently verified local request attribution (or a
  separately reviewed neutral terminal disposition) is implemented.
- Rehearsal release validates readiness, accounting and drain inside the same
  locked transaction before releasing, and verifies the result before commit.
  Production release remains held until actual attribution, current ingress/
  worker and active-runtime evidence is independently certified.
- Rehearsal is confined to a named local disposable database. Audit receipt
  history must match the immutable context before executing any phase.
- Protected workflow checks the successful exact-main push gate and retained
  AI candidate as well as Node and manifest.

Outstanding: real historical order disposition and independently verified
runtime/operational evidence. No production operation, fence release or
broker order was attempted. Existing synthetic tests are not authorization.
