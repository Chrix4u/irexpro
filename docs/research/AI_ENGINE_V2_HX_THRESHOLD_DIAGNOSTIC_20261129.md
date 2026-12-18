# iRexPro V2 — HX Threshold-Transfer Diagnostic: Why Dev-Optimized Thresholds Produce No Trades on Unseen Data (2026-11-29)

Directive source: operator message 2026-11-29 item 6. Artifact:
`runs/v2-hx-threshold-diagnostic-20261129/threshold-diagnostic.json`
(model `logistic-l2`, all 30 primary cells; every recomputed threshold
cross-checked EQUAL to the committed campaign checkpoints — the
diagnostic reproduces the campaign's exact selection mechanics).
Research-only.

## 1. The observed failure

18 of 30 primary-family cells generate **zero trades on the sealed test
partition** (and 18/30 on the fresh segment) at the thresholds frozen
from dev OOF, while the dev-OOF rows at the same thresholds also trade
astonishingly little. The campaign reported these as honest emptiness;
this diagnostic explains the mechanism.

## 2. Root cause — three compounding defects, all quantified

**(a) The scores are already extremely narrow on dev OOF.**
Mean |p − 0.5| over dev out-of-fold predictions is ≈ 0.021. A threshold
of 0.05 therefore sits ~2.4× the typical score scale into the tail, and
0.15 sits ~7×: e.g. EURUSD 15m at thr=0.15 → the 0.13% tail of dev OOF;
GBPUSD 120m at thr=0.15 → the 0.14% tail. Even on dev, the selected
cutoffs keep 1-in-1000 rows or fewer.

**(b) The threshold-selection rule maximizes over noise.**
`evaluateHxCell` selects the grid point `[0, 0.05, 0.10, 0.15]` with the
highest dev-OOF meanR, requiring only n ≥ 1 trade. With cutoffs this
deep in the tail, the candidate cells have n = 1..30 trades; argmax of
meanR over such cells is argmax of noise. When the (noisy, tiny-n) cell
beats the un-thresholded population, the frozen rule silently prefers
3 lucky trades over 3,000 representative ones. This is a textbook
small-sample selection artifact, independent of any market structure.

**(c) Sealed scores CONTRACT toward the base rate — two mechanisms:**

- **Covariate shift (regime change):** the 2026 test period's features
  sit systematically below the dev average: m5Vol means are −0.24 to
  −0.49 dev-SD on every pair (m5Vol/h4Vol are the top-shifting features
  for 6/6 pairs). Lower realized volatility → scaled features closer to
  zero → the fitted logistic emits probabilities closer to 0.5. The dev
  scaler is frozen; the 2026 feature distribution is not.
- **Refit-on-more-data shrinkage:** sealed models are refit on dev+val
  (or dev+val+test); their coefficient scale shrinks mildly with more
  training data, further contracting |p − 0.5|.

Net measured contraction: mean |p − 0.5| falls from 0.0208 (dev OOF) to
0.0151 (test) — a **0.73 ratio** (fresh 0.0166). A cutoff chosen at the
0.1%-tail of the dev-OOF distribution lands at the ~0.0%-tail of the
test distribution → zero trades.

## 3. The bimodal outcome

- Cells where the frozen threshold is **0** trade ≈ 100% of rows (no
  selectivity at all — the "confidence threshold" contributes nothing).
- Cells where it is ≥ 0.05 trade ≈ 0–2% (the cutoff is beyond almost
  every unseen score).
There is no middle regime: the grid {0, 0.05, 0.10, 0.15} combined with
narrow scores offers either everything or nothing.

## 4. Consequences for the research design (recorded, not implemented here)

1. **Absolute-cutoff thresholds on uncalibrated logistic scores are the
   wrong control surface.** A defensible admission rule is rank-based:
   trade the top-q fraction of a RECENT window of scores (rolling
   quantile), or a calibrated-probability cutoff with a proper-scoring
   calibration layer.
2. **Threshold selection must respect minimum-n and stability** (e.g.
   n ≥ 50 and a penalized/bootstrap-robust objective), or be replaced by
   the rank rule above.
3. These are recorded as the design inputs for the trade-construction
   study (F-2 / operator items 4–5) — the quantile-admission arm there
   evaluates exactly this fix under sealed partitions, WITHOUT becoming
   a threshold-tuning loop.

## 5. Numbers (abridged)

| Cell (logistic-L2) | thr | dev-OOF tail at thr | test tail at thr | mean |p−.5| OOF→test |
| --- | --- | --- | --- | --- |
| EURUSD 15m | 0.15 | 0.0013 | 0.0000 | 0.0231 → 0.0202 |
| GBPUSD 240m | 0.15 | 0.0029 | 0.0000 | 0.0182 → 0.0090 |
| USDJPY 30m | 0.10 | 0.0130 | 0.0000 | 0.0288 → 0.0159 |
| USDJPY 240m | 0.05 | 0.1728 | 0.0178 | 0.0382 → 0.0319 |
| AUDUSD 30m | 0.15 | 0.0001 | 0.0000 | 0.0166 → 0.0153 |
| USDCAD 240m | 0.15 | 0.0019 | 0.0000 | 0.0183 → 0.0140 |
| USDCHF 240m | 0.05 | 0.0613 | 0.0029 | 0.0181 → 0.0091 |

Aggregates (30 cells): zero-trade test cells 18; mean |p−0.5| dev-OOF
0.0208 vs test 0.0151 (ratio 0.734); top covariate shift on every pair:
m5Vol −0.24..−0.49 SD, h4Vol −0.39..−0.48 SD (2026 low-volatility
regime vs the 2021–2025 dev average).

## 6. Honest limitations

- The diagnostic reuses the campaign's own mechanics and checkpoints
  (cross-checked equal) but analyzes score DISTRIBUTIONS, not new
  strategy variants — nothing here is optimization.
- Covariate-shift attribution is associational: m5Vol/h4Vol shifts are
  measured, the vol→score-contraction mechanism is structural (scaled
  features), but no causal decomposition is claimed.
- One model family (logistic-L2, the primary family); the same
  mechanism applies to the other families by construction (they share
  the scaler convention and the narrower-score behavior was visible in
  the campaign's zero-trade cells for all models).
