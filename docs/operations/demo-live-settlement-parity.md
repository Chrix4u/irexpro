# DEMO and LIVE settlement acceptance parity

DEMO and LIVE are parallel acceptance tracks. A correction verified in one
environment is not evidence that the other environment works. Record each
result independently, even for common code. Account, currency, position,
order and deal identity must remain scoped to the original connection.

## Acceptance matrix

| Requirement | DEMO | LIVE |
| --- | --- | --- |
| Partial CLOSED record retains its verified exit price | Recovery source fix merged in PR #1007; runtime acceptance outstanding | Recovery implementation outstanding |
| Missing closing economics are identified without fabricated values | Common display correction and synthetic fixtures | Common display correction and synthetic fixtures |
| Immediate complete closing-deal evidence after confirmed close | Outstanding | Outstanding |
| Eventual recovery when the closing deal arrives late | Existing bounded DEMO recovery; #1007 expands partial record eligibility | Existing terminal transition excludes already CLOSED records; separate recovery implementation outstanding |
| Complete opening and closing commission evidence, explicit swap, gross and net reporting | Independent broker evidence required | Independent broker evidence required |
| Contradictory, partial, stale or wrong-account evidence | Must remain pending | Must remain pending |
| Repeated delivery or concurrent accounting | Must not overwrite known values or book twice | Must not overwrite known values or book twice |
| Target recovery within 60 seconds | Not established; current sweep is bounded at 15 minutes | Not established |

The display correction is not a settlement implementation. Native deal
arrival, provider quotas and history completeness can prevent a fixed
60-second guarantee. Do not convert unknown economics into zero, infer fees
from another account, or use a green DEMO test to certify LIVE. Retain existing
financial controls and distinguish synthetic test evidence, runtime health,
and independently verified provider settlement. No automated trading
activation is implied by this document.
