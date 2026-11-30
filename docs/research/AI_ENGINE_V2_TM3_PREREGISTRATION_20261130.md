# AI Engine V2 — SIG-TM3 Exit-Intelligence Campaign: Pre-Registration

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed before any TM3 simulation is run.
**Operator directive (2026-11-30, items 3/4/5):** investigate adaptive
profit retention, early loss detection, dynamic exit timing and
market-regime classification; evaluate whether these improvements reduce
losses WITHOUT unnecessarily rejecting profitable trades; validate on
independent out-of-sample data with realistic trading costs and
statistical uncertainty.

## 0. Mandate and honest scope

TM-D1 established (corrected costs, untouched beyond window) that full AI
management (P4) cuts the naive per-trade loss from −0.1064 to −0.0804
net-R and the average loss from −0.84 R to −0.48 R. TM3 asks the next
question: can EXIT intelligence specifically reduce losses further
without harming the trades that were already profitable? The zero-edge
theorem is unchanged: the frozen entry rule carries no directional
information, no exit policy can produce positive after-cost expectancy,
and the primary endpoint is deliberately NOT expectancy — it is
**loss reduction under a winner-preservation guard**. Any positive
expectancy claim is out of scope and will not be made.

Research-only. Nothing activates, merges or deploys; the V1 production
Champion is untouched; the gate remains `NOT_RECOMMENDED`.

## 1. Frozen inputs (identical to the TM campaign — no re-fit)

- **Entries (identical for every arm):** the campaign's frozen decision
  grid — M1 bars closing exactly on the hour, H = 240, all six pairs,
  continuation direction (long iff past-240-minute return positive),
  entry at the open of the next M1 bar, risk unit 1 × ATR(24×H1).
- **Models:** the four frozen dev-trained models (mag / mfe / mae / dur;
  HistGradientBoostingRegressor, seed 20261129, dev ≤ 2025-03) — byte
  identical to the TMD1 cache (`data/tmd1-cache/models.joblib`); no
  retraining.
- **Windows:** test = 2026-01..03 (reference), beyond = 2026-04..10
  (PRIMARY), fresh2 = 2026-11-02..13 (independent untouched OOS
  replication window, 1,416 decisions).
- **Corpus view:** `data/m1-tm2-replay-20261130` (76 months) with the
  TM2 corpus-vintage disclosure inherited verbatim: 64 months
  sha256-proven IDENTICAL to the dataset build, 6 revised 202603
  (clock transformation verified separately), 6 new-vintage 202611;
  **USDCAD_202607 and USDJPY_202604 absent** (the known A-19 provider
  defects) — rows in those months are excluded and counted, never
  imputed. Bars are located by `dec_time` (TMD1 Amendment #1 machinery)
  and every located decision bar's close must equal the dataset's
  `L240_dec_close` (fail-closed per row, reason `close_mismatch`).
- **Costs:** the corrected Pepperstone Razor round trip (spread +
  $7/lot/side commission + 0.2 pip slippage) + 2.5% p.a. financing per
  22:00 UTC line crossed, per pair — `v2_sig_core.pepperstone_cost_pips`
  unchanged (pip table under the permanent §11 truth-table).

## 2. Baseline arms

- **Q0 = P0** (naive 1-ATR SL/TP, time exit at H) — context reference.
- **Q1 = P4** (adaptive barriers + duration exit at 1.25 × E[dur] +
  trailing: activate at 0.5 × TP distance, trail 0.5 × clipped-MAE
  behind best) — the TMD1 winner, the comparison baseline for every
  hypothesis. The TM3 engine must reproduce the frozen engine's P4
  **bit-exactly** when the new rules are inert (permanent parity test).

## 3. New mechanisms (fixed formulas — no search, no tuning, ever)

All fractions are of the trade's own P4 barrier distances
(`tp_d`, `sl_d` = tp_atr/sl_atr × ATR). New close-based exits book at
the OBSERVED CLOSE (executable, gap-safe — never the ideal level).
Same-bar event priority, conservative order: **SL > lock > early-cut >
trailing > TP**; time exit beats any event after `k_time`.

### 3.1 Q2 — APR, adaptive profit retention (profit-lock ladder)

On top of Q1's trailing, two hard floors that never lower:

- once favourable excursion ≥ **0.60 × tp_d**: floor at
  **entry + rt_cost_distance** (transaction-cost-covered breakeven:
  spread + commission + slippage, evaluated at entry — financing lines
  crossed after the lock are NOT covered and are disclosed as such);
- once favourable excursion ≥ **0.85 × tp_d**: floor at **0.50 × tp_d**
  (gross offset; replaces the breakeven floor, which it exceeds).

A bar whose close is at/below the active floor exits at that close
(reason `lock`). The floor coexists with SL/TP/trailing under the
priority order above; a same-bar SL is booked first (conservative).

### 3.2 Q3 — ELD, early loss detection

From bar k ≥ 1 (never the entry bar): if

- elapsed ≥ **0.30 × E[dur]** (bar close time − decision time), AND
- adverse excursion ≥ **0.50 × sl_d**, AND
- favourable excursion < **0.15 × tp_d**,

exit at that bar's close (reason `early_cut`). Rationale, stated before
data contact: a trade halfway to its stop with under 15% target
progress after 30% of its expected lifetime is exhibiting the loser
signature; the fixed constants are a priori, not fitted.

### 3.3 Q4 — DET, dynamic exit timing

Time exit at min(H, m × E[dur]) with the multiple selected by the
predicted-magnitude tercile (dev-derived cutpoints, §5):
LOW → m = 1.0, MID → m = 1.25, HIGH → m = 1.5. Everything else = Q1.

### 3.4 Q5 — REGIME, regime-classified management

Regime by ATR24h vs the dev quartiles (§5): LOW < q25 < MID < q75 < HIGH.

- **LOW** → Q1 + ELD + tight trail (trail distance 0.35 × clipped-MAE
  instead of 0.5);
- **MID** → Q1 exactly;
- **HIGH** → Q1 + APR + wide trail (0.65) + DET multiple 1.5.

The regime→mechanism map is fixed a priori (give high-volatility moves
room and retain their profits; cut low-volatility losers fast); the
cutpoints are dev-derived coordinates only.

### 3.5 Q6 — combined

Q1 + APR + ELD + DET (all three mechanisms, unconditional — no regime
gating).

## 4. Endpoints and acceptance (frozen)

Let Δk = paired mean net-R difference (Qk − Q1) on identical rows,
9,999-replicate paired moving-block bootstrap (seed 20261129), on the
**beyond** window.

- **H1 (loss reduction, primary):** Δk > 0 with MBB CI excluding 0,
  Holm-adjusted across the family {Q2, Q3, Q4, Q5, Q6} (m = 5).
- **H2 (winner preservation — the no-unnecessary-rejection guard):**
  on the paired subset S = {rows where Q1 net-R > 0}:
  (a) mean net-R of Qk on S ≥ mean net-R of Q1 on S − **0.015 R**, AND
  (b) fraction of S that ends ≤ 0 under Qk ≤ **10%**.
  An arm PASSES overall iff H1 ∧ H2 on beyond.
- **OOS replication (fresh2, independent untouched window):** Δk
  recomputed on fresh2; `OOS_CONFIRMED` if same sign and MBB CI
  excludes 0; `OOS_INCONCLUSIVE` if the CI spans 0 (reported, no
  claim); any sign flip is reported as `OOS_FAILED`.
- **Descriptive (no pass/fail):** average loss (R), win rate, profit
  factor per trade, retention (net/MFE on MFE > 0.1 ATR trades),
  exit-reason mix, mean hold, portfolio max drawdown at 1% risk; the
  regime table (vol-regime × session cell: n, mean net-R per arm,
  average loss, harmed winners vs Q1) — the item-4 evidence, reported
  per cell without cell-level inference (cells are small).
- **Sanity reproduction (not a pass criterion):** Δ(Q1 − Q0) on the
  fuller view should reproduce TMD1's management value (+0.026 R on the
  TMD1 subset) within MBB noise.

## 5. Dev-derived constants (frozen into this document)

Computed ONLY from the frozen campaign dev partition (TRAIN_DS,
L240_partition == "dev", 89,539 rows) using the frozen models —
in-sample for the models by construction (disclosed):

- predicted |mag| tercile cutpoints (log-return units):
  **t1 = 0.00129416, t2 = 0.00157524**;
- ATR24h quartiles (price units): **q25 = 0.00116834, q50 = 0.00147959,
  q75 = 0.00204**.

Session buckets (fixed by definition): Asia 00–07, London 07–13,
NY 13–21, Late 21–24 (UTC decision time).

## 6. Simulation mechanics (inherited + specified)

The M1 bar-close first-passage walk, conservative same-bar ties,
trailing-at-observed-close, SL gap-through fills, cost model and
portfolio accounting are INHERITED UNCHANGED from the frozen
`v2_tm_engine.py` (imported, never modified). TM3's engine
(`v2_tm3_engine.py`) extends the walk with the three new event types
under the §3 priority order and must be bit-exact against the frozen
engine when the new rules are inert (permanent parity truth-table on
pseudo-random paths). Execution realism is bar-close approximation —
NOT tick replay — disclosed on every artifact.

## 7. Verification discipline

Seeds 20261129; single-shot (one run per window; any re-run requires a
new pre-registration); the runner, engine and truth-table tests are
committed BEFORE the first run; every artifact JSON records commit,
input sha256, seed and the corpus-vintage disclosure; both positive and
negative results are recorded; no re-specification after data contact.
The isolation ladder reports each mechanism's marginal contribution
(Δ(Qk − Q1)) and the winner-preservation cost, never a cherry-picked
subset.

*Research-only. Never order authority. No production activation, broker
execution, or real-money promotion.*
