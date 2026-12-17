# LIVE Concurrent-Position Policy — Independent Risk Policy Review Package (2026-12-16)

**Series:** `policy/live-concurrent-positions` (stacked on `main` @ `4384a86e`)
**Review scope:** the configurable `maxConcurrentPositions` (1..5) extension of
the Pepperstone LIVE micro-pilot allocation authority, prepared for the owner's
requested five-position capacity with **unlimited daily trade count** and
**unchanged strategy/model qualification and DEMO configuration**.
**Status:** review-only. Nothing in this series activates a multi-position
policy, places an order, or modifies any LIVE session. The certified
single-position behavior remains the compiled default until an independently
reviewed, fingerprint-pinned policy record is approved through the existing
release-gated path.

> Reviewer instruction: this package is the input for the independent risk
> policy review required before any LIVE capacity above 1 is approved. The
> review questions are in §7. The release/rollback procedure is in
> `docs/runbooks/live-concurrent-position-policy-release-rollback-20261216.md`.

---

## 1. What the owner requested vs. what this series implements

| Owner requirement | Implementation in this series |
| --- | --- |
| Maximum 5 concurrent positions | `maxConcurrentPositions` policy field, integer 1..5, platform ceiling `LIVE_CONCURRENT_POSITIONS_CEILING = 5` hard-clamped in the allocation gate |
| Daily trading unlimited | Confirmed already true (`CONCURRENT_POSITION_COUNT:UNBOUNDED`, `DAILY_TRADE_COUNT:UNBOUNDED` in the risk engine); no count throttle reintroduced — capacity is a **slot** limit, not a trade-frequency limit |
| Existing strategies and model qualification unchanged | Zero changes to strategy orchestration, model qualification, or sizing; the envelope and sizing path are untouched |
| DEMO configuration unchanged | The LIVE micro-pilot gate (`pepperstone-usd-live-micro-pilot-v1` envelope, Pepperstone LIVE USD scope only) is the sole enforcement point; DEMO paths never read the capacity |
| Five positions contingent on verified aggregate risk capacity | Capacity is necessary but NOT sufficient: capital budget, margin, per-trade risk, daily loss, drawdown, concentration, duplicate and freshness protections all still apply (§3) |

## 2. Where the authority lives (single enforcement point)

- `apps/api/src/modules/execution/services/allocation.service.ts` §6.7 — the
  transaction-scoped LIVE allocation gate, serialized per
  `(userId, logicalAccountKey)` by `pg_advisory_xact_lock`. The atomic
  count-check-INSERT sequence admits a candidate only when **all three**
  independent dimensions leave a slot:
  1. **Local durable count** — ACTIVE allocations joined to intent/trade truth
     (in-flight `intent CREATED` + pending `trade PENDING` + open
     `trade OPEN`/`RECONCILIATION_PENDING`), counted as `activeCount`;
  2. **Provider-observed open positions** — `broker.broker_accounts.open_positions_count`
     within the ≤45 s freshness window (unchanged), `providerOpen + 1 ≤ capacity`;
  3. **Unfinished broker orders** — orders in
     `CREATED/SUBMITTED/DISPATCH_COMMITTED/ACKNOWLEDGED/PARTIALLY_FILLED/RECONCILIATION_PENDING`
     whose trade is not CLOSED, `unresolved + 1 ≤ capacity`.
- Capacity source: the **server-resolved approved LIVE policy record**
  (`resolveApprovedLiveExecutionPolicy`), revision-bound and re-verified inside
  the same transaction; absent policy = certified `1`. A stored capacity above
  5 is unprovable → typed fail-closed rejection.
- Capacity 1 keeps the **byte-identical certified checks** (same SQL, same
  typed codes `ALLOCATION_LIVE_MICRO_ONE_POSITION` / `..._PROVIDER_STATE_UNPROVABLE`).
  Capacity > 1 uses the new typed code `ALLOCATION_LIVE_MICRO_POSITION_CAPACITY`.

## 3. Mandatory protection inventory (all preserved, none weakened)

| # | Protection | Location (unchanged by this series) | Multi-position behavior |
| --- | --- | --- | --- |
| 1 | Available-margin verification | Risk engine Step 3 (`risk.service.ts`, `requiredMargin > freeMargin` rejects; exact boundary) + sizing margin capacity | Applies per candidate; unchanged |
| 2 | Aggregate account exposure | Allocation §5 sufficiency (`committed + requested ≤ min(budget, equity)`), instrument/strategy concentration caps, currency exposure reduce/block thresholds | Each additional slot must still fit the **same** budget and caps — capacity never bypasses capital |
| 3 | Per-trade risk limit | `evaluatePepperstoneLiveMicroRisk` (cost-inclusive, 2%-default/approved %, exact decimals) + §6.7 re-validation of the approved risk budget vs. current equity | Per candidate; unchanged |
| 4 | Daily loss & drawdown protection | Allocation §6.7 daily realised-loss gate (`dailyLoss + candidateRisk ≤ cap`, equality blocks) + Risk Engine Step 3 drawdown vs. monotonic session peak | Amount-based, **shared across all slots**; unlimited trade COUNT cannot erode it |
| 5 | Mandatory SL/TP | Risk Engine Step 5 (missing SL/TP rejects; SL distance vs. fresh quote; TP direction) | Per candidate; unchanged |
| 6 | Duplicate-order prevention | Exactly-once allocation (UNIQUE `trade_intent_id` + idempotent re-read + advisory-lock re-check + UNIQUE-violation winner reuse) + Risk Engine Step 7 idempotency | Re-proven for concurrent submissions (test classes 3/4) |
| 7 | Broker state freshness & reconciliation | ≤45 s provider snapshot freshness (both capacity modes); `RECONCILIATION_PENDING` trades still occupy a slot; barrier verification (`verifyLiveProtectionBarriers`) | Unchanged; staleness fails closed in multi-position mode too |
| 8 | Emergency kill switch | `RiskProfile.killSwitchActive` → Risk Engine Step 1 rejection; any material profile edit invalidates the approved policy (revision binding → `ALLOCATION_APPROVED_LIVE_POLICY_STALE` / §6.7 typed unprovable) | Unchanged; toggling the kill switch revokes a multi-position policy exactly like any approved policy |

## 4. Approval and activation path (nothing auto-activates)

1. Owner saves a proposal carrying `maxConcurrentPositions` (validated 1..5) —
   a proposal NEVER grants execution authority.
2. **Owner self-service is capped at 1**: `commitAccountLiveRiskPolicy` rejects
   a self-authorized capacity above the certified baseline (regression-tested).
3. Capacity 2..5 requires the **ADMIN_REVIEW** path:
   - release gate `IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED=enabled` +
   - operator-pinned `IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT` matching
     the proposal's fingerprint, with quiescent broker state (native
     `positionCount = 0`, `pendingOrderCount = 0`, no active session/orders).
4. Fingerprint compatibility contract: capacity absent or `1` hashes with the
   exact legacy v1 tuple (existing operator pins stay valid); capacity > 1
   hashes in the `account-live-risk-policy-review-v2-concurrency` domain with
   the capacity embedded — no collision with any v1 fingerprint is possible.
5. The approved record is revision-bound; any profile edit (including the kill
   switch) invalidates it. Revocation returns the account to the certified
   single-position baseline.

## 5. Regression evidence (all green locally; full API suite 7647 passed)

`apps/api/src/modules/execution/services/allocation-live-concurrent-positions.spec.ts`
— the five mandatory classes:

| Class | Proof |
| --- | --- |
| Concurrent allocation | 1..5 sequential slots fill; the 6th is typed-rejected; open+pending+in-flight each occupy exactly one slot; capacity-1 keeps the original code |
| Insufficient capital | Budget exhaustion rejects `ALLOCATION_INSUFFICIENT_CAPITAL` even with capacity 5; daily-loss cap and projected-risk budget still block |
| Duplicate submission | Replayed decision returns the SAME allocation row; UNIQUE-violation race resolves to the winner exactly once |
| Simultaneous signals | Racing intents serialize (advisory-lock model); both allocate within capacity 2; exactly one wins at capacity 1; 6 racing intents fill exactly 5 slots |
| Closure & capacity release | CLOSED trade frees its slot; `RECONCILIATION_PENDING` still holds; a RELEASED allocation frees capacity |

`apps/api/src/modules/risk/account-live-risk-policy-concurrency.spec.ts` —
validation bounds (1..5, rejects 0/6/1.5/NaN), legacy-record normalization,
fingerprint compatibility (v1 byte-identity + v2 domain), approved-record
resolution and out-of-range fail-closed.

`account-live-risk-policy-approval.spec.ts` (extended) — self-service capped
at 1; the pinned admin path approves a reviewed capacity of 5 with a distinct
v2 fingerprint; session never auto-starts.

CI registration: `pepperstone-live-affordable-lots.yml` now runs the two new
suites plus the policy/allocation suites on every PR touching these paths; the
full `api-ci.yml` jest run includes them unconditionally.

## 6. Residual risks for the reviewer

- **Aggregate margin consumption**: five slots at the preferred 0.10 lots
  consume more margin than one; sufficiency and the Risk Engine margin check
  bound this, but the reviewer should confirm the account's capital budget
  reflects the intended aggregate exposure.
- **Provider snapshot is point-in-time**: the ≤45 s window bounds staleness
  but a fast-moving manual intervention between snapshot and order is covered
  only by the broker-side rejection and reconciliation, as today.
- **Concentration caps remain per-instrument/strategy percentages** (50/60
  defaults): five slots on one instrument are bounded by capital, not by a
  per-instrument slot count.
- **Unlimited daily trade count** means losses up to the daily-loss cap can
  accrue through many small trades; the amount-based cap is the designed
  control (owner-confirmed requirement).

## 7. Review questions (independent reviewer)

1. Is the three-dimension slot accounting (local durable count, provider open
   positions, unfinished orders) sufficient to bound concurrency at N?
2. Is the capacity-1 path's byte-identical preservation acceptable evidence
   that the certified pilot is unchanged?
3. Do the fingerprint domain rules (§4.4) preserve prior operator pins while
   making capacity changes review-bound?
4. Is the self-service cap at 1 the correct authorization boundary?
5. Are the residual risks in §6 acceptable for the owner's five-position
   objective, and what monitoring should accompany activation?

## 8. Addendum — r2 (2026-12-17): combined-exposure deduplication

**Series update:** commit `f63e4dd3` on `policy/live-concurrent-positions`
(above the r1 three commits). It replaces the capacity>1 admission logic
described in §2; everything else in this package (policy field, fingerprint
domains, approval path, protection inventory §3) is unchanged.

### 8.1 Why r1's per-dimension maxima were wrong in BOTH directions

The r1 gate required each dimension independently to fit
(`activeCount+1 ≤ N`, `providerOpen+1 ≤ N`, `unresolved+1 ≤ N`) — a
per-dimension maximum. Both failure modes are real:

- **Over-counting (false rejections).** The same economic position is
  routinely a local trade row, a provider-snapshot count entry AND an
  unfinished order at the same time. With three mirrored open positions,
  provider count three and capacity four, the true exposure is 3 — but a
  naive sum of the dimensions reads 6+ and must reject a legitimate fourth
  slot.
- **Under-counting (over-admission).** Dimensions can hold records the other
  dimensions never see. Three proven opens (local 3, provider 3) plus two
  unfinished broker orders with no counted local trade (unresolved 2) and
  capacity 5 passed every r1 check (3+1≤5, 3+1≤5, 2+1≤5) and admitted a
  SIXTH position — the true combined exposure was already 5. This is the
  regression that motivated r2.

### 8.2 The r2 accounting (commit `f63e4dd3`)

One deduplicated union across the three dimensions, keyed by **proven
identity relationships only**:

| Identity link | Proof | Effect |
| --- | --- | --- |
| `orders.trade_id → trades.id` | internal provenance (both durable iRexPro rows) | an unfinished order is the SAME slot as its counted local trade — never two |
| `orders.provider_position_id → trades.external_position_id` | broker-native position identity | an order without a trade row deduplicates to the counted position it belongs to |
| `trades.external_position_id` present AND `trades.opened_at ≤ snapshot.synced_at` | broker-open ≤ opened_at ≤ synced_at: the position necessarily existed when the broker produced its count | a local OPEN trade is counted ONCE, inside the provider count (proven mirror) |

**Conservative treatment of unprovable overlap** (each occupies its own
slot, so the union is an upper bound and can never under-count): in-flight
decisions; PENDING trades; RECONCILIATION_PENDING trades (the #314
uncertain-exposure rule is preserved — no relaxation); OPEN trades without
broker identity or opened after the snapshot; unfinished orders with no
counted counterpart; and external positions hidden inside the provider
count (they are what the count minus proven mirrors represents).

**Integrity guard:** if proven mirrors exceed the provider count, durable
truth and the snapshot contradict each other — the gate fails closed with
`ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE` instead of guessing.

**Unchanged:** the certified capacity-1 path keeps every r1 check verbatim
(committed-capital, zero-position snapshot, unfinished-order existence, same
typed codes); capital sufficiency §5, concentration caps, approved-policy
resolution and revision binding, daily-loss gate, advisory lock and the
UNIQUE(trade_intent_id) backstop are untouched; `aggregateActiveAllocations`
additionally returns identity-bearing `activeSlots`
(`t.id`, `t.external_position_id`, `t.opened_at`) while every capital bucket
and the committed total stay byte-identical for all existing consumers.

### 8.3 Updated evidence

- `allocation-live-concurrent-positions.spec.ts`: 28/28 (16 r1 + 12 new
  class-6 regressions: mirrored dedup, external positions, the
  over-admission flaw, both dedup links, partial fills,
  reconciliation-pending holds, unproven-overlap conservatism,
  post-snapshot fills, snapshot contradiction, mixed-state races,
  certified capacity-1 beside identity evidence).
- Full API suite: **7659 passed / 13 skipped (2 pre-existing skipped
  suites) / 0 failures**; tsc clean; eslint + prettier clean.
- Verified additionally on the simulated PR merge with `main` @
  `86855e8f` (see the delivery evidence for the merge SHA).

### 8.4 Additional review questions (r2)

6. Are the three identity links (§8.2) the correct provenance boundaries, and
   is requiring broker position identity + `opened_at ≤ synced_at` for
   mirror proof appropriately strict?
7. Is the conservative counting of every unprovable overlap acceptable,
   given it can transiently under-utilize reviewed capacity but never
   over-utilizes it?
8. Is the snapshot-contradiction fail-closed guard the right response, or
   should a contradiction additionally page an operator?
