# IREX-SPH-001 — 2026-12-29 LIVE Incident Forensics (assignments 1–4, 8)

**Status:** RESEARCH REPORT (SHADOW only; no production change of any kind) ·
**Date:** 2026-12-29 · **Author:** implementation engineer (Z.ai) ·
**Reviewer:** principal architect (Lightworld Technologies Limited)

This report reconstructs the two verified LIVE incidents, establishes the
root causes of every observation gap the architect listed, and pins each
cause to a corrective regression. Nothing here alters production trading
settings, interrupts F6B forward monitoring, or grants any execution
authority.

## 1. The two incidents (architect-verified production evidence)

**Identifier note (PR #1104 review finding 5):** raw production
position/trade identifiers are no longer tracked in this repository. The
incidents are labeled **AUDUSD INCIDENT-1** and **EURUSD INCIDENT-2**; the
operator-held private evidence maps these labels to the production records.
Identifiers published in earlier commits of this PR are handled privately by
the owner (shared history is not rewritten without owner authorization).

| Fact | AUDUSD BUY (INCIDENT-1) | EURUSD BUY (INCIDENT-2) |
| --- | --- | --- |
| Peak P&L | +$0.56 | +$0.72 |
| Realized P&L | −$0.57 | −$0.51 |
| Commission | −$0.06 | −$0.06 |
| Surrendered peak (gross) | $1.13 (202% of peak) | $1.23 (171% of peak) |
| APG first close mark | +$0.03 | +$0.11 |
| F6B signal-time observation | +$0.01 | +$0.11 |
| C15 reference observation | +$0.30 | +$0.46 |
| APG SHADOW closure recommendation | YES | YES |
| ATI decision evidence | **NONE** | **NONE** |
| F6B / C15 execution-price proxy | **null** | **null** |
| Observation delay | 20–64 s | 20–64 s |

Both positions ran positive, gave the entire peak back, and closed for a
loss slightly larger than the peak gain. Commission is not the driver
(−$0.06): each incident is a pure profit-surrender event on a micro
position (≈$0.6–0.7 peak on a 0.01-lot-scale trade). The committed evidence
file is `artifacts/sph001/incident-evidence-20261229.json` (architect-quoted
facts, immutable anchor for all regressions; its mark series is a synthetic
reconstruction — §5).

## 2. Why the execution engine let profit become loss (root cause)

There IS no LIVE exit-intelligence execution path — by design. The deployed
LIVE posture is: original broker SL/TP barriers (untouched by research
policies), a DEMO-only profit-lock execution pilot, and three SHADOW
observers (APG, ATI on DEMO, F6B) that may only record evidence. The
architect's red line "Do not deploy, place trades or grant LIVE execution
authority" remains fully intact. The incidents therefore did not expose a
refusal to act on a qualified signal — they exposed that **no protective
policy was even *eligible* to be evaluated for LIVE qualification**, because
every observation channel was degraded on exactly these trades:

* **APG (SHADOW, worked)** produced closure recommendations — but its first
  close mark arrived at +$0.03 / +$0.11, i.e. after the peak had already
  been surrendered: the earliest recorded APG recommendation post-dates the
  giveback on both incidents. Why the guardian's detectors did not fire
  earlier on a micro-peak regime is APG's own tuning question and out of
  scope for this report; the operative fact is that no deployed or SHADOW
  policy produced an *armed* exit signal near the peaks. That micro-peak
  regime is precisely the gap SPH-001 targets (continuous net high-water
  tracking with cost-adjusted activation at small absolute peaks).
* **ATI (evidence missing)** — two code-verified gates, §3.
* **F6B / C15_REF (unpriced terminals)** — a data-collection latency defect,
  §4. The terminal signals themselves fired (signal-time observations
  +$0.01/+$0.11), confirming the trail logic saw the collapse — the
  *pricing* of those signals was lost to the 20-second freshness window.

So the honest answer to "why did the engine let a +$0.56 peak become −$0.57"
is: **the system's protective intelligence was running SHADOW-only, and all
three observation channels that could have generated qualified exit
evidence were either not-yet-armed at this micro scale (APG), disabled by
default on LIVE (ATI), or priced too late to be provable (F6B/C15 marks).**
The gap is an *evidence* gap, not an ignored-signal gap — and SPH-001
(assignment 5) is the challenger built for exactly this micro-peak regime.

## 3. Assignment 3 — ATI's missing telemetry: two frozen gates

Root cause verified in code and frozen by
`apps/api/src/modules/trading/ati/ati-live-telemetry-gates.spec.ts`:

* **GATE 1 (primary).** ATI's LIVE operating mode fails closed to DISABLED:
  `parseLiveMode` (ati-settings.ts) accepts exactly one literal — `SHADOW` —
  and treats everything else, **including an unset variable**, as DISABLED.
  Production did not set `IREXPRO_ATI_LIVE_MODE`, so `observePositionLocked`
  returned before the first decision was counted or persisted. APG's LIVE
  default is SHADOW — which is exactly why the same trades produced APG
  recommendations and zero ATI evidence. The fail-closed *direction* is
  correct (LIVE execution stays structurally unreachable); the telemetry
  consequence is that observation is off too.
* **GATE 2 (secondary).** Even in SHADOW, a position with fewer than two
  closed post-entry M1 candles is skipped fail-closed with no evidence row;
  the incident positions surrendered their peaks within ~2–3 minutes, so
  very short-lived positions can close before ATI is ever decidable.

**Remediation.** GATE 1's in-code default correction (unset
`IREXPRO_ATI_LIVE_MODE` now defaulting to SHADOW telemetry) is delivered in
the SEPARATE telemetry-only PR on current main, per the architect's review
finding 6 (telemetry correction is a distinct deliverable; this branch keeps
no runtime default change). On this branch the regression is
default-agnostic: an explicit DISABLED emits nothing, an explicit SHADOW
decides, and executing attempts can never produce a LIVE executor. GATE 2
is a documented fail-closed gate, not a defect; the regression pins it so
any relaxation is a deliberate, reviewed decision. The corrective
regression replays the incident trade profile through both gates (zero
decisions with DISABLED; ≥1 decision with `SHADOW`; zero with an
insufficient candle stream).

## 4. Assignment 4 — F6B/C15 delayed observations and null price proxies

Root cause verified in code and frozen by two regressions:

* **Mechanism.** `CTraderQuoteCollectorService` refreshes M1 history for
  only 3 of 6 instruments per 15-second cycle (`M1_REQUESTS_PER_CYCLE`), so
  a just-closed M1 bar reaches `market_data.provider_quote_candles` 20–64 s
  after its close. The F6B observer evaluates a terminal trail signal only
  once its confirming bar is stored; the frozen decision-mark window is
  `F6B_MARK_MAX_DELAY_MS = 20_000`. When evaluation lands outside that
  window, `f6bMarkProxy()` correctly returns null — the terminal is recorded
  **UNPRICED**. That is precisely the production signature: proxies null,
  delays 20–64 s.
* **Correction (collector).** A bounded, minute-aligned M1 pass
  (`collectMinuteBoundaryOnce`, scheduled ~2 s after each minute boundary)
  refreshes the just-closed bar for instruments with OPEN AI positions on
  the resolved collection connection: ≤ 8 instruments/minute, deduplicated,
  durable-store skip check (no request when the bucket is already stored),
  fail-closed on DB outage, never outside the FX session. The 15-second
  rotation itself is unchanged.
* **What is deliberately NOT changed.** The 20-second freshness rule, the
  "no fill at the trail level" proxy discipline, and the no-backfill rule.
  A late bar still yields an unpriced terminal; no mark is ever
  manufactured retrospectively.
* **Regressions.**
  `f6b-observation-latency-regression.spec.ts` proves both sides: the same
  terminal signal is PRICED when the bar lands inside the window (fixed
  path) and stays UNPRICED at 30 s / 64 s delays (incident posture), with
  the frozen cap asserted as exactly 20 000 ms.
  `ctrader-quote-collector.service.spec.ts` (minute-aligned block) proves
  the rotation gap (3 of 6), the post-boundary refresh, zero requests
  without open positions, fail-closed on outage, the durable skip, and the
  ≤ 8 deduplicated bound.

## 5. Assignment 8 — the architect two-trade preliminary replay, reproduced

**Provenance correction (PR #1104 review finding 5).** The per-observation
mark series committed in `incident-evidence-20261229.json` is a **synthetic
reconstruction**, not the owner-scoped production dataset: it places the
architect-reported marks on a constructed 30-second grid, and its
breach/peak ordering is NOT the actual production path (the actual
temporaneous high-water at each breach mark is only available in the
operator-held private evidence, because the VPS export channel was lost —
§8). The floor arithmetic below is therefore valid **within the
reconstruction**: at the reconstructed breach mark the running peak is
$0.56/$0.72 and the 80% retention floor is $0.448/$0.576. It is a
regression fixture for the floor semantics, not a claim about the actual
production path.

`sph001-replay.py --incidents` (verified: `sph001-incident-replay.json`)
replays the architect's semantics verbatim — gross activation $0.50,
retention 80%, floor = retention × running peak, breach = first observed
mark at/below the floor — over that synthetic reconstruction:

| Incident (reconstructed series) | Peak | Floor at breach | First breach mark | Architect |
| --- | --- | --- | --- | --- |
| AUDUSD INCIDENT-1 | +$0.56 | $0.448 | **+$0.34** | +$0.34 ✓ |
| EURUSD INCIDENT-2 | +$0.72 | $0.576 | **+$0.51** | +$0.51 ✓ |

Both reported breach marks reproduce exactly. The USD-mode replay is also
pinned as a unit regression (`sph-shadow-policy.spec.ts`, "architect
 two-trade observation replay"), so any future change to the floor
semantics breaks the build against the architect's own numbers. As
instructed, these marks are treated strictly as observations — not
executable fills and not evidence of general profitability. The
general-population question is answered only by the doc-29 corpus study.

## 6. Assignment 2 — authorized, owner-scoped incident export

**Provenance correction (PR #1104 review finding 4).** The incident export
was NOT executed against production during this assignment — the VPS data
channel was lost with the assignment sandbox (§8). What is delivered and
verified is the export SCRIPT, now actually executable end-to-end: it has
been run under the restricted export role against a disposable
representative PostgreSQL (full 100-migration chain) with a deterministic
synthetic fixture (`scripts/apg/sph001-view-fixture.sql`), passing the
46-check adversarial battery
(`scripts/apg/sph001-view-adversarial-proof.sh`: exact positive visibility,
12 adversarial scope cases invisible, fail-closed negatives). Running it
against production remains an operator action.

`sph001-incident-export.sql` (operator-executable, read-only) reproduces the
incident evidence from the production database through the APG-006
restricted-view infrastructure: mandatory `owner_user_ids` allow-list, a
parsed-and-validated uuid[] incident list (no SQL literal interpolation),
scope-table-filtered security-barrier views, pseudonymized lifecycle ids,
metadata minimization via `apg_redact_jsonb`, hard refusal on empty scope,
foreign-owner connections, missing/duplicate/malformed incident ids, and a
fail-closed no-partial-export rule. It emits, per incident trade: admission
and realized exit facts, path telemetry (MFE/MAE/giveback), the APG
decision evidence under the real restricted-view contract, the ATI evidence
count (expected: zero — the §3 gates), the F6B and SPH forward-shadow ledger
rows, and the broker-native M1 candle coverage over the incident window.
`06-register-shadow-ledger-views.sql` registers the two owner/date-scoped
ledger views the export (and future SPH audits) require. The export script
is the authorized reproduction path for the operator.

## 7. Assignment 1 — commit 37734e6a

Commit `37734e6a` (an unpushed SPH-001 start from the previous assignment
session) no longer exists in any surviving store: the sandbox that held it
was recycled before its first push, it is absent from the GitHub remote
(`ls-remote` over every ref, 2026-12-29), from every surviving bundle and
repository copy, and no plaintext credential was requested or used to
attempt recovery. What survives from that lineage is superseded by this
branch: the SPH-001 work here is complete, self-contained, and delivered as
a verified git bundle + PR runbook (doc 29 §delivery). Nothing on
`main`/PR #1099/#1100 depends on the lost commit.

## 8. Session integrity disclosure

This assignment session was rebuilt from scratch four times (2026-12-29):
the execution environment was recycled repeatedly, each time losing the
working tree, the dependency install, part of the fetched research data,
and (twice) the git-bundle durability copies made after each unit. All work
in this branch was re-implemented, re-tested and committed after every
recovery; the data fetcher is fragment-resumable by design and the delivery
now re-verifies its bundle immediately after creation. The only permanent
losses are the assignment environment's private halves (VPS export SSH
key, GitHub PAT worklog — never requested in chat per the red line) and
the unpushed `37734e6a` (§7). No production system, credential or data was
affected.
