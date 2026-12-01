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
