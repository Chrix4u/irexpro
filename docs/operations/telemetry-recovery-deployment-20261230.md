# Telemetry recovery — SHADOW-only deployment, rollback and 72-hour monitoring runbook

**Date:** 2026-12-30 · **Scope:** PR #1105 head + the SPH-001/002 research
branch rebased on it (exact integrated head recorded in the release
manifest) · **Authority impact: NONE.** No subsystem in this deployment can
execute a LIVE trade: ATI/ATI-counter LIVE modes have no executing value
(`liveExecutionPossible` is structurally `false`), APG remains a
recommendation-only guardian, F6B/C15/SPH observers are SHADOW append-only
ledgers with no execution delegate, and no risk control, sizing path,
admission path or order-dispatch boundary is modified.

## 1. What ships (and what does not)

| Component | Change | Execution authority |
| --- | --- | --- |
| ATI / ATI-counter LIVE modes | unset-default SHADOW + reviewed explicit-`DISABLED`→`SHADOW` cutover (see `ati-shadow-cutover-20261230.md`) | none (type space has no executor) |
| M1 collection | minute-aligned post-close pass; durable `historical_finalized_at` provenance; finalized-bar immutability | none (data path only) |
| APG | freshness = latest closed bar; predecessor continuity/validity; broker-mark gate unchanged | none (recommendation evidence only) |
| F6B/C15 SHADOW observer | receipt-time decision clock; bounded same-minute reevaluation; priced/unpriced diagnostics | none (append-only ledger) |
| Migration `1798700000000` | additive column + conservative backfill + partial index on `market_data.provider_quote_candles` | none |
| SPH-001/002 | research docs, replay scripts, SHADOW observer wiring (SPH-001 verdict NOT QUALIFIED unchanged) | none (research) |

**Not shipped / explicitly unchanged:** LIVE admission logic, sizing,
allocation envelope, risk engine, order dispatch, daily-loss protection,
concurrent-position policy, every qualified strategy registry entry, and
the F6B fresh-window protocol (2026-12-28+ remains reserved).

## 2. Configuration transitions (the ONLY operator actions)

1. **ATI/ATI-counter SHADOW cutover** — the two environment changes and
   their startup/runtime verification are specified in
   `docs/operations/ati-shadow-cutover-20261230.md` §2–§4 (explicit
   `DISABLED` is an honored opt-out and is preserved; the pass condition is
   the startup log line `liveTelemetryRecovered=true` plus the
   `/trading/ati/status` `telemetryRecovery` block).
2. **No other configuration changes.** `IREXPRO_ATI_MODE`,
   `IREXPRO_ATI_COUNTER_MODE`, APG/F6B/SPH modes, scanner policy and every
   risk setting stay exactly as currently deployed.

## 3. Deploy order

1. Database migration `1798700000000` (additive; sub-second on the
   `provider_quote_candles` partial path; rehearsed apply/rollback/reapply
   on disposable PostgreSQL by the packaged hosted-layout rehearsal — the
   reviewed-migration inventory includes the new suffix).
2. API process rollout (normal channel) with the §2 environment changes
   applied in the same restart.
3. Post-restart: §4 verification gates, then begin the 72-hour monitoring
   window (§5).

## 4. Post-deploy verification gates (all must pass before monitoring starts)

| # | Gate | Pass condition |
| --- | --- | --- |
| V1 | Startup mode line | `ATI effective modes: ... liveTelemetryRecovered=true` and no `explicitDisabled=` suffix (cutover doc §4.2) |
| V2 | Status endpoint | `/trading/ati/status` → `telemetryRecovery.liveTelemetryRecovered=true`, `liveExecutionPossible=false`, `liveReachable=false` |
| V3 | Migration state | `migration:show` lists `1798700000000` as applied; `historical_finalized_at` column + partial index exist |
| V4 | First finalized bar | within 5 minutes of a minute boundary with an open position: a `provider_quote_candles` row for the just-closed bucket with `historical_finalized_at IS NOT NULL` and OHLC differing from the provisional quote-midpoint row (P0-finding-2 regression now live) |
| V5 | No execution drift | order/risk logs unchanged; no new LIVE orders attributable to this deploy (the type-space proof plus the dispatch logs) |

## 5. 72-hour monitoring plan

Cadence: hourly automated checks for the first 12 hours, then 4-hourly
through 72h. Every check is a read-only SQL/HTTP probe against the evidence
tables; every alert has a defined threshold and a first response. The
window ends with the §6 exit report.

### 5.1 APG decisions (channel recovery + correctness)

```sql
-- hourly: decisions by account type and freshness outcome
SELECT account_type, date_trunc('hour', recorded_at) AS hr,
       count(*) AS decisions,
       count(*) FILTER (WHERE (features->'availability'->>'m1Fresh')::boolean) AS m1_fresh,
       count(*) FILTER (WHERE selected_action <> 'HOLD') AS non_hold,
       count(*) FILTER (WHERE reason_codes ? 'VETO_DATA_UNAVAILABLE') AS data_vetoes
FROM trading.apg_decision_evidence
WHERE recorded_at >= now() - interval '72 hours'
GROUP BY 1, 2 ORDER BY 1, 2;
```

* **Healthy:** `LIVE` decisions ≥ 1 whenever a LIVE position is open;
  `data_vetoes / decisions` falling from the pre-fix ~52% (3,150/6,018)
  toward the single-digit rate expected when only genuinely stale/gapped
  feeds fail.
* **Alert:** `data_vetoes / decisions > 25%` on any full hour with an open
  position → check the minute-aligned pass and broker request budget; if
  the ratio is high with healthy bars, the freshness correction may be
  failing closed — investigate before the next hour.
* **Regression tripwire:** `selected_action` distribution and
  `reason_codes` mix on DEMO must be statistically unchanged from the 7
  days pre-deploy (chi-square on hourly counts; any p < 0.01 with a
  materially different mix → hold and investigate: LIVE execution behavior
  must not change, and DEMO is our unchanged-behavior control).

### 5.2 ATI forecasts (the previously-silent channel)

```sql
-- hourly: ATI decision evidence by account type (the channel that was
-- silently zero on LIVE before the cutover)
SELECT account_type, date_trunc('hour', recorded_at) AS hr,
       count(*) AS decisions,
       count(*) FILTER (WHERE execution_status LIKE 'REFUSED%') AS refused,
       count(*) FILTER (WHERE forecast_summary IS NOT NULL) AS with_forecast
FROM trading.ati_decision_evidence
WHERE recorded_at >= now() - interval '72 hours'
GROUP BY 1, 2 ORDER BY 1, 2;
```

* **Healthy:** first LIVE evidence within two post-entry finalized minutes
  of the next LIVE position (GATE 2 floor, cutover doc §4.4); every
  decision row carries `execution_status` in the refused/shadow family —
  any `execution_status` suggesting an executed action is a page-level
  incident (structurally impossible, but monitored anyway).
* **Alert:** a LIVE position open for > 5 finalized minutes with zero ATI
  rows → capture the startup mode line and status payload; do not restart
  before capturing diagnostics.

### 5.3 F6B priced outcomes (the receipt-time correction)

```sql
-- per day: priced vs unpriced terminals with reject reasons
SELECT date_trunc('day', observed_at) AS day, phase,
       count(*) FILTER (WHERE payload ? 'mark') AS with_mark,
       count(*) FILTER (WHERE payload->>'pricingBasis' = 'BROKER_NET_UNREALISED_MARK_PROXY') AS priced,
       count(*) FILTER (WHERE payload ? 'markRejectReason') AS rejected_marks,
       jsonb_object_agg(payload->>'markRejectReason', 1)
         FILTER (WHERE payload ? 'markRejectReason') AS reject_reasons
FROM trading.f6b_shadow_evidence
WHERE observed_at >= now() - interval '72 hours'
GROUP BY 1, 2 ORDER BY 1, 2;
```

* **Healthy:** `priced / with_mark` materially above the pre-fix 0%
  (2026-12-29: every trail terminal was UNPRICED at 20–64 s observation
  delay); `MARK_FUTURE_DATED` ≈ 0 (the receipt-clock correction's target);
  the dominant reject reasons, if any, are `MARK_WINDOW_CLOSED` (bar
  arrived past the frozen 20 s rule — legitimate unpriced, by design).
* **Alert:** any `MARK_FUTURE_DATED` cluster (> 5% of rejected marks in an
  hour) → provider clock skew beyond the 5 s tolerance; capture
  `decidedAtMs` vs `observedAtMs` deltas and file for tolerance review.
  **Never** "fix" it by widening the frozen 20 s window or backfilling
  marks — unpriced terminals are immutable research outcomes.

### 5.4 Counterfactual exit performance + winner preservation (research)

SPH/F6B/C15 shadow ledgers and the ATI counter-evaluation payloads give,
per closed position, the counterfactual "what each policy would have
done". Daily rollup (same tables, `phase = 'F6B'`/`'C15_REF'` and
`trading.sph_shadow_evidence`):

* counterfactual net R per policy vs the realized baseline on the SAME
  positions (paired, positions present in both);
* **winner preservation:** on positions whose realized path reached ≥ 2R,
  the share where no shadow policy's counterfactual exit would have cut
  the run materially short (< 1R realized). SPH-001's failure mode
  (82–85% of exits before peak) is the explicit anti-target.

* **Healthy:** research telemetry flowing; no action taken on it.
* **Alert (evidence quality only):** counterfactual rows missing for
  positions that have both shadows enabled → observer wiring regression.

### 5.5 Net expectancy after realistic costs

Daily, from the same evidence: mean counterfactual ΔR per policy priced
with the engine's realistic cost model (half-spread + 0.2 pips slippage +
commission floor, at 1× and 2×). Reported as a dashboard series; NO
promotion decision may be taken from this window (doc 25/29/31: barrier
metrics are an upper bound; only frozen forward protocols qualify).

### 5.6 Data-quality failures (the P0-finding-2 class)

```sql
-- hourly: provisional rows that should have been finalized but were not
SELECT date_trunc('hour', bucket_time) AS hr, count(*) AS provisional_closed,
       count(*) FILTER (WHERE historical_finalized_at IS NOT NULL) AS finalized
FROM market_data.provider_quote_candles
WHERE timeframe = 'M1' AND source = 'ctrader-broker-native'
  AND bucket_time + interval '60 seconds' < now() - interval '120 seconds'
  AND bucket_time > now() - interval '72 hours'
GROUP BY 1 HAVING count(*) FILTER (WHERE historical_finalized_at IS NOT NULL) = 0
   OR count(*) > 0
ORDER BY 1;
```

* **Healthy:** every just-closed open-position bucket finalizes within
  ~10 s of the post-close pass (provisional → finalized conversion
  visible); the `ATI`/`APG` readers never see provisional-only heads.
* **Alert:** an hour where open-position buckets stay provisional > 5
  minutes → the post-close pass is failing (budget exhaustion? session
  filter?); APG/ATI/F6B fail closed in this state (by design), so the
  damage is evidence loss, not wrong decisions — restore the pass, and
  record the gap in the data-quality log.

### 5.7 Shared broker request budget (guard against collection regressions)

The minute-aligned pass shares the per-connection request budget with the
15 s rotation (≤ 2 connections × ≤ 8 instruments/minute, 3 M1
requests/cycle). Monitor the collector's own request counters hourly; the
budget must not be exceeded (the pre-deploy value is the baseline; any
increase is a defect, not headroom to use).

## 6. Exit report (at +72 h)

Consolidate: per-channel decision counts (5.1–5.3), the
data-veto ratio before/after (5.1), first-LIVE-evidence timestamps (5.2),
priced/unpriced ratio before/after with reject-reason mix (5.3),
counterfactual and winner-preservation series (5.4–5.5), data-quality gaps
(5.6), and budget utilization (5.7). Verdict options: CONTINUE (all
healthy), CONTINUE WITH WATCH (any alert that self-resolved), or ROLLBACK
(§7) — with the explicit note that rollback only silences telemetry; it
never affects trading behavior.

## 7. Rollback procedure

1. Revert the §2 environment change (cutover doc §5): both ATI LIVE
   settings back to explicit `DISABLED`; restart; verify the startup line
   shows `live=DISABLED`, `liveTelemetryRecovered=false`,
   `explicitDisabled=IREXPRO_ATI_LIVE_MODE,IREXPRO_ATI_COUNTER_LIVE_MODE`.
2. If the data-path change must also be reverted: `migration:revert` for
   `1798700000000` (drops the partial index and the additive column; the
   conservative backfill wrote nothing else). Already-recorded evidence
   rows are append-only history and are never deleted or rewritten.
3. Code rollback (last resort): redeploy the previous release image; the
   migration is additive and safe to leave applied.
4. Post-rollback verification: ATI status shows the pre-cutover posture;
   APG/F6B return to their pre-deploy evidence rates (capture the same
   5.1–5.3 queries for the change record).

**Trading behavior is identical before, during and after every rollback
step — that is the invariant this entire deployment is built to preserve.**
