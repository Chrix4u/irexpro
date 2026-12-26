# IREX-ATI-001 (APG-005) R3 — Actual-Trade Export Corrections and Validation

**Study:** ATI-001 R3 §1 · **Date:** 2026-12-26 · **Status:** both review defects corrected; six additional latent defects found and fixed by representative-database testing; full validation green

## 1. Scope

The R3 independent review found two defects in the actual-trade export bridge:

1. a nonexistent `included.id` SQL alias in the summary query;
2. a multiline `\copy` implementation (psql meta-commands cannot span lines).

Both are confirmed — and both were only the visible tip. Because the export
bridge had never been executed against a real iRexPro database (the standing
operator-export blocker since APG-001), an entire class of latent defects
survived three delivery cycles. R3 corrects the bridge family end-to-end and
proves it against a representative PostgreSQL 18.1 database running the full
production migration chain.

## 2. Corrected files

| File | Role |
| --- | --- |
| `scripts/apg/ati1-actual-trade-forensics-export.sql` | ATI-001 §2 extended export (primary review target) |
| `scripts/apg/apg4-actual-trade-replay-export.sql` | APG-004 replay export (same defect family) |
| `scripts/apg/trade-forensics-export.sql` | APG-001 legacy CSV export (same family) |
| `scripts/apg/secure-forensics-export/01-create-readonly-role.sql` | secure role + broker-identity view creation |
| `scripts/apg/ati1-export-fixture.py` | (new) representative fixture builder with ground truth |
| `scripts/apg/ati1-export-validation.py` | (new) export validation harness |
| `scripts/apg/ati1-r3-export-pipeline.sh` | (new) end-to-end reproduction pipeline |

## 3. Defect register (RC-1 … RC-8 + role script)

| ID | Defect | Effect before R3 | Found by |
| --- | --- | --- | --- |
| RC-1 | summary used `included.id` — no such alias (the subquery exposes the boolean `included`) | `missing FROM-clause entry for table "included"` — hard ERROR | review finding 1; reproduced as superuser with search_path preset |
| RC-2 | multiline `\copy (` — psql meta-commands end at the first newline | `\copy: parse error at end of line` — hard ERROR | review finding 2; reproduced in isolation |
| RC-3 | `LEFT JOIN trading.capital_allocations ca ON ca.trade_id = t.id` — **no such column**; the ledger keys on `trade_intent_id` (UNIQUE) | `column ca.trade_id does not exist` — hard ERROR the moment RC-1/RC-2/RC-5 were bypassed | representative DB (migration-authoritative schema) |
| RC-4 | COPY/`\copy` **text format backslash-escapes** values (`\"` → `\\"`), silently corrupting any exported JSON containing a quote or backslash | corrupted JSONL lines for any route/reason value with special characters (would have been *silent data corruption*, not an error) | empirical psql test (psql 18.7 / PG 18.1) |
| RC-5 | `broker_connections` referenced unqualified; the table lives in schema `broker`, and the secure export role has no USAGE on that schema | `relation "broker_connections" does not exist` — the export could not run under its own documented credential (or any role without a broker-including search_path) | representative DB, secure role run |
| RC-6 | the summary printed into the same stream as the JSONL when `-o` was used; the header comment claimed "visible in psql stdout" | the export file was polluted by the summary table (and `SET` chatter), breaking the one-line-per-JSON contract | representative DB |
| RC-7 | skip accounting was `min(skipped_reason)` — a single alphabetical reason; no DEMO/LIVE split | missing-data accounting not quantified; DEMO/LIVE distinguishability asserted but never surfaced in the summary | review requirement (validate missing data / DEMO vs LIVE) |
| RC-8 | the candle subquery was bounded by ROWS (`LIMIT 240`) not TIME — candles of LATER trades on the same connection+instrument leaked into earlier trades' arrays | silent corruption of the analyzer's minute-index mapping (a 40-minute window exported 160 candles spanning 5 days) | validation harness first run |
| role-a | `CREATE ROLE … PASSWORD :'export_password'` inside a `DO $$ … $$` block — psql does not substitute variables inside dollar-quoted bodies | role silently never created; every subsequent GRANT failed | representative DB |
| role-b | the broker-identity view read unqualified `broker_connections` | `relation "broker_connections" does not exist` on a default search_path | representative DB |

Every item is reproduced against the original r2 scripts in
`evidence/r3-defect-demonstration-original-scripts.log`.

## 4. Correction design

**RC-2 + RC-4 (the export mechanism).** The corrected exports emit JSONL through
a plain SQL `SELECT` rendered by psql **unaligned tuples-only** output
(`\pset format unaligned` + `\pset tuples_only on`), not through `\copy` or SQL
`COPY`. Reasons, in order:

- SQL `SELECT` spans lines natively (fixes RC-2 without unmaintainable
  single-line queries).
- psql query output passes values through **unescaped**; JSON text can never
  contain a raw newline, so one row = one line, and quote/backslash values
  round-trip byte-exact (fixes RC-4). `\copy`/`COPY` text format cannot make
  that guarantee.
- CSV (the APG-001 legacy export) is RFC-4180-quoted, so it keeps a multiline
  SQL `COPY ( … ) TO STDOUT WITH (FORMAT csv, HEADER true)` — the original
  semantics, now multiline-legal.

**RC-5 (schema truth).** All three exports join the allow-listed view
`trading.apg_export_broker_connections` (id / user_pseudonym / account_type /
broker_id — exactly the columns they need, zero credential exposure), created
by the corrected role script. No new grants are required; the APG-002 secure
design is preserved.

**RC-3 (ledger join).** `LEFT JOIN trading.capital_allocations ca ON
ca.trade_intent_id = t.trade_intent_id` (UNIQUE key — no row multiplication;
trades without intents resolve to NULL and fall through the existing
`initialRiskPnl` COALESCE chain).

**RC-6 (stream separation).** The summary is routed to stderr (`\o |cat >&2`),
the JSONL to `-v out_path` (MODE 1) or stdout redirect (MODE 2); `-q` keeps
`\pset` chatter out of stdout. Both modes produce byte-identical files.

**RC-7 (missing-data accounting).** The summary now reports, per window:
closed trades in window, exported, exported DEMO, exported LIVE, skipped, per
reason (NO_ORIGINAL_SL / NO_CONFIRMED_CLOSE / NO_ENTRY_PRICE /
NO_POST_ENTRY_CANDLES) and candle coverage (min / median / mean).

**RC-8 (candle window).** The candle subquery (and the summary's candle count)
is bounded to `bucket_time > opened_at AND bucket_time <= opened_at + interval
'240 minutes'` with `LIMIT 240` retained as a safety net — the documented
"first 240 post-entry minutes" semantics. A window-semantics note: the
analyzer's minute-index mapping assumes contiguous minutes; gaps within the
240-minute span (collector dropouts) are detectable from the exported `t`
timestamps and remain disclosed as an analyzer limitation (the analyzer never
fabricates rows; short/gapped windows are flagged censored).

**role-a/role-b.** The password travels via a session GUC read with
`current_setting()` inside the DO block (psql interpolates `:'var'` at top
level, never inside dollar-quoted bodies) and is RESET immediately; the view
reads `broker.broker_connections` schema-qualified; `ON_ERROR_STOP` is set.

## 5. Representative-database validation

Environment: **PostgreSQL 18.1 server** (zonky portable build — the exact
production major.minor previously verified for the migration chain), **psql
18.7 client** (PGDG; psql 17.12 also verified), full iRexPro migration chain
applied (150+ migrations, ending `CreateAtiStores1796400000000`), then:

1. corrected role script executed (role + view created; allow-list grants
   verified: SELECT on exactly 7 research relations, zero write privileges);
2. deterministic fixture inserted (seed 20261226): 24 exportable trades
   (DEMO 14 / LIVE 10, 6 instruments, BUY/SELL), 4 in-window skip cases (one
   per reason), 3 exclusions (out-of-window, OPEN, non-ctrader), 20 intents
   (route metadata incl. an odd-value route with quotes+backslashes — the
   RC-4 regression case), 16 capital allocations, shared per-pair M1 candle
   streams (300-minute cap case, mixed-source case, take-profit-NULL case);
3. corrected export run in both modes as the secure read-only role;
4. validation harness: **3,138 checks, 0 failures** across 12 groups —
   json-integrity, trade-counts, timestamps, schema, fields, realized-pnl,
   commissions, candles, demo-live, rc4-escaping, summary, cross-mode;
5. MODE 1 vs MODE 2 output **byte-identical**; psql 17 vs 18 **byte-identical**;
6. analyzer ACTUAL-mode run on the export: `sourceLabel=ACTUAL`, DEMO n=14 /
   LIVE n=9, skip `NO_ORIGINAL_SL_TP: 1` (the take-profit-NULL trade — the
   documented cross-layer behavior), full §2 metric set emitted;
7. corrected APG-004 export consumed by the production replay engine
   (`apg-replay-v2.ts`, policies A/C15/F6B) — the bridge produces
   engine-parseable lifecycles end-to-end (fixture data is synthetic; the
   economic numbers are meaningless, the bridge proof is not);
8. corrected APG-001 CSV export emitted 29 data rows + header.

Full logs: `evidence/r3-export-run-corrected.log`,
`evidence/r3-defect-demonstration-original-scripts.log`.

## 6. Operator commands (final)

Prerequisite (once): `scripts/apg/secure-forensics-export/01-create-readonly-role.sql`.

```bash
# MODE 1 — recommended (summary on stderr, JSONL to the file):
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -v out_path=/tmp/ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql

# MODE 2 — stdout redirect (byte-identical result):
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql \
  > /tmp/ati1-actual-lifecycles.jsonl
```

Note the quoting: `from_date`/`to_date` need inner quotes (SQL literals);
`out_path` must NOT have them (file path). Recommended window: the most
recent 100–500 CLOSED trades (≈30 days).

## 7. Posture

Nothing in this correction changes any qualification verdict, any SHADOW
posture, or any research result: the export bridge is the *instrument* that
was broken, not the evidence. The standing blocker — no ACTUAL production
export has ever been run by the operator — is now unblocked by a bridge that
is proven correct end-to-end. The §2 ACTUAL forensics and the APG
actual-trade qualification remain pending the operator export (R3 §3 provides
the controlled-VPS access package to execute it).
