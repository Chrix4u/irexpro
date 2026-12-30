# Telemetry recovery — SHADOW-only deployment, rollback and 72-hour monitoring runbook

**Date:** 2026-12-30 · **Scope:** PR #1105 telemetry-only release (exact head recorded in the release manifest). SPH-001/002 belongs to a separate research release and must not be activated by this runbook. **Authority impact: no new execution authority.** ATI/ATI-counter LIVE modes have no executing value; APG and F6B/C15 must remain in their existing SHADOW posture. The shared candle store is also used by the wider system, so verify normal market-data, execution and reconciliation health rather than assuming behavior is identical.

## 1. What ships (and what does not)

| Component | Change | Execution authority |
| --- | --- | --- |
| ATI / ATI-counter LIVE modes | unset-default SHADOW + reviewed explicit-`DISABLED`→`SHADOW` cutover (see `ati-shadow-cutover-20261230.md`) | none (type space has no executor) |
| M1 collection | minute-aligned post-close pass; durable `historical_finalized_at` provenance; finalized-bar immutability | none (data path only) |
| APG | freshness = latest closed bar; predecessor continuity/validity; broker-mark gate unchanged | none (recommendation evidence only) |
| F6B/C15 SHADOW observer | receipt-time decision clock; bounded same-minute reevaluation; priced/unpriced diagnostics | none (append-only ledger) |
| Migration `1798700000000` | additive column + conservative backfill + partial index on `market_data.provider_quote_candles` | none |
| SPH-001/002 | excluded from this telemetry-only release; separate research PR #1104 | none granted |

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

1. Require green exact-head CI and the signed hosted candidate; verify current
   release, SHADOW configuration (including APG trail DEMO/LIVE and ATI DEMO/counter),
   open positions, active sessions, disk headroom, database size, and migration inventory.
   Rehearse on a restore of the real schema; acquire a fresh restore-verified backup
   and preserve the active and rollback releases. The migration backfill and index
   can hold table locks; do not assume sub-second duration on production data.
   Legacy rows with missing quote timestamps but any bid/ask/spread/positive
   tick evidence are ambiguous and must stay unfinalized; do not backfill
   them merely because the timestamp is NULL.
2. Use the established production maintenance orchestrator and subsequent-release
   procedure; retain drain, fence, backup, migration, activation, audit and health
   verification gates. Do not perform an ad-hoc migration or bypass approval.
   Apply additive migration `1798700000000` before starting the new API.
3. Activate the exact verified candidate; apply only the two §2 SHADOW settings
   through the approved runtime configuration channel. Verify API/web/admin/AI
   identity, database state, quote freshness, active broker reconciliation and
   no unintended execution-authority change.
4. Post-restart: §4 gates. Evidence gates requiring market activity may remain
   pending until naturally eligible positions exist; never open a trade to obtain
   evidence. Start the 72-hour window at verified cutover and record that limitation.

## 4. Post-deploy verification gates (all must pass before monitoring starts)

| # | Gate | Pass condition |
| --- | --- | --- |
| V1 | Startup mode line | `ATI effective modes: ... liveTelemetryRecovered=true` and no `explicitDisabled=` suffix (cutover doc §4.2) |
| V2 | Status endpoint | `/trading/ati/status` → `telemetryRecovery.liveTelemetryRecovered=true`, `liveExecutionPossible=false`, `liveReachable=false` |
| V3 | Migration state | `migration:show` lists `1798700000000` as applied; `historical_finalized_at` column + partial index exist |
| V4 | First finalized bar | within 5 minutes of a minute boundary with an open position: a native `provider_quote_candles` row for the eligible just-closed bucket with `historical_finalized_at IS NOT NULL`; verify against a broker trendbar where available (equal OHLC is allowed) |
| V5 | No execution drift | normal broker/order/risk reconciliation and data freshness; no unexpected new order or authority change attributable to the deploy |

## 5. 72-hour monitoring plan

Set `:cutover_utc` to the verified UTC cutover timestamp as a bound SQL parameter (or safely quoted psql variable); use a read-only authorized connection and account/owner-scoped data for reports. Do not export identifiers or secrets.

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
WHERE recorded_at >= :cutover_utc
  AND feature_schema_version <> 'apg-trail-v1'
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
* **Regression tripwire:** compare DEMO decision distributions and reason codes with the pre-cutover baseline; corrected freshness may change recommendations in SHADOW. Investigate unexpected execution or data-path changes, not expected recommendation changes.

### 5.2 ATI forecasts (the previously-silent channel)

```sql
-- hourly: ATI decision evidence by account type (the channel that was
-- silently zero on LIVE before the cutover)
SELECT account_type, date_trunc('hour', recorded_at) AS hr,
       count(*) AS decisions,
       count(*) FILTER (WHERE execution_status LIKE 'REFUSED%') AS refused,
       count(*) FILTER (WHERE forecast_summary IS NOT NULL) AS with_forecast
FROM trading.ati_decision_evidence
WHERE recorded_at >= :cutover_utc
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
       count(*) AS trail_terminals,
       count(*) FILTER (WHERE payload->>'pricingBasis' = 'BROKER_NET_UNREALISED_MARK_PROXY') AS priced,
       count(*) FILTER (WHERE payload->>'pricingBasis' = 'UNPRICED') AS unpriced,
       COALESCE(payload->>'markRejectReason', 'NONE') AS reject_reason
FROM trading.f6b_shadow_evidence
WHERE recorded_at >= :cutover_utc
  AND phase IN ('F6B', 'C15_REF')
  AND payload->>'reason' LIKE 'ATR_TRAIL_CONF_%'
GROUP BY 1, 2, 6 ORDER BY 1, 2, 6;
```

* **Healthy:** `priced / trail_terminals` materially above the pre-fix 0%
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

F6B/C15 shadow ledgers and the ATI counter-evaluation payloads give,
per closed position, the counterfactual "what each policy would have
done". Daily rollup (same tables, `phase = 'F6B'`/`'C15_REF'` and
ATI evidence (SPH evidence is excluded until its separate research release)):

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
SELECT date_trunc('hour', bucket_time) AS hr, count(*) FILTER (WHERE historical_finalized_at IS NULL) AS provisional_closed,
       count(*) FILTER (WHERE historical_finalized_at IS NOT NULL) AS finalized
FROM market_data.provider_quote_candles
WHERE timeframe = 'M1' AND source = 'ctrader-broker-native'
  AND bucket_time + interval '60 seconds' < now() - interval '120 seconds'
  AND bucket_time >= :cutover_utc
GROUP BY 1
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

The minute-aligned pass adds at most 2 connections × 8 instrument refresh attempts per minute, in addition to the existing rotation (3 M1 requests/cycle). Verify the broker adapter's shared rate limiter, historical request saturation/errors, quote and reconciliation latency, and database workload. An increased request count within the bound is expected; rate-limit violations or degrading execution/quote health are not.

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
2. If the data-path change must also be reverted, roll back application code through the verified predecessor release under the maintenance workflow, preserving the additive column and index. Never drop the column while any candidate process still references it. A schema rollback is a separate, explicitly reviewed destructive action requiring a fresh backup and proof that the target migration is the latest applied migration; do not delete or rewrite append-only evidence.
3. Post-rollback verification: ATI status shows the pre-cutover posture;
   APG/F6B return to their pre-deploy evidence rates (capture the same
   5.1–5.3 queries for the change record).

**No execution authority is added or changed.** Shared market-data and operational behavior must be verified after cutover and rollback.
