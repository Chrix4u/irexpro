# Account-specific reporting periods

Start a new reporting period from Closed Trade History for the selected broker
connection. The authenticated server inserts an append-only, idempotent marker
using its own timestamp. Every read and write checks exact owner and connection.
The history report applies that timestamp as a lower bound on closed_at.
Choose View full history / All time to inspect prior records. A position opened
before the period but closed during it belongs to the period's realized results.

This feature does not change account balance, equity, daily loss, drawdown,
fees, order state, session state, grants, credentials or trading admission.
There is no production deletion, settlement write or automated activation.
The reporting period is per connection (not across replacement connections);
historical closure observations are a separate accounting evidence layer.
