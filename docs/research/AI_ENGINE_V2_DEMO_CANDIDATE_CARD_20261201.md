# AI Engine V2 — Controlled DEMO Candidate Card

**Date:** 2026-12-01 · **Branch:** `research/ai-engine-v2-entry-signal-families-20261201`
**Candidate:** `v2-demo-candidate-20261201` · **Status:** `NOT_QUALIFIED`
**Authority:** `NONE` · **Broker execution:** disabled
Research-only. No LIVE authority, risk-limit or promotion change.

## 1. Purpose

This card defines the **isolated, independently testable V2 execution
candidate** for a controlled DEMO evaluation. It fixes the model identity,
the versioned configuration, the deterministic evidence and the separate
performance reporting **before** any DEMO run. It does not activate broker
execution, does not modify LIVE authority, does not relax risk protections
and does not promote an unqualified model.

The machine-readable companion is
`runs/v2-demo-candidate-20261201/candidate-manifest.json`.

## 2. Model identity

| Field | Value |
|---|---|
| Name | V2 research challenger |
| Version | `v2-intelligence-engine-v1` |
| Entry score | frozen V1 nine-term composite (research mirror) |
| Entry gate | direction quality ≥ 0.60 |
| Confidence floor | 0.55 |
| Reversal gate | momentum3 ATR ≥ 0.50, 6-bar cooldown/veto |
| Exit policy | `v2-ei1-challenger-preset-v1` (frozen) |
| Sizing | risk fraction 0.002, 0.01–0.20 lots |
| Decision grid | M5 close |
| Instruments | AUDUSD, EURUSD, GBPUSD, USDCAD, USDCHF, USDJPY |
| Research base | `c60a8fd5` (PR #885 head) |
| Observer | `e14f7d13` (PR #905 head) |
| Entry research | `c9b03f2b` (this branch) |

Component SHA-256 values are recorded in the manifest. Any change to a
component, a threshold or a dependency is a **new candidate version**, not
a silent update.

## 3. Versioned configuration

`v2-demo-config-20261201` freezes the entry gate, confidence floor, risk
fraction, lot bounds, reversal parameters, exit preset, instruments,
decision grid and horizons. The configuration is committed with the
candidate; the DEMO runner must load it by version and record its hash in
every report. A configuration change requires a new candidate id and a new
pre-registration.

## 4. Deterministic evidence

Every DEMO observation must carry:

- the candidate id and config version;
- the source commit and component hashes;
- the decision time, instrument, direction, confidence, stop/target
  geometry and sizing inputs;
- the quote/fill basis (quote-only vs broker fill) and the mark policy;
- the measured cost components (spread, commission, swap) and the estimated
  components (slippage, latency, unobserved financing), tagged separately;
- the outcome horizon and the exact exit timestamp;
- the ledger sequence number and the SHA-256 of the observation.

The ledger is append-only; a duplicate key is rejected; a missing mark is an
exclusion, never a loss. The report is reproducible from the ledger and the
frozen config.

## 5. Separate performance reporting

V2 reporting is **separate from V1**. A V2 report never mixes V1 actual
broker results with V2 quote-only observations. It states, for each arm:

- total and mean net USD at actual lots;
- measured vs estimated costs;
- profit factor, win rate, average win/loss;
- maximum drawdown (realized, exit order);
- turnover, trading frequency, holding period;
- moving-block bootstrap CIs for every mean and paired delta;
- denominators and exclusions by reason;
- the claim boundary: quote-only, not broker execution; research-only, not
  a profitability claim.

## 6. Gates (all currently NOT_PASSED)

| Gate | Status | Why |
|---|---|---|
| Execution | NOT_PASSED | no isolated DEMO account, no broker execution, no order adapter |
| Accounting | NOT_PASSED | no independently matched broker evidence, no certified paired cohort, incomplete costs |
| Risk | NOT_PASSED | no DEMO risk-gate evaluation; protections unchanged |
| Statistical | NOT_PASSED | no credible out-of-sample net profitability; entry-signal campaign negative; shadow n=11 descriptive only |
| Promotion | NOT_PASSED | V2 remains `NOT_RECOMMENDED` |

A candidate may be promoted only after **all** gates pass on independent
evidence. No gate may be waived, relaxed or inferred from a quote-only
result.

## 7. Evidence summary

| Study | Result |
|---|---|
| Entry signal families (9) | NEGATIVE — no confirmed family; cost drag dominates |
| TM3 exit intelligence | NEGATIVE — all five mechanisms fail; ELD harmful |
| SIG-EV economic events | NEGATIVE — family closed |
| TM2 actual-DEMO replay | BLOCKED — no operator export / broker evidence |
| Prospective observer | QUOTE_ONLY — 32 registered, 11 measurable, V1 −7.40 pips, V2 −4.60 pips, 21 excluded; no superiority claim |

## 8. What would change the status

1. Complete the 99 pending BLS event-schedule verifications and run the
   corrected frozen EV experiment without retuning.
2. Restore the replay corpus view and the original `cohort-freeze.json`.
3. Obtain the operator schema-v5 export and independent broker evidence.
4. Run the actual-DEMO replay once, with the full report contract.
5. Evaluate the execution, accounting, risk and statistical gates on that
   evidence. A negative or insufficient result is preserved, not re-tuned.
6. Only then consider a controlled DEMO qualification. **No LIVE promotion
   is authorized by this card.**

## 9. Explicit non-claims

- No DEMO execution has occurred.
- No profitability, superiority or promotion-readiness claim is made.
- The V1 production Champion, LIVE controls and risk limits are untouched.
- The candidate is a research artifact, not a deployable trading system.
