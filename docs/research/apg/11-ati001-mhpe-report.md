# IREX-ATI-001 (APG-005) — §4 Multi-Horizon Prediction Engine Report

**Study:** ATI-001 §4 · **Date:** 2026-12-25 · **Bundle:** `artifacts/ati/models/mhpe` @ `ati-mhpe-20261225` (SHADOW_ONLY)

## 1. What was built

A shared prediction engine forecasting **10 horizons (1/2/3/5/10/15/20/30/60/120 min)** from ONE market-feature snapshot per (instrument, minute) — never one pipeline per position or per horizon (§11 engineering). Per horizon the engine emits every §4-required field: bullish/bearish/neutral probabilities, expected move (pips + ATR units), expected net return after full round-trip costs (reference stop 1.5×ATR15, BUY convention), forecast uncertainty (σ), reversal probability (P(≥1 ATR adverse excursion within h)), continuation probability (P(≥1 ATR favourable excursion within h)), and expected MFE/MAE (ATR units).

| Component | Path | Notes |
| --- | --- | --- |
| Shared features (32, frozen schema `ati-mhpe-features-v1`) | `apps/api/src/modules/trading/ati/mhpe/market-features.ts` | ATR-normalized returns (1–60 min), vol regime, range position, streaks, composed M15/H1 trends, spread, session/time/instrument one-hots |
| Engine (3 tiers) | `apps/api/src/modules/trading/ati/mhpe/mhpe-engine.ts` | PARAMETRIC (calibration-free, ships functional) → EMPIRICAL (per-instrument train stats) → GBT heads (per-target supersession, graceful degradation) |
| Artifacts + loader | `artifacts/ati/models/mhpe/**`, `mhpe-models.ts` | Pure-JSON LightGBM `dump_model()` trees + isotonic calibration; sha256-verified members; APG model-adapters discipline |
| Trainer | `services/ai-engine/app/domain/training/ati_mhpe_train.py` | Labels join the TS-dumped features by (instrument, decision bar) — **zero feature drift by construction** |
| Feature dumper | `apps/api/scripts/ati-mhpe-dump-features.ts` | The SAME runtime builder produces training features |

## 2. Training design (leakage control)

- **Corpus:** 6 pairs × 2026-11-16..12-24 continuous M1 (Dukascopy public datafeed, APG-004 fetcher pattern, spread-preserving).
- **Chronological split:** train 11-16..12-11 (33,521 snapshots, every 5th minute) → validation 12-14..12-18 (8,442, post-240-min-embargo). All windows are CONSUMED by the APG-004 lineage (disclosed); the strategy-layer evaluation uses only 12-21..24 (out-of-sample for MHPE).
- **Labels** (direction-agnostic market view, bar-indexed ≈ minutes): moveAtr over the h bars after the decision bar; up/down vs the frozen neutral band 0.15×ATR; mfe/mae excursions; rev/cont = ≥1×ATR excursions.
- **One snapshot per sample minute**; a single snapshot feeds all horizons (no cross-horizon recursion); overlapping-horizon correlation is handled by the embargo + 5-minute sampling and disclosed here.
- **Calibration:** binned PAV isotonic on validation only, per binary head. pUp+pDown rescaled when independently calibrated heads exceed 1 (documented in trainer and engine).

## 3. Validation results (validation window 12-14..12-18)

Per-horizon binary heads (AUC) and regression heads (MAE vs the mean-constant baseline):

| Horizon | up AUC | down AUC | rev AUC | cont AUC | move MAE / baseline | mfe MAE / baseline | mae MAE / baseline |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0.511 | 0.509 | 0.572 | 0.575 | 0.59 / 0.60 | 0.39 / 0.40 | 0.41 / 0.42 |
| 5 | 0.521 | 0.520 | 0.552 | 0.553 | 1.39 / 1.44 | 0.90 / 0.92 | 0.93 / 0.95 |
| 15 | 0.524 | 0.526 | 0.545 | 0.542 | 2.41 / 2.50 | 1.56 / 1.61 | 1.66 / 1.72 |
| 30 | 0.523 | 0.525 | 0.559 | 0.545 | 3.38 / 3.52 | 2.18 / 2.25 | 2.39 / 2.49 |
| 60 | 0.549 | 0.547 | 0.559 | 0.545 | 4.84 / 5.06 | 3.05 / 3.17 | 3.48 / 3.66 |
| 120 | 0.527 | 0.532 | 0.594 | 0.572 | 7.08 / 7.50 | 4.32 / 4.53 | 5.06 / 5.36 |

(Complete grid incl. h=2/3/10/20 and calibrated Brier scores in `registry.json` `metrics`.)

**Honest reading:** short-horizon FX direction is close to noise — the direction edge is real but thin (AUC 0.51–0.55), the excursion/barrier heads are somewhat stronger (0.54–0.59), and the regression heads consistently beat their mean-constant baselines. The GBT bundle beats the mandatory simple benchmark (per-instrument empirical stats) and the PARAMETRIC tier on every head, which is why it ships as the EMPIRICAL_GBT tier — but **no directional clairvoyance is claimed**. The qualification verdict (doc 12) shows the forecast layer's realized value on this cycle is in guard rails (cost gates, churn refusal), not exit enhancement.

## 4. Latency / resource profile (2-vCPU node — VPS-tier parity)

`apps/api/scripts/ati-benchmark.ts` (this node: 2 cores, Node 24):

| Tier | Full 10-horizon forecast | Throughput | RSS |
| --- | --- | --- | --- |
| PARAMETRIC | 0.035 ms | 28,739/s | +24 MB |
| EMPIRICAL_GBT (41.3 MB bundle, 71 members) | 2.03 ms | 493/s | +64–170 MB |
| Cached same-minute (shared across positions) | 0.012 ms | ~85,000/s | — |

Budget check: 6 instruments × 1 fresh forecast/minute = ~12 ms CPU/minute in the GBT tier — negligible against the 5s-loop budget; peak memory ~170 MB against the 4 GB tier.

## 5. Leakage, integrity and qualification posture

- Features are computed by ONE frozen builder used by runtime, replay harness and training dumper; the Python trainer never re-implements them.
- Decision-time causality is enforced in the builder (closed buckets only) and re-checked in the replay harness.
- The registry pins every member's sha256; the loader fail-closes to PARAMETRIC on any mismatch (never silent).
- **Qualification: SHADOW_ONLY.** The engine is not qualified to drive execution; the strategy-layer evaluation (doc 12) governs what, if anything, its outputs may influence.

## 6. Artifact provenance

- Registry: `artifacts/ati/models/mhpe/registry.json` — `ati-mhpe-20261225`, train 2026-11-16..12-11, validation 2026-12-14..12-18, embargo 240 min, 71 members.
- Reproduction: dump features with `apps/api/scripts/ati-mhpe-dump-features.ts`, then `python -m app.domain.training.ati_mhpe_train` with the windows above (exact commands in the registry `metrics` and the trainer docstring).
