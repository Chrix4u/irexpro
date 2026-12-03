# Reverse every selected direction — offline paired study

Owner-requested counterfactual. Freeze the exact selected entry opportunities of
V1 and ungated V2 at commit 6661e792a13ab972798a864de18942be158b7ede. Keep original direction and opposite
direction on the same historical entry bar, one standard lot, identical ATR stop
distance, target ratio, cost assumptions and horizon. Do not rerun selection using
future results. The trained gated V2 had zero selected trades; no inversion exists.

Use the same original HistData files (not a different or synthetic market corpus).
Run each original study with the additional flag:

```bash
node apps/api/scripts/research/cross-strategy/run-v1-v2-comparative.cjs --instruments EURUSD,GBPUSD,USDJPY,AUDUSD --start 2024-01 --foldEnd 2024-09 --holdoutEnd 2024-12 --step 30 --reverse true --out /tmp/irexpro-reverse-2024.json
node apps/api/scripts/research/cross-strategy/run-v1-v2-comparative.cjs --instruments EURUSD,GBPUSD,USDJPY,AUDUSD --start 2025-01 --foldEnd 2025-06 --holdoutEnd 2025-12 --step 30 --reverse true --out /tmp/irexpro-reverse-2025.json
```

The optional pairedDirectionStudy.groups compares the **matched** subset using an
independent execution model. Check attempted = matched + excluded; both arms
have the same count. Aggregate net USD, net R, wins, loss and profit sums; profit
factor = winning USD / losing USD (undefined if denominator zero). Grouped by
engine, phase, instrument, route, original direction and fold. The report still
contains the original legacy metrics; do not compare a corrected matched reverse
arm against legacy original metrics. HistData OHLC is treated as midpoint for this
explicit approximation, spread is constant per series, commission and adverse
slippage applied once, stop-first on ambiguous bars, no fabricated gaps, no swap,
portfolio/margin simulation or live trades. Independent tick bid/ask replay remains
needed. Label 2024/2025 results exploratory, not fresh untouched validation of the
reverse hypothesis. Original dataset is not available in this executor; no actual
reverse historical results claimed. V1 release certification unchanged.
