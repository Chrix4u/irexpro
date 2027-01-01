# Native AI dashboard parity
The web AI Trading surface is the visual and informational reference. The mobile app should use real account-scoped endpoints, accessible native components, touch-friendly charts and a theme-consistent layout instead of an embedded web page. Primary scope: readiness, market and performance charts, trader view help, broker and capital explanations, positions (grid/table), requests to close only explicitly confirmed displayed positions, closed trades, report navigation, activity, session/model details and scoped APG/ATI status, forecasts and preference settings. Existing daily-loss and LIVE risk editors remain on the web; no authentication, broker, risk or admission logic is changed. No real-money acceptance actions.
- [x] Verify the previous exact-main build omitted the primary professional panels.
- [x] Add failing account-scope/freshness/chart tests then implement.
- [x] Share the web readiness calculations and help copy through shared frontend code.
- [x] Preserve server account/session provenance, unknown/empty distinction, and market-closure admission block.
- [x] Run local unit and type tests and export both native entry bundles; exact hosted APK remains the release gate.
- [ ] CI against exact commit, verify APK version/signature/hash, and complete device acceptance separately.
