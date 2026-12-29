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

**Unavailable (explicit limitation, not invented):** the production trade
identifiers, entry timestamps, stop/target geometry, lot sizes, admission
records (`trading.trade_intents.metadata` — route, model version, signal
provenance; `trading.capital_allocations` sizing lineage), session records,
and whether the three positions overlapped in time. The VPS export channel
was lost with the assignment sandbox (doc 27 §8), so this investigation uses
(a) the architect-reported facts above and (b) **public Dukascopy USDCAD
market data** for the session. Every statement below about "the entries" is
therefore a **class-level characterization** of the admission environment,
not a claim about any specific trade's provenance.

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

**Which model/strategy/signal generated each entry:** not determinable from
available evidence. Structurally the candidates are the multimodel ensemble
routes above (recorded per trade in `trade_intents.metadata`:
`multimodel_plan_b_route`, `signalModelVersion`, `m1_tactical_route` and
alignment features; see §6). I did not guess.

## 4. Could existing early adverse-thesis detectors have caught them?

| Detector family | Would it have flagged this signature? |
| --- | --- |
| **ATI MPH early cut** (earlyCutAdverseR 0.55R within 5 min) | At a ~7–10 pip stop, 0.55R ≈ −4…−5.5 pips within 5 minutes. Only 12% of momentum minutes hit −4 pips that fast — but a trade that loses ≈7 pips with ≤1.7 pips peak is precisely that fast-adverse class, so the early cut **would have recorded adverse-thesis evidence** on the fast losers. Critically, **ATI recorded zero LIVE evidence that day** (the unset-mode default — root-caused in doc 27 §3 and corrected in PR #1105); after PR #1105 this class of failure is at least *observable* on LIVE. |
| **APG guardian / thesis invalidation** | The relevant family; its detector calibration at the micro-lot/micro-peak scale is APG's own open tuning question (doc 27 §2 — no armed exit signal fired near the peaks on the Dec-29 incidents either). No deployed claim can be made. |
| **F6B / C15 trails, SPH harvesters** | **No** — every trailing/harvesting policy needs favorable excursion first. Peaks ≤ 1.7 pips are structurally below any harvest activation. This is the clean separation between *exit intelligence* (doc 27–29) and *entry intelligence* (this report). |
| **Daily-loss protection** | Cumulative-loss brake — would engage only after losses accumulate; it caps damage, does not identify adverse admissions. |
| **Concurrent-position policy** (reviewed Dec 16) | Governs simultaneous positions; whether the three trades overlapped in time is unknown (limitation). If sequential same-direction re-entries into the same hostile window, the gap is a **per-instrument same-direction re-entry cooldown**, which no current policy implements. |

## 5. Correlated / repeated exposure

Three same-direction, same-instrument admissions on one choppy day, each
losing ≈7 pips, is consistent with **repeated counter-microstructure
exposure**: the same local-rally-top pattern triggering the same route two
or three times. On public data, momentum-BUY minutes cluster (the
never-+2-pips clusters at 05:05–05:09 and 19:25–19:29 UTC are the extreme
examples; the 08:00–09:30 two-hour slide −10.7/−5.6 pips is the largest
hostile stretch). Without entry timestamps the overlap/spacing of the three
trades cannot be established — reported as a limitation. The research
question it motivates: a same-direction re-entry guard per instrument
(cooldown or max-adverse-carryover), evaluated in SHADOW replay first.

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

**Standing constraints:** no production trading setting changed; F6B
forward monitoring untouched; the F6B fresh-window protocol intact (the
public data used here is post-mortem market context only, never an F6B
strategy evaluation); no LIVE execution authority exists or is proposed.
