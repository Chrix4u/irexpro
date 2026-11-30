# AI Engine V2 — SIG-CS Cross-Sectional Currency-Strength Results (2026-11-30)

**Study:** SIG-CS (Phase 4 directional pre-registration §2) ·
**Runner:** `apps/api/scripts/research/v2_sig_cs_run.py` (single-shot) ·
**Artifact:** `runs/v2-sig-campaign-20261129/sig-cs-campaign-20261130.json`

## Verdict: NEGATIVE — both constructions fail the pre-registered dev bar; family closed

| Construction | Dev n | Dev mean net R (after full RT costs) | Pre-registered bar | Result |
| --- | --- | --- | --- | --- |
| CS1 cross-sectional momentum | 6,537 | **−0.0757** | ≥ +0.05 | **FAIL** |
| CS2 extreme-divergence reversion | 8,616 | **−0.0896** | ≥ +0.05 | **FAIL** |

Neither construction reached the val/test/beyond stages (correctly
gated — the untouched 2026-04..10 window was never read).

## What was tested (pinned before outcome contact)

- Strength input: the frozen `h1_mom24` feature (24-hour trailing H1
  log return; ONE window, no grid).
- Cross-sectional ranks over the seven currencies (equal-weight mean of
  signed pair returns, base +r / quote −r).
- CS1: trade the strongest-vs-weakest currency through a tradable
  six-pair connection; abstain when no tradable connection exists.
- CS2: trade reversion when a pair's strength gap enters the top/bottom
  decile of its strictly-past trailing 90-day distribution (≥500 obs).
- Exit: the (1.0, 1.0) ATR barrier grid at H = 240 from the frozen
  dataset labels, sign-flipped when the CS direction opposes the label
  direction (symmetric barriers make the flip exact).
- Costs: full Pepperstone Razor RT (spread + commission + slippage) +
  22:00-UTC financing over the realized hold, per row, in ATR units.
- All-decision accounting: abstentions counted, never dropped
  (CS1 abstained 7,284 of 13,821 synchronized decisions; CS2 5,205).

## Honest interpretation

- After realistic costs, both cross-sectional constructions lose on
  the dev partition. The before-cost picture is also weak (costs are
  ~0.09–0.15 R per round trip on these horizons, so a pass required a
  materially positive gross edge that is not present).
- The study ran entirely on the frozen dataset labels (complete despite
  the 2026-11-30 raw-corpus loss); 13,821 synchronized hourly decisions
  across all six pairs; seeds 20261129; 9,999-replicate MBB machinery
  available but not consumed past dev (no claims made).
- **Discipline:** CS1/CS2 are closed as negative results. No window
  re-tuning, no decile re-selection, no direction flip re-runs. Re-opening
  this family requires a genuinely different information source and a
  new pre-registration.

## Status of Phase 4

- SIG-CS: **executed — negative** (this document).
- SIG-EV (economic-event intelligence): pre-registered; execution
  requires the M1 corpus around release timestamps — blocked on the
  128-month restoration (see
  `AI_ENGINE_V2_DATASET_DURABILITY_20261130.md`).
- SIG-MI (tick-level microstructure): pre-registered; requires the
  tick corpus — blocked on restoration/durable storage.

Research-only. Nothing here feeds execution or production decisions.
