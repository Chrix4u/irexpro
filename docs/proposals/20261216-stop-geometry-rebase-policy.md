# Policy Proposal — LIVE Stop-Geometry Rebase and Grid-Tolerant Minimum

**Status: NOT-FOR-MERGE — separately reviewed candidate.** This proposal
affects real-money admission geometry and must not be merged or deployed
without independent validation and LIVE policy review. It is documented here
because the DEMO-side correction (already implemented) deliberately leaves
LIVE behaviour unchanged.

## Problem

Eight qualified decisions were rejected because their executable stop-loss
distances measured 4.0–4.9 pips against the configured 5-pip minimum, while
the model's intended stop distance was exactly 5.0 pips anchored to the M1
candle close (`max(1.1 × ATR14, 5 pips)`). On LIVE:

1. The candle-anchored stop is measured against the fresh executable quote;
   adverse quote movement of 0.1–1.0 pips between the candle close and the
   quote turns an at-floor stop into a rejected 4.0–4.9-pip stop.
2. `normalizeCtraderLiveProtectionGrid` rounds the stop TOWARD the entry
   ("SL moves only toward entry (never farther)"), which can shave one 1e-5
   grid unit (0.1 pip) off the distance even with zero quote drift.

The rejected trades were compliant with the risk intent: the intended
distance and R:R never changed. The DEMO allocation-aware paper path already
rebases the exact intended distances to the fresh quote
(`DEMO_MARKET_GEOMETRY:REBASED`); LIVE has no equivalent.

## Proposed change (two parts)

### Part 1 — Rebase LIVE MARKET geometry to the executable quote

Mirror the DEMO rebase on the LIVE MARKET path when
`paperMarketReferenceEntryPrice` is present:

- stop distance := |reference entry − original stop| (exact decimal)
- target distance := |original take − reference entry|
- rebased stop/target := executable quote ∓ distances (direction-aware)
- geometry must remain direction-valid, else fail closed (no rebase, order
  proceeds to normal rejection)

This preserves the exact intended risk distance and R:R. It never widens the
stop and never narrows the target.

### Part 2 — Grid-tolerant stop rounding

After the rebase, when toward-entry grid rounding would shrink the stop
distance below the configured minimum, round the stop one grid unit AWAY
from the entry instead (`gridNormalizePreserveMinimum` in
`apps/api/scripts/research-stop-loss-geometry.cjs` is the validated pure
implementation). Risk limits are preserved or widened; never narrowed.

## Validation evidence (offline, synthetic)

- `research-stop-loss-geometry.test.cjs`: all eight verified rejections
  reproduce under current behaviour and pass under the rebase with the
  5-pip minimum preserved exactly; 12-case BUY/SELL × 6-instrument matrix
  (0.5-pip adverse drift + 0.2-pip half-spread) shows 12/12 current
  rejections → 0/12 rebased rejections, minimum rebased distance exactly at
  the floor; a genuinely tight 4.2-pip model stop stays rejected before and
  after the rebase; grid-tolerant rounding restores the minimum when
  toward-entry rounding would breach it, in both directions.

## Required before merge (predeclared acceptance)

1. Independent review of the exact-decimal rebase implementation on the LIVE
   code path (risk.service.ts), including interaction with
   `LIVE_MARKET_GEOMETRY:PROTECTION_GRID_NORMALIZED`.
2. Replay over production LIVE-eligible rejections (read-only) quantifying:
   rejections that would pass under the proposal, their subsequent
   broker-native outcomes net of costs, and any change in realized risk.
3. Confirmation that the cTrader provider accepts the rebased stop
   (slDistance preflight + readback) — the existing
   `ctrader-native-min-stop-distance-shadow` provides the shape.
4. LIVE canary scope decision (order-position-id fence, atomic market-stop
   canary contract) and explicit rollback: revert this commit; no migration
   involved.
5. Sign-off recorded under the LIVE admission policy review process.

## Rollback

Single-commit revert; no schema, migration or persisted-policy dependency.
