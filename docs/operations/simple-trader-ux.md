# Simple Mode UX — first delivery slice

AI Pulse is the visual reference: a focused account overview, circular status/result
visual, dark navy surface, restrained gradients, and clear session controls.
Do not imitate deposit pressure, recovery staking, promotional wins or synthetic
activity. iRexPro keeps existing broker/AI session authority and disclosures.

This first slice is opt-in from /trade, with the existing Professional Mode default
until review. It reuses the existing account selector, allocation inputs, Start/Stop
confirmation, notices, open positions, and history. No execution or API behavior is
changed. The circular visual is decorative, not a probability or execution meter.
The displayed result is the server's broker-scoped trailing-24h net realized result,
not a session result; show missing/partial settlement as unavailable. Position
summaries are scoped to the selected broker, with stale feed counts identified.
Report cutoff is displayed. The layout respects reduced-motion settings.

Acceptance for this slice: build/typecheck and component regressions, real mobile
and desktop review (including long currencies, unknown status, pending settlement,
LIVE/DEMO distinction, notices, Start/Stop confirmation, and multiple accounts).
Professional Mode must remain available without navigation or session changes.

Next slices: simplify account setup/control layout further, mobile bottom
navigation, true server-authoritative per-session result and close chart, separate
profit-protection evidence, persistence of presentation preference, visual UAT.
No production release while the maintenance cutover is being reviewed.
