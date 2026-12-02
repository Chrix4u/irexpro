# Cross-Strategy Intelligence and Reversal Rehabilitation — 2026-12-02

Public-safe engineering evidence for the cross-strategy decision architecture
(directive 2026-12-02). Owner-supplied private audit figures are NOT
reproduced here; they remain in the private evidence store. Every number
below is either independently recomputed from in-repo public evidence or
clearly labelled as simulated/verified-third-party replay output.

## 1. Independently reproduced November corpus anchors

Recomputed from raw entry/closing prices in
`apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv` (424
verified Pepperstone cTrader USD DEMO statement deals, 2026-11-10..23;
script: `apps/api/scripts/research/cross-strategy/reproduce-november-corpus.cjs`,
pinned by node:test):

| Metric | Value |
| --- | --- |
| Deals | 424 |
| Price-level gross recomputation mismatches (> $0.02) | 0 (max diff $0.0049) |
| Balance chain | exact (50,000 → 42,954.79) |
| Net | −$7,045.21 |
| Gross (price P&L) | −$693.88 |
| Commission residual | −$6,351.33 (90.3% of the net loss) |
| Net wins / losses | 227 / 197 (53.54%) |
| Profit factor (net basis / gross basis) | 0.6348 / 0.9577 |
| Lots | 1,058.55 |
| Commission family | −$6.00 per lot round-turn (worst −$9.00) |

Key economic finding: gross-basis PF was 0.9577 — near breakeven BEFORE
commissions. The account was destroyed by transaction costs, not by a large
gross edge deficit. This drives the cost-first design of the arbitration
engine (after-cost floor on every authorization).

**Reproduction boundary:** the owner-supplied November 1 – December 1
reversal-strategy cohort (282 trades, 280 financially complete) exists only
in the private evidence store; the public repo carries neither its per-trade
records nor its strategy/authority labels. It is NOT reproducible from
public evidence and is not embedded here. The two net figures (owner
−$7,042.95 vs public-corpus −$7,045.21) describe different cohorts; their
closeness is a coincidence to be resolved against the private ledger, not
evidence of equivalence.

## 2. Fail-closed reversal-entry quarantine

`apps/api/src/modules/ai/cross-strategy/reversal-entry-quarantine.ts` — ON BY
DEFAULT, no disable flag. Quarantined authority paths (explicit registry):

- `DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE` (the standing unmetered path)
- `DEMO_ADVISORY_REVERSAL_EARLY_ENTRY_PILOT`
- `DEMO_EXPERT_COUNTER_ENTRY_PILOT`
- `DEMO_ALTERNATIVE_TIMING_TRIAL`
- `CONFIRMED_REVERSAL_CROSS_SLEEVE_CANARY`
- `M5_EARLY_TRANSITION_HANDOFF`

Reversal-family entries (CONFIRMED_REVERSAL / EARLY_TRANSITION strategy
routes) execute only via (a) explicit cross-strategy arbitration
authorization (`IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled`, default off —
and only inside the EXACT approved DEMO owner+connection scope, see §2a) or
(b) the strict path: PRIMARY_PLAN_B / HIGH_CONVICTION_RESCUE authority WITH
decision-time M1 route `M1_CONFIRMED_REVERSAL` and no relaxed bridge
(reversal-timing bridge, early-transition bridge). Unknown or missing
evidence fails closed. Enforced at `canExecute` AND re-checked inside
`submitPaperDecision` from the canonical submit-time flags (defense in
depth); quarantine precedence evaluates BOTH the ORIGINAL legacy route
(retained by the canonical admission/dispatch plan — the caller cannot hide
a banned route) AND the resolved route. Continuation-family paths
(PRIMARY_PLAN_B continuation, BOOTSTRAP/QUALIFIED_CONTINUATION,
extension-exhaustion scout — which requires continuation timing) are not in
scope. Original pilot evaluators still run and record research evidence;
exit/protection services are untouched.

## 2a. The strategy-to-order execution contract (second independent review)

`apps/api/src/modules/ai/cross-strategy/cross-strategy-authority.ts` (v2) +
`apps/api/src/modules/execution/orchestration/strategy-execution-contract.service.ts`.

The single authoritative strategy-to-order execution contract:

- **Exact approved DEMO scope** — the authority binds only when BOTH
  `IREXPRO_CROSS_STRATEGY_DEMO_USER_ID` and
  `IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID` are set and match the
  candidate's user + broker connection, whose row is owner-verified, DEMO,
  CURRENTLY CONNECTED, broker-native and carries a credential rotation
  generation. The feature flag never gates candidates outside this scope —
  PAPER research, LIVE and unapproved DEMO connections keep their legacy
  path behavior (the arbitration stays shadow evidence for them).
- **Exact family/geometry match** — the arbitration's selectedFamily must
  EQUAL the family of the actual admission geometry (Plan-B strategy route,
  then M1 route). A continuation recommendation can never relabel a legacy
  reversal; an early-transition admission never matches the
  confirmed-reversal family.
- **No legacy concessions** — an alternate trial, reversal-timing bridge,
  professional fallback tier, M5 early-transition handoff or
  extension-exhaustion scout driving the signal refuses the binding: those
  signals stay on their own (possibly quarantined) legacy paths, and the
  ORIGINAL route is retained in every record — never renamed.
- **Real-clock freshness** — the 90s one-slot expiry is measured against the
  actual current time at submit (injected-clock seam) and again at the final
  broker dispatch boundary; a stale, queued, retried or restarted intent
  never dispatches under the new authority.
- **Rebind/revocation fencing** — the submit path re-reads a FRESH
  connection scope; a disconnect, account flip or credential rotation
  between decision and submit (or between submit and dispatch) fails closed
  with typed reasons (scope revoked / credential generation changed /
  rebind mismatch).
- **Enforcement at the ACTUAL final broker dispatch boundary** —
  `ExecutionOrchestrator.assertStrategyExecutionContract` runs inside the
  per-account dispatch critical section, immediately before the
  market-safety gate and the provider-dispatch commitment, for NEW-EXPOSURE
  PLACE intents that claim the contract (the claim rides the signal
  metadata → durable trade-intent metadata; a claim is a routing hint,
  never authority). The gate re-verifies the claim against the persisted
  decision record (the anti-forgery anchor: mode=authorized + complete
  binding + non-quarantined original route + no concessions), the exact
  binding↔intent match, the one-slot freshness and the CURRENT connection
  scope. Forged, shadow, stale, revoked, mismatched or rotated evidence is
  a typed `STRATEGY_EXECUTION_CONTRACT_INVALID`
  FinalDispatchBlockedException with ZERO provider calls and NOTHING
  consumed; protective exits (CLOSE_POSITION) never pass through the gate.
  Legacy (non-claiming) intents keep their exact existing boundary
  behavior.

## 3. Architecture

- **Immutable shared snapshot** (`cross-strategy-snapshot.ts`): deep-frozen
  multi-window M1 (60/120/240/480 where data permits, largest usable window
  primary) + M5 structure + production-identical 60-bar feature view;
  completed-candle-only admission; staleness fail-closed; provenance tags
  (BROKER_NATIVE / VERIFIED_THIRD_PARTY / SYNTHETIC / PAPER); stable
  fingerprint binding all consumers.
- **Six independent evaluators** (`strategy-evaluators.ts`): bull/bear ×
  trend-continuation / confirmed-reversal / early-transition, each returning
  direction, score, calibrated probability (null unless a calibrated cohort
  exists), market structure, trend strength/exhaustion, entry confirmation,
  expected gross and after-cost return, supporting AND contradicting
  evidence, invalidation conditions, BUY/SELL/ABSTAIN scoped to its own
  side. Pure functions; no execution-pipeline imports (guarded by test).
- **Arbitration engine** (`cross-strategy-arbiter.ts`): rules R1–R8 + cost
  floor; exactly one final authority per instrument decision
  (`decisionId`); agreement boost capped and only with ≥2 independent
  evidence families; opposite-direction rejection never approves.
- **Market structure** (`market-structure.ts`): confirmed non-repainting
  swings, HH/HL/LH/LL price-delta trend classification, BOS/CHoCH, RSI
  divergence, failed-breakout vs genuine-breakout sweep discrimination,
  exhaustion, range compression; REVERSAL_CONFIRMED requires structural
  break + displacement + independent corroboration — a weak opposing trend
  alone can never qualify (pinned by test).
- **Cost model** (`cross-strategy-cost-model.ts`): USD 6/lot commission
  anchor, 25%-of-spread slippage, explicit OBSERVED_FILL vs MIDPOINT bases
  to prevent double counting.

## 4. Historical replay and counterfactual (variants A–F)

Harness: `apps/api/src/modules/ai/replay/` (pure TS, jest-proven no-lookahead
causality, SL-first conservative fills, provenance tagging). Authentic run:
verified third-party HistData ASCII M1 (BID) bars, Nov 10–13 window (the
free source covers Nov 1–13 only), 15-minute grid, six pairs, 2,238 decision
points; observed baseline = the 424-deal public corpus. Report:
`apps/api/scripts/research/cross-strategy/reports/authentic-replay-202611.json`.

| Variant | Authorized | Notes |
| --- | --- | --- |
| A baseline (observed) | 424/424 | OBSERVED_FILL economics (above) |
| B baseline minus quarantined | 0/424 | ALL 424 lack public authority attribution — counted explicitly as unattributable, never silently retained |
| C strict M1 confirmed reversal | **0/2,238** | The strict standard never fired in the window |
| D cross-strategy arbitration | 118/2,238 (5.3%) | Simulated net **+19.35R** after MIDPOINT-basis costs; 57 BUY / 61 SELL; 58 TARGET / 58 STOP / 2 HORIZON exits; avg 37.6 ms/decision |
| E D + structural confirmation | 118/2,238 | Identical to D: D authorizations already carry structural confirmation by construction |
| F trained-model advisory | not run | No qualified streaming-tick model exists in this environment; scores are never fabricated |

Interpretation (evidence-bounded): variant C's zero matches the owner
audit's original M1 classifications for the reversal cohort
(CONFIRMED_REVERSAL = 0 of 282) — the strict standard essentially never
fires on M1 timing, which is exactly why the (losing) bridge pilots existed.
The arbitration engine is the first path in this codebase that (i) never
executes a reversal without confirmed structure and (ii) still produces
entries at all, with positive simulated after-cost expectancy on
clearly-labelled third-party data. This is NOT broker evidence and NOT a
qualification result.

## 5. Why Early Transition wins often but loses money

From the public in-repo 16–19 Nov cohort
(`IREXPRO_AFTER_COST_PROFITABILITY_AND_CALIBRATION_BASELINE_20261119.md`):
45 settled ET trades, 25 net wins (55.6%), PF 0.5383, net −$692.24,
Plan-B expected R +0.4098 vs realized −0.2477. Derived exactly:
payoff ratio 0.431 (average winner is 43% of the average loser); at that
payoff, breakeven needs a 69.9% win rate — the sleeve wins only 55.6%.
Average commission ≈ $10.47/trade (cohort −$1,267.20 over 121 trades)
compounds the asymmetry. The transition thesis cuts winners early (profit
protection at small R) while stops run the full 1R+ — the rehabilitation
keeps ET as evidence (PENDING) that can strengthen, never authorize alone.

## 6. Model training and qualification

No new model is promoted. The F-variant hook requires an independently
trained model with streaming tick/candle features; none exists in this
environment, so F reports NOT-RUN rather than fabricating scores. The
established gates are unchanged: EXTERNAL_PROVIDER_REVIEW_GATES (PF ≥ 1.15,
Sharpe ≥ 1.0, drawdown ≤ 12%, ≥100 closed trades) and the
economics-first gate (purged walk-forward, untouched holdout, DSR > 0,
PBO ≤ 0.5). Any future F candidate must qualify through those gates on
separate development/validation datasets before DEMO, let alone LIVE.

## 7. Evidence gaps and genuine blockers

1. The owner-supplied 282-trade cohort (and its 156/282 opposite-direction
   coverage) is not reproducible from public evidence; reproduction requires
   the private ledger. The 126 earlier trades remain explicitly unverified.
2. Public deal records lack strategy/authority attribution and entry
   timestamps, so variant B cannot retain/reject observed trades
   meaningfully and missed-winners/prevented-losses linkage is limited to
   simulation.
3. Verified third-party data covers only Nov 1–13; Nov 14 – Dec 1 replays
   need broker-native candles from the runtime database.
4. No streaming tick dataset is available here, so variant F and calibrated
   probabilities remain unimplemented-by-evidence (null, never fabricated).
5. No runtime DEMO qualification has been performed: the arbitration
   authority flag is default OFF and must complete controlled DEMO
   qualification (with the Strategy Intelligence panel as the observation
   surface) before any LIVE promotion proposal.

## 8. Test matrix

- Cross-strategy units: 77 tests (structure invariants, snapshot
  immutability/no-unfinished-candle, evaluator contracts, arbitration rules,
  quarantine registry).
- Scheduler integration: 291 tests incl. 13 updated fail-closed contracts +
  shared-fingerprint/one-arbiter integration + import-purity guard.
- Replay: 20 tests incl. causality proof and double-counting guard; env-
  guarded authentic replay suite (CI-skipped).
- API suite: 7,388 passed; web suite: 341 passed incl. 9 panel specs;
  Playwright e2e for the panel; typechecks clean.

## 9. Independent review corrections (2026-12-01, comment 7324788995)

The independent technical review of head `2cef30f2` (HOLD) identified six
areas. All are corrected on this branch; the corrections are summarized
here and proven by tests.

1. **Exact-head CI.** All 228 API lint errors are eliminated (224
   prettier-formatting + 4 unused variables); the changed-file lint now
   reports 0 errors (172 pre-existing `any` warnings remain in the legacy
   6,000-line scheduler spec — warnings by repo lint policy, not failures).
   The VPS Production Dependency Audit blockers (new advisories
   ws GHSA-37g9-w4hg-h9qr HIGH, patched 6.2.7/7.5.14/8.23.0, and tar
   GHSA-25mm-r35j-6hgm HIGH, patched 8.0.0) are resolved with explicit
   pnpm overrides verified against the real audit locally. The Web
   Playwright failure was a spec defect (a blanket API route starved the
   auth fixtures of the selected broker); fixed with a URL-specific
   interception and role-scoped locators — 9/9 viewports pass.
2. **Runtime SQL defect (uuid = text, 42883).** Both Strategy Intelligence
   evidence queries bind the optional connection filter as a REAL
   `uuid` parameter, validate the input before the database (400-class
   INVALID_UUID), and owner-scope every row through
   `broker.broker_connections`. Proven on a real PostgreSQL 16 instance:
   valid / omitted / invalid / foreign connection ids (17-test
   pg-integration suite).
3. **Economics integrity.** `loadStrategyEconomics` was reworked: the
   attribution is the authoritative EXECUTED intent attribution (earliest
   decision per intent; the shadow arbitration family never relabels a
   trade), trades are deduplicated by identity (multiple decisions per
   intent count once), ALL qualifying trades per intent are included,
   values are grouped per actual account currency and never summed across
   currencies, gross gains/losses are gross of costs with commissions and
   swaps reported separately, incomplete settlements count as unsettled and
   are never zero-filled, and the reporting window for closed trades is
   `closed_at`. The aggregate reconciles exactly to independent ledger
   totals over `trading.trades` (pinned by the pg-integration suite). The
   panel contract (types, api-client, web) carries the currency and swap
   columns.
4. **Authority binding and DEMO scope.** The arbitration verdict alone is
   never execution authority: a new binding module
   (`cross-strategy-authority.ts`) binds the decision to the exact verified
   DEMO account (owner-scoped, non-deleted, account_type DEMO,
   broker-native market data), the exact instrument, direction, family,
   snapshot fingerprint and a one-slot decision time; PAPER (paper-provider
   simulation), LIVE and unverified scopes never bind (negative tests at
   unit and scheduler-integration level). The quarantine now checks
   QUARANTINED authority paths FIRST — a direction-only authorization can
   never revive a banned legacy path; the new authority flows exclusively
   through the dedicated `CROSS_STRATEGY_ARBITRATION` execution authority
   path; the strict M1-confirmed-reversal route requires a POSITIVE
   whitelist (PRIMARY_PLAN_B / HIGH_CONVICTION_RESCUE) — unknown or null
   authority paths fail closed. Both the persist and submit paths re-derive
   the binding (defense in depth); persisted records are labeled
   `mode: shadow | authorized` with the full binding and refusal reason.
5. **Production candle retrieval and snapshot binding.** The scheduler now
   fetches up to 480 broker-native M1 bars from the SAME market-data source
   as the tactical snapshot (`loadDeepM1History`), records requested vs
   available vs used plus load latency, and never fabricates the deeper
   history (per-window availability stays honest when the provider holds
   only 60 bars). Windows additionally require CONTIGUOUS completed bars
   (gaps mark the window unavailable — no interpolation), staleness is
   validated across ALL timeframes including H1/H4, and the snapshot
   fingerprint is now a SHA-256 digest over EVERY candle of EVERY timeframe
   (OHLC + open time), the spread evidence, the provenance, the structure
   policy and the history provenance — not a few summary fields. The
   snapshot owns frozen copies of the admitted candles (caller inputs are
   never mutated) and deep-freeze recurses through pre-frozen containers.
6. **Replay evidence honesty.** The replay declares the candle price basis
   (`BID`/`MID`/`ASK`): on BID bars a BUY enters at the ask (close +
   spread) and a SELL exits at the ask, stop/target triggers use the
   correct side, and any missing-spread bias is recorded in the outcome
   assumptions instead of hidden. Every re-evaluation report carries a
   FROZEN parameter manifest (arbitration/evaluator/M1/structure policy
   versions, horizon, commission) and seven mandatory caveats: simulation
   ≠ broker performance, the window is Nov 10–13 only, variants A and D
   are non-comparable cohorts, overlap/portfolio/margin is not modeled,
   horizon truncation, no swap/financing, and no prevented-loss proof.
   The committed authentic November report is preserved unchanged; later
   untouched periods must be evaluated with the frozen manifest and can
   never be retrospectively promoted.

### Updated test matrix

- Cross-strategy units: 109+ (authority binding 18, quarantine 25 incl.
  ordering/whitelist/binding-gate, snapshot 18 incl. full-fingerprint,
  contiguity, H1/H4 freshness, history provenance).
- Replay: 25 incl. frozen-manifest pinning, mandatory caveats, BID-basis
  executable-price audit, committed-report preservation.
- Real PostgreSQL integration: 17 (uuid contract, economics integrity +
  ledger reconciliation, verified execution scope) — `test/jest-pg.json`.
- API suite: 7,429 passed (515 suites). Web suite: 363 passed (40 suites).
  Strategy Intelligence e2e: 9/9 viewports. API typecheck clean.
