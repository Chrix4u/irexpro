# IREX-ATI-001 (APG-005) — §2 Actual-Trade Forensic Analysis

**Study:** ATI-001 §2 · **Date:** 2026-12-25 · **Status: DELIVERED (tooling + protocol) / ACTUAL-DATA RUN BLOCKED (standing operator export)**

## 1. What this document is

The ATI-001 directive requires forensic analysis of the most recent 100–500 ACTUAL iRexPro trades, independently for DEMO and LIVE, using the APG-004 export bridge. This document delivers:

1. the **extended read-only export** that carries the actual exit facts the §2 metrics need (the APG-004 export lacks close price/time — §1.2 below);
2. the **full §2 forensic analyzer** (every metric in the directive, DEMO/LIVE independent);
3. the **exact operator commands** (§3);
4. a **validation run of the analyzer on the 834-lifecycle replay corpus** (clearly labeled REPLAY — harness validation + indicative research, NOT production evidence; §5);
5. the blocked-status disclosure and what remains for qualification (§6).

## 2. Tooling delivered

| Artifact | Path | Role |
| --- | --- | --- |
| Extended export SQL | `scripts/apg/ati1-actual-trade-forensics-export.sql` | Actual-trade lifecycles + actual exit facts (exit price/time, realised PnL, commission, swap, close reason, lot size, path telemetry) |
| APG-004 replay export (unchanged) | `scripts/apg/apg4-actual-trade-replay-export.sql` | Policy-replay lifecycles (no actual exit facts needed there) |
| Forensic analyzer | `scripts/apg/ati-actual-trade-forensics.py` | The full §2 metric set, DEMO/LIVE independent, cost-model-identical to replay engine v2.2.0 |

### 2.1 Metrics implemented (§2 checklist)

- Percentage of losing trades initially profitable after costs (intrabar and close-based).
- Maximum favourable / adverse excursion (MFE / MAE, R units).
- Time to first net profit; time to peak profit.
- Profit surrendered before closure (mean + bootstrap CI95; winner→loser conversions).
- Net profitability of closing after 1/2/3/5/10/15/20/30/60/120 minutes (barrier-aware, next-bar-open fills, exit-leg costs; paired Δ vs the realized baseline with bootstrap CI95).
- Net profitability of immediate counter-positions at 5/15/30/60 min and a C15-trail counter — after BOTH cost sets (counter entries pay the half-spread entry leg on top of the exit leg).
- Breakdowns by instrument, session (UTC bands), entry-volatility quartile, market regime (joined from the replay engine's `--dump-regimes` rows), strategy route.
- Entry-quality vs exit-management attribution: loss mass of never-net-profitable trades (entry-attributable) vs surrendered-profit mass (exit-management upper bound) vs the hindsight exit-at-peak oracle.
- Realized-baseline precedence: (a) actual exit facts from the extended export; (b) replay-engine policy outcomes (`--actual-outcomes`, default policy A = deployed ladder); (c) run-to-end (censored, flagged).

## 3. Operator commands (read-only; run on the VPS or a replica)

```bash
# 1) Export the most recent ~30 days of CLOSED cTrader trades with exit facts
#    R3 CORRECTED command — the r2 form above used `-o` with a script that is
#    now known-broken (doc 17: alias, multiline \copy, ledger join, schema,
#    output purity). Use the corrected two-mode form:
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-25'" -v to_date="'2026-12-26'" \
  -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql
# (or the VPS forced-command wrapper: `export-ati1 2026-11-25 2026-12-26` — doc 21)

# 2) (Optional, recommended) regime labels via the frozen replay engine
npx ts-node --transpile-only -O '{"module":"commonjs"}' apps/api/scripts/apg-replay-v2.ts \
  --input /tmp/ati1-actual-lifecycles.jsonl --policies A \
  --out /tmp/ati1-actual-decisions.jsonl --summary /tmp/ati1-actual-summary.json \
  --dump-outcomes /tmp/ati1-actual-outcomes.jsonl --dump-regimes /tmp/ati1-actual-regimes.jsonl

# 3) The §2 forensic analysis (DEMO and LIVE reported independently)
python3 scripts/apg/ati-actual-trade-forensics.py \
  --input /tmp/ati1-actual-lifecycles.jsonl \
  --out-dir /tmp/ati1-forensics \
  --actual-outcomes /tmp/ati1-actual-outcomes.jsonl \
  --regimes /tmp/ati1-actual-regimes.jsonl \
  --limit 500 --source-label ACTUAL

# 4) Mechanism comparison on the same actual trades (APG-004 §2 wrapper)
python3 scripts/apg/apg4-replay-actual-trades.py \
  --input /tmp/ati1-actual-lifecycles.jsonl \
  --out-dir /tmp/ati1-actual-replay --repo .
```

Step 1 is blocked on the operator-held read-only credential (standing since APG-001; `BLOCKERS.md`). Steps 2–4 run in the sandbox the moment the export arrives.

## 4. Disclosure: what is blocked and why

No production database credential exists in the engineering sandbox. **No actual-trade forensic result is claimed in this study.** The APG lineage disclosure (APG-001 `01-historical-trade-forensics.md`) carries forward unchanged: the export is operator-run, read-only, and scoped to CLOSED trades on cTrader-family connections.

## 5. Analyzer validation on the replay corpus (REPLAY — not production evidence)

To validate the analyzer end-to-end (and to give indicative magnitudes), it was run on the pooled APG lineage lifecycle corpus — 500 most recent replay lifecycles (2026-11-05..12-24; synthetic entries on real M1; realized baseline = deployed-ladder policy A outcomes; regimes from the frozen engine). **Source label: REPLAY.** Key outputs (`scripts/ati1/forensics-replay-validation/`):

| Metric | Value (REPLAY, n=500) |
| --- | --- |
| Losers initially profitable after costs | **210/226 = 92.9%** |
| Median MFE / MAE | 1.77R / 1.54R |
| Median time to first net profit | 3 min (465/500 ever net-profitable) |
| Median time to peak (profitable trades) | 115 min |
| Mean surrendered profit | 2.31R/trade (CI95 [2.13, 2.53]); 146 winner→loser conversions |
| Holding-period grid Δ vs realized | all horizons CI95 cross 0 (max +0.044R @120 min) — mechanical time exits do NOT beat the ladder |
| Immediate counter-positions (fixed horizons) | means −0.07R..−0.17R, PF 0.48–0.80 — **unconditional counters lose** |
| Counter with C15-trail management | +0.083R mean, PF 1.31, sequence mean −0.034R |
| Attribution | entry-attributable loss mass 17.6R (8% of losses; 16/500 never net-profitable) vs exit-management opportunity mass 1,155.6R; oracle bound +1,160.9R |

Indicative reading (subject to actual-trade confirmation): the loss problem is overwhelmingly an **exit-management** problem, not an entry-quality problem — consistent with APG-004's pooled C15 finding. Fixed-horizon harvesting does not capture it (§ holding grid); volatility-scaled trailing does (C15/F6B); naive close-and-reverse destroys value and only guarded, qualified counters could help — exactly the design constraints encoded in ICPE (§6 of the directive).

## 6. What remains for qualification

1. Operator runs §3 step 1 and delivers the JSONL (any secure channel used for prior APG packages).
2. Engineering re-runs steps 2–4 unchanged; the analyzer auto-switches to `sourceLabel=ACTUAL` when actual close facts are present and reports DEMO and LIVE independently.
3. The ACTUAL results feed the ATI-001 qualification addendum and the standing APG actual-trade qualification (APG-004 BLOCKERS item 1).
