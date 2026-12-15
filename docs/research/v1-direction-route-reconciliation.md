# V1 directional and route reconciliation (offline research)

`research-v1-route-reconciliation.cjs` separates three axes of the recorded V1 decision: shared proposed BUY/SELL side, Plan-B versus M1 route classification, and the separate trained-expert observation (including its original state and causal provenance). It does not count two route labels on a shared candidate as two independent votes. An M1 abstention is distinct from a mismatched route. Opposite expert direction does not turn an expert ABSTAIN into a qualified opposite signal. Every recorded final and authority blocker remains visible; missing or malformed data is not evidence of clean admission.

The 15 December 2026 10:53 UTC EURUSD SELL case is represented in the regression fixture. Plan-B reversal and M1 early transition used the same proposed side, the trained expert reported BUY/ABSTAIN, and the independent pair-side reliability veto remained present. The 10:55 case lacked an expert side. Neither case demonstrates that route labels alone caused rejection.

The module is pure offline normalization. It has no network, database, order, dispatch or scheduler integration. `executionAuthority=NONE` and no promotion or qualification evidence are invariant. It does not propose an alternative live entry threshold. Any later policy study must preserve provenance, compare matched causal outcomes and independent holdout data, and receive the existing independent model review.

Run `node --test apps/api/scripts/research-v1-route-reconciliation.test.cjs`.
