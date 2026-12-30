# IREX — USDCAD 2026-12-29 Triple-BUY Entry Forensics (entry-intelligence investigation)

**Status:** RESEARCH REPORT (SHADOW only; no production change of any kind) ·
**Date:** 2026-12-30 · **Trigger:** principal architect's production
inspection of 29 December identified three USDCAD BUY trades that
collectively lost **$1.46 net**, with peak gross profits of **$0.00, $0.05
and $0.12**.

## 1. Evidence availability — what is and is not known

Known (architect-reported production facts):

* three USDCAD BUY trades on 2026-12-29, same production account;
* peaks +$0.00 / +$0.05 / +$0.12 gross; combined net −$1.46 (≈ −$0.49 each,
  before or after commission — not specified);
* on a 0.01-lot USDCAD position, one pip ≈ **$0.07** (pip = 0.0001; pip
  value = 1,000 × 0.0001 / USDCAD ≈ 1.43). The peaks therefore correspond to
  ≈ **0 / 0.7 / 1.7 pips** and the per-trade loss to ≈ **7 pips**.

**Architect-confirmed attribution (restricted production inspection,
2026-12-30 — supersedes the "not determinable" limitation of the original
report):**

* all three admissions were **M1 TREND CONTINUATION** through the
  **primary Plan-B route** (`authorityPath = PRIMARY_PLAN_B`, Plan-B
  strategyRoute `TREND_CONTINUATION`);
* **the trained expert indicated SELL on all three occasions**;
* **two of the three positions overlapped in time**.

Still not public (kept out of Git deliberately): trade identifiers, entry
timestamps, stop/target geometry, lot sizes, expert vote details (vote
counts, confidence, all-broker-native flag), the account's approved LIVE
risk-policy record, and session records. The operator evidence pull (§6)
remains the authorized path to those details; §3a–§5a below establish what
the code and public data already prove without them.

**Unavailable (explicit limitation, not invented):** the production trade
identifiers, entry timestamps, stop/target geometry, lot sizes, admission
records (`trading.trade_intents.metadata` — route, model version, signal
provenance; `trading.capital_allocations` sizing lineage), session records,
and the expert vote details behind the three SELL indications. The VPS
export channel was lost with the assignment sandbox (doc 27 §8), so this
investigation uses (a) the architect-reported facts above and (b) **public
Dukascopy USDCAD market data** for the session. Every statement below about
"the entries" is therefore a **class-level characterization** of the
admission environment, except where the architect's restricted inspection
or the code trace (§3a) directly establishes a fact.

Section 6 gives the operator the exact authorized SQL to close the
provenance questions from the restricted export views.

## 2. Market context on 2026-12-29 (public BID data, hours 00:00–21:59 UTC)

Source: Dukascopy per-hour BID tick files for 2026-12-29 (the day file is
not published until the UTC day completes), aggregated to M1 — 1,320 bars,
bid-based, the same shape the frozen research fetcher produces. **This is a
post-mortem of public price data only; it is not an F6B evaluation and does
not touch the F6B fresh-window protocol or the forward observer.**

* **The session was an UPTREND day, not a decline:** open 1.43492, high
  1.44124, low 1.43406, last (21:59) 1.44067 — net **+57.5 pips**, closing
  at **92% of the day's range**. Day-direction did **not** contradict BUY.
* The advance was a **choppy grind**: 55% up M15 bars, hourly moves
  alternating +8.5/−2.0/+14.8/−10.7/−5.6 pips; mean-reverting at the
  minute scale almost everywhere.
* **Minute-scale hostility to BUYs was nonetheless substantial**: buying at
  every minute close, the median 15-minute favorable excursion was +2.8 pips
  (p95 +9.9), median 15-minute adverse −2.3 pips (p5 −8.7); over 60 minutes
  median +7.5 favorable / −4.0 adverse, p5 adverse −16.0.
  * **37% of minutes never offered a BUY +2.0 pips within 15 minutes**;
    11% never within the full hour.
  * **27% of minutes reached −7.0 pips within 60 minutes** — the observed
    per-trade loss scale.

**Conclusion (class level):** the day did not contradict the BUY direction,
but it contained long stretches where a BUY admitted at a local
micro-rally top was under water almost immediately. The three trades' shape
— peak ≤ 1.7 pips, loss ≈ 7 pips — is the signature of **admission at a
local high of a choppy grind**: direction right at the daily scale, entry
timing maximally unfavorable at the minute scale. These are **admission
failures, not profit-surrender events** (there was no profit to surrender —
doc 29 already shows SPH-style harvesting cannot help this class).

## 2a. Three-day window extension (28–30 Dec, public BID data)

The broader forensic window (28 Dec full day 1,440 bars; 29 Dec 1,320
bars; 30 Dec partial 720 bars through ~12:00 UTC — same source and method
as §2; script `scripts/apg/usdcad-3day-context.py`, artifact
`artifacts/sph001/usdcad-entry-forensics/market-context-3day-20261228-30.txt`):

| Metric | 2026-12-28 | 2026-12-29 | 2026-12-30 (partial) |
| --- | --- | --- | --- |
| Day net move | **+2.8 pips (flat)** | +57.5 pips | +23.7 pips |
| Up-M15 window share | 48% | 55% | 47% |
| Minutes never offering +2 pips / 15m | **44%** | 37% | 45% |
| Minutes reaching −7 pips / 60m | **38%** | 27% | 16% |
| Momentum-BUY minutes (3 up closes) | 157 | 156 | 79 |
| …median 60m adverse | **−5.8 pips** | −4.8 pips | −3.4 pips |
| …share hitting −7 pips | **41%** | 34% | 19% |
| Micro-rally-top closes (10-bar max) | 241 | 274 | 145 |
| …median 60m adverse | **−5.9 pips** | −4.5 pips | −4.1 pips |
| …share hitting −7 pips | **39%** | 28% | 17% |
| Hostile stretches (≥5 consecutive never-+2-in-60m minutes) | **18** | 11 | 9 |

Two findings extend §2's conclusion across the full window:

1. **28 December — the day BEFORE the incident — was the most hostile of
   the three**, despite (or because of) being directionless (net +2.8
   pips): 44% of minutes never offered a BUY +2 pips within 15 minutes,
   38% reached −7 pips within the hour, and momentum-BUY minutes had a
   median 60-minute adverse excursion of −5.8 pips with 41% reaching the
   observed per-trade loss scale. The 29 Dec incidents happened on day two
   of a two-day choppy-grind regime, not an isolated bad hour.
2. **The hostility is specifically anti-momentum-continuation**: on the
   two incident-window days, momentum-BUY minutes and rally-top closes
   fared WORSE than the unconditional minute (28 Dec: −5.8/−5.9 median
   adverse vs −5.5 unconditional; 29 Dec: −4.8/−4.5 vs −4.0). The
   `M1_TREND_CONTINUATION` admission family buys exactly these patterns —
   locally "aligned" continuations were systematically buying micro-tops
   throughout the window. By 30 Dec (partial, trend resuming) the same
   patterns turned benign again (19%/17% hit −7, momentum minutes in line
   with the unconditional median), confirming the regime-dependence rather
   than a persistent defect.

**Implication for attribution:** the deterioration question ("regression
vs market conditions") resolves as *market-regime exposure enabled by
capacity*, not model regression (§3a): the qualified admission logic met a
two-day mean-reverting microstructure it was never calibrated against,
admitted three times into it (twice simultaneously), and the only
mechanisms that could have said no — the trained expert's SELL indication
and a same-side re-entry guard — are respectively a no-op lot cap (§3a.1)
and absent (§3a.3) on the primary path.


## 3. What alignment the entry gates already require (and what that implies)

The M1 tactical admission path (`m1-tactical-scheduler.service.ts`,
`server-m1-signal-origin.ts`) requires, before any entry: server-side M1
scheduler origin; model-approved route tuple (TREND_CONTINUATION /
CONFIRMED_REVERSAL / EARLY_TRANSITION handoffs); direction-quality,
continuation-structure ("TREND_STRUCTURE_ALIGNED"/"FRESH_M5_CONTINUATION"),
**M5 alignment** (`alignedM5`, `alignedM5BodyPressure3`,
`alignedM5Momentum1Atr/3Atr` thresholds), an **over-extension cap**
(`extensionAtr`), execution-cost and spread/stop-geometry evidence, and
event-risk clearance. Higher-timeframe agreement is a recorded candidate
feature (`alignedHigherTimeframeAgreement`).

So the M1/M5/HTF alignment machinery **exists and ran** (or the trades
pre-date a gate — unknowable without records). The public-data analysis
shows why passing those gates was still possible and still loss-prone on
this day:

* momentum-shaped BUY minutes (3 consecutive up M1 bars) occurred 158 times;
  **34% of them reached −7 pips within 60 minutes**, and momentum-BUY
  entries at "aligned" moments (M5 EMA12>EMA26 **and** 3 up M1 bars) fared
  **worse** than the unconditional median (adverse median −5.5 vs −4.0
  pips; 43% reached −7 pips) — on this day minute-momentum continuation was
  systematically **mean-reverting**, so locally "aligned" entries were
  systematically buying micro-tops.
* The alignment features are computed on M5 structure; the hostile windows
  are 5–30 minutes of adverse drift inside a correctly-aligned M5 regime.
  The existing `extensionAtr` / body-pressure thresholds are the natural
  levers — their calibration for this micro-window class is an open
  research question, not a deployed gap I can assert.

**Which model/strategy/signal generated each entry:** the architect's
restricted inspection answers this at the route level — all three were
`M1_TREND_CONTINUATION` admissions through `PRIMARY_PLAN_B` under the
active Plan-B policy `planb-v4-...-cal2-m5tim1` (the multimodel ensemble
route family; per-trade `trade_intents.metadata` detail — model version
string, alignment features, expert votes — remains operator evidence,
§6). The per-trade deep detail below is therefore no longer open
conjecture but confirmation target.

## 3a. Code-level root causes (verifiable from the repository, no production data needed)

Three independent code facts jointly explain how an expert-opposed BUY
reaches LIVE execution. Each is cited to the deployed source at the
incident date (main @ `7680471b`).

### 3a.1 A strongly-opposing trained expert is a LOT CAP, never a blocker

`evaluateMultimodelAuthority()` (`apps/api/src/modules/ai/multimodel-authority.ts`)
builds `finalBlockers` from exactly five sources —
`MULTIMODEL_PLAN_B_NOT_ADMITTED`, `MULTIMODEL_GOVERNANCE_BLOCKED` (+ its
sub-blockers), and the three timing-consistency checks
(`MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED`,
`MULTIMODEL_EARLY_TRANSITION_NOT_M1_CONFIRMED`,
`MULTIMODEL_CONTINUATION_TIMING_NOT_READY`). **The trained expert's
opposition is not among them.** `trainedExpertStronglyOpposes()` (line ~170:
opposite direction + all-broker-native + ≥3 unanimous opposite votes +
confidence ≥ 0.7) only produces `expertConflictVolumeCap: 0.2` — an
**absolute 0.2-lot ceiling** (lots, not a 20% multiplier), combined via
`Math.min` in `multimodelExecutionVolumeCap()`. The admission stays
`executable` with `authorityPath = 'PRIMARY_PLAN_B'`.

**Why the cap was inert on these trades:** the sized lot is
`min(risk-budget lots, leverage lots, LIVE ceiling, 0.2)`, and a micro
account whose risk-derived size is already 0.01 lots is unaffected — the
cap only bites when the account could size above 0.2 lots. Losses of
≈$0.49 per trade at ≈7 pips are consistent with 0.01-lot positions; at
that size, expert unanimity against the entry changes nothing. A further
defect: the scheduler's direction-conflict gate tests for the blocker
string `MULTIMODEL_TRAINED_EXPERT_DIRECTION_CONFLICT`
(`m1-tactical-scheduler.service.ts` ~line 2173) — **a string no code path
ever produces** (grep confirms consumers only). It is a dead check that
cannot block a conflicting expert.

### 3a.2 The strict LIVE gate has no expert-agreement requirement for TREND_CONTINUATION

`isStrictLiveM1PrimarySignal()`
(`apps/api/src/modules/strategy/server-m1-signal-origin.ts:38-103`) is the
promoted-LIVE boundary. For `TREND_CONTINUATION` it matches the route tuple
alone (lines 57-64); the trained-expert unanimity/freshness checks (lines
66-102) apply **only to the CONFIRMED_REVERSAL timing bridge**. So once the
scheduler's `PRIMARY_PLAN_B` authority passes, an expert-opposed
TREND_CONTINUATION BUY satisfies the LIVE gate exactly as a
expert-supported one would.

### 3a.3 Nothing blocks a same-instrument same-direction re-entry on the primary path

* The risk engine is explicit: `CONCURRENT_POSITION_COUNT:UNBOUNDED`
  (`apps/api/src/modules/risk/risk.service.ts` ~line 893-901) — "distinct,
  confirmed opportunities may open additional positions even on the same
  instrument".
* The scheduler's only position guard blocks the **opposite** direction
  (`activeOppositePositions`, ~line 2550-2564); the same-side intent guard
  (`hasActiveM1Intent`) is consulted only on the fallback/alternate paths,
  not on `PRIMARY_PLAN_B`; the 3-minute same-side re-entry cooldown is
  scoped to Pepperstone **DEMO** only.
* The real LIVE control is **account-level**: the allocation envelope's
  `maxConcurrentPositions` (default 1 since 2026-12-16; owner-authorizable
  up to 5 since `a774e208`, 2026-12-23, PR #1085). It counts positions per
  account, not per instrument-direction. Two overlapping USDCAD BUYs
  therefore require (and imply) an approved multi-position LIVE policy
  (capacity ≥ 2) on that account — the code permits it, and nothing
  correlates or deduplicates the two exposures.

**Regression-vs-model question answered from git history:** the active
Plan-B policy version `planb-v4-...-cal2-m5tim1` has been unchanged since
`ce1992b8` (2026-10-30), and **zero commits touched
`apps/api/src/modules/ai/` between 2026-12-11 and the incident** (last:
`347dca30` 2026-12-11 "isolate LIVE admission evidence from DEMO
environment state"). The changes in the 2026-12-18..29 window were all
LIVE *account-policy* side: owner daily-loss workflow (2026-12-21),
DEMO/LIVE loss-mode unification + LIVE recovery binding (2026-12-23),
**multi-position capacity up to 5 (`a774e208`, 2026-12-23)** and dynamic
LIVE lot ceilings (`496aa55d`, 2026-12-24). The deterioration is therefore
NOT a model/admission-code regression: the same admission logic that was
qualified has been running since October; what changed near the incident
is (a) the account's *capacity* to hold several positions at once and (b)
the market's minute-scale hostility (§2a). Both are consistent with the
architect-confirmed two overlapping, expert-opposed, same-route losses.

## 4. Could existing early adverse-thesis detectors have caught them?

| Detector family | Would it have flagged this signature? |
| --- | --- |
| **ATI MPH early cut** (earlyCutAdverseR 0.55R within 5 min) | At a ~7–10 pip stop, 0.55R ≈ −4…−5.5 pips within 5 minutes. Only 12% of momentum minutes hit −4 pips that fast — but a trade that loses ≈7 pips with ≤1.7 pips peak is precisely that fast-adverse class, so the early cut **would have recorded adverse-thesis evidence** on the fast losers. Critically, **ATI recorded zero LIVE evidence that day** (the unset-mode default — root-caused in doc 27 §3 and corrected in PR #1105); after PR #1105 this class of failure is at least *observable* on LIVE. |
| **APG guardian / thesis invalidation** | The relevant family; its detector calibration at the micro-lot/micro-peak scale is APG's own open tuning question (doc 27 §2 — no armed exit signal fired near the peaks on the Dec-29 incidents either). No deployed claim can be made. |
| **F6B / C15 trails, SPH harvesters** | **No** — every trailing/harvesting policy needs favorable excursion first. Peaks ≤ 1.7 pips are structurally below any harvest activation. This is the clean separation between *exit intelligence* (doc 27–29) and *entry intelligence* (this report). |
| **Daily-loss protection** | Cumulative-loss brake — would engage only after losses accumulate; it caps damage, does not identify adverse admissions. |
| **Concurrent-position policy** (reviewed Dec 16) | Account-level capacity only (default 1, owner-authorizable to 5 since 2026-12-23). **The architect confirmed two of the three trades overlapped** — the capacity control permitted it, and no per-instrument same-direction correlation control exists. The gap is a **per-instrument same-direction re-entry cooldown / correlation cap**, which no current policy implements (§3a.3). |

## 5. Correlated / repeated exposure

**Architect-confirmed:** two of the three trades overlapped in time. All
three were same-direction, same-instrument admissions through the same
route on one day — this is now established **repeated counter-
microstructure exposure**, not a hypothesis: the same local-rally-top
pattern triggering the same route two or three times (§3a.3 shows the code
generously permits it; the account-level capacity envelope was the only
ceiling). On public data, momentum-BUY minutes cluster (the
never-+2-pips clusters at 05:05–05:09 and 19:25–19:29 UTC are the extreme
examples; the 08:00–09:30 two-hour slide −10.7/−5.6 pips is the largest
hostile stretch). Exact entry timestamps and spacing remain operator
evidence (§6). The research question it motivates: a same-direction
re-entry guard per instrument (cooldown or max-adverse-carryover),
evaluated in SHADOW replay first (§7).

## 6. Operator evidence pull (authorized path, closes §1's limitations)

Run the existing restricted views (owner-scoped, pseudonymized) —
`01-create-readonly-role.sql` + `01a` scope registration, then:

```sql
-- per trade: route, model version, alignment features at admission
SELECT ti.id, ti.instrument, ti.direction, ti.created_at,
       trading.apg_redact_jsonb(ti.metadata) AS metadata
FROM trading.apg_export_trade_intents ti
JOIN trading.apg_export_trades t ON t.trade_intent_id = ti.id
WHERE t.instrument = 'USDCAD' AND t.direction = 'BUY'
  AND t.closed_at >= '2026-12-29' AND t.closed_at < '2026-12-30';

-- per trade: admission facts, path telemetry, timing
SELECT id, instrument, opened_at, closed_at, lot_size, fill_price, stop_loss,
       take_profit, status, realised_pnl, commission, close_reason,
       max_favorable_pnl, max_adverse_pnl, path_observation_count,
       path_peak_observed_at
FROM trading.apg_export_trades
WHERE instrument = 'USDCAD' AND direction = 'BUY'
  AND closed_at >= '2026-12-29' AND closed_at < '2026-12-30';
```

That answers "which model, strategy and signal generated each entry", the
exact entry times (which turns §2's class-level characterization into
per-trade attribution), the stop geometry (turning the ATI early-cut
assessment from arithmetic inference into fact), and the overlap pattern
(§5).

## 7. Findings and recommended next research (no deployment)

1. **Day-direction did not contradict the entries; entry timing did.** The
   failure class is immediate-adverse admission at micro-rally tops inside
   a correctly-signed daily uptrend — 27% of the session's minutes reached
   −7 pips within an hour, and "aligned" momentum minutes were *worse* than
   average on this day.
2. **This is an entry-intelligence problem, not a harvest problem** —
   confirmed by the ≤1.7-pip peaks. No trailing/harvest policy can address
   it; SPH-001's NOT QUALIFIED verdict is unaffected.
3. **Observability first:** with PR #1105 the ATI LIVE SHADOW telemetry gap
   is closed, so future occurrences of this class leave decision evidence.
   The operator evidence pull (§6) completes the attribution for these
   three trades.
4. **Research candidates (pre-registered, SHADOW replay first, fresh
   untouched evaluation data):** (a) a micro-window hostility gate using the
   already-computed admission features (`extensionAtr`,
   `alignedM5BodyPressure3`) — calibration study, not a threshold guess;
   (b) a per-instrument same-direction re-entry cooldown; (c) an
   early-adverse-thesis entry-quality shadow (what ATI's early-cut would
   have said at admission + 5 min, recorded for rejected *and* admitted
   entries). These feed the SPH-002 design doc (doc 31) as the
   entry-side complement to exit-side harvesting.
   **Update (2026-12-30, doc 32 §3):** the market-data-proxy versions of
   (a) and (b) have now been replayed on the consumed-window corpus with
   the pinned engine — the honest negative result is that NO
   market-data-only admission filter shows a stable, winner-preserving,
   out-of-sample edge (the tightest hostility gate reaches significance
   on EVAL2 only, with a DEV→EVAL1 sign flip and winner removal there).
   Real qualification of the admission-side fixes requires the
   production admission records (§6) plus the pre-registered forward
   cohorts that the recovered telemetry now makes collectable.

**Standing constraints:** no production trading setting changed; F6B
forward monitoring untouched; the F6B fresh-window protocol intact (the
public data used here is post-mortem market context only, never an F6B
strategy evaluation); no LIVE execution authority exists or is proposed.
