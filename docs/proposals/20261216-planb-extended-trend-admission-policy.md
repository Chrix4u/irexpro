# Policy Proposal — Structure-Aware Plan B Extended-Trend Admission

> **HOLD — comparative evidence superseded.** The v1 replay mixes Plan B routes,
> miscounts arm-local non-overlap and can bypass independent vetoes in its
> counterfactual arms. The original results below are preserved for audit only.
> They are not release or promotion certification. See the
> [v2 corrective review](../research/planb-extended-trend-replay-v2-corrective-review-20261218.md).
> The extension remains non-promotable and no LIVE change is authorized.


**Status: IMPLEMENTED as a PAPER-only admission sleeve on
`feat/planb-structure-aware-extended-trend-v1` (policy version
`planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1-etx1`, admission
policy `planb-extended-trend-structure-aware-v1`).** The band can collect
realised PAPER evidence but is deliberately NOT promotable; every LIVE
admission surface is unchanged until the predeclared acceptance criteria
below are satisfied and the independent review chain approves promotion.
See `docs/research/planb-extended-trend-causal-replay-20261218.md` for the
historical validation evidence.

Original proposal (2026-12-16, review branch `research/v1-qualification-remediation`
at `f36c4f57`) follows unchanged.

## Problem

`regimeOf()` in `plan-b-multimodel-shadow.ts` classifies every candidate
with `extensionAtr > 1.15` as `TREND_EXTENDED` and `regimeAllowed` is false
for that regime. The single static threshold does not distinguish exhausted
trends from healthy continuation:

- The verified 16 Dec 2026 08:42 UTC USDCAD BUY (ensemble 61.42%, M1 route
  `TREND_CONTINUATION`, M1 timing `TREND_STRUCTURE_ALIGNED`, drift clear)
  was rejected solely by the threshold — a demonstrable false rejection.
- Genuinely exhausted trends (weak structure, fading momentum at high
  extension) cannot reach the reversal/early-transition routes because those
  require `baseRegime === 'TREND_WEAK'`, which is unreachable when
  extension > 1.15 — the weakness check runs after the extension check.

The independent M1 classifier already uses multi-factor exhaustion evidence
(mature directional run + body contraction + momentum slowing + stretched)
and tolerates extension up to 1.4 ATR for fresh continuations.

## Proposed change

Adopt the structure-aware classification (Arm B of the predeclared study in
`apps/api/scripts/research-planb-extended-trend.cjs`) as the Plan B
extended-trend policy:

1. Extension beyond the M1-aligned tolerance (1.4 ATR) always blocks
   continuation admission (unchanged hard cap).
2. Extension in (1.15, 1.4] blocks continuation ONLY when multi-factor
   exhaustion evidence is present (stretched AND at least two of: weak EMA
   separation, fading direction-aligned momentum, RSI opposing the
   direction). A single feature can never mark a trend exhausted.
3. Extension ≤ 1.15 keeps the current behaviour.
4. A hard absolute safety cap at 2.0 ATR binds every arm.
5. Independently: reorder the regime checks so trend weakness is evaluated
   on its own evidence (an exhausted+weak-structure candidate at high
   extension becomes eligible for reversal/early-transition classification
   instead of being blanket-rejected as extended).

All other protections (governance, economics, drift, events, reliability,
opposition, M1 timing consistency) are untouched; the change is confined to
the extended-trend classification axis.

## Validation evidence (offline, synthetic)

- The verified USDCAD fixture classifies `CONTINUABLE_EXTENDED` under Arms B
  and C with zero exhaustion votes; Arm A (current) blocks it.
- Exhausted-trend fixtures (weak structure + fading momentum + opposing RSI
  at extension 1.32) stay blocked under every arm; zero exhausted records
  are admitted under Arm C in the study cohort.
- 40-record deterministic cohort: Arm A falsely rejects 24 profitable
  extended continuations; Arms B/C admit the 30 healthy records (24+ net-R
  positive after costs on the holdout, profit factor > 1) while keeping the
  10 exhausted trends blocked.
- Hard caps verified at 1.4 (Arm B) and 2.0 ATR (all arms).

## Required before merge (predeclared acceptance)

1. Production replay (read-only) of historical `REGIME_TREND_EXTENDED`
   rejections with decision-time features and subsequent broker-native
   candles, using `research-rejected-opportunity-replay.cjs`: profitable vs
   unprofitable rejected, net after costs, profit factor, max drawdown,
   directional accuracy, MFE/MAE, by instrument/direction/strategy/session,
   with a holdout split. Arm B must not admit a cohort whose net expectancy
   after costs is negative on the holdout.
2. Exhausted-trend detection agreement: a sample of Arm-B-blocked records
   must show independent exhaustion evidence (M1
   `M5_CONTINUATION_EXHAUSTED` labels or realized fast stops), not merely
   high extension.
3. Sleeve-level reliability confirmation: the extension band (1.15, 1.4]
   continuation sleeve must earn positive realized reliability before any
   promotion beyond PAPER, per the existing sleeve governance.
4. Directional agreement alone is not sufficient evidence: the study must
   demonstrate per-record economics, not classification agreement.
5. LIVE remains governed by the existing LIVE admission policy; this
   candidate changes model admission and therefore requires the same
   independent review chain as any real-money admission change.

## Rollback

Single-commit revert of the classifier change; the research artifacts are
offline-only and independently revertible. No schema or migration impact.
