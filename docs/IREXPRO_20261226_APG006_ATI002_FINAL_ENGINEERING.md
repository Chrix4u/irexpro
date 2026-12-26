# IREXPRO — APG-006 / ATI-002 Final Engineering, Actual-Trade Validation and Qualification

**Authorization:** Lightworld Technologies Limited
**Implementation engineer:** Z.ai · **Principal architect / independent reviewer:** ChatGPT
**Branch:** `feat/apg-006-ati-002` (based on `integration/apg-005-ati-001-r3-main` @ `da00dc0affb017d42c03a8b6a2ecee4b34295fbf`, PR #1097 head, all 16 CI workflows green at base)
**Date:** 2026-12-26 · **Status:** engineering + research complete; production posture unchanged (everything new remains SHADOW / research-only)

---

## 0. Deliverables index (§9 of the assignment)

| # | Required deliverable | Where |
| --- | --- | --- |
| 1 | Exact branch and commit SHA | §1 |
| 2 | Pull request URL | §1 |
| 3 | Complete implementation report | this document |
| 4 | Regression and integration test results | §3, `artifacts/apg006/evidence/apg006-window-regression.log` |
| 5 | Actual-trade analysis report, if data available | §5 — data NOT yet available; exact export commands provided |
| 6 | Comparative baseline and challenger results | §6 (APG) and §7 (ATI), full JSON in `artifacts/apg006/evidence/` |
| 7 | Secure operator-local export commands | §4.1 |
| 8 | VPS access security package (only if necessary) | §4.2 — corrected, completed, NOT installed |
| 9 | Migration and rollback requirements | §8 |
| 10 | Remaining blockers | §9 |
| 11 | SHA-256 checksums for supplementary evidence | `artifacts/apg006/evidence/SHA256SUMS` (reproduced in §10) |

## 1. Branch, commit, PR

* Branch: **`feat/apg-006-ati-002`** on `github.com/Chrix4u/irexpro` — **tip `cbce9ce3a331c8067a0879056498b1aedd38e610`**.
* Commits on the branch (this document's commit is the tip):
  1. `5bba3a50` — fix(apg006): lifecycle-window regression battery + enriched actual-trade export
  2. `98093802` — security(apg006): complete VPS research-access security model
  3. `e289897a` — research(apg006): §5 profit-preservation challengers + §6 ATI regime discrimination
  4. `1f1cf0ac` — docs(apg006): implementation report + evidence package
  5. `cbce9ce3` — style(apg006): api eslint/prettier on the research script (outputs unchanged)
* PR: opened against `main` (draft, mirrors the PR #1097 review flow). URL is
  reported in the push handoff; PR #1097 itself is untouched and remains open
  in draft — **nothing in this branch merges #1097 or changes its state.**
* No `main` history was rewritten; the branch adds only new files plus
  additive edits under `scripts/apg/`, `apps/api/scripts/` (research script),
  `docs/` and `artifacts/apg006/`. **No production `src/` code changed.**

## 2. §2 — Lifecycle export defect: resolved and proven

**The defect.** The R3 lifecycle export's eligibility predicate must use the
same 240-minute time window as candle aggregation. Commit `1e3f26de` on the
integration branch had already applied the corrected bounds to both export
scripts; this assignment closes the remaining work: a complete adversarial
regression battery that PROVES the property, plus the enriched §3 fields.

**What was implemented.**

* `scripts/apg/ati1-export-fixture.py` — four new deterministic b-cases:
  * `b-incl240` — candles +1…+240 min exactly: the +240-minute boundary is
    IN-window (inclusive) for eligibility AND aggregation; exports exactly
    240 candles with the last at opened+240 min.
  * `b-atopen` — only pre-entry/at-entry candles (last EXACTLY at
    `opened_at`): cannot qualify the lifecycle and can never leak into an
    array (look-ahead prevention at the boundary).
  * `b-gap` — candles +1…+30 and +91…+150 with a decoy at +300 min: the
    exported array must be non-contiguous but complete and ordered.
  * `b-empty` — zero candle rows: clean `NO_POST_ENTRY_CANDLES` skip.
  * plus the carried `s-nocandles` decoy whose ONLY post-entry native quote
    sits at opened+241 min (outside the window).
* `scripts/apg/ati1-export-validation.py` — new assertion groups (19 total):
  window consistency (every M1/M5 candle of every exported row within
  `(opened, opened+240]`), **non-empty lifecycle guarantee** (an exported row
  always has ≥1 candle), boundary inclusion, at-open exclusion, gap
  preservation + decoy absence, chronological ordering, strict UTC format,
  plus the §3 passthrough checks below. `--apg4` mode validates the APG-004
  replay export against the same ground truth.
* `scripts/apg/ati1-window-predicate-mutation-proof.sh` — the adversarial
  proof, P1–P4:
  * **P1** the R2-era UNBOUNDED predicate DOES qualify the decoy trade
    (count=1) — the regression guard has teeth, it is not vacuous;
  * **P2** the corrected 240-minute-bounded predicate excludes it (in-window
    native minutes=0) — **an out-of-window quote cannot qualify an otherwise
    empty lifecycle**;
  * **P3** a duplicate `(connection, instrument, M1, bucket_time)` row is
    rejected by `uq_provider_quote_candles_bucket` — candle arrays can never
    contain duplicates (structural impossibility, proven by attempted insert);
  * **P4** the identical `interval '240 minutes'` literal is present at all
    6 (ATI-001) / 4 (APG-004) candle-predicate sites — eligibility and
    aggregation cannot drift apart silently.
* `scripts/apg/apg006-lifecycle-window-regression.sh` — the end-to-end
  pipeline (role creation → fixture → MODE 1 export → MODE 2 byte-identity →
  validation → mutation proof → APG-004 export + `--apg4` validation) against
  the representative PostgreSQL 18.1 database running the full 98-migration
  production chain.

**Test results** (`artifacts/apg006/evidence/apg006-window-regression.log`):

| Check | Result |
| --- | --- |
| ATI-001 export validation | **7,403 checks, 0 failures** (19 groups PASS) |
| APG-004 export validation (`--apg4`) | **5,405 checks, 0 failures** |
| MODE 1 / MODE 2 byte-identity | PASS (sha256 equal) |
| Mutation proof P1–P4 | **ALL PROOFS HOLD** |
| Pipeline exit code | 0 |

Empty lifecycle handling, boundary timestamps, missing (gap) and duplicate
candles, look-ahead prevention, chronological ordering and UTC consistency
are each covered by dedicated fixture cases and assertion groups.

## 3. §3 — Actual-trade export: enriched, secure, operator-local

**Status of actual production data:** NOT AVAILABLE yet — no operator export
has been executed. Nothing in this report claims actual-trade evidence. The
moment the operator runs the command in §4.1, the §5 analysis of this
assignment becomes executable (see §5 below for the exact protocol).

**What was implemented** (all additive; NULL/empty where data does not exist,
never fabricated):

* `scripts/apg/ati1-actual-trade-forensics-export.sql` (APG-006 extension):
  * per-candle `bid` / `ask` / `spread` (from `bid_close`/`ask_close`/`spread_close`);
  * `candlesM5` — broker-native M5 history in the same 240-minute window
    (production collects M1/M5/M15 natively — verified in
    `ctrader-quote-collector.service.ts`);
  * `entryRequestedPrice` / `entryFillPrice` / `entrySlippageSigned`
    ((fill − requested) × direction sign);
  * `apgShadowDecisions` / `atiShadowDecisions` — §3 shadow decision evidence
    from `trading.apg_decision_evidence` / `trading.ati_decision_evidence`
    (empty array = explicitly none, never fabricated);
  * stderr summary extended with M5 and shadow-evidence coverage columns so
    missing data is visible without parsing the JSONL;
  * DEMO/LIVE separation: `accountType` on every row + per-type summary
    counts (existing) **plus** `scripts/apg/ati1-split-demo-live.py` which
    splits an export into independently analyzable DEMO/LIVE datasets with
    checksums.
* `scripts/apg/apg4-actual-trade-replay-export.sql` — candle objects now
  carry `bid`/`ask`/`spread` (the replay engine maps `spread` to
  `spreadClose`; unknown keys are ignored, so earlier consumers unaffected).
* `scripts/apg/secure-forensics-export/01-create-readonly-role.sql` —
  idempotent GRANT SELECT on the two evidence tables (now 9 allow-listed
  relations; still SELECT-only, no credentials, no PII).

**Field coverage vs the assignment's §3 list:** entry/exit timestamps and
prices ✓ · direction, instrument, volume ✓ · SL/TP ✓ · MFE/MAE (telemetry +
candle-derived) ✓ · realized P&L ✓ · commission ✓ · swap ✓ · spread
(per-candle, new) ✓ · slippage (entry, signed, new) ✓ · M1 history ✓ · M5
history (new) ✓ · exit reasons ✓ · APG/ATI shadow decisions (new) ✓ ·
DEMO/LIVE separated ✓ · missing information identified, not fabricated ✓ ·
no credentials / account identifiers / personal information exposed ✓
(broker identity is pseudonymized via the HMAC view).

## 4. Secure access paths

### 4.1 Operator-local export — the PREFERRED path (no VPS access)

```bash
# 1. once (root): create the read-only role (idempotent)
psql "$ADMIN_DATABASE_URL" -v export_password="$(openssl rand -hex 24)" \
  -f scripts/apg/secure-forensics-export/01-create-readonly-role.sql

# 2. the enriched actual-trade export (30-day window; adjust dates as directed)
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql
sha256sum /tmp/ati1-actual-lifecycles.jsonl

# 3. split DEMO / LIVE datasets with checksums
python3 scripts/apg/ati1-split-demo-live.py /tmp/ati1-actual-lifecycles.jsonl

# 4. transfer the files + checksums to the assignment by any agreed channel
```

### 4.2 VPS research access — corrected, completed, NOT installed

The previously supplied package is NOT installed unchanged. The `.pgpass`
path mismatch is corrected (`/home/irexpro_export/.pgpass`, carried from
`1e3f26de`) and the complete security model is now closed against every §4
requirement — see the review table in
`scripts/apg/secure-forensics-export/vps-access/README.md` §0. Newly added
this round:

* **Expiring SSH authorization** — mandatory `EXPIRY_UTC` in the root-owned
  config; the wrapper refuses EVERY command at/after expiry (self-enforcing,
  audited), and a systemd timer removes the authorized_keys line at the same
  instant (belt and braces).
* **Resource limits** — spool cap (`SPOOL_MAX_MB`, default 512 MB), `ulimit
  -f` ~64 MB per written file, `ulimit -t` 300 CPU-s, single concurrent
  session (flock), `nice -n 10 ionice -c2 -n7` on psql, window-span cap
  (`MAX_WINDOW_DAYS`, default 45).
* Exact installation (§3), verification (§5) and revocation (§6) commands
  are in the README, each independently reviewable before installation.
* Functional evidence: `artifacts/apg006/evidence/vps-wrapper-functional-test.log`
  — expired auth REJECTED (exit 1, audited), live verify prints expiry
  countdown + limits, 50-day window REJECTED (span cap), audit log records
  allowed and rejected invocations with source IP.

## 5. §3/§4 (analysis) — Actual DEMO/LIVE trade analysis: blocked on operator data

The complete analysis protocol is ready to execute the moment the export
lands: per-cohort (DEMO/LIVE) — how often losing positions were previously
profitable (candle-derived MFE vs telemetry cross-check), how much profit was
surrendered before closure (telemetry giveback vs candle-derived), and
whether C15 / C15R / F6B / the §6 challengers would have improved realized
net returns (replay on the enriched export via `apg-replay-v2.ts` — the
bridge was proven consumable in the regression pipeline). **Until then this
remains the standing blocker D1; no actual-trade claim is made anywhere.**

## 6. §5 — Improve Adaptive Profit Guard: comparative results

**Design.** 9 new challengers, all a priori ROUND parameters (the battery is
the whole search space — no tuning); exit semantics and cost model mirrored
exactly from `apg-replay-v2.ts` (barriers first, ATR-15 trail, next-bar
fills, exit-leg spread+slippage+commission; `--cost-scale` 1×/2×/3×).
Walk-forward: DEV = APG-003 fresh window (35 lifecycles), EVAL = R2 eval
window (45). Both windows were consumed by earlier studies for earlier
questions; paired deltas vs baselines with deterministic iid bootstrap 95%
CIs are reported for both. The 2026-12-28 F6B fresh window (doc 19) is
untouched. **SW25 (spread-widening protection) is NOT EVALUABLE on the
research corpora** (no per-candle spread) and is documented shadow-only
pending actual-trade data — the enriched export now carries exactly that
field.

**Headline results (net R per lifecycle, exit-cost adjusted):**

| Policy | DEV 1× (n=35) | EVAL 1× (n=45) | EVAL 2× | Reading |
| --- | --- | --- | --- | --- |
| A: deployed ladder (baseline) | −0.052 | −0.048 | — | negative on both windows |
| C15 (qualified) | +0.021 | +0.125 | +0.012 | reference challenger |
| C15R | +0.012 | +0.110 | — | |
| **F6B (leading challenger)** | **+0.035** | **+0.191** | **+0.078** | still the leader |
| GB25/GB35/GB50 giveback floors | −0.19…−0.25 | −0.06…−0.08 | — | net harmful |
| TE3 exhaustion | −0.276 | −0.083 | — | net harmful |
| MD5 momentum deterioration | −0.178 | −0.063 | — | net harmful |
| CR60 peak rejection | −0.156 | −0.072 | — | net harmful |
| CP3 continuation hold | +0.021 | +0.126 | +0.015 | ≈ C15 |
| **TD30 time-dependent trail** | **+0.028** | **+0.132** | **+0.021** | **> C15 both windows** |
| PP50-075 / PP50-100 partial | +0.009…+0.012 | +0.085…+0.090 | −0.02…−0.03 | caps the right tail |

**Paired deltas (deterministic bootstrap, 10k iters):**

* TD30 − C15: DEV **+0.0076 CI95 [+0.0014, +0.0171]**, EVAL **+0.0064 CI95
  [+0.0017, +0.0139]** — a small but statistically significant improvement
  over C15 on BOTH windows (10/35 and 13/45 lifecycles improved, no
  clustering assumption).
* TD30 − F6B: DEV −0.0068 CI95 [−0.0817, +0.0742]; EVAL −0.0591 CI95
  [−0.1754, +0.0341] — **F6B is not displaced** (CIs include 0).
* GB25 − F6B on EVAL: −0.2680 CI95 [−0.4837, −0.0231] — significantly
  harmful; the whole reversal-detector family (GB/TE/MD/CR) is worse than
  doing nothing beyond the trail.
* Partial realization reduces returns (gives up the right tail that pays for
  the strategy family).

**Conclusion (negative result, reported as such):** no APG-006 challenger
qualifies; complexity is NOT superior — single-simple-mechanism trails
remain dominant. The only durable finding is that **tightening the trail with
position age (TD30) is a real, small, two-window-significant improvement over
C15**, which makes a pre-registered F6B×TD30 combination a natural candidate
for a FUTURE fresh window (to be preregistered separately; nothing is added
to the current F6B protocol). Production posture: unchanged, SHADOW only.

## 7. §6 — Improve Adaptive Trading Intelligence: discrimination study

**Design.** Seven a-priori-defined states (genuine continuation / temporary
pullback / trend exhaustion / false breakout / range-bound / sudden reversal
/ low-quality entry) labeled on 80 research lifecycles (DEV 35 + EVAL 45).
Decision features at checkpoint m=15 are strictly causal (candles[0..m]
only; M5 context aggregated from closed M1 bars). BUY/SELL and per-instrument
breakdowns with bootstrap CIs. **H1/H4 context is unavailable on these
corpora** (entry-anchored 240-minute windows carry no pre-entry history) —
documented as a limitation; the enriched actual-trade export (M5 now, H1/H4
as a future extension) is the data path. No entry or execution authority is
changed.

**Findings** (full tables: `artifacts/apg006/evidence/ati-regime-discrimination.json`):

* State distribution (n=80): sudden reversal 50.0%, range-bound 33.8%,
  low-quality entry 7.5%, trend exhaustion 6.2%, pullback-then-continue 2.5%,
  genuine continuation 0% under the a priori precedence order — i.e. half of
  the entry population whipsaws far enough to threaten both barriers. This
  is an ENTRY-QUALITY signal, not a protection-policy one, and it aligns
  with the deployed ladder's negative baseline expectancy.
* Per pair: USDCHF whipsaws most (88% of its lifecycles), USDJPY least
  (33%) — instrument-conditional behavior is real and material.
* M1 momentum + M5 directional conviction at minute 15 carry genuine signal:
  `CONT_MOMENTUM` (≥3/5 M1 closes with trend, M5 with-position, R>0) fires
  on 15/80 and predicts eventual ≥+0.6R excursion at **86.7% CI95 [67%,
  100%]**; `CONT_TREND_M5` (M5 body ≥60% with-position) hits **81.8% CI95
  [55%, 100%]** (n=11).
* Side asymmetry: on this sample the SELL side is stronger than BUY
  (CONT_MOMENTUM: SELL 100% n=8 vs BUY 71% n=7) — sample-limited, flagged
  for the actual-trade corpus, not actionable alone.
* Negative finding: low-volatility range detection FAILS (33% hit) — M1 ATR
  fraction does not predict range-bound outcomes on this corpus.
* Sample-size honesty: n=80 total, per-cell n=4–8; every rate above carries
  its CI and none is claimed as production-qualified. The correct use of
  these findings is as SHADOW feature inputs to the existing MHPE and as
  preregistration hypotheses for the actual-trade corpus.

## 8. Migration and rollback

* **No database migrations.** The only DB-level change is the idempotent
  `GRANT SELECT` on the two evidence tables in
  `01-create-readonly-role.sql` (operator-executed; re-runnable).
  Rollback: `REVOKE SELECT ON trading.apg_decision_evidence,
  trading.ati_decision_evidence FROM apg_research_export;`
* **No production code changed.** All new logic lives in research/test
  tooling (`scripts/apg/`, one research TS script under `apps/api/scripts/`,
  docs and artifacts). Rollback of the whole branch = delete the branch; the
  production services are untouched at every point.
* **Export scripts** are operator-run, read-only, and byte-identical in both
  invocation modes; the enrichment is additive JSON keys — earlier consumers
  (replay engine, analyzer) ignore unknown keys by construction.
* **VPS package** (if ever installed): §6 of its README is the full
  revocation + cleanup sequence (key removal, timer disable, account delete,
  role password null/drop, firewall close) — one command each, verified
  steps.
* **PR #1097 is not merged by this work**; it remains open in draft for
  independent review.

## 9. Remaining blockers

1. **Actual-trade export execution (owner decision D1, standing).** All
   engineering excuses are removed — the corrected, enriched, fully
   validated export needs one operator command (§4.1). Until it runs, the
   actual DEMO/LIVE analysis (§5 of this report) and any actual-trade
   qualification remain blocked. No actual-trade evidence is claimed.
2. **F6B fresh-window confirmation (owner decision D4, standing).** Opens
   2026-12-28; protocol frozen (doc 19); untouched by this work; ≥100
   lifecycles trigger, single run, no interim evaluation.
3. **28 pre-existing AI-engine test failures** — documented pre-existing
   baseline (R2 root-cause report), unchanged by this branch (no `src/`
   changes; zero new failures required and observed).
4. **Spread-widening protection (SW25) untestable on research corpora** —
   needs per-candle spread from the actual-trade export (the field now
   exists end-to-end).
5. **H1/H4 context for ATI** — needs pre-entry history in the actual-trade
   corpus (M5 is now exported; H1/H4 is a future export extension once
   actual data flows).

## 10. Evidence package checksums

All supplementary evidence is in `artifacts/apg006/evidence/` on this branch
(integrity file: `SHA256SUMS`):

```
f343c02a59d14b5413e0f0a50041e68ac3cb8cf8344e618711d5a5bc00f8cc97  apg006-dev-baseline.json
9ff9128b131ed7261e8add214d397de349bcfff2053c81c14210e67df25208be  apg006-dev-baseline.jsonl
f1276607f81399e080312e71e450fde9e4c79b77576ce159ffead0893e05bcc3  apg006-dev-challengers-2x.json
4e738c9eaa416923bd830f28a4c5e16aa11fa59c62710ad2b86c00680d059606  apg006-dev-challengers.json
10db13ed08112347913fd56162d8b227af221577d265b41b3ead024df6734ee9  apg006-dev-challengers.jsonl
9e5837429b89700e571afb484377207468150a3bc9b83434178ffd5e8b42ae3c  apg006-eval-baseline-2x.json
7a52f9e8dc55912d6d9b20ce5fccf65424eb2e1edb1d6e115f6a218cf897188c  apg006-eval-baseline.json
317477fbaae5613125f97292da07979771dda2a63ff05c91777eb5d5ae505b4e  apg006-eval-baseline.jsonl
34d2d224e4d47c6973b8872c03a58f3f3cd9eaefd7aa6d651e789c85f2913012  apg006-eval-challengers-2x.json
8aee19f933ac197760246c6d8199fdea23bb72211d950ef2515ddc3dfe7dc9da  apg006-eval-challengers.json
e536dedd83cf420cc0d7720ab6f7a58be4e5081e9e115c27056a4edadf0e35ee  apg006-eval-challengers.jsonl
0f1718427daee6ee51a90421a6de98ee07a8173a38a5bdf2c91f13e5366fba29  apg006-paired-deltas.json
0ce284bcddd6d4c5d0650709433c14e3b0a5967f526fd23fc64c238941fba1b0  apg006-window-regression.log
feec72ff1d38fd3cd53abf770cb580092a8b4fd13d2420e944b2c4af5d37bb48  ati-regime-discrimination.json
64c7d98ee4b4a741a6b1d7cd64a5feb46c9a772ff12f6ba1e1a9619626f3f08c  ati-regime-rows.jsonl
3d0903b340e744b2c367c756c66b6b10fe182282567faaf7ac303bd035fc7a6f  vps-wrapper-functional-test.log
```

## 11. Research integrity statement

Chronological out-of-sample windows only; walk-forward reporting on both
consumed windows; a priori round parameters with the battery as the whole
search space; no repeated optimization against any final holdout (the
2026-12-28 F6B window is untouched); no selective reporting (every
challenger's numbers are reported, including the significantly harmful
ones); realistic exit costs on every leg (spread + slippage + commission,
1×/2×/3× scenarios); evidence classes clearly distinguished — **market-replay
evidence** (this document's §6/§7 numbers) vs **synthetic-fixture evidence**
(the regression battery, whose only claim is bridge correctness) vs
**actual broker evidence (none yet — blocked on D1)**. No production
qualification is claimed anywhere in this work; all new intelligence remains
SHADOW; no trades were placed, closed, or altered; no LIVE/DEMO risk
settings, daily-loss protection, broker authorization or execution authority
were changed; PR #1097 remains open in draft for independent review.
