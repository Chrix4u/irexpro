# DEMO/LIVE parity audit (read-only)

Refs #1064. This diagnostic compares persisted decisions and orders, not hypothetical profitability, and never grants execution authority.

Use the reviewed `apps/api/scripts/validation/demo-live-account-parity-ro.cjs` in an authorized operator environment with the repository's PostgreSQL and dotenv dependencies installed. Supply the existing private application environment file through `IREXPRO_READONLY_ENV_PATH` and the two independently verified exact connection UUIDs through `IREXPRO_PARITY_DEMO_CONNECTION_ID` and `IREXPRO_PARITY_LIVE_CONNECTION_ID`. Do not publish UUIDs, credentials or raw decision records. The owner is derived from the existing private configuration. No broker requests are made.

The query uses one repeatable-read, read-only transaction with a bounded 30-minute UTC window. It rejects nonmatching owner/broker/environment bindings and incomplete decision windows. Counts are aggregated; matching minute/pair/side does not prove identical input snapshots or false rejection. Order counts are not trade fill counts. Evaluate any difference against the original model evidence, account authorization, broker state and approved financial risk controls. Do not use this tool to relax safeguards.

Regression verification: `node --test apps/api/scripts/validation/demo-live-funnel-parity-ro.test.cjs apps/api/scripts/validation/demo-live-account-parity-ro.test.cjs`. These tests use synthetic fixtures and mock DB connections only. Production execution requires separate authorized read-only access; do not work around remote access approval failures.
