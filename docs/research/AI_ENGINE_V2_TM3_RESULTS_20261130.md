# AI Engine V2 — SIG-TM3 Exit-Intelligence Campaign: Results

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Pre-registration:** `AI_ENGINE_V2_TM3_PREREGISTRATION_20261130.md`
(commit `9d2cfd7f`, BEFORE any TM3 simulation) · **Artifact:**
`runs/v2-sig-campaign-20261129/sig-tm3-20261130.json`
(sha256 76695c36…, records code commit `9d2cfd7f`, seed 20261129)
Research-only; nothing activated, merged or deployed; the V1 production
Champion is untouched; the gate remains `NOT_RECOMMENDED`.

## 1. Executive summary

The operator's exit-intelligence directive (adaptive profit retention,
early loss detection, dynamic exit timing, market-regime classification)
was pre-registered as five mechanisms over the TMD1-winning P4 policy
and executed SINGLE-SHOT on identical frozen campaign entries
(n = 20,658 paired beyond-window decisions per arm, 40/42 corpus months
sha256-proven byte-identical; USDCAD_202607 / USDJPY_202604 absent and
counted, never imputed).

**Every mechanism FAILS the pre-registered loss-reduction endpoint
(H1), and every mechanism FAILS the winner-preservation guard (H2).**
The honest conclusion: for this zero-edge entry rule, the frozen P4
management is already at the exit-intelligence frontier — further exit
engineering does not reduce losses net of the harm to trades that were
already profitable, and early loss detection is actively harmful.

1. **Q3 early loss detection is significantly HARMFUL** (Δ vs P4 =
   −0.0087 net-R per trade, Holm p = 0.001). The loser signature
   identifies losers (88.5% of the cut population lost under P4) — but
   cutting them at the signature point is still a net loss of
   −0.027 R on that population, because the cut level is barely better
   than P4's own exits and it kills the 11.5% that recover. This is
   the directive's item-4 question answered with numbers: early loss
   detection reduces the SIZE of the average loss (−0.511 R → −0.472 R)
   while REJECTING too many recoverable trades (win rate 0.420 →
   0.383; 8.9% of P4 winners flipped to non-positive) — net negative.
2. **Q2 adaptive profit retention is the only positive-direction arm**
   (Δ = +0.0015 R, raw p = 0.018) but fails Holm (p = 0.054) AND the
   winner-preservation guard (winners' mean drop 0.0168 R > 0.015
   tolerance). On the locked population itself the lock adds +0.0094 R
   — a real but economically negligible retention gain that does not
   survive family-wise correction.
3. **Q4 dynamic exit timing is inert** (Δ = −0.0002 R, p = 0.90):
   holding-time terciles by predicted magnitude change nothing.
4. **Q5 regime classification is borderline harmful** (Δ = −0.0035 R,
   Holm p = 0.051) — its LOW-volatility arm embeds the harmful ELD
   component and the guard flips 10.7% of winners.
5. **Q6 combined is significantly harmful** (Δ = −0.0071 R, Holm p =
   0.006) — the ELD damage dominates any retention gain.
6. **Fresh2 OOS (n = 803 paired, untouched November window): all five
   CIs span zero** → `OOS_INCONCLUSIVE` for every arm (directions
   consistent with beyond: Q3/Q5/Q6 negative, Q2/Q4 positive-or-flat).

No re-tuning, no re-specification: the family is closed as a negative
result. Re-opening exit intelligence requires a genuinely different
entry edge or a new pre-registration.

## 2. Primary results (beyond window 2026-04..10; net-R per trade)

| arm | mean net-R | Δ vs P4 [95% MBB CI] | Holm p | winners' mean drop | winners flipped | verdict |
|---|---|---|---|---|---|---|
| Q0 naive (P0) | −0.1194 | — | — | — | — | reference |
| Q1 P4 baseline | −0.1097 | — | — | — | — | baseline |
| Q2 +APR | −0.1082 | +0.0015 [+0.0003, +0.0027] | 0.054 | 0.0168 R | 3.4% | FAIL H1+H2 |
| Q3 +ELD | −0.1184 | −0.0087 [−0.0124, −0.0051] | 0.001 | 0.0880 R | 8.9% | FAIL (harmful) |
| Q4 +DET | −0.1099 | −0.0002 [−0.0023, +0.0020] | 0.902 | 0.0328 R | 7.2% | FAIL (inert) |
| Q5 REGIME | −0.1132 | −0.0035 [−0.0071, +0.0000] | 0.051 | 0.0847 R | 10.7% | FAIL H1+H2 |
| Q6 combined | −0.1168 | −0.0071 [−0.0113, −0.0028] | 0.006 | 0.1213 R | 16.5% | FAIL (harmful) |

9,999-replicate paired moving-block bootstrap, seed 20261129; Holm
across {Q2..Q6} (m = 5). H2 guard: mean drop on P4 winners ≤ 0.015 R
AND flips ≤ 10%.

Exit-reason mix (beyond): Q2's lock fired on 3,305/20,658 trades
(16%), converting trail exits into earlier locks; Q3's early cut fired
on 6,723 (33%), nearly eliminating stop-loss exits (2,856 → 599) —
the cut population is dominated by trades P4 would have exited at
similar-or-better levels anyway.

## 3. The early-loss mechanism, decomposed (why identification ≠ value)

On the 6,723 trades ELD cut (P4 counterfactual on identical rows):
P4 mean −0.611 R, win rate 11.5% (5.8% reach > 0.3 R); ELD mean
−0.638 R. The signature selects a population that is 88.5% losers —
the identification works — but the intervention books −0.64 R where
P4's own exits averaged −0.61 R: by the time a trade is halfway to its
stop with < 15% target progress after 30% of expected duration, P4's
adaptive barriers, trailing and duration exits are ALREADY exiting
most of these trades at comparable prices. The 11.5% recoveries are
worth more than the marginal price improvement of cutting earlier.
**Practical guidance (research-only): early-loss rules must be
evaluated against the management layer's own exits on the same
population, not against a naive stop — against an adaptive baseline
the apparent "dead-trade" value largely evaporates.**

## 4. Sanity reproduction (P4 vs naive on the fuller window)

Δ(Q1 − Q0) on the full beyond window = **+0.0097 R**
[−0.0008, +0.0203], p = 0.073 — directionally consistent with, but
smaller than, TMD1's subset value (+0.026 R [+0.0119, +0.0401] on the
10,781-row EURUSD/GBPUSD/USDJPY/AUDUSD subset). The TMD1 subset was
pair-skewed; on the complete six-pair window the P4 management
advantage over naive brackets is positive-directional but its CI spans
zero. Disclosed as a scope caveat on TMD1's "decisive management
value" claim: the value is real on the studied subset and not
family-wise-established on the full window. No TMD1 conclusion flips
(TMD1's floor verdict was already null/indifferent).

## 5. Regime table (descriptive, item 4 of the directive)

Worst P4 cells: LOW-vol/asia −0.1146 (n = 3,639), HIGH/ny −0.1073
(n = 1,103); best: MID/ny −0.0889 (n = 1,635). APR improves every
cell by ~+0.002; ELD degrades every cell, most in LOW/asia (−0.014).
No cell-level inference is drawn (cells are small; the pre-registration
forbids it). Full table in the artifact
(`regime_table_beyond`, 12 cells).

## 6. Corpus and coverage integrity

- View `data/m1-tm2-replay-20261130` with the TM2 vintage disclosure
  (sha256 bound into the artifact): 64/78 months byte-identical, 6
  revised 202603, 6 new-vintage 202611, 2 missing.
- Fail-closed per-row decision-close check: 2026-03 revised-vintage
  rows excluded (152 EURUSD … 179 GBPUSD per pair, test window only);
  beyond-window exclusions 0.02% (6 EURUSD April rows).
- fresh2 OOS coverage 803/1,416 paired rows (59%): the November
  provider re-issue re-rounded last-quote digits by 0.05 pips on ~41%
  of bars (diagnosed, quantified); mismatched rows excluded rather
  than tolerated — no tolerance was re-specified after data contact.
- USDCAD July 2026 rows absent (539 no_decision_bar) — the known
  provider-defective month, disclosed, non-imputed.

## 7. Integrity trail

Pre-registration + engine + truth-table tests (including the bit-exact
Q0/Q1 parity proof against the frozen engine on 60 random paths)
committed and pushed (`9d2cfd7f`) BEFORE the run; per-pair checkpoints
+ single-shot aggregate; every constant dev-derived and frozen in the
document; seeds 20261129; both positive-direction (Q2) and negative
results reported; the family is closed.

Research-only. Never order authority. No production activation, broker
execution, or real-money promotion. The V1 production Champion is
untouched; the gate remains `NOT_RECOMMENDED`.
