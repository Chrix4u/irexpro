# LIVE lot policy preview and integration gates

## Scope
This branch adds an **offline analysis-only** preview and an authenticated, historical read-only lot-sizing diagnostics endpoint and UI. It does not change order authorization, risk profile validation, live pilot settings, broker connections, sessions, stops, or deployed runtime. The estimate is not a broker margin quote or an executable sizing decision.

## Independent constraints
The current USD Pepperstone pilot has a 2% all-in equity budget, 0.10 preferred lots (not a floor), and 1.00 maximum lots. The durable risk profile and upstream model request can be independently more restrictive. The profile DTO currently caps automated risk at 5% and effective leverage at 100. Changing a single cap cannot establish that the desired lot is affordable.

Run the offline regression suite:
```sh
node --test apps/api/scripts/preview-live-lot-policy.test.cjs
```

The tool accepts explicit decimal-string scenario inputs as JSON on stdin, or can be imported as a pure function. It reports individual grid-normalized constraints, estimated maximum volume, binding constraints, estimated margin and cost-inclusive stop risk. The margin model is illustrative and linear; live provider quotes may not be linear. A preferred lot is never an order floor. All fixtures are synthetic.

## Follow-up gates
- [x] Reproduce the old pilot in isolated, deterministic tests.
- [x] Demonstrate independently binding model, risk, leverage and margin constraints and strict leverage equality.
- [ ] Introduce account-scoped, versioned policy draft and read-only UI preview. Do not share a higher-risk DEMO policy with LIVE.
- [x] Integrate detailed explanations with the existing persisted sizing evidence and dashboard (draft source only).
- [ ] Validate DEMO independently with broker-observed margin and actual costs, including nonlinear margin, currency conversion, concurrent exposure and loss protections.
- [ ] Verify all authorization, profile, scheduler and final validation paths agree; never use the offline tool as an execution authority.
- [ ] Review any material LIVE policy change independently before enabling it; preserve existing position management and fail-closed verification.

No deployment or real-money policy change is included in this PR.

## Historical evidence integration

`GET /execution/trades/:tradeId/lot-sizing?brokerConnectionId=...` uses the authenticated user ID and exact connection/trade identity. The join also requires the same logical account and currency. It returns a bounded historical view or null, never raw broker metadata, credentials, or authorization material. The card and table layouts load the explanation only when requested; stale responses from a previous account are ignored. No new broker request is performed.

Verification of source commits `a5460dcb` and `30699506` in an isolated temporary source extraction, using existing dependencies:
- Offline regression suite: 9 passed.
- Four targeted API suites: 50 passed.
- UI component suite: 3 passed.
- Read-only SQL shape verified on one existing LIVE trade: owned/account-matched query returned one record; mismatched user and account returned zero. No customer values committed.
- No complete release build, authenticated HTTP browser UAT, broker DEMO validation, or deployment was performed.

The UI test initially failed in the isolated extraction because the mocked API module was absent from the extracted tree. Including the original module resolved the harness error; all three tests then passed. The production checkout remained unchanged.

## Release remediation and broker read-only check

- API CI reported Prettier-only lint errors in the new diagnostics; formatted the changed files.
- Patched the two reported VPS deployment dependency advisories (cross-spawn GHSA-ghv9-86vm-4v8m and engine.io GHSA-v775-f652-7rv6). Regenerated the lockfile with the pinned pnpm version and checked frozen lockfile consistency. The repository's VPS-scoped production audit passed locally. Mobile-only advisory findings are outside that gate and remain a separate workstream; no security exemptions added.
- A provider-authenticated USD Pepperstone DEMO expected-margin read verified three candidate volume increments including the preferred target and a larger increment. No new order, position modification, credential renewal or account configuration write was made. This validates the margin query, not strategy profitability, LIVE permission, a fill, or a higher risk policy. Exact private account evidence stays off GitHub.
- The active LIVE policy still has independent per-user profile bounds, a cost-inclusive pilot cap, a model quantity ceiling and a separate daily realized-loss guard. Account-specific risk authority is not yet implemented. Do not raise any one bound in isolation or assume margin affordability establishes acceptable loss.
- Full exact-head CI, review, release authorization and quiescence checks remain mandatory. The runtime was not redeployed.

## Account-local policy proposal and scheduler lineage

Implemented account-scoped proposal persistence, authenticated GET/POST routes and a dashboard editor. The proposal permits bounded risk and leverage preferences, validates per-trade versus daily-loss limits, and is explicitly non-executable. Active constraints are shown separately, including the profile daily-loss baseline versus the independent pilot current-equity cutoff. The history endpoint now includes allowlisted scheduler volume ceilings from the owned trade intent. No raw model metadata is exposed.

Verification: six API suites (65 tests) passed; two web suites (5 tests) passed; nine offline preview tests passed. The policy unit suite was rerun after sharing existing scheduler constants (11 passed). Migration application, full exact-head CI and browser UAT remain outstanding. No executable authority, actual risk limits, order submission or deployment changed. The separate scheduler, sizing, allocation and final authorization policies still require an independently reviewed executable integration before any higher-risk policy is enabled.

## Revision-bound executable policy candidate

The approved policy is separate from the owner's proposal and scoped to the exact USD Pepperstone LIVE connection and logical account. The scheduler, exact sizing, allocation, final risk validation and session snapshot now consume the same approved revision. Existing defaults remain unchanged absent approval. Account leverage is clamped to the provider-observed ceiling, actual required margin and protective geometry remain mandatory, and the preferred size is never a floor. Cost-inclusive risk is rechecked at allocation and risk authorization. The existing single-position, daily-loss, drawdown, broker verification and final dispatch protections remain.

The owner may save separately chosen exposure thresholds and acknowledge the exact proposal. A SHA-256 review reference binds the normalized proposal, owner, connection, logical account and current risk-profile revision. Approval is restricted to SUPER_ADMIN and defaults to disabled; the release operator would have to pin the independently reviewed reference through `IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED` and `IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT`. Approval requires quiescent broker positions, fresh accepted snapshot, unchanged proposal and local session/order/intent state, advances the durable risk-profile and trading-authority generations, and never starts a trading session. New sessions must bind the approved revision. Owner revocation requires explicit return-to-baseline acknowledgement, exact revision and local quiescence; it also advances authority and does not start a session. Generic profile and kill-switch writes no longer overwrite the approved-policy field or stale revision.

Synthetic sizing fixtures demonstrate 0.02 vs 0.14 lots for the same $100 fixture with the baseline vs independently approved test policy, and 0.07 lots for the corresponding $50 fixture. These are unit-test results with mocked geometry and margin, not a real broker execution certification, recommendation or profit forecast. No production proposal, approval, environment flag, migration, session or order has been changed. Independent review must verify approval/revocation concurrency, native pending-order evidence (the current provider read checks positions, not independent manual pending orders), migration, full CI, browser UAT and broker DEMO replay before activation. Separate portfolio and daily-loss values must be explicitly chosen; do not invent those values or force minimum lots. The approval route is not an alternative to the release gates.

Targeted verification before the final revocation follow-up: 75 sizing/policy/allocation tests; 345 broader scheduler/risk/trading/controller tests; 18 approval/policy tests; 5 web component tests; 127 revision/kill-switch/approval regression tests. These runs overlap; do not sum them as unique coverage. Final exact-head CI is required.

## Browser regression correction

Full CI at `61065e17` completed with 26 successful checks, two failures (web Playwright and the aggregate required gate), and three skipped checks. One PAPER ledger fallback scenario failed at all nine viewports because the recorded lot string was a bare text node beside the diagnostic action in the same table cell. The new `PositionLotSize` component renders the original lot string in its own span, independently of diagnostics, and suppresses the diagnostic request when the ledger row has no connection identity. No economic values, test expectations, or execution policy changed. Seven targeted component tests passed (including two new regression cases). The unchanged full browser suite must confirm the fix on the new exact revision. No release or activation is claimed.

## Native pending-order approval guard

The account-policy approval now uses the exact cTrader reconciliation response, counting every returned position and order rather than relying on the normalized working-order list, which intentionally omits unnormalizable orders. The broker read checks the connection's LIVE USD Pepperstone identity and the successful provider connection result before accepting evidence. Any nonzero count prevents approval, including manually placed or unrecognized pending orders. This is a conservative point-in-time observation, not a lock on external manual broker activity. The independent concurrency review and DEMO execution replay remain required; the production approval flag stays disabled.

Three targeted suites passed, 237 tests total (cTrader adapter, broker service and account-policy approval). No live broker order or configuration was modified. Full exact-head hosted CI remains required.
