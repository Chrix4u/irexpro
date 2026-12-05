# iRexPro V2 — Pre-Registered Replication Protocol: USDJPY 240m Recency-Logistic on Genuinely Untouched Data (2026-11-29)

Status: **PRE-REGISTERED** — written, committed and pushed BEFORE the
untouched provider data was fetched, imported or evaluated. This document
fixes the hypothesis, the protocol, the frozen constants and the
acceptance criteria in advance; nothing below may change after data
arrives. Directive source: operator message 2026-11-29 item 2
("Independently replicate the promising USDJPY 240-minute
recency-logistic result using genuinely untouched data and predefined
acceptance criteria").

## 1. The single hypothesis under test

The HX campaign (`AI_ENGINE_V2_HX_RESULTS_20261129.md` §6) disclosed ONE
exploratory outlier: **USDJPY, 240-minute horizon, `recency-logistic`,
on the fresh 2026-11-01..13 segment** — mean R +0.1733, 9,999-replicate
MBB 95% CI [+0.0337, +0.3597], n = 64 trades, hit rate 60.9%, AUC
0.5713, threshold 0.05 frozen from dev OOF, baseline cost 1.4 pips
round trip. The report stated it is one cell of twenty, that the
expected false-positive count at 5% is one, and that it must not be
treated as replication.

**H1 (the hypothesis): that cell's positive after-cost mean R is a real
property of the USDJPY 240m recency-logistic configuration — not
sampling noise — and therefore reproduces on provider data that has
never been evaluated in any form by this research program.**

**H0: mean after-cost R ≤ 0 on the untouched segment.**

## 2. Genuinely untouched data (definition, fixed in advance)

- Untouched segment = provider (HistData generic-ASCII tick vintages)
  USDJPY 202611-vintage rows with bar close time **strictly after
  2026-11-13T21:59:00Z** (the committed corpus's last fresh-1 bar),
  through the end of the provider's current 202611 vintage at fetch
  time (disclosed after the run; expected roughly two further trading
  weeks, ≈ 150-260 fresh-2 decision rows).
- The re-fetched 202611 vintage's overlap rows (2026-11-01..13) are
  verified row-for-row against the committed corpus file; any provider
  revision is disclosed. The committed corpus in `data/m1` and its
  manifests are NOT modified (operator directive 1: preserve the
  complete historical dataset).
- Training partitions are byte-identical to the campaign's (same
  corpus files, same loader, same boundaries); therefore the trained
  model is the same model family with the same inputs as the campaign's
  fresh evaluation.

## 3. Frozen protocol (identical to the campaign's fresh cell)

| Element | Frozen value |
| --- | --- |
| Symbol / horizon | USDJPY / 240 minutes (elapsed-time outcome) |
| Model | `recency-logistic` via `createRecencyWeightedLogistic` (default `iterations = 300`), scaler fit on the training pool (`v2-pi-models.cjs`) |
| Training pool | dev + val + test rows — outcome availability ≤ 2026-11-01 (n = 30,317 rows) — exactly the campaign's fresh-training pool |
| Decision grid | hourly decision rows (every 12th M5 bar), features from the PI stack (closed candles only) |
| Trade rule | `dir = +1 if p ≥ 0.55; −1 if p ≤ 0.45; else abstain` (threshold 0.05, frozen from dev OOF in the campaign) |
| sigma (R units) | 0.0026058214673987984 (stdev of dev 240m fwdRet) |
| Cost (baseline) | round trip = 2 × 0.6 pips measured median spread + 0.2 pips commission = 1.4 pips; costRet = 1.4 × 0.01 / 156.6945 = 0.00008934582898570146 (= 0.034287 R per trade) |
| Weekend/closure holds | excluded from trades (counted and disclosed), as the campaign main evaluation |
| Statistics | 9,999-replicate moving-block bootstrap 95% CI, seed 20261129 (`v2-hx-statistics.cjs`), identical to the campaign |

The runner script **fails closed** unless the recomputed sigma, entry
price and cost constants match the table above exactly.

## 4. Predefined acceptance criteria (the decision rule)

The replication verdict is computed from the untouched-segment cell
ONLY, as follows:

- **REPLICATED** iff ALL of:
  1. nTrades ≥ 30 (minimum cell size for MBB validity; below that the
     verdict is **INCONCLUSIVE — INSUFFICIENT SAMPLE**, not a failure);
  2. mean after-cost R > 0;
  3. 9,999-replicate MBB 95% CI lower bound > 0.
- Otherwise: **REPLICATION NOT ESTABLISHED** (including the zero-trade
  case, which itself replicates the threshold-transfer failure finding).

Secondary, reported but non-decisional: AUC on all fresh-2 rows; the
pooled fresh-1+fresh-2 cell; per-model context cells for USDJPY 240m.

Multiplicity: exactly ONE pre-specified hypothesis, tested once, at
one-sided α = 0.05. No other fresh-2 cell, model, horizon or pair
enters the decision. Any additional numbers produced on the untouched
segment are labelled exploratory and cannot be promoted to decision
status without a NEW pre-registration.

## 5. Consequences fixed in advance

- REPLICATED: the cell is promoted to a candidate for the NEXT stage of
  the three-stage verification hierarchy (synthetic → historical replay
  → broker-confirmed DEMO), i.e. at most broker-CONNECTED DEMO
  evaluation, which remains operator-gated. No production promotion, no
  engine change, no trading authority (standing constraints unchanged).
- NOT ESTABLISHED / INCONCLUSIVE: the exploratory outlier is reclassified
  as consistent with sampling noise / untestable at available sample
  size; research continues per directive 7 (alternatives where evidence
  supports them), and the HX gate conclusion is unchanged.
- Either way: full disclosure of every number the untouched segment
  produces, with this document as the pre-registration reference.

## 6. Execution order (timestamped by Git history)

1. This document committed and pushed on the research branch.
2. Untouched provider vintages fetched (all six pairs' 202611 updates;
   only USDJPY's is decision-relevant, the rest are corpus-extension
   only and never used for a decision without new pre-registration).
3. `apps/api/scripts/research/v2-hx-fresh2-replication.cjs` executed
   exactly once for the decision; artifact written to
   `runs/v2-hx-fresh2-replication-20261129/replication.json`
   (deterministic; SHA-256 recorded).
4. Result document: `AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_20261129.md`.

Research-only. Never order authority. No LIVE promotion. No broker
provisioning. No production engine modification.
