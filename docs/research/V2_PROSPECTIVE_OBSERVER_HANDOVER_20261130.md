# Prospective V2 observer — operator checkpoint

Research integration PR: [#891](https://github.com/Chrix4u/irexpro/pull/891).
Pinned artifact source: `4e3148df18811f8862a8b0957773770749c41a3a`.
Runtime artifact build: [46464006018](https://github.com/Chrix4u/irexpro/actions/runs/46464006018).
The existing z.ai policy is from PR #846 at `0d7dff9112e3091cfbe9c6b0989d06afc7beb578`; no trained directional winner from #885 has been selected.

## VPS smoke evidence

The signed-off source checkout remains unchanged. Only the hosted CI runtime files (5 CJS files plus exact source commit and SHA256SUMS) were staged in the canonical project checkout's already ignored `.cache/v2-shadow-runtime`. Private state is in `logs/v2-shadow` (0700). No extra source checkout, no raw broker IDs in public GitHub artifacts, no new orders or session changes. A restricted systemd transient unit ran the observer successfully; authority NONE, active LIVE price source, no eligible registrations. All four pairs have fewer than the required 150 contiguous native M5 bars; no requirement was reduced and no performance was fabricated.

## Operator service

`irexpro-v2-shadow.service` (oneshot) and `irexpro-v2-shadow.timer` (every minute) staged; timer enabled and active at 16:42:39 UTC after all five exact-head workflows passed (dedicated shadow 46464006018, API 46464006137, concurrency 46464006063, release security 46464006133, required gate 46464006044). Service start Result=success, ExecMainStatus=0. No V1 restart; the existing V1 production rollout is held by its active session. No eligible registrations yet. Uses a single process under flock, source checksum before every run, no application boot or broker client, readonly repeatable-read PostgreSQL snapshot plus default_transaction_read_only, localhost-only network restriction, ProtectSystem=strict, NoNewPrivileges, private state, 192 MB memory limit, 20% CPU quota and 55 s timeout. No broker trade credentials are printed or transferred. The initial observer reads existing API DB connection settings under root because that file is already root-only; permanent production operation should replace this with a least-privilege DB read role scoped only to the three queried tables. Stop independently with `systemctl disable --now irexpro-v2-shadow.timer`; this does not stop V1. Do not remove or overwrite evidence.

## Measurement limits and next steps

The entry observer compares two research policies on the same closed M5 input, only marks at future exact M1 quote timestamps, reports spread-adjusted hypothetical pips and R, and counts actual V1 broker-authorized decisions separately. It is not the full production V1 engine, does not execute V2's position management, and excludes commission, slippage and swap. Do not treat as actual DEMO P&L or evidence of positive after-cost expectancy.

Next: independently review pinned artifact and actual observer logs, finish cost-inclusive event-driven shadow position manager and a private/authenticated report, ensure matched market timestamps, model identity and per-engine state, then an isolated DEMO integration with owner-provisioned separate accounts and comparable costs. No LIVE promotion. Continue #885 source audit and actual-DEMO replay work in parallel; retain original research artifacts.
