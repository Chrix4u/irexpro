# AI Engine V2 — Broker-Connected DEMO Readiness Plan (P6)

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Operator directive:** prepare the V2 Challenger architecture,
monitoring, risk isolation and comparative scoreboard. V1 is the
existing Champion. V2 must establish sufficient independent research and
engineering evidence before activation on a separate DEMO account.
Qualification workflow is strictly **DEMO → LIVE** (no compulsory paper
stage); successful DEMO qualification may proceed to LIVE only with
explicit authorization and existing risk safeguards.

**Status:** plan + readiness gates. Nothing here activates, deploys or
authorizes anything. The Champion is untouched.

## 1. What V2 must earn before any DEMO activation (evidence ledger)

Activation on a separate DEMO account requires ALL of:

| # | Gate | Evidence source | State |
| --- | --- | --- | --- |
| G1 | Actual-DEMO replay shows the management layer delivers value on real V1 entries (TM2 H1), or the campaign honestly reports it does not | `sig-tm2-replay.json` | blocked: operator export + November data (Amendment #2); exporter corrections complete (Amendment #3, findings 2-4), awaiting external re-review + evidence |
| G2 | Corrected TM campaign re-run (derived windows, event-time portfolio, executable-price exits) reproduces or retracts the isolation ladder on the restored corpus | `sig-tm-campaign-20261130-v2-corrected.json` | blocked: 128-month corpus restoration |
| G3 | Corpus integrity: census 366/366 verified, archive versioned off-sandbox | `v2_dataset_archive.py` census/verify | 238/366; archive built; restoration pending |
| G4 | Simulator defect corrections regression-locked (findings 1/2/3/6) | `v2_tm_tests.py`, `v2_tm2_tests.py` | done (Amendment #3: all six review findings locked — portfolio accounting, exporter semantics, decision linkage, CLI/path safety, intraminute fills, November pipeline) |
| G5 | Unit-conversion audit clean + permanent guard | `AI_ENGINE_V2_UNIT_CONVERSION_AUDIT_20261130.md` | done |
| G6 | Independent review of the exporter and authorized evidence acquisition from the VPS | external (ChatGPT) review | exporter corrections pushed for re-review (schema v3); evidence acquisition after approval |
| G7 | Directional research (SIG-EV/CS/MI) either produced a validated directional edge or V2 proceeds explicitly as management-only intelligence | Phase-4 pre-registration artifacts | pre-registered; execution gated on corpus |

If G1 reports no management value on actual entries, V2 does NOT
activate; the honest negative is the outcome. The target is a
demonstrably profitable engine, not merely one that loses less.

## 2. Architecture at activation time (research-only until then)

- **V1 Champion:** unchanged code, unchanged authority, its existing
  Pepperstone cTrader DEMO account. No V2 research touches it.
- **V2 Challenger:** a separate Pepperstone cTrader DEMO account (new
  `broker_connections` row, `account_type='DEMO'`, distinct
  `broker_connection_id`), running the V2 decision core with:
  - the same four confirmed non-directional forecasts (magnitude, MFE,
    MAE, duration) as the management layer;
  - entries from the V1-parity signal path (identical-entry principle)
    or from a G7-validated directional source, never both at once
    (attribution hygiene);
  - the corrected event-time portfolio accounting and executable-price
    exit semantics as simulated (no simulation-implementation drift:
    the DEMO engine reuses the same frozen policy constants
    `v2_tm_engine.policy_params`).
- **Isolation invariants:** separate account, separate connection id,
  separate trading session authority generation; V2 cannot see V1's
  orders and vice versa; shared read-only market data only. The
  existing contracts pin the boundary:
  `v2-demo-evaluation-environment.cjs`,
  `v2-challenger-attribution.cjs`, `v2-reliability-gate-contract.cjs`
  (synthetic-fixture tests in CI).
- **Risk isolation:** V2 DEMO runs under its own hard limits — max 1
  concurrent position per pair, 1% risk per trade (locked at entry),
  aggregate locked-risk ceiling, daily loss brake, insolvency halt
  (the same semantics the corrected portfolio models). No cross-account
  netting, hedging or margin interaction.

## 3. Monitoring and the comparative scoreboard

- **Attribution ledger:** every V2 DEMO decision and trade is written to
  an append-only research ledger (pseudonymized account scope, the same
  discipline as the exporter): entry/exit prices and timestamps,
  realized pnl, commission, swap, MFE/MAE with observation basis,
  management-layer predictions at decision time, and the policy arm
  that managed the trade.
- **Champion–Challenger comparison, identical conditions:** the
  scoreboard compares V1 and V2 on the same window, same instruments,
  with explicit disclosure where entry sets legitimately differ (V2
  abstentions via the P5 cost-dominance veto are reported as
  abstentions — all-decision accounting, never dropped silently).
  Metrics: net profitability, profit factor, max drawdown (realized
  basis), profit retention, average win, average loss, trading costs,
  win rate, plus the management-delta attribution
  (`v2-entry-exit-decomposition.cjs` semantics).
- **Dashboard:** `v2-comparative-dashboard.cjs` renders the scoreboard
  from the attribution ledgers; it is research-only and grants no
  authority.
- **Reliability gates:** `v2-reliability-gate-contract.cjs` defines the
  operational gates (data freshness, decision-liveness, order-reconcile
  integrity) that must hold during any DEMO evaluation window; a gate
  breach ends the window and the evaluation restarts (no partial-window
  claims).

## 4. DEMO evaluation protocol (pre-committed shape)

1. Window: at least 4 full weeks of continuous DEMO operation with all
   reliability gates green; no parameter changes mid-window.
2. Scoreboard frozen at window close; single-shot reporting with MBB
   CIs (dependence-aware, seed 20261129) on the management delta vs
   the identical-entry baseline.
3. Success criteria (to be finalized in a DEMO pre-registration BEFORE
   activation): positive after-cost expectancy with CI excluding zero
   on the DEMO window, drawdown within limits, cost model vs realized
   costs reconciled (modeled RT cost within tolerance of realized
   commissions+swaps+spreads).
4. Failure honesty: any gate breach, insolvency event, or negative
   expectancy ends the DEMO qualification attempt; the negative result
   is published; re-attempts require a new pre-registration.

## 5. DEMO → LIVE (explicit authorization only)

- LIVE promotion requires: (a) the DEMO success criteria met on a
  clean window; (b) the operator's explicit written authorization;
  (c) existing risk safeguards unchanged (limits, brakes, monitoring);
  (d) a rollback plan naming the exact commit, config and account
  state to restore.
- No compulsory paper stage between DEMO and LIVE (operator workflow).
- V1's production integrity is preserved throughout: no code, authority
  or evidence-base changes on the Champion path.

## 6. Current blockers (honest)

1. Operator-run actual-DEMO export with the CORRECTED exporter
   (schema v3; findings 2-4 closed, Amendment #3), then external
   re-review and authorized evidence acquisition (P1 tooling ready).
2. November 2026 market-data acquisition + coverage validation —
   PIPELINE READY AND CI-LOCKED (`v2_tm2_november_fetch.py`,
   `v2_tm2_november_coverage.py`); the final coverage pass completes
   after the exit horizon closes on 2026-12-01 UTC; the decision-grid
   extension + corpus-alignment verify follow.
3. 128-month corpus restoration (G3) — then G2's corrected re-run.
4. Directional families (G7) execution after corpus restoration.

Nothing in this plan authorizes trading. Research-only.
