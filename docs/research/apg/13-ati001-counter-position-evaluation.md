# IREX-ATI-001 (APG-005) — Counter-Position Evaluation Report

**Study:** ATI-001 §6 · **Date:** 2026-12-25 · **Engine:** `apps/api/src/modules/trading/ati/ati-counter-engine.ts` (ICPE)

## 1. What was built

The Intelligent Counter-Position Engine implements the §6 close-and-reverse workflow with decision classes **EXIT_ONLY / CONFIRMED_REVERSAL / TEMPORARY_PULLBACK / SAME_DIRECTION_REENTRY / NEUTRAL** and hard guards:

- **Churn protection:** per-instrument reversal cooldown (20 min), daily reversal cap (4), daily re-entry cap (3), consecutive-flip breaker (≥2 flips ⇒ NEUTRAL).
- **Economic gate:** the full sequence (primary realized + counter expected net) must clear `minSequenceEvR` **after BOTH sets of transaction costs** (primary exit leg + counter entry half-spread + counter exit leg).
- **Edge gate:** |expected counter move| ≥ 0.25×ATR — sideways markets never ping-pong.
- **Safety model:** ICPE NEVER places orders. A qualified counter is recorded as a signal candidate that must still travel the mandatory Strategy Orchestrator → Risk Engine → Execution pipeline (Development Rules 1–2), with its own identity and duplicate recovery. Close-and-reverse state transitions run through the §8 lifecycle (CLOSE_EXECUTING → POSITION_RECONCILED → COUNTER_ENTRY_EVALUATION), idempotent per (position, minute).

## 2. Evidence

### 2.1 What unconditional counters would have done (§2 replay forensics, n=500)

| Counter style (at the primary's exit, after both cost sets) | mean net R | win | PF | sequence mean |
| --- | --- | --- | --- | --- |
| Fixed 5-min | −0.144 | 34% | 0.48 | −0.259 |
| Fixed 15-min | −0.070 | 42% | 0.80 | −0.186 |
| Fixed 30-min | −0.121 | 37% | 0.75 | −0.239 |
| Fixed 60-min | −0.168 | 36% | 0.73 | −0.288 |
| C15-trail managed | +0.083 | 50% | 1.31 | −0.034 |

**Unconditional close-and-reverse destroys value.** Even the best variant (trail-managed) leaves the full sequence ≈ breakeven. Reversing on every exit is a cost pump, not a strategy.

### 2.2 What the qualified ICPE actually did (ATI-001 replay)

| Window | Exits evaluated | CONFIRMED_REVERSAL | TEMPORARY_PULLBACK | SAME_DIRECTION_REENTRY | NEUTRAL | Counter legs taken |
| --- | --- | --- | --- | --- | --- | --- |
| EVAL (fresh+final, n=45) | 45 | **0** | 45 | 0 | 0 | 0 |
| DEV (oos window, n=364) | 364 | **0** | 358 | 0 | 6 | 0 |

The qualification criteria (credible counter evidence ≥0.58 mean probability across 5/10/15/30-min heads AND ≥0.25×ATR counter edge AND sequence EV ≥ +0.05R after both cost sets) **refused every counter candidate on both windows** — consistent with the §2 evidence that unconditional counters lose and with the MHPE validation (thin direction edges, AUC 0.51–0.55). ISS_COUNTER ≡ ISS on every window because zero counter legs fired.

## 3. Verdict

1. **Close-and-reverse does not qualify for activation.** The ICPE stays SHADOW (and its DEMO execution path emits only signal candidates in any case). The engine's value on this cycle is what it refused to do.
2. **Same-direction re-entry** (§6 "close and re-enter original direction on pullback") is implemented and guarded; it did not qualify on these windows either (0 candidates) — the continuation-probability bar (≥0.6) with no counter edge was met by zero exits.
3. The standing hypothesis for the next cycle: counter-entries only plausibly pay when (a) the primary exit is protection-driven (trail/retention), not stop-driven, and (b) the reversal evidence is strong at the 15–30 min band. That is precisely the shape of the ICPE's qualification criteria; confirming or refuting it requires fresh data and, ideally, the actual-trade forensics export (doc 10 §6).

## 4. Reproduction

Counter grids per lifecycle: `scripts/apg/ati-actual-trade-forensics.py --input <lifecycles> …` (`counterGrid` in `per-lifecycle-forensics.jsonl`). Qualified-counter accounting: `apps/api/scripts/ati-replay.ts --policies ISS_COUNTER …` (`counterKinds` in `ati-summary.json`).
