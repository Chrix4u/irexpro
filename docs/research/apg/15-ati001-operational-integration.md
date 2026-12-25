# IREX-ATI-001 (APG-005) — Operational Integration: Deployment & Rollback Runbook

**Audience:** Lightworld Technologies Limited (operator) · **Scope:** the ATI-001 delivery on branch `feat/apg-005-ati-001` · **Default posture: everything SHADOW / DISABLED — deploying this change alters no trading behavior**

## 1. What ships (and what it cannot do)

| Ships | Default mode | Can it trade? |
| --- | --- | --- |
| `AtiModule` (orchestrator, MHPE, families, ISS, ICPE, lifecycle, status API, evidence ledger) | DEMO `SHADOW`, LIVE `DISABLED` | **No.** No execution delegate is wired; even `DEMO_ACTIVE` records `NO_EXECUTION_DELEGATE_WIRED`. LIVE has no executing mode value anywhere in the subsystem. |
| `trading.ati_decision_evidence` (append-only) + `trading.ati_runtime_preferences` (§9) | — (stores) | No |
| MHPE bundle `artifacts/ati/models/mhpe` (71 members, sha256-pinned) | SHADOW_ONLY registry | No |
| ExecutionModule observer-wiring fix (APG + ATI injectable into the 5s loop) | always-on | Observational only — see §5 |
| Forensics export + analyzer, replay harness, benchmark, feature dumper, trainer | research tooling | No (read-only / offline) |
| Web: Adaptive Trading Intelligence panel + preferences API + `/ati-demo` harness route | read-only + per-user preference | The preference only NARROWS the selector's choices |

Entries remain produced exclusively by the unchanged Plan B ensemble + M1 tactical pipelines (Development Rules 1–2; ATI emits no orders and counter candidates are signal records only).

## 2. Environment variables (all optional; fail-closed defaults)

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `IREXPRO_ATI_MODE` | `DISABLED` / `SHADOW` / `DEMO_ACTIVE` | `SHADOW` | DEMO-side orchestrator mode |
| `IREXPRO_ATI_LIVE_MODE` | `DISABLED` / `SHADOW` | `DISABLED` | LIVE-side (no executing value exists) |
| `IREXPRO_ATI_MHPE_MODE` | `DISABLED` / `SHADOW` / `DEMO_ACTIVE` | `SHADOW` | Forecast computation (SHADOW = compute + evidence) |
| `IREXPRO_ATI_COUNTER_MODE` | `DISABLED` / `SHADOW` / `DEMO_ACTIVE` | `SHADOW` | ICPE evaluation (candidates only, never orders) |
| `IREXPRO_ATI_COUNTER_LIVE_MODE` | `DISABLED` / `SHADOW` | `DISABLED` | LIVE ICPE |
| `IREXPRO_ATI_MHPE_ARTIFACT_DIR` | path | unset ⇒ PARAMETRIC tier | MHPE bundle location |

Anything unparseable fails closed (SHADOW for DEMO axes, DISABLED for LIVE axes) — the APG trail-protection pattern.

## 3. Deploy

```bash
# 1) Standard API deploy (no schema-destroying steps; migration is additive)
corepack pnpm@10.34.5 --filter @irexpro/api migration:run   # 1796400000000-CreateAtiStores
corepack pnpm@10.34.5 --filter @irexpro/api build && pm2 restart irexpro-api

# 2) Verify (no behavior change expected)
curl -s $API/api/v1/trading/ati/status -H "Authorization: Bearer $TOKEN" | jq '.operatingMode, .mhpe.tier'
# → {"demo":"SHADOW","live":"DISABLED"} ; tier EMPIRICAL_GBT iff artifact dir set + loads
psql "$READONLY_DATABASE_URL" -c "select operating_mode, count(*) from trading.ati_decision_evidence group by 1;"
# → SHADOW rows begin accumulating while DEMO cTrader positions are open (see §5 note)
pm2 logs irexpro-api --lines 50   # watch for "MHPE artifacts loaded" / contained warnings
```

Resource envelope on the 2-vCPU/4-GB node: ≤ ~170 MB additional RSS (full MHPE bundle loaded), ~12 ms CPU/minute for shared forecasts (all instruments), evidence writes ≤ 1/position/minute.

## 4. Rollback

```bash
# Software rollback (env-controlled first, then code)
IREXPRO_ATI_MODE=DISABLED IREXPRO_ATI_MHPE_MODE=DISABLED pm2 restart irexpro-api   # instant, zero I/O
# Full revert: redeploy previous release; the migration is additive —
# trading.ati_* tables may remain (harmless) or be dropped by the down migration:
# 1796400000000-CreateAtiStores.down
```

The migration's `down` drops only `trading.ati_decision_evidence` (with its append-only trigger) and `trading.ati_runtime_preferences`. No existing table is touched.

## 5. Operational notes

1. **First evidence rows ever.** Because of the two-layer wiring defect fixed in this delivery (root-cause report: doc 16; summary doc 14 §6 — module-graph layer + `import type` metadata layer), APG/ATI observation rows start appearing for the first time in the composed app. This is expected, not an anomaly. Volume: per open cTrader position, ≤ 1 row/minute (APG guardian) + 1 row/minute (ATI), indexed and append-only. If the volume is unwanted, set `IREXPRO_ATI_MODE=DISABLED` (ATI only; APG evidence is governed by `IREXPRO_APG_MODE` as before).
2. **MHPE artifacts on the VPS:** either leave `IREXPRO_ATI_MHPE_ARTIFACT_DIR` unset (engine runs the PARAMETRIC tier — still fully functional) or ship `artifacts/ati/models/mhpe/` (41 MB) with the release. A sha256 mismatch fail-closes to PARAMETRIC with a warning log — never silent.
3. **The §9 user preference** (`PUT /api/v1/trading/ati/preferences`) is per-user per-account-type and only narrows ISS selection (QUICK_PROFIT/TREND_TRADING/EXTENDED_TRADING constrain the family set). It can never widen execution authority.
4. **Counter candidates:** even with ICPE in DEMO_ACTIVE, no order can originate from ATI — candidates are evidence rows pending a separately reviewed emission wiring. No such wiring ships.
5. **F6B fresh-window protocol (next cycle):** on the first unconsumed trading day (2026-12-28+): fetch → freeze manifest → single pre-registered replay run → decision. No parameter changes of any kind are permitted between APG-004's pre-registration and that run.

## 6. Monitoring / alerts

| Signal | Where | Healthy |
| --- | --- | --- |
| ATI evidence flow | `trading.ati_decision_evidence` counts by `operating_mode` | rows while positions open; zero when flat |
| Contained errors | `stats.containedErrors` in `/ati/status`, warn logs | zero or rare — **a persistent non-zero rate with zero evidence rows is the exact signature of a contained pipeline defect (see RC-002, doc 16 §7) and must be investigated, not ignored** |
| MHPE tier | `/ati/status` `mhpe.tier` | EMPIRICAL_GBT when artifacts configured; PARAMETRIC otherwise |
| Latency | benchmark (doc 11 §4) | ≤ ~2 ms/forecast GBT tier |

## 7. Security posture (unchanged from the APG lineage)

- Read-only status endpoints, JWT-guarded, owner-scoped rows only.
- Append-only evidence (PG trigger rejects UPDATE/DELETE).
- No new secrets, no new egress; research fetchers are sandbox/CI-only, never run on the VPS.
- The `/ati-demo` web route is a public static demo of a mocked payload (no account data, no API calls); it can be removed by deleting `apps/web/src/app/ati-demo/` without any other effect.
