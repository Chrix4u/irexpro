# APG 01 — Historical Trade Forensics (IREX-APG-001 Phase 1)

**Date:** 2026-12-22
**Status:** tooling delivered and pipeline-validated; **production data run BLOCKED**
(see §1). Nothing in this document fabricates production evidence.

---

## 1. Data availability — the honest blocker

The IREX-APG-001 directive prioritizes the 21–22 December 2026 window and 30/60/90-day
history. The authorized trade ledger (`trading.trades` + telemetry columns) lives in the
production PostgreSQL instance on the deployment VPS. This implementation sandbox has,
**by design, no database credentials and no live trade history**: the standing constraint
forbids requesting or using credentials via chat, and no trade export was attached to the
directive. Local research caches hold real broker M1 candles for six pairs
(2026-10-01 → 2026-11-13, ~45.5k bars/pair) but **zero trade rows**.

Consequence: the Phase 1 production artifacts (`trade-lifecycle-analysis.csv`,
`profit-giveback-analysis.csv`, `baseline-performance.json`) cannot be generated from real
trades in this environment. Per the directive's integrity rules, no synthetic numbers are
presented as production results. What is delivered instead:

1. **Production-runnable export** — `scripts/apg/trade-forensics-export.sql`
   (read-only `\copy`, 90-day window parameter, BUY-at-bid/SELL-at-ask semantics inherited
   from the broker's net mark, allocation-authoritative initial risk, immutable entry
   lineage).
2. **Analyzer** — `scripts/apg/analyze_trade_forensics.py` (MFE/MAE/giveback in R and
   account currency, Profit Capture Ratio, giveback taxonomy, winner→loser rates,
   close-reason and route breakdowns, priority-window subset, currency isolation).
3. **Pipeline validation** — run on 240 deterministic synthetic rows
   (`scripts/apg/make_pipeline_validation_fixture.py`, every row labeled
   `SYNTHETIC_VALIDATION`), proving the analyzer produces well-formed artifacts.
   These outputs live in `artifacts/apg/` **marked `SYNTHETIC_PIPELINE_VALIDATION`** and
   must never be used as acceptance baselines or training data.

**To complete Phase 1 on production data (owner action, ~2 minutes):**

```bash
# on the VPS (or any host with read-only DB access)
psql "$DATABASE_URL" -f scripts/apg/trade-forensics-export.sql -o trade-forensics.csv
python3 scripts/apg/analyze_trade_forensics.py \
  --input trade-forensics.csv --out-dir artifacts/apg \
  --label "PRODUCTION <date>" --priority-from 2026-12-21
```

## 2. Verified measurement semantics (what the analyzer computes and why)

- **MFE/MAE/giveback** come from `max_favorable_pnl` / `max_adverse_pnl` /
  `profit_giveback` — broker-native net marks (`ProtoOA netUnrealizedPnL`) sampled every
  5 s by the deployed `LiveDemoProfitProtectionService`. They already embed the exit-side
  price (BUY liquidates at bid, SELL at ask) and booked costs, so the analyzer never
  double-counts commission. They **under-approximate** true tick extremes (5 s sampling);
  this limitation is stamped into `baseline-performance.json` `method_notes`.
- **R-normalization** uses allocation-authoritative `finalRiskAtStop`/`riskAmount`;
  trades with unprovable risk are classified `UNMEASURABLE` and excluded from R
  aggregates rather than guessed.
- **Currency isolation**: money is never summed across account currencies; aggregates are
  R-normalized or per-currency.
- **Giveback taxonomy** (feeds APG Phase 4 design):
  `NEVER_PROFITABLE` (MFE < 0.05R), `PROFIT_TO_LOSS_LARGE` (MFE ≥ 0.5R → final ≤ 0),
  `PROFIT_TO_LOSS_SMALL` (MFE < 0.5R → final ≤ 0), `LARGE_WIN_GIVEBACK` (final < 50% of a
  ≥ 0.5R peak), `SMALL_WIN_GIVEBACK`, `HEALTHY_CAPTURE`, `UNMEASURABLE`.
- **Winner→loser** = MFE > 0 and realised ≤ 0 (the +$25→−$26 pattern family).
- **Small-profit-unprotected** = 0 < MFE < 0.395R — below the lowest arming threshold of
  every deployed protection (verified P1–P3 in audit 00 §2.4): these trades are the
  primary APG target population.

## 3. Pipeline validation output (synthetic, NOT evidence)

Run on 240 deterministic synthetic rows mirroring the owner's described failure
shapes. Numbers below validate only the code path, not the system:
winner→loser rate 0.621; mean giveback 1.41R (p90 2.60R); profit factor 0.454R;
taxonomy shares: PROFIT_TO_LOSS_LARGE 35.4%, HEALTHY_CAPTURE 33.3%,
PROFIT_TO_LOSS_SMALL 20.0%, NEVER_PROFITABLE 11.3%; 64/64 small-profit-unprotected
trades gave back everything (as constructed). All three artifacts are well-formed.

## 4. Baseline for acceptance comparison (to be produced on production data)

The APG acceptance study (Phase 19–20) compares Candidate E/F against **Baseline A**
(deployed exits) on the SAME trades via the deterministic replay engine. The production
`baseline-performance.json` from the command in §1 supplies the live reference points:
`winner_to_loser_rate`, `mean_giveback_r`, `p90_giveback_r`, `profit_factor_r`,
`mean_profit_capture_ratio` per route and close-reason. Acceptance targets (≥50%
winner→loser reduction, ≥30% mean giveback reduction, net-EV and drawdown
non-regression) are evaluated there — never against the synthetic fixture.
