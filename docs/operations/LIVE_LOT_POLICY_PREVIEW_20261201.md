# LIVE lot policy preview and integration gates

## Scope
This branch adds an **offline analysis-only** preview. It does not change order authorization, risk profile validation, live pilot settings, broker connections, sessions, stops, or deployed runtime. The estimate is not a broker margin quote or an executable sizing decision.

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
- [ ] Integrate detailed explanations with the existing persisted sizing evidence and dashboard.
- [ ] Validate DEMO independently with broker-observed margin and actual costs, including nonlinear margin, currency conversion, concurrent exposure and loss protections.
- [ ] Verify all authorization, profile, scheduler and final validation paths agree; never use the offline tool as an execution authority.
- [ ] Review any material LIVE policy change independently before enabling it; preserve existing position management and fail-closed verification.

No deployment or real-money policy change is included in this PR.
