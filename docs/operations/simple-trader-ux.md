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
No production release while DEMO/LIVE acceptance testing is in progress.

## Second slice
- Presentation preference is saved in browser-local storage only, with safe
  fallback to Professional Mode for absent/invalid/unavailable storage.
- Mobile sticky navigation jumps to existing overview, controls, positions and
  history; it issues no trading requests and is absent during automation
  confirmation. Validate on real phone viewport and keyboard navigation.
- Verified 24h closed-trade outcome distribution is shown only with a complete
  broker-scoped report and internally consistent non-negative integer counts.
  It is not an equity curve or a profitability forecast.
- Still pending: server-authoritative session P&L/time-series, visual UAT and
  coordinated release. The current session animation is decorative only.

## Third slice
- Retained 24h reports after failed refresh carry an explicit last-known label, original cutoff and neutral color.
- Display the shared engine's last recorded evaluation timestamp, not a per-account scan indicator, progress percentage or broker authorization.
- Keep secondary mobile navigation above the shell navigation.
- Added browser regressions for view preference across reload, no start/stop requests when switching, and cancellation of the existing stop confirmation. CI and visual review remain required.

## Fourth slice
- Display selected active session runtime evidence only when its session ID matches and refresh has not failed. Report the recorded cycle, market-data timestamp and bounded decision label; a published signal is not an execution.
- Restore account-scoped allocated, committed and available capital and complete-report gross profit/loss, explicit costs and expectancy within Simple Mode. No synthetic returns or session P&L estimates.
- Regression cases cover cross-session and failed-refresh suppression and server-reported amounts. CI and visual review remain pending.

Selected-session cycle evidence additionally requires a registered runtime and a valid recorded cycle at or after session start. Publish failures and research replay are explicitly distinguished. Regression coverage added; CI pending.


## Current-main refresh (2026-12-07)
The previously open PR #941 web-only diff is carried forward onto the certified
post-maintenance main revision. No API, native broker, strategy, risk or trading
control code is changed. Professional Mode remains the default; Simple Mode
is opt-in and uses the same existing controls and confirmations. Refine the
responsive hero, explicitly label the decorative ring, identify stale trade
metrics, add mobile navigation icons, and test cross-account isolation.
The original PR remains available for history; this branch supersedes its
source proposal after independent review. No deployment in this workstream.

## December 10 current-main continuation
Carry the reviewed presentation proposal forward to main `95c9bd54806fdd11afd2364b05779921a4503791`. Preserve the newly deployed LIVE loss notice, all current execution handlers, and the professional diagnostics in both modes; only the duplicate KPI row is hidden in Simple Mode. Browser preference is local, not a change to trading permissions. CI and signed-in visual acceptance remain required.
