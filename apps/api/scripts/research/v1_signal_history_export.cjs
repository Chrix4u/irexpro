'use strict';

/**
 * SIG-TM2 — V1 Champion ACTUAL DEMO trade-history export (OPERATOR-RUN ONLY).
 *
 * Exports the V1 Champion's actually executed Pepperstone cTrader DEMO
 * trades and their associated decision history from the production
 * evidence database into a frozen, pseudonymized CSV + manifest consumed
 * by the research-only TM2 replay (apps/api/scripts/research/v2_tm2_run.py,
 * schema v4 per AI_ENGINE_V2_TM2_AMENDMENT2/4_20261130.md).
 *
 * This script is the ONLY sanctioned path from the production evidence
 * base into research. It is READ-ONLY: the session is forced read-only
 * (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`) and every
 * query runs inside one `BEGIN READ ONLY` transaction that is always
 * rolled back. No writes, no state changes, no trading authority.
 *
 * Scope (fail-closed):
 *   - explicit owner <user-id> and broker connection <broker-connection-id>;
 *   - broker_id = 'pepperstone-ctrader', account_type = 'DEMO';
 *   - closed, actually executed V1 Champion trades with realized
 *     economics (entry/exit prices, realized pnl, commission, swap);
 *   - MFE/MAE only where independently supported (engine path
 *     observations with their observation basis exported alongside);
 *   - broker-native fill corroboration from the append-only
 *     trading.order_fill_evidence ledger when present.
 *
 * P&L classification (schema v4, independent re-review 2026-11-30):
 *   - ONE convention per export. The declared production convention
 *     (realised_pnl = GROSS, commission/swap SIGNED, net = gross + costs)
 *     is the sole default; an alternate (--pnl-convention NET_SIGNED_COSTS)
 *     is applied ONLY when the operator names it AND supplies independent
 *     provenance (--pnl-convention-provenance). No nearest-fit inference,
 *     no positive-commission-to-rebate conversion.
 *   - realizedPnlGross = the VERIFIED gross (blank when unverified); a row
 *     that fails the convention is CONVENTION_MISMATCH and counts toward
 *     the 10% abort threshold.
 *   - Fill evidence: production quantities are stored IN LOTS
 *     (order-fill-evidence.quantity, numeric 10,4); a side is OK only when
 *     the complete ledger quantity equals trades.lot_size within 0.0001
 *     lots (storage scale) AND the VWAP matches within 2 pips. Absent
 *     evidence is reported separately from conflicts. The price-implied
 *     P&L conversion (lots x 100,000 units) is separate and unchanged.
 *   - MFE/MAE is supported only with both extrema, a positive observation
 *     count, an observation time on the trade's own path and the realized
 *     gross inside the observed envelope.
 *   - Explicit per-row paired-cohort policy: pairedCohortEligible /
 *     cohortExclusionReason; the RECORDED aggregate of the selected rows is
 *     reconciled against --broker-report-net-usd / --broker-report-gross-usd
 *     (the authoritative broker report for the IDENTICAL selected trade
 *     set); a passing reconciliation is required for any certified paired
 *     performance claim.
 *   - Frozen cohort bounds are REQUIRED (--cohort-start / --cohort-end,
 *     from cohort-freeze.json; --settlement-cutoff is required) and are
 *     enforced in the SQL and re-checked per row: only trades opened in
 *     the frozen window and closed at/before the cutoff are exported.
 *
 * Safety:
 *   - pseudonymized identifiers (HMAC-SHA256 under a per-export salt;
 *     the salt and re-identification map stay in the operator keyring
 *     directory and are NEVER exported);
 *   - output files written 0600 inside a 0700 directory created with mode
 *     0700 under a private trusted parent;
 *   - refuses to write inside the repository work tree;
 *   - the keyring is established BEFORE any CSV is published; an atomic
 *     completion marker is written LAST (its presence = a complete export);
 *   - SHA-256 of the CSV in the manifest + a .sha256 sidecar for both
 *     artifacts;
 *   - logs never contain raw trade ids or DB error details;
 *   - no credentials and no private broker records are emitted.
 *
 * Usage:
 *   node apps/api/scripts/research/v1_signal_history_export.cjs \
 *        <user-id> <broker-connection-id> \
 *        --cohort-start ISO --cohort-end ISO --settlement-cutoff ISO \
 *        [--out-dir DIR] [--keyring-dir DIR] \
 *        [--pnl-convention NAME --pnl-convention-provenance TEXT] \
 *        [--broker-report-net-usd X --broker-report-gross-usd Y] \
 *        [--require-fill-evidence]
 *
 * Environment: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, DB_SSL
 * (same variables as apps/api; see apps/api/.env.example — loaded from
 * apps/api/.env, NOT apps/.env).
 *
 * Output (fail-closed — any anomaly aborts with a non-zero exit):
 *   v1_demo_trade_history_<yyyymmdd>.csv
 *   v1_demo_trade_history_<yyyymmdd>.manifest.json
 *   v1_demo_trade_history_<yyyymmdd>.sha256
 *   v1_demo_trade_history_<yyyymmdd>.complete.json   (atomic, written LAST)
 * and, in the SEPARATE keyring dir (do NOT copy to research):
 *   pseudonym.key, pseudonym-map.json
 *
 * Path & overwrite safety (review finding 4, 2026-11-30):
 *   - option VALUES are never counted as positionals (proper flag
 *     parsing; --out-dir=X and --out-dir X both accepted);
 *   - the repo root is located by MARKER (pnpm-workspace.yaml) walking
 *     up from the realpath of this script's directory — never a
 *     hardcoded "../../.." that resolves to apps/;
 *   - out/keyring dirs must be OUTSIDE the repository, lexically AND
 *     after realpath resolution (symlink escapes rejected);
 *   - out/keyring dirs must not contain one another on BOTH the lexical
 *     and the resolved paths, and are re-checked after creation;
 *   - the leaf directories are created EXCLUSIVELY (they must not
 *     already exist) and every artifact file is opened with 'wx' —
 *     same-day overwrite is rejected, not silently clobbered;
 *   - the whole read runs in one REPEATABLE READ READ ONLY transaction
 *     (a single consistent snapshot of schema + data).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Review finding 4 (2026-11-30): one consistent snapshot for the scope
// check, schema probes and every data query in the export.
const SESSION_SETUP_SQL = 'SET SESSION CHARACTERISTICS AS TRANSACTION '
  + 'ISOLATION LEVEL REPEATABLE READ READ ONLY';
const BEGIN_SQL = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

const KNOWN_FLAGS = new Set(['--out-dir', '--keyring-dir', '--pnl-convention',
  '--pnl-convention-provenance', '--broker-report-net-usd',
  '--broker-report-gross-usd', '--require-fill-evidence',
  '--cohort-start', '--cohort-end', '--settlement-cutoff', '--broker-evidence-json']);

// Review finding 3 (2026-11-30): a pre-entry decision may only be
// labelled as an entry's provenance via EXACT intent linkage
// (m1_tactical_decisions.trade_intent_id = trades.trade_intent_id) or,
// as a fallback, a same-instrument same-direction decision evaluated
// within this freshness bound before the entry. An unrelated latest
// decision must never be attributed to the entry.
const PRE_ENTRY_DECISION_MAX_LAG_S = 300;
// Linkage labels: INTENT_LINKED is exact provenance; CONTEXTUAL_5M is
// temporal proximity only (same instrument + direction, no intent of its
// own, within the freshness bound) and is never a causal attribution.
const DECISION_LINKS = new Set(['INTENT_LINKED', 'CONTEXTUAL_5M']);

const ACTIVE_ENGINE = 'irexpro-multimodel-ensemble-v1';
const BROKER_ID = 'pepperstone-ctrader';
const ACCOUNT_TYPE = 'DEMO';
const SCHEMA_VERSION = 5;
const ACCOUNT_CURRENCY = 'USD';
const MIN_OPENED_AT = Date.parse('2020-01-01T00:00:00Z');
const PNL_MATCH_REL_TOL = 0.02;   // 2% relative tolerance, price-implied vs recorded
const PNL_MATCH_ABS_TOL_USD = 1.0; // + $1.00 absolute allowance (conversion rounding)
const PNL_MISMATCH_ABORT_FRAC = 0.10;

// Review (2026-11-30, independent re-review of f7b669da): the DECLARED
// production convention is the SOLE default. A $1 + 2% tolerance cannot
// identify a sign convention when several conventions fit the same row, so
// the exporter never infers a convention by nearest fit. An alternate
// convention is applied ONLY when the operator names it explicitly AND
// supplies independent provenance (--pnl-convention-provenance). A
// positive commission is never converted into a rebate by inference: the
// former NET_POSITIVE_COMMISSION branch is removed.
const DECLARED_PNL_CONVENTION = 'GROSS_SEPARATE_SIGNED_COSTS';
const PNL_CONVENTIONS = {
  GROSS_SEPARATE_SIGNED_COSTS: {
    label: 'trading.trades.realised_pnl = GROSS; commission/swap SIGNED '
      + '(negative = cost); net = gross + commission + swap',
    requiresProvenance: false,
  },
  NET_SIGNED_COSTS: {
    label: 'trading.trades.realised_pnl = NET; commission/swap SIGNED; '
      + 'gross = net - commission - swap',
    requiresProvenance: true,
  },
};
// Fill-ledger reconciliation (unit correction, re-review 2026-11-30 #2):
// production fill quantities are stored IN LOTS —
// order-fill-evidence.entity.ts: "Fill quantity in lots. Decimal string,
// > 0" (numeric 10,4); order.service.ts ApplyFillInput: "Fill quantity in
// lots (decimal string, > 0, scale <= 4)"; reconciliation-resolution
// assigns closedDeal.lotSize / trade.lotSize directly. The ledger SUM is
// therefore in LOTS and is compared against trades.lot_size IN LOTS. The
// tolerance equals the storage scale (4 decimals). The price-implied P&L
// (lots x 100,000 units) is a SEPARATE conversion and stays untouched.
const FILL_QTY_UNIT = 'LOTS';
const FILL_QTY_ABS_TOL_LOTS = 0.0001;
// MFE/MAE: the last engine observation must lie on the trade's own path and
// the realized gross must sit inside the observed excursion envelope.
const PATH_OBS_TIME_TOL_S = 300;
// Aggregate reconciliation against the authoritative broker report.
const BROKER_RECON_REL_TOL = 0.005;
const BROKER_RECON_ABS_TOL_USD = 1.0;

// Pip size (price units) and quote convention per supported instrument,
// mirroring the frozen research cost model (v2_sig_core.SIG_PIP_SIZE).
const INSTRUMENTS = {
  EURUSD: { pip: 0.0001, usdQuote: true },
  GBPUSD: { pip: 0.0001, usdQuote: true },
  AUDUSD: { pip: 0.0001, usdQuote: true },
  USDJPY: { pip: 0.01, usdQuote: false },
  USDCAD: { pip: 0.0001, usdQuote: false },
  USDCHF: { pip: 0.0001, usdQuote: false },
};

const SCOPE_SQL = `
  SELECT CURRENT_TIMESTAMP AS "snapshotAt",
         bc.status            AS "connectionStatus",
         bc.authorization_status AS "authorizationStatus",
         bc.broker_id         AS "brokerId",
         bc.account_type      AS "accountType",
         bc.account_id        AS "accountId"
  FROM broker.broker_connections bc
  WHERE bc.user_id = $1
    AND bc.id = $2
    AND bc.broker_id = '${BROKER_ID}'
    AND bc.account_type = '${ACCOUNT_TYPE}'
    AND bc.deleted_at IS NULL
`;

// Identity diagnostics for EVERY closed trade on the connection (manifest
// only — lets an empty champion-scoped export be diagnosed without a
// second DB round trip).
const IDENTITY_DIAG_SQL = `
  SELECT COALESCE(ti.metadata->>'signal_source', '(null)') AS "signal_source",
         COALESCE(ti.metadata->>'external_provider_code', '(null)') AS "provider_code",
         COALESCE(ti.metadata->>'multimodel_execution_authority_path', '(null)') AS "authority_path",
         COUNT(*)::int AS "n"
  FROM trading.trades t
  JOIN trading.trade_intents ti
    ON ti.id = t.trade_intent_id AND ti.user_id = t.user_id
  WHERE t.user_id = $1 AND t.broker_connection_id = $2
    AND t.status = 'CLOSED'
  GROUP BY 1, 2, 3
  ORDER BY 4 DESC
`;

function tradesSql(hasFillLedger, hasDecisions) {
  // Entry/exit corroboration VWAPs from the append-only fill ledger.
  const evidenceSel = hasFillLedger ? `,
    ent.fills           AS "entryEvidenceFills",
    ent.qty             AS "entryEvidenceQtyLots",
    ent.vwap            AS "entryEvidenceVwap",
    ent.deal_ids        AS "entryEvidenceDealIds",
    ext.fills           AS "exitEvidenceFills",
    ext.qty             AS "exitEvidenceQtyLots",
    ext.vwap            AS "exitEvidenceVwap",
    ext.deal_ids        AS "exitEvidenceDealIds"` : `,
    NULL::int           AS "entryEvidenceFills",
    NULL::numeric       AS "entryEvidenceQtyLots",
    NULL::numeric       AS "entryEvidenceVwap",
    NULL::text[]        AS "entryEvidenceDealIds",
    NULL::int           AS "exitEvidenceFills",
    NULL::numeric       AS "exitEvidenceQtyLots",
    NULL::numeric       AS "exitEvidenceVwap",
    NULL::text[]        AS "exitEvidenceDealIds"`;
  const evidenceJoin = hasFillLedger ? `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS fills,
           SUM(e.quantity) AS qty,
           SUM(e.quantity * e.price) / NULLIF(SUM(e.quantity), 0) AS vwap,
           ARRAY_AGG(e.provider_deal_id::text ORDER BY e.provider_deal_id) AS deal_ids
    FROM trading.orders o2
    JOIN trading.order_fill_evidence e
      ON e.order_id = o2.id
     AND e.broker_connection_id = $2
     AND e.evidence_class = 'PROVIDER_DEAL'
    WHERE o2.trade_id = t.id AND o2.user_id = $1
      AND o2.direction = t.direction
  ) ent ON TRUE
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS fills,
           SUM(e.quantity) AS qty,
           SUM(e.quantity * e.price) / NULLIF(SUM(e.quantity), 0) AS vwap,
           ARRAY_AGG(e.provider_deal_id::text ORDER BY e.provider_deal_id) AS deal_ids
    FROM trading.orders o3
    JOIN trading.order_fill_evidence e
      ON e.order_id = o3.id
     AND e.broker_connection_id = $2
     AND e.evidence_class = 'PROVIDER_DEAL'
    WHERE o3.trade_id = t.id AND o3.user_id = $1
      AND o3.direction <> t.direction
  ) ext ON TRUE` : '';
  // Pre-entry decision provenance (review finding 3 + re-review item 3):
  // exact intent linkage first; otherwise only a same-instrument
  // same-direction decision with NO intent of its own, evaluated within
  // the freshness bound before the entry. Instrument/direction must match
  // on BOTH branches (an intent id that points at a different instrument is
  // an integrity anomaly and is never attributed). ORDER BY uses an
  // explicit CASE priority: PostgreSQL sorts NULLs FIRST under DESC, so the
  // old `(d.trade_intent_id = t.trade_intent_id) DESC` let a NULL-intent
  // contextual decision beat an exact one. CONTEXTUAL_5M is temporal
  // proximity only — NOT causal attribution.
  const decisionSel = hasDecisions ? `,
    td.route            AS "preEntryDecisionRoute",
    td.evaluated_at     AS "preEntryDecisionAt",
    td.link             AS "preEntryDecisionLink"` : `,
    NULL::text          AS "preEntryDecisionRoute",
    NULL::timestamptz   AS "preEntryDecisionAt",
    NULL::text          AS "preEntryDecisionLink"`;
  const decisionJoin = hasDecisions ? `
  LEFT JOIN LATERAL (
    SELECT d.route AS route,
           d.evaluated_at AS evaluated_at,
           CASE WHEN d.trade_intent_id = t.trade_intent_id
                THEN 'INTENT_LINKED' ELSE 'CONTEXTUAL_5M' END AS link
    FROM trading.m1_tactical_decisions d
    WHERE d.user_id = $1
      AND d.broker_connection_id = $2
      AND d.evaluated_at <= t.opened_at
      AND d.instrument = t.instrument
      AND d.direction = t.direction
      AND (
        d.trade_intent_id = t.trade_intent_id
        OR (
          d.trade_intent_id IS NULL
          AND d.evaluated_at >= t.opened_at - INTERVAL '${PRE_ENTRY_DECISION_MAX_LAG_S} seconds'
        )
      )
    ORDER BY CASE WHEN d.trade_intent_id = t.trade_intent_id
                 THEN 1 ELSE 0 END DESC,
             d.evaluated_at DESC
    LIMIT 1
  ) td ON TRUE` : '';
  return `
  SELECT
    t.id                                                       AS "tradeId",
    t.external_position_id                                     AS "nativePositionId",
    t.instrument,
    t.direction,
    t.opened_at                                                AS "openedAt",
    t.closed_at                                                AS "closedAt",
    t.fill_price                                               AS "fillPrice",
    t.exit_price                                               AS "exitPrice",
    t.lot_size                                                 AS "lotSize",
    t.stop_loss                                                AS "stopLoss",
    t.take_profit                                              AS "takeProfit",
    t.trailing_stop_pips                                       AS "trailingStopPips",
    t.realised_pnl                                             AS "realisedPnl",
    t.commission                                               AS "commission",
    t.swap                                                     AS "swap",
    t.account_currency                                         AS "accountCurrency",
    t.close_reason                                             AS "closeReason",
    t.max_favorable_pnl                                        AS "maxFavorablePnl",
    t.max_adverse_pnl                                          AS "maxAdversePnl",
    t.path_observation_count                                   AS "pathObservationCount",
    t.path_last_observed_at                                    AS "pathLastObservedAt",
    ti.timeframe,
    ti.model_version                                           AS "modelVersion",
    ti.metadata->>'signal_source'                              AS "signalSource",
    ti.metadata->>'external_provider_code'                     AS "externalProviderCode",
    ti.metadata->>'multimodel_execution_authority_path'         AS "executionAuthorityPath",
    ti.metadata->>'multimodel_plan_b_route'                    AS "strategyRoute",
    ti.metadata->>'decision_policy_version'                    AS "decisionPolicyVersion"${evidenceSel}${decisionSel}
  FROM trading.trades t
  JOIN trading.trade_intents ti
    ON ti.id = t.trade_intent_id
   AND ti.user_id = $1
   AND ti.broker_connection_id = $2
   AND ti.status = 'EXECUTED'
  JOIN broker.broker_connections bc
    ON bc.id = t.broker_connection_id
   AND bc.user_id = $1
   AND bc.id = $2
   AND bc.broker_id = '${BROKER_ID}'
   AND bc.account_type = '${ACCOUNT_TYPE}'
   AND bc.deleted_at IS NULL${evidenceJoin}${decisionJoin}
  WHERE t.user_id = $1
    AND t.broker_connection_id = $2
    AND t.status = 'CLOSED'
    AND t.realised_pnl IS NOT NULL
    AND t.fill_price IS NOT NULL
    AND t.exit_price IS NOT NULL
    AND t.closed_at IS NOT NULL
    AND t.opened_at >= $3::timestamptz          -- frozen cohort entry start
    AND t.opened_at <= $4::timestamptz          -- frozen cohort entry end
    AND t.closed_at <= $5::timestamptz          -- settlement snapshot cutoff
    AND (
      ti.metadata->>'signal_source' = 'EXTERNAL_PROVIDER'
      AND ti.metadata->>'external_provider_code' = '${ACTIVE_ENGINE}'
      OR ti.metadata->>'multimodel_execution_authority_path' = 'PRIMARY_PLAN_B'
    )
  ORDER BY t.opened_at ASC, t.id ASC
`;
}

module.exports = {
  ACTIVE_ENGINE, BROKER_ID, ACCOUNT_TYPE, SCHEMA_VERSION, INSTRUMENTS,
  SCOPE_SQL, IDENTITY_DIAG_SQL, tradesSql,
  PNL_MATCH_REL_TOL, PNL_MATCH_ABS_TOL_USD, PNL_MISMATCH_ABORT_FRAC,
  SESSION_SETUP_SQL, BEGIN_SQL, KNOWN_FLAGS,
  ACCOUNT_CURRENCY, PRE_ENTRY_DECISION_MAX_LAG_S, DECISION_LINKS,
  DECLARED_PNL_CONVENTION, PNL_CONVENTIONS, FILL_QTY_UNIT,
  FILL_QTY_ABS_TOL_LOTS, PATH_OBS_TIME_TOL_S, BROKER_RECON_REL_TOL,
  BROKER_RECON_ABS_TOL_USD,
};

// ── pure helpers (exported for tests) ────────────────────────────────────
function esc(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function iso(v) {
  return v instanceof Date ? v.toISOString() : String(v);
}

function priceImpliedGrossPnl(row) {
  // USD-account GROSS price P&L implied by prices, direction and lot
  // size (NO costs — review finding 2: this was mislabelled "Net").
  const inst = INSTRUMENTS[row.instrument];
  const entry = num(row.fillPrice);
  const exit = num(row.exitPrice);
  const lots = num(row.lotSize);
  if (!inst || entry === null || exit === null || lots === null
      || lots <= 0) {
    return null;
  }
  const dir = row.direction === 'BUY' ? 1 : -1;
  const grossUsd = (exit - entry) * dir * lots * 100000.0;
  return inst.usdQuote ? grossUsd : grossUsd / exit;
}

function fitsWithinPnlTol(x, y) {
  const tol = PNL_MATCH_ABS_TOL_USD
    + PNL_MATCH_REL_TOL * Math.max(Math.abs(x), Math.abs(y));
  return Math.abs(x - y) <= tol;
}

// Review (2026-11-30 re-review): ONE convention per export — the declared
// production convention by default, an operator-named alternate ONLY with
// independent provenance. The exporter VERIFIES the row against that
// convention; it never infers a convention by nearest fit and never
// turns a positive commission into a rebate.
//   grossReconciliation: MATCH | MISMATCH | UNVERIFIABLE_PRICES | MISSING_REALISED
//   composition: MATCH | INCOMPLETE_COSTS | MISMATCH | ...
// A row that does not satisfy the applied convention is a CONVENTION_MISMATCH
// (counts toward the abort threshold) and is NEVER exported as verified
// gross/net — it leaves the paired actual-outcome cohort explicitly.
function pnlSemantics(row, convention = DECLARED_PNL_CONVENTION) {
  const conv = Object.prototype.hasOwnProperty.call(PNL_CONVENTIONS, convention)
    ? convention : DECLARED_PNL_CONVENTION;
  const impliedGross = priceImpliedGrossPnl(row);
  const realised = num(row.realisedPnl);
  const commission = num(row.commission);
  const swap = num(row.swap);
  const costsComplete = commission !== null && swap !== null;
  const costs = costsComplete ? commission + swap : null;
  if (impliedGross === null) {
    return { semantics: 'UNVERIFIABLE_PRICES', gross: null, net: null,
             grossReconciliation: 'UNVERIFIABLE_PRICES',
             composition: 'UNVERIFIABLE_PRICES', convention: conv };
  }
  if (realised === null) {
    return { semantics: 'MISSING_REALISED', gross: null, net: null,
             grossReconciliation: 'MISSING_REALISED',
             composition: 'MISSING_REALISED', convention: conv };
  }
  if (conv === DECLARED_PNL_CONVENTION) {
    if (fitsWithinPnlTol(realised, impliedGross)) {
      return { semantics: conv, gross: realised,
               net: costsComplete ? realised + costs : null,
               grossReconciliation: 'MATCH',
               composition: costsComplete ? 'MATCH' : 'INCOMPLETE_COSTS',
               convention: conv };
    }
    return { semantics: 'CONVENTION_MISMATCH', gross: null, net: null,
             grossReconciliation: 'MISMATCH', composition: 'MISMATCH',
             convention: conv };
  }
  // NET_SIGNED_COSTS (operator-named, provenance recorded): net = gross +
  // commission + swap  =>  gross = net - commission - swap
  if (costsComplete && fitsWithinPnlTol(realised - costs, impliedGross)) {
    return { semantics: conv, gross: realised - costs, net: realised,
             grossReconciliation: 'MATCH', composition: 'MATCH',
             convention: conv };
  }
  if (!costsComplete) {
    return { semantics: 'UNVERIFIABLE_SEMANTICS', gross: null, net: null,
             grossReconciliation: 'UNVERIFIABLE_PRICES',
             composition: 'INCOMPLETE_COSTS', convention: conv };
  }
  return { semantics: 'CONVENTION_MISMATCH', gross: null, net: null,
           grossReconciliation: 'MISMATCH', composition: 'MISMATCH',
           convention: conv };
}

// Disclosure only: would the OTHER known convention also fit within the
// same tolerance? Counted in the manifest so the operator sees that the
// data cannot distinguish conventions on those rows (never used to pick one).
function alternateConventionAlsoFits(row, convention) {
  const other = Object.keys(PNL_CONVENTIONS).find((k) => k !== convention);
  if (!other) return false;
  const impliedGross = priceImpliedGrossPnl(row);
  const realised = num(row.realisedPnl);
  const commission = num(row.commission);
  const swap = num(row.swap);
  if (impliedGross === null || realised === null) return false;
  if (other === DECLARED_PNL_CONVENTION) {
    return fitsWithinPnlTol(realised, impliedGross);
  }
  if (commission === null || swap === null) return false;
  return fitsWithinPnlTol(realised - commission - swap, impliedGross);
}

// Fill-evidence corroboration status per side. A side is OK only when the
// ledger's complete fill quantity (IN LOTS) equals the trade's lot size
// (IN LOTS, within the storage-scale tolerance 0.0001) AND its VWAP equals
// the recorded price within 2 pips (review: count + VWAP alone accepts a
// partial ledger). defect() names the reason for MISMATCH.
function evidenceStatus(row, side) {
  const entry = side === 'entry';
  const fills = num(entry ? row.entryEvidenceFills : row.exitEvidenceFills);
  const vwap = num(entry ? row.entryEvidenceVwap : row.exitEvidenceVwap);
  const price = num(entry ? row.fillPrice : row.exitPrice);
  if (fills === null || fills <= 0 || vwap === null || price === null) {
    return 'ABSENT';
  }
  const tol = 2 * INSTRUMENTS[row.instrument].pip;
  if (Math.abs(vwap - price) > tol) return 'MISMATCH';
  const qtyLots = num(entry ? row.entryEvidenceQtyLots
                            : row.exitEvidenceQtyLots);
  const lots = num(row.lotSize);
  if (qtyLots === null || lots === null || !Number.isFinite(lots)) {
    return 'MISMATCH';
  }
  if (Math.abs(qtyLots - lots) > FILL_QTY_ABS_TOL_LOTS) return 'MISMATCH';
  return 'OK';
}

function evidenceDefect(row, side) {
  if (evidenceStatus(row, side) !== 'MISMATCH') return '';
  const entry = side === 'entry';
  const vwap = num(entry ? row.entryEvidenceVwap : row.exitEvidenceVwap);
  const price = num(entry ? row.fillPrice : row.exitPrice);
  if (vwap !== null && price !== null
      && Math.abs(vwap - price) > 2 * INSTRUMENTS[row.instrument].pip) {
    return 'VWAP';
  }
  const qtyLots = num(entry ? row.entryEvidenceQtyLots
                            : row.exitEvidenceQtyLots);
  const lots = num(row.lotSize);
  if (qtyLots === null || lots === null || !Number.isFinite(lots)) {
    return 'QTY_UNKNOWN';
  }
  return qtyLots < lots ? 'QTY_SHORT' : 'QTY_OVER';
}

// MFE/MAE support (review): both extrema must be present and the engine
// observation must lie on the trade's own path; the realized gross must
// sit inside the observed envelope. Unsupported rows keep their raw values
// but are labelled — never silently "supported".
function pathExcursionStatus(row, sem) {
  const mfe = num(row.maxFavorablePnl);
  const mae = num(row.maxAdversePnl);
  if (mfe === null && mae === null) return { supported: null, reason: '' };
  const obsCount = num(row.pathObservationCount);
  if (obsCount === null || !Number.isInteger(obsCount) || obsCount < 1) {
    return { supported: false, reason: 'MISSING_OBSERVATIONS' };
  }
  if (mfe === null || mae === null) {
    return { supported: false, reason: 'PARTIAL_EXTREMA' };
  }
  if (mfe < -PNL_MATCH_ABS_TOL_USD) {
    return { supported: false, reason: 'MFE_NEGATIVE' };
  }
  if (!row.pathLastObservedAt) {
    return { supported: false, reason: 'NO_OBSERVATION_TIME' };
  }
  const tobs = Date.parse(iso(row.pathLastObservedAt));
  const t0 = Date.parse(iso(row.openedAt));
  const t1 = Date.parse(iso(row.closedAt));
  if (!Number.isFinite(tobs) || tobs < t0 - PATH_OBS_TIME_TOL_S * 1000
      || tobs > t1 + PATH_OBS_TIME_TOL_S * 1000) {
    return { supported: false, reason: 'OBSERVATION_TIME_OFF_PATH' };
  }
  if (sem.gross !== null) {
    if (sem.gross > mfe + PNL_MATCH_ABS_TOL_USD) {
      return { supported: false, reason: 'GROSS_ABOVE_MFE' };
    }
    if (sem.gross < -Math.abs(mae) - PNL_MATCH_ABS_TOL_USD) {
      return { supported: false, reason: 'GROSS_BELOW_MAE' };
    }
  }
  return { supported: true, reason: '' };
}

// Explicit per-row paired-cohort policy (review): a row enters the paired
// actual-outcome cohort ONLY with a verified P&L convention, complete
// signed costs (a net is required for pairing), an actual lot size (no
// 0.1-lot fallback anywhere downstream) and non-conflicting fill evidence.
// Absent ledger evidence is allowed by default but counted; --require-
// fill-evidence makes it excluding.
function cohortEligibility(row, sem, evEntry, evExit, requireFillEvidence) {
  // Most specific cause first: without an actual lot size nothing can be
  // verified (the price-implied gross needs the executed units).
  if (num(row.lotSize) === null || num(row.lotSize) <= 0) {
    return { eligible: false, reason: 'LOT_SIZE_MISSING' };
  }
  if (sem.grossReconciliation !== 'MATCH') {
    return { eligible: false, reason: 'PNL_CONVENTION_UNVERIFIED' };
  }
  if (sem.net === null) return { eligible: false, reason: 'COSTS_INCOMPLETE' };
  if (evEntry === 'MISMATCH' || evExit === 'MISMATCH') {
    return { eligible: false, reason: 'FILL_EVIDENCE_MISMATCH' };
  }
  const absent = evEntry === 'ABSENT' || evExit === 'ABSENT';
  if (absent && requireFillEvidence) {
    return { eligible: false, reason: 'FILL_EVIDENCE_ABSENT' };
  }
  return { eligible: true, reason: absent ? 'EVIDENCE_ABSENT' : '' };
}

function pseudonymize(salt, kind, rawId) {
  const mac = crypto.createHmac('sha256', salt).update(`${kind}:${rawId}`)
    .digest('hex');
  return `${kind === 'trade' ? 'T' : 'X'}-${mac.slice(0, 16)}`;
}

function validateRows(rows, opts = {}) {
  const convention = opts.pnlConvention ?? DECLARED_PNL_CONVENTION;
  const requireFillEvidence = Boolean(opts.requireFillEvidence);
  const cohort = opts.cohort ?? null;   // {startMs, endMs, cutoffMs} frozen bounds
  const seen = new Set();
  const stats = {
    rows: rows.length,
    pnlConvention: convention,
    pnlComposition: {},
    pnlSemantics: {},
    grossReconciliation: {},
    altConventionAlsoFits: 0,
    evidenceStatus: { entry_ok: 0, entry_absent: 0, entry_mismatch: 0,
                     exit_ok: 0, exit_absent: 0, exit_mismatch: 0 },
    evidenceDefects: {},
    accountingComplete: 0,
    mfeMaePresent: 0,
    mfeMaeSupported: 0,
    mfeMaeUnsupported: 0,
    mfeMaeUnsupportedReasons: {},
    decisionRoutePresent: 0,
    decisionLinkCounts: {},
    cohort: { eligible: 0, excluded: 0, exclusionReasons: {},
              evidenceAbsentEligible: 0 },
    aggregate: null,
    aggregateSelected: null,
  };
  const snapshotMax = Date.now() + 5 * 60 * 1000;
  const agg = { rows: 0, gross: 0, commission: 0, swap: 0, net: 0 };
  // Recorded sums over the ENTIRE selection (the set the broker report
  // covers) — recorded economics under the applied convention, not gated on
  // verification; rows with incomplete costs cannot contribute a net and
  // are counted instead.
  const aggSel = { rows: 0, rowsWithCompleteCosts: 0,
                   rowsWithIncompleteCosts: 0, rowsWithRealised: 0,
                   recordedGross: 0, commission: 0, swap: 0, recordedNet: 0 };
  rows.forEach((row, i) => {
    // Logs never carry raw trade ids or DB identifiers (review).
    const label = `row#${i}`;
    if (seen.has(row.tradeId)) fail('DUPLICATE_TRADE_ID', label);
    seen.add(row.tradeId);
    if (!Object.prototype.hasOwnProperty.call(INSTRUMENTS, row.instrument)) {
      fail('UNSUPPORTED_INSTRUMENT', String(row.instrument));
    }
    if (row.direction !== 'BUY' && row.direction !== 'SELL') {
      fail('INVALID_DIRECTION', String(row.direction));
    }
    // The price-implied USD math and every cost comparison are USD-
    // denominated — a non-USD account row aborts the export (fail-closed).
    if (String(row.accountCurrency ?? '') !== ACCOUNT_CURRENCY) {
      fail('ACCOUNT_CURRENCY_NOT_USD',
        `${label}: account currency `
        + `${JSON.stringify(row.accountCurrency)} — the export math is `
        + `${ACCOUNT_CURRENCY}-denominated`);
    }
    const t = Date.parse(iso(row.openedAt));
    if (!Number.isFinite(t)) fail('INVALID_OPENED_AT', String(row.openedAt));
    if (t < MIN_OPENED_AT || t > snapshotMax) {
      fail('OPENED_AT_OUT_OF_BOUNDS', iso(row.openedAt));
    }
    const tc = Date.parse(iso(row.closedAt));
    if (!Number.isFinite(tc)) fail('INVALID_CLOSED_AT', String(row.closedAt));
    if (tc < t) fail('CLOSED_BEFORE_OPENED', label);
    // Frozen cohort bounds (re-review #2): the SQL filters on the same
    // bounds; this is the fail-closed JS re-check.
    if (cohort) {
      if (t < cohort.startMs || t > cohort.endMs) {
        fail('OPENED_AT_OUTSIDE_FROZEN_COHORT', iso(row.openedAt));
      }
      if (tc > cohort.cutoffMs) {
        fail('CLOSED_AFTER_SETTLEMENT_CUTOFF', iso(row.closedAt));
      }
    }
    const entry = num(row.fillPrice);
    const exit = num(row.exitPrice);
    const lots = num(row.lotSize);
    if (entry === null || entry <= 0) fail('INVALID_FILL_PRICE', label);
    if (exit === null || exit <= 0) fail('INVALID_EXIT_PRICE', label);
    // A present-but-corrupt lot size aborts; a MISSING lot size is an
    // explicit cohort exclusion (never a 0.1-lot fallback downstream).
    if (row.lotSize !== null && row.lotSize !== undefined
        && row.lotSize !== '' && lots === null) {
      fail('NON_NUMERIC_FIELD', `lotSize:${row.lotSize}`);
    }
    if (lots !== null && lots <= 0) fail('INVALID_LOT_SIZE', label);
    if (num(row.realisedPnl) === null) fail('INVALID_REALISED_PNL', label);
    for (const [k, v] of Object.entries({ maxFavorablePnl: row.maxFavorablePnl,
                                          maxAdversePnl: row.maxAdversePnl,
                                          commission: row.commission,
                                          swap: row.swap })) {
      if (v !== null && v !== undefined && v !== '' && num(v) === null) {
        fail('NON_NUMERIC_FIELD', `${k}:${v}`);
      }
    }
    const obsCount = num(row.pathObservationCount);
    if (row.pathObservationCount !== null
        && row.pathObservationCount !== undefined
        && row.pathObservationCount !== ''
        && (obsCount === null || !Number.isInteger(obsCount)
          || obsCount < 0)) {
      fail('INVALID_PATH_OBSERVATION_COUNT',
        `${label}:${row.pathObservationCount}`);
    }
    const sem = pnlSemantics(row, convention);
    if (alternateConventionAlsoFits(row, convention)) {
      stats.altConventionAlsoFits += 1;
    }
    stats.pnlComposition[sem.composition]
      = (stats.pnlComposition[sem.composition] ?? 0) + 1;
    stats.pnlSemantics[sem.semantics]
      = (stats.pnlSemantics[sem.semantics] ?? 0) + 1;
    stats.grossReconciliation[sem.grossReconciliation]
      = (stats.grossReconciliation[sem.grossReconciliation] ?? 0) + 1;
    // MFE/MAE: both extrema, a positive observation count, an observation
    // timestamp on the trade's own path, and the realized gross inside the
    // observed envelope (review).
    if (num(row.maxFavorablePnl) !== null || num(row.maxAdversePnl) !== null) {
      stats.mfeMaePresent += 1;
      const exc = pathExcursionStatus(row, sem);
      if (exc.supported === true) {
        stats.mfeMaeSupported += 1;
      } else {
        stats.mfeMaeUnsupported += 1;
        stats.mfeMaeUnsupportedReasons[exc.reason]
          = (stats.mfeMaeUnsupportedReasons[exc.reason] ?? 0) + 1;
      }
    }
    if (num(row.commission) !== null && num(row.swap) !== null) {
      stats.accountingComplete += 1;
    }
    // Review finding 3: a labelled pre-entry decision must precede the
    // entry it is attributed to and carry an explicit linkage basis.
    if (row.preEntryDecisionAt) {
      const td = Date.parse(iso(row.preEntryDecisionAt));
      if (!Number.isFinite(td)) {
        fail('INVALID_PRE_ENTRY_DECISION_AT', String(row.preEntryDecisionAt));
      }
      if (td > t) fail('PRE_ENTRY_DECISION_AFTER_ENTRY', label);
      if (!row.preEntryDecisionLink) {
        fail('PRE_ENTRY_DECISION_LINK_MISSING', label);
      }
      if (!DECISION_LINKS.has(row.preEntryDecisionLink)) {
        fail('INVALID_PRE_ENTRY_DECISION_LINK', String(row.preEntryDecisionLink));
      }
      stats.decisionLinkCounts[row.preEntryDecisionLink]
        = (stats.decisionLinkCounts[row.preEntryDecisionLink] ?? 0) + 1;
      // A contextual decision is temporal proximity only: it must sit
      // inside the freshness window; an intent-linked one is provenance
      // and may be older.
      if (row.preEntryDecisionLink === 'CONTEXTUAL_5M'
          && t - td > PRE_ENTRY_DECISION_MAX_LAG_S * 1000) {
        fail('CONTEXTUAL_DECISION_STALE', label);
      }
    }
    if (row.preEntryDecisionRoute) stats.decisionRoutePresent += 1;
    const ev = {};
    for (const side of ['entry', 'exit']) {
      const st = evidenceStatus(row, side);
      ev[side] = st;
      stats.evidenceStatus[`${side}_${st.toLowerCase()}`] += 1;
      if (st === 'MISMATCH') {
        const key = `${side}:${evidenceDefect(row, side)}`;
        stats.evidenceDefects[key] = (stats.evidenceDefects[key] ?? 0) + 1;
      }
    }
    // Selection-level recorded sums (re-review #2): every selected row
    // contributes its RECORDED economics under the applied convention —
    // this is the set the authoritative broker report covers.
    aggSel.rows += 1;
    const selRealised = num(row.realisedPnl);
    const selCommission = num(row.commission);
    const selSwap = num(row.swap);
    if (selRealised !== null) aggSel.rowsWithRealised += 1;
    if (selCommission === null || selSwap === null) {
      aggSel.rowsWithIncompleteCosts += 1;
    } else {
      aggSel.rowsWithCompleteCosts += 1;
      aggSel.commission += selCommission;
      aggSel.swap += selSwap;
    }
    if (selRealised !== null) {
      if (convention === DECLARED_PNL_CONVENTION) {
        aggSel.recordedGross += selRealised;
        if (selCommission !== null && selSwap !== null) {
          aggSel.recordedNet += selRealised + selCommission + selSwap;
        }
      } else {          // NET_SIGNED_COSTS: net = realised; gross = net - costs
        aggSel.recordedNet += selRealised;
        if (selCommission !== null && selSwap !== null) {
          aggSel.recordedGross += selRealised - selCommission - selSwap;
        }
      }
    }
    // Explicit paired-cohort policy: unverified rows are excluded BY NAME,
    // never silently included in the paired actual-outcome cohort.
    const elig = cohortEligibility(row, sem, ev.entry, ev.exit,
      requireFillEvidence);
    if (elig.eligible) {
      stats.cohort.eligible += 1;
      if (elig.reason === 'EVIDENCE_ABSENT') {
        stats.cohort.evidenceAbsentEligible += 1;
      }
      agg.rows += 1;
      agg.gross += sem.gross;
      agg.commission += num(row.commission);
      agg.swap += num(row.swap);
      agg.net += sem.net;
    } else {
      stats.cohort.excluded += 1;
      stats.cohort.exclusionReasons[elig.reason]
        = (stats.cohort.exclusionReasons[elig.reason] ?? 0) + 1;
    }
  });
  stats.aggregate = agg;
  stats.aggregateSelected = aggSel;
  const n = rows.length;
  const mismatches = stats.pnlComposition.MISMATCH ?? 0;
  if (n > 0 && mismatches / n > PNL_MISMATCH_ABORT_FRAC) {
    fail('PNL_CONVENTION_MISMATCH', `${mismatches}/${n} rows do not satisfy `
      + `the applied convention ${convention} within the price-implied `
      + `tolerance (${PNL_MATCH_REL_TOL * 100}% + $`
      + `${PNL_MATCH_ABS_TOL_USD.toFixed(2)})`);
  }
  return stats;
}

// Reconcile the exporter-computed aggregate of the SELECTED trades against
// the authoritative broker-report totals (operator-supplied). Matching rule
// (re-review #2): the operator reads the net/gross totals for EXACTLY the
// same trade set the exporter selected — the frozen cohort entry window +
// settlement cutoff + the champion selection filter — from the independent
// broker statement (cTrader). The application DB sums are NEVER treated as
// the independent report; they are the 'actual' side of the comparison.
// Aborts when outside tolerance; a missing report returns null and the
// export is marked NOT certified for paired performance claims.
function reconcileAggregate(selectedAggregate, brokerReport) {
  if (!brokerReport || brokerReport.netUsd === undefined) return null;
  const out = {
    matching: 'operator-supplied totals from the authoritative broker '
      + 'statement for the IDENTICAL selected trade set (frozen cohort '
      + 'entry window + settlement cutoff + champion selection filter); '
      + 'the application DB aggregate is the compared side, never the '
      + 'report',
    netBasis: `recorded net of the ${selectedAggregate.rowsWithCompleteCosts}`
      + `/${selectedAggregate.rows} selected rows with complete costs `
      + `(${selectedAggregate.rowsWithIncompleteCosts} rows cannot `
      + 'contribute a net and are disclosed)',
  };
  for (const [key, expected, actual] of [
    ['net', brokerReport.netUsd, selectedAggregate.recordedNet],
    ['gross', brokerReport.grossUsd, selectedAggregate.recordedGross],
  ]) {
    if (expected === undefined || expected === null) continue;
    const tol = BROKER_RECON_ABS_TOL_USD
      + BROKER_RECON_REL_TOL * Math.abs(expected);
    out[key] = { expected, actual: Number(actual.toFixed(6)),
                 diff: Number((actual - expected).toFixed(6)),
                 tolerance: Number(tol.toFixed(6)),
                 pass: Math.abs(actual - expected) <= tol };
  }
  for (const [key, r] of Object.entries(out)) {
    if (r && typeof r === 'object' && r.pass === false) {
      fail('BROKER_RECONCILIATION_FAILED',
        `selection ${key} ${r.actual} vs broker report ${r.expected} `
        + `(diff ${r.diff}, tolerance ${r.tolerance}) — the report must `
        + 'cover exactly the selected trades');
    }
  }
  return out;
}

// Aggregate agreement is necessary, never sufficient: two different cohorts
// may produce identical totals. Until an independently sourced, identity-level
// broker statement matcher is wired into this read-only export, certification
// must fail closed. Descriptive replay remains available, with exclusions.
function certifyPairedClaim(stats, brokerRecon, independentMatch = null) {
  const selected = stats.aggregateSelected;
  const blockers = [];
  if (!brokerRecon?.net?.pass || !brokerRecon?.gross?.pass) {
    blockers.push('INDEPENDENT_GROSS_AND_NET_TOTALS_REQUIRED');
  }
  if (!selected || selected.rows <= 0 ||
      selected.rowsWithCompleteCosts !== selected.rows ||
      selected.rowsWithRealised !== selected.rows ||
      selected.rowsWithIncompleteCosts !== 0) {
    blockers.push('INCOMPLETE_SELECTED_ECONOMICS');
  }
  if (!stats.cohort || stats.cohort.eligible !== selected?.rows ||
      stats.cohort.excluded !== 0 || stats.cohort.evidenceAbsentEligible !== 0) {
    blockers.push('INCOMPLETE_PAIRED_COHORT_OR_FILL_EVIDENCE');
  }
  if (!independentMatch?.independentIdentityMatched) {
    blockers.push('INDEPENDENT_BROKER_DEAL_IDENTITY_MATCH_UNVERIFIED');
  }
  // Operator-supplied data is not cryptographic proof of origin. Keep
  // automatic certification disabled until a trusted provenance protocol
  // is independently reviewed; expose successful identity comparisons.
  blockers.push('INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED');
  return {
    eligible: false,
    reason: blockers.join('; '),
    blockers,
    aggregateAgreementOnly: Boolean(brokerRecon?.net?.pass && brokerRecon?.gross?.pass),
    independentDealIdentityMatched: independentMatch?.independentIdentityMatched === true,
  };
}

module.exports.certifyPairedClaim = certifyPairedClaim;
module.exports.esc = esc;
module.exports.num = num;
module.exports.iso = iso;
module.exports.priceImpliedGrossPnl = priceImpliedGrossPnl;
module.exports.pnlSemantics = pnlSemantics;
module.exports.alternateConventionAlsoFits = alternateConventionAlsoFits;
module.exports.evidenceStatus = evidenceStatus;
module.exports.evidenceDefect = evidenceDefect;
module.exports.pathExcursionStatus = pathExcursionStatus;
module.exports.cohortEligibility = cohortEligibility;
module.exports.reconcileAggregate = reconcileAggregate;
module.exports.pseudonymize = pseudonymize;
module.exports.validateRows = validateRows;
module.exports.parseArgs = parseArgs;
module.exports.parseEnvFile = parseEnvFile;
module.exports.parseTimestampFlag = parseTimestampFlag;
module.exports.resolveCohort = resolveCohort;
module.exports.resolveApiEnvPath = resolveApiEnvPath;
module.exports.resolveRepoRoot = resolveRepoRoot;
module.exports.isInsideRepo = isInsideRepo;
module.exports.assertSafeExportDir = assertSafeExportDir;
module.exports.assertDisjointDirs = assertDisjointDirs;
module.exports.assertTrustedParent = assertTrustedParent;
module.exports.createExclusiveDir = createExclusiveDir;
module.exports.writeNewRestricted = writeNewRestricted;
module.exports.writeAtomicRestricted = writeAtomicRestricted;
module.exports.sanitizeError = sanitizeError;
module.exports.removePartialDir = removePartialDir;
module.exports.COLUMNS = [
  'tradeRef', 'instrument', 'direction', 'openedAt', 'closedAt',
  'accountCurrency', 'entryPrice', 'exitPrice', 'lotSize',
  'realizedPnlGross', 'realisedPnlSemantics', 'grossReconciliation',
  'commission', 'swap', 'netPnlUsd', 'priceImpliedGrossPnlUsd',
  'pnlComposition', 'pairedCohortEligible', 'cohortExclusionReason',
  'maxFavorablePnl', 'maxAdversePnl', 'mfeMaeSource',
  'pathObservationCount', 'pathLastObservedAt', 'closeReason',
  'stopLoss', 'takeProfit', 'trailingStopPips', 'entryEvidenceFills',
  'entryEvidenceQtyLots', 'entryEvidenceVwap', 'entryEvidenceStatus',
  'exitEvidenceFills', 'exitEvidenceQtyLots', 'exitEvidenceVwap',
  'exitEvidenceStatus', 'signalSource',
  'externalProviderCode', 'executionAuthorityPath', 'strategyRoute',
  'decisionPolicyVersion', 'modelVersion', 'timeframe',
  'preEntryDecisionRoute', 'preEntryDecisionAt', 'preEntryDecisionLink',
];

function fail(code, detail) {
  console.error(`EXPORT_ABORTED(${code})${detail ? `: ${detail}` : ''}`);
  process.exit(1);
}

// ── argument parsing (review finding 4) ───────────────────────────────
// Pure: option VALUES are consumed by their flag and never counted as
// positionals (the old `.filter(a => !a.startsWith('--'))` counted
// `--out-dir export-out` as THREE positionals and aborted with usage).
const BOOLEAN_FLAGS = new Set(['--require-fill-evidence']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let name = a;
      let val;
      if (eq >= 0) {
        name = a.slice(0, eq);
        val = a.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(a)) {
        val = 'true';
      } else {
        val = argv[i + 1];
        if (val !== undefined) i += 1;
      }
      if (!KNOWN_FLAGS.has(name)) return { error: `UNKNOWN_OPTION:${name}` };
      if (val === undefined || val === '') {
        return { error: `MISSING_OPTION_VALUE:${name}` };
      }
      flags[name] = val;
    } else {
      positionals.push(a);
    }
  }
  if (positionals.length !== 2) return { error: 'USAGE' };
  return {
    userId: positionals[0],
    connectionId: positionals[1],
    outDir: flags['--out-dir'] ?? 'export-out',
    keyringDir: flags['--keyring-dir'] ?? 'export-keyring',
    pnlConvention: flags['--pnl-convention'] ?? DECLARED_PNL_CONVENTION,
    pnlConventionProvenance: flags['--pnl-convention-provenance'] ?? '',
    brokerReportNetUsd: flags['--broker-report-net-usd'] ?? '',
    brokerReportGrossUsd: flags['--broker-report-gross-usd'] ?? '',
    brokerEvidenceJson: flags['--broker-evidence-json'] ?? '',
    requireFillEvidence: flags['--require-fill-evidence'] === 'true',
    cohortStart: flags['--cohort-start'] ?? '',
    cohortEnd: flags['--cohort-end'] ?? '',
    settlementCutoff: flags['--settlement-cutoff'] ?? '',
  };
}

// Convention governance: the declared production convention needs no
// provenance; an alternate convention must be named AND carry independent
// provenance. A forbidden name (the removed rebate inference) aborts.
function resolvePnlConvention(parsed) {
  const conv = parsed.pnlConvention;
  if (!Object.prototype.hasOwnProperty.call(PNL_CONVENTIONS, conv)) {
    return { error: `UNKNOWN_PNL_CONVENTION:${conv}` };
  }
  if (conv !== DECLARED_PNL_CONVENTION) {
    const p = String(parsed.pnlConventionProvenance ?? '').trim();
    if (p.length < 12) {
      return { error: `PNL_CONVENTION_PROVENANCE_REQUIRED:${conv}` };
    }
    return { convention: conv, provenance: p };
  }
  return { convention: conv,
           provenance: 'DECLARED_PRODUCTION: '
             + 'normalized-closed-trade interface + execution-read service' };
}

function parseEnvNumbers(parsed) {
  const out = {};
  for (const [key, flag] of [['netUsd', parsed.brokerReportNetUsd],
                             ['grossUsd', parsed.brokerReportGrossUsd]]) {
    if (flag === '' || flag === undefined || flag === null) continue;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(String(flag))) {
      return { error: `INVALID_NUMBER:${flag}` };
    }
    out[key] = Number(flag);
  }
  return { ok: true, report: out };
}

// Frozen cohort bounds (re-review #2): --cohort-start and --cohort-end are
// REQUIRED (from cohort-freeze.json); no moving settlement cutoff. Bounds
// are ISO-8601 UTC or epoch seconds; start < end;
// the settlement cutoff must not precede the cohort end.
function parseTimestampFlag(value, name) {
  const v = String(value ?? '').trim();
  if (!v) return { error: `MISSING_COHORT_BOUND:${name}` };
  let ms;
  if (/^\d{10,13}$/.test(v)) {
    ms = v.length === 13 ? Number(v) : Number(v) * 1000;
  } else {
    ms = Date.parse(v.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(v) ? v
      : `${v}Z`);
  }
  if (!Number.isFinite(ms)) return { error: `INVALID_TIMESTAMP:${name}:${v}` };
  return { ms };
}

function resolveCohort(parsed, nowMs = Date.now()) {
  const start = parseTimestampFlag(parsed.cohortStart, '--cohort-start');
  if (start.error) return start;
  const end = parseTimestampFlag(parsed.cohortEnd, '--cohort-end');
  if (end.error) return end;
  if (end.ms <= start.ms) {
    return { error: 'COHORT_END_NOT_AFTER_START' };
  }
  const cutoff = parseTimestampFlag(parsed.settlementCutoff, '--settlement-cutoff');
  if (cutoff.error) return cutoff;
  const cutoffMs = cutoff.ms;
  if (cutoffMs > nowMs) {
    return { error: 'SETTLEMENT_CUTOFF_IN_FUTURE' };
  }
  if (cutoffMs < end.ms) {
    return { error: 'SETTLEMENT_CUTOFF_BEFORE_COHORT_END' };
  }
  return { startMs: start.ms, endMs: end.ms, cutoffMs,
           startIso: new Date(start.ms).toISOString(),
           endIso: new Date(end.ms).toISOString(),
           cutoffIso: new Date(cutoffMs).toISOString() };
}

function requireArgs() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(
      `ARGS_ERROR(${parsed.error})\nUsage: node `
      + 'v1_signal_history_export.cjs <user-id> '
      + '<broker-connection-id> --cohort-start ISO --cohort-end ISO '
      + '--settlement-cutoff ISO '
      + '[--out-dir DIR] [--keyring-dir DIR] '
      + '[--pnl-convention NAME --pnl-convention-provenance TEXT] '
      + '[--broker-report-net-usd X --broker-report-gross-usd Y] '
      + '[--broker-evidence-json PRIVATE_FILE] '
      + '[--require-fill-evidence]  (bounds from cohort-freeze.json)',
    );
    process.exit(2);
  }
  const conv = resolvePnlConvention(parsed);
  if (conv.error) {
    console.error(`ARGS_ERROR(${conv.error})`);
    process.exit(2);
  }
  const nums = parseEnvNumbers(parsed);
  if (nums.error) {
    console.error(`ARGS_ERROR(${nums.error})`);
    process.exit(2);
  }
  const cohort = resolveCohort(parsed);
  if (cohort.error) {
    console.error(`ARGS_ERROR(${cohort.error})`);
    process.exit(2);
  }
  return { ...parsed, convention: conv.convention,
           conventionProvenance: conv.provenance,
           brokerReport: nums.report, cohort };
}

// Pure env-file parser (exported for tests). Handles whitespace around
// '=', single/double-quoted values (quotes stripped, inner whitespace
// preserved), blank lines, '#' comments and an optional 'export ' prefix;
// existing process.env values are never overridden.
function parseEnvFile(text, env = process.env) {
  let applied = 0;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val.length >= 2 && ((val[0] === '"' && val[val.length - 1] === '"')
        || (val[0] === "'" && val[val.length - 1] === "'"))) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    if (env[key] === undefined) {
      env[key] = val;
      applied += 1;
    }
  }
  return applied;
}

// ── path resolution (review finding 4) ────────────────────────────────
// This file lives at <repo>/apps/api/scripts/research/. The API env file
// is apps/api/.env (two levels up from research/) and the repository
// root is four levels up — located by MARKER, never by a hardcoded
// "../../.." (which resolved to apps/ and left repo-root paths
// unguarded).
function resolveApiEnvPath(researchDir) {
  // research -> scripts -> api
  return path.join(researchDir, '..', '..', '.env');
}

function resolveRepoRoot(researchDir) {
  let dir = fs.realpathSync(researchDir);
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

// A directory is repo-contained if it IS the repo root or lives under
// it — checked both lexically and through realpath (a symlinked parent
// pointing back into the repo is an escape attempt).
function isInsideRepo(absPath, repoRootReal) {
  return absPath === repoRootReal
    || absPath.startsWith(repoRootReal + path.sep);
}

// Private trusted parent (re-review): the directory in which the export
// leaf is created must already exist, be a directory owned by the current
// user and not writable by group/others (a shared /tmp-style directory
// is untrusted for private evidence). Returns the realpath of the parent.
function assertTrustedParent(kind, abs) {
  const parent = path.dirname(abs);
  let st;
  try {
    st = fs.statSync(parent);
  } catch {
    fail(`${kind}_PARENT_MISSING`, `${parent} (create the private parent `
      + 'directory first, mode 0700, owned by the operator)');
    return null;
  }
  if (!st.isDirectory()) fail(`${kind}_PARENT_NOT_DIR`, parent);
  if (process.getuid && st.uid !== process.getuid()) {
    fail(`${kind}_PARENT_NOT_OWNED`, parent);
  }
  if ((st.mode & 0o022) !== 0) {
    fail(`${kind}_PARENT_NOT_PRIVATE`, `${parent} is writable by group/others `
      + `(mode ${(st.mode & 0o777).toString(8)}) — private evidence must be `
      + 'exported under a 0700 operator-owned parent');
  }
  return fs.realpathSync(parent);
}

function assertSafeExportDir(kind, dirRaw, repoRootReal) {
  const abs = path.resolve(dirRaw);
  if (isInsideRepo(abs, repoRootReal)) {
    fail(`${kind}_DIR_INSIDE_REPO`, abs);
  }
  // Walk to the deepest existing ancestor; the realpath of the missing
  // tail must still resolve outside the repo (symlink escape).
  let probe = abs;
  const missing = [];
  while (!fs.existsSync(probe)) {
    missing.push(path.basename(probe));
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realAbs = missing.length
    ? path.resolve(fs.realpathSync(probe), ...missing.reverse())
    : fs.realpathSync(abs);
  if (isInsideRepo(realAbs, repoRootReal)) {
    fail(`${kind}_DIR_SYMLINK_ESCAPE`, `${abs} -> ${realAbs}`);
  }
  // The leaf's parent must be a private, operator-owned directory.
  assertTrustedParent(kind, abs);
  return { abs, realAbs };
}

function assertDisjointDirs(outAbs, keyAbs) {
  if (outAbs === keyAbs || outAbs.startsWith(keyAbs + path.sep)
      || keyAbs.startsWith(outAbs + path.sep)) {
    fail('KEYRING_OUT_OVERLAP', `${outAbs} vs ${keyAbs}`);
  }
}

// Exclusive creation (re-review): missing ancestors are created with mode
// 0700 at creation (never the umask default), the leaf directory is created
// exclusively with mode 0700 and chmod'ed explicitly; the realpath is
// returned and must be re-checked by the caller against the repo and the
// other directory.
function createExclusiveDir(kind, abs) {
  try {
    const parent = path.dirname(abs);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    fs.mkdirSync(abs, { mode: 0o700 });
  } catch (err) {
    if (err && (err.code === 'EEXIST' || err.code === 'EISDIR')) {
      fail(`${kind}_DIR_EXISTS`, `${abs} (same-day/previous export not `
        + 'overwritten — choose a fresh directory)');
    }
    throw err;
  }
  fs.chmodSync(abs, 0o700);
  const real = fs.realpathSync(abs);
  if (real !== path.join(fs.realpathSync(path.dirname(abs)),
    path.basename(abs))) {
    fail(`${kind}_DIR_UNEXPECTED_REALPATH`, real);
  }
  return real;
}

function writeNewRestricted(filePath, data) {
  // 'wx' = O_EXCL: fails with EEXIST rather than overwriting.
  fs.writeFileSync(filePath, data, { encoding: 'utf8', mode: 0o600,
    flag: 'wx' });
  fs.chmodSync(filePath, 0o600);
}

// Atomic completion marker (re-review): written to a temp file in the same
// directory, then renamed — the marker only ever appears complete. Its
// presence is the ONLY signal that the export finished; a consumer that
// finds CSV files without it must refuse them.
function writeAtomicRestricted(filePath, data) {
  // rename() REPLACES an existing target on POSIX — refuse explicitly so
  // frozen evidence is never overwritten.
  if (fs.existsSync(filePath)) {
    fail('SAME_DAY_OVERWRITE', `${filePath} already exists — frozen `
      + 'evidence is never overwritten; use a fresh --out-dir');
  }
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeNewRestricted(tmp, data);
    fs.renameSync(tmp, filePath);          // atomic on POSIX, same filesystem
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    if (err && err.code === 'EEXIST') {
      fail('SAME_DAY_OVERWRITE', `${filePath} already exists — frozen `
        + 'evidence is never overwritten; use a fresh --out-dir');
    }
    throw err;
  }
}

// Logs never carry DB error details (hosts, statements, constraint text):
// only an upper-case error code class or UNKNOWN survives.
function sanitizeError(err) {
  const code = err && err.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)
    ? code : 'UNKNOWN';
}

// Remove a partially written export directory (only regular files the
// exporter could have created) after a late failure, so no half-published
// artifact without its completion marker is left behind.
function removePartialDir(dirReal) {
  let names = [];
  try {
    names = fs.readdirSync(dirReal);
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(dirReal, n);
    try {
      if (fs.lstatSync(p).isFile()) fs.unlinkSync(p);
    } catch { /* best effort */ }
  }
  try { fs.rmdirSync(dirReal); } catch { /* best effort */ }
}

async function main() {
  const args = requireArgs();
  const {
    userId, connectionId, outDir, keyringDir, convention,
    conventionProvenance, brokerReport, requireFillEvidence, cohort, brokerEvidenceJson,
  } = args;
  if (!userId || !connectionId) fail('INVALID_SCOPE');

  const envPath = process.env.IREXPRO_API_ENV_PATH
    || resolveApiEnvPath(fs.realpathSync(__dirname));
  if (fs.existsSync(envPath)) {
    parseEnvFile(fs.readFileSync(envPath, 'utf8'));
  }

  // Refuse to write anywhere inside the repository work tree — exported
  // evidence must never be committed to GitHub. The root is found by
  // MARKER (pnpm-workspace.yaml) from this script's realpath; guards
  // cover lexical containment, symlink escapes and out/keyring overlap
  // (review finding 4).
  const repoRootReal = resolveRepoRoot(__dirname);
  if (!repoRootReal) fail('REPO_ROOT_NOT_FOUND',
    'pnpm-workspace.yaml marker not found above '
    + fs.realpathSync(__dirname));
  const outSafe = assertSafeExportDir('OUT', outDir, repoRootReal);
  const keySafe = assertSafeExportDir('KEYRING', keyringDir, repoRootReal);
  // Disjointness on BOTH the lexical and the resolved paths (review).
  assertDisjointDirs(outSafe.abs, keySafe.abs);
  assertDisjointDirs(outSafe.realAbs, keySafe.realAbs);

  // Optional private native evidence: never read from or publish in Git.
  // The original provider evidence must be independently obtained, not
  // generated from the application database. Only its digest and aggregate
  // comparison result leave this process.
  let privateReport = null;
  let privateReportDigest = null;
  if (brokerEvidenceJson) {
    let fd;
    try {
      const abs = path.resolve(brokerEvidenceJson);
      const resolved = fs.realpathSync(abs);
      if (isInsideRepo(abs, repoRootReal) || isInsideRepo(resolved, repoRootReal)) {
        throw new Error('PRIVATE_REPORT_INSIDE_REPO');
      }
      const parent = fs.statSync(path.dirname(resolved));
      if ((parent.mode & 0o077) !== 0 ||
          (process.getuid && parent.uid !== process.getuid())) throw new Error('UNTRUSTED_REPORT_PARENT');
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      const limit = 32 * 1024 * 1024;
      if (!st.isFile() || st.size <= 0 || st.size > limit || (st.mode & 0o077) !== 0 ||
          (process.getuid && st.uid !== process.getuid())) throw new Error('INVALID_PRIVATE_REPORT');
      const data = Buffer.alloc(st.size + 1);
      let n = 0;
      while (n < data.length) {
        const k = fs.readSync(fd, data, n, data.length - n, null);
        if (!k) break;
        n += k;
      }
      if (n !== st.size) throw new Error('REPORT_CHANGED_DURING_READ');
      const bytes = data.subarray(0,n);
      privateReportDigest = crypto.createHash('sha256').update(bytes).digest('hex');
      privateReport = JSON.parse(bytes.toString('utf8'));
    } catch { fail('PRIVATE_BROKER_EVIDENCE_INVALID'); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  const { Client } = require('pg');
  const client = new Client({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? 'irexpro',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME ?? 'irexpro_dev',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false }
      : undefined,
    connectionTimeoutMillis: 10000,
    statement_timeout: 120000,
  });

  await client.connect();
  try {
    // Database-enforced read-only at session level + one REPEATABLE READ
    // transaction so the scope check, schema probes and every data query
    // observe a single consistent snapshot (review finding 4).
    await client.query(SESSION_SETUP_SQL);
    await client.query(BEGIN_SQL);
    try {
      const scope = (await client.query(SCOPE_SQL, [userId, connectionId]))
        .rows[0];
      if (!scope) fail('SCOPE_NOT_FOUND',
        `no ${BROKER_ID}/${ACCOUNT_TYPE} connection for the given `
        + `owner/connection scope`);
      const snapshotAt = scope.snapshotAt;

      const tExists = async (table) => (await client.query(
        `SELECT to_regclass($1) IS NOT NULL AS ok`, [table])).rows[0].ok;
      const hasFillLedger = await tExists('trading.order_fill_evidence');
      const hasDecisions = await tExists('trading.m1_tactical_decisions');

      let identityDiag = [];
      try {
        identityDiag = (await client.query(IDENTITY_DIAG_SQL,
          [userId, connectionId])).rows;
      } catch { identityDiag = []; }

      const raw = (await client.query(
        tradesSql(hasFillLedger, hasDecisions),
        [userId, connectionId,
         new Date(cohort.startMs).toISOString(),
         new Date(cohort.endMs).toISOString(),
         new Date(cohort.cutoffMs).toISOString()],
      )).rows;
      const stats = validateRows(raw, {
        pnlConvention: convention, requireFillEvidence, cohort: {
          startMs: cohort.startMs, endMs: cohort.endMs,
          cutoffMs: cohort.cutoffMs,
        },
      });
      if (raw.length === 0) fail('EMPTY_EXPORT',
        'no closed champion trades in scope; identity diagnostics: '
        + JSON.stringify(identityDiag).slice(0, 800));
      // Independent broker-report reconciliation on the IDENTICAL selected
      // trade set (re-review #2): the operator supplies statement totals
      // for exactly this selection (frozen cohort bounds + selection
      // filter); application DB sums are the compared side, never the
      // report. Outside tolerance the export aborts.
      const brokerRecon = reconcileAggregate(stats.aggregateSelected,
        brokerReport);
      const independentMatch = privateReport ? require('./v2_broker_deal_match.cjs')
        .comparePrivateBrokerDeals({ rows: raw, report: privateReport, scope, cohort,
          semantics: (row) => pnlSemantics(row, convention) }) : null;
      if (independentMatch) independentMatch.sourceSha256 = privateReportDigest;

      // Pseudonymization: per-export salt kept ONLY in the keyring dir.
      const salt = crypto.randomBytes(32).toString('hex');
      const scopeFingerprint = crypto.createHash('sha256')
        .update(`${userId}:${connectionId}`).digest('hex').slice(0, 16);
      const saltFingerprint = crypto.createHash('sha256')
        .update(salt).digest('hex').slice(0, 16);
      const COLUMNS = module.exports.COLUMNS;
      const byInstrument = {};
      const byDirection = { BUY: 0, SELL: 0 };
      const lines = [COLUMNS.join(',')];
      const idMap = [];
      for (const r of raw) {
        const tradeRef = pseudonymize(salt, 'trade', r.tradeId);
        idMap.push({ tradeRef, tradeId: r.tradeId });
        byInstrument[r.instrument] = (byInstrument[r.instrument] ?? 0) + 1;
        byDirection[r.direction] += 1;
        // One applied convention per export (review): the row is VERIFIED
        // against it; realizedPnlGross carries the verified gross (never
        // the raw realised_pnl under an unverified convention) and the
        // paired-cohort decision is exported per row by name.
        const sem = pnlSemantics(r, convention);
        const impliedGross = priceImpliedGrossPnl(r);
        const exc = pathExcursionStatus(r, sem);
        const mfeMaePresent = num(r.maxFavorablePnl) !== null
          || num(r.maxAdversePnl) !== null;
        const evEntry = evidenceStatus(r, 'entry');
        const evExit = evidenceStatus(r, 'exit');
        const elig = cohortEligibility(r, sem, evEntry, evExit,
          requireFillEvidence);
        const out = {
          tradeRef,
          instrument: r.instrument,
          direction: r.direction,
          openedAt: iso(r.openedAt),
          closedAt: iso(r.closedAt),
          accountCurrency: r.accountCurrency ?? '',
          entryPrice: r.fillPrice,
          exitPrice: r.exitPrice,
          lotSize: r.lotSize,
          realizedPnlGross: sem.gross ?? '',
          realisedPnlSemantics: sem.semantics,
          grossReconciliation: sem.grossReconciliation,
          commission: r.commission ?? '',
          swap: r.swap ?? '',
          netPnlUsd: sem.net ?? '',
          priceImpliedGrossPnlUsd: impliedGross ?? '',
          pnlComposition: sem.composition,
          pairedCohortEligible: elig.eligible ? 'true' : 'false',
          cohortExclusionReason: elig.reason,
          maxFavorablePnl: r.maxFavorablePnl ?? '',
          maxAdversePnl: r.maxAdversePnl ?? '',
          mfeMaeSource: mfeMaePresent
            ? (exc.supported === true ? 'ENGINE_PATH_OBSERVATION'
              : `UNSUPPORTED_${exc.reason}`) : '',
          pathObservationCount: r.pathObservationCount ?? '',
          pathLastObservedAt: r.pathLastObservedAt
            ? iso(r.pathLastObservedAt) : '',
          closeReason: r.closeReason ?? '',
          stopLoss: r.stopLoss ?? '',
          takeProfit: r.takeProfit ?? '',
          trailingStopPips: r.trailingStopPips ?? '',
          entryEvidenceFills: r.entryEvidenceFills ?? '',
          entryEvidenceQtyLots: r.entryEvidenceQtyLots ?? '',
          entryEvidenceVwap: r.entryEvidenceVwap ?? '',
          entryEvidenceStatus: evEntry,
          exitEvidenceFills: r.exitEvidenceFills ?? '',
          exitEvidenceQtyLots: r.exitEvidenceQtyLots ?? '',
          exitEvidenceVwap: r.exitEvidenceVwap ?? '',
          exitEvidenceStatus: evExit,
          signalSource: r.signalSource ?? '',
          externalProviderCode: r.externalProviderCode ?? '',
          executionAuthorityPath: r.executionAuthorityPath ?? '',
          strategyRoute: r.strategyRoute ?? '',
          decisionPolicyVersion: r.decisionPolicyVersion ?? '',
          modelVersion: r.modelVersion ?? '',
          timeframe: r.timeframe ?? '',
          preEntryDecisionRoute: r.preEntryDecisionRoute ?? '',
          preEntryDecisionAt: r.preEntryDecisionAt
            ? iso(r.preEntryDecisionAt) : '',
          preEntryDecisionLink: r.preEntryDecisionLink ?? '',
        };
        lines.push(COLUMNS.map((c) => esc(out[c])).join(','));
      }
      const csv = `${lines.join('\n')}\n`;
      const csvSha256 = crypto.createHash('sha256').update(csv, 'utf8')
        .digest('hex');

      // ── publish (re-review): KEYRING FIRST, then CSV/manifest/sidecar, and
      // the atomic completion marker LAST. No CSV exists before the keyring
      // that can re-identify it; a consumer refuses CSVs without the marker.
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const base = `v1_demo_trade_history_${stamp}`;
      const generatedAt = new Date().toISOString();
      const writeArtifact = (p, data) => {
        try {
          writeNewRestricted(p, data);
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            fail('SAME_DAY_OVERWRITE', `${p} already exists — frozen `
              + 'evidence is never overwritten; use a fresh --out-dir');
          }
          throw err;
        }
      };
      let keyDirReal;
      try {
        keyDirReal = createExclusiveDir('KEYRING', keySafe.abs);
      } catch (err) {
        fail('KEYRING_DIR_CREATE_FAILED', sanitizeError(err));
      }
      if (isInsideRepo(keyDirReal, repoRootReal)) {
        fail('KEYRING_DIR_SYMLINK_ESCAPE', keyDirReal);
      }
      assertTrustedParent('KEYRING', keyDirReal);
      writeArtifact(path.join(keyDirReal, 'pseudonym.key'), `${salt}\n`);
      writeArtifact(path.join(keyDirReal, 'pseudonym-map.json'),
        `${JSON.stringify({ scopeFingerprint, saltFingerprint,
                            generatedAt, map: idMap },
                          null, 2)}\n`);

      let outDirReal;
      try {
        outDirReal = createExclusiveDir('OUT', outSafe.abs);
      } catch (err) {
        fail('OUT_DIR_CREATE_FAILED', sanitizeError(err));
      }
      if (isInsideRepo(outDirReal, repoRootReal)) {
        fail('OUT_DIR_SYMLINK_ESCAPE', outDirReal);
      }
      // Post-creation containment + disjointness on the RESOLVED paths.
      assertTrustedParent('OUT', outDirReal);
      assertDisjointDirs(outDirReal, keyDirReal);
      const csvPath = path.join(outDirReal, `${base}.csv`);
      const manifestPath = path.join(outDirReal, `${base}.manifest.json`);
      const sidecarPath = path.join(outDirReal, `${base}.sha256`);
      const completePath = path.join(outDirReal, `${base}.complete.json`);

      try {
        writeArtifact(csvPath, csv);

        const manifest = {
          artifact: 'v1-demo-trade-history-export',
          schemaVersion: SCHEMA_VERSION,
          purpose: 'SIG-TM2 research replay of the V1 Champion ACTUAL DEMO '
            + 'entries (Amendment #2: actual Pepperstone cTrader DEMO '
            + 'outcomes, not paper-broker continuation signals)',
          engine: ACTIVE_ENGINE,
          scope: {
            ownerFingerprint: scopeFingerprint,
            brokerConnectionFingerprint: scopeFingerprint,
            brokerId: scope.brokerId,
            accountType: scope.accountType,
            connectionStatus: scope.connectionStatus ?? null,
            authorizationStatus: scope.authorizationStatus ?? null,
            snapshotAt: iso(snapshotAt),
          },
          selection: "status='CLOSED' AND realised_pnl/fill_price/exit_price/"
            + "closed_at NOT NULL AND ti.status='EXECUTED' AND "
            + "(signal_source='EXTERNAL_PROVIDER' AND "
            + `external_provider_code='${ACTIVE_ENGINE}' OR `
            + "multimodel_execution_authority_path='PRIMARY_PLAN_B') "
            + "AND opened_at/cohort bounds below (frozen cohort enforced "
            + "in SQL and re-checked per row)",
          frozenCohort: {
            entryStartUtc: cohort.startIso,
            entryEndUtc: cohort.endIso,
            settlementCutoffUtc: cohort.cutoffIso,
            source: 'cohort-freeze.json (derived from the corpus vintage '
              + 'before any performance result; Amendment #4 §6)',
            rule: 'trades with opened_at in [entryStart, entryEnd] AND '
              + 'closed_at <= settlementCutoff are selected; entries '
              + 'outside the frozen window are never exported',
          },
          rows: stats.rows,
          firstOpenedAt: iso(raw[0].openedAt),
          lastOpenedAt: iso(raw[raw.length - 1].openedAt),
          byInstrument,
          byDirection,
          columns: COLUMNS,
          accountCurrency: ACCOUNT_CURRENCY,
          pnlConvention: {
            applied: convention,
            provenance: conventionProvenance,
            declared: PNL_CONVENTIONS[DECLARED_PNL_CONVENTION].label,
            verifiedPerRow: 'realisedPnlSemantics column — each row is '
              + 'reconciled against the price-implied gross under the ONE '
              + 'applied convention; realizedPnlGross carries the verified '
              + 'gross (blank when unverified). No convention is inferred by '
              + 'nearest fit; a positive commission is never treated as a '
              + 'rebate. Rows failing the convention are CONVENTION_MISMATCH.',
            rowsWhereAlternateConventionAlsoFits: stats.altConventionAlsoFits,
            distribution: stats.pnlSemantics,
          },
          pairedCohort: {
            policy: 'eligible iff the applied P&L convention is verified '
              + '(grossReconciliation=MATCH), signed costs are complete '
              + '(a net is required), an actual lot size exists (no 0.1-lot '
              + 'fallback anywhere) and neither fill side conflicts; absent '
              + 'ledger evidence is allowed but counted' + (requireFillEvidence
                ? ' (--require-fill-evidence: absent evidence excludes)' : ''),
            eligible: stats.cohort.eligible,
            excluded: stats.cohort.excluded,
            exclusionReasons: stats.cohort.exclusionReasons,
            evidenceAbsentEligible: stats.cohort.evidenceAbsentEligible,
            denominator: 'ALL export rows (validation.rows); the replay must '
              + 'report eligibility and data-coverage exclusions against this '
              + 'same denominator',
          },
          aggregateSelectedRows: {
            ...stats.aggregateSelected,
            recordedGross: Number(stats.aggregateSelected.recordedGross.toFixed(6)),
            commission: Number(stats.aggregateSelected.commission.toFixed(6)),
            swap: Number(stats.aggregateSelected.swap.toFixed(6)),
            recordedNet: Number(stats.aggregateSelected.recordedNet.toFixed(6)),
            basis: 'RECORDED economics of every selected row under the '
              + 'applied convention — the identical trade set the broker '
              + 'report must cover; NOT the paired-cohort aggregate',
          },
          aggregatePairedCohort: {
            ...stats.aggregate,
            gross: Number(stats.aggregate.gross.toFixed(6)),
            commission: Number(stats.aggregate.commission.toFixed(6)),
            swap: Number(stats.aggregate.swap.toFixed(6)),
            net: Number(stats.aggregate.net.toFixed(6)),
          },
          brokerReportReconciliation: brokerRecon,
          privateBrokerEvidenceComparison: independentMatch,
          certifiedPairedClaim: certifyPairedClaim(stats, brokerRecon, independentMatch),
          fillEvidence: {
            quantityUnit: FILL_QTY_UNIT,
            status: stats.evidenceStatus,
            defects: stats.evidenceDefects,
            absentNote: 'absent ledger evidence (no PROVIDER_DEAL rows for '
              + 'the side) is reported separately from conflicts: eligible '
              + 'rows with absent evidence are counted in '
              + 'pairedCohort.evidenceAbsentEligible and never conflated '
              + 'with MISMATCH defects',
            absentEligibleCount: stats.cohort.evidenceAbsentEligible,
            rule: 'production fill quantities are stored IN LOTS '
              + '(order-fill-evidence.quantity, numeric 10,4; '
              + 'reconciliation assigns lotSize directly). OK requires the '
              + `complete ledger quantity to equal trades.lot_size within `
              + `${FILL_QTY_ABS_TOL_LOTS} lots (storage scale) AND the VWAP `
              + 'within 2 pips of the recorded price. The price-implied '
              + 'P&L conversion (lots x 100,000 units) is separate.',
          },
          mfeMae: {
            present: stats.mfeMaePresent,
            supported: stats.mfeMaeSupported,
            unsupported: stats.mfeMaeUnsupported,
            unsupportedReasons: stats.mfeMaeUnsupportedReasons,
          },
          validation: stats,
          evidenceLedger: hasFillLedger,
          decisionHistoryAvailable: hasDecisions,
          decisionLinkage: hasDecisions ? {
            INTENT_LINKED: 'exact provenance: m1_tactical_decisions.'
              + 'trade_intent_id = trades.trade_intent_id AND instrument '
              + '+ direction match',
            CONTEXTUAL_5M: 'temporal proximity ONLY (same instrument + '
              + `direction, no intent of its own, within `
              + `${PRE_ENTRY_DECISION_MAX_LAG_S} s before the entry) — `
              + 'NOT causal attribution',
            ordering: 'CASE priority (exact before contextual) then '
              + 'evaluated_at DESC; NULL intents never sort first',
            counts: stats.decisionLinkCounts,
          } : null,
          identityDiagnostics: identityDiag,
          pseudonymization: {
            scheme: 'HMAC-SHA256(trade:<id>) truncated 16 hex, prefixed T-',
            saltFingerprint,
            saltLocation: 'operator keyring ONLY (never exported)',
            keyringEstablishedBeforePublish: true,
          },
          csv: path.basename(csvPath),
          csvSha256,
          csvBytes: Buffer.byteLength(csv, 'utf8'),
          completionMarker: path.basename(completePath),
          generatedAt,
          readOnly: true,
          note: 'Frozen export for the research-only TM2 replay. Never feeds '
            + 'execution, orders or production decisions. Copy the CSV, '
            + 'manifest, .sha256 sidecar AND .complete.json marker to the '
            + 'research sandbox; keep the keyring directory on the '
            + 'operator host. Consumers must refuse CSVs whose completion '
            + 'marker is missing or whose hashes do not match.',
        };
        writeArtifact(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

        const manifestSha256 = crypto.createHash('sha256')
          .update(fs.readFileSync(manifestPath)).digest('hex');
        writeArtifact(sidecarPath,
          `${csvSha256}  ${path.basename(csvPath)}\n`
          + `${manifestSha256}  ${path.basename(manifestPath)}\n`);
        const sidecarSha256 = crypto.createHash('sha256')
          .update(fs.readFileSync(sidecarPath)).digest('hex');

        // Re-verify EVERY written artifact against its recorded hash before
        // the completion marker is allowed to exist.
        const shaOfFile = (p) => crypto.createHash('sha256')
          .update(fs.readFileSync(p)).digest('hex');
        if (shaOfFile(csvPath) !== csvSha256
            || shaOfFile(manifestPath) !== manifestSha256
            || shaOfFile(sidecarPath) !== sidecarSha256) {
          throw Object.assign(new Error('SHA256_REVERIFY_FAILED'),
            { code: 'SHA256_REVERIFY_FAILED' });
        }

        // Atomic completion marker — LAST; its presence is the only proof
        // of a complete export.
        writeAtomicRestricted(completePath, `${JSON.stringify({
          artifact: 'v1-demo-trade-history-export-completion',
          complete: true,
          schemaVersion: SCHEMA_VERSION,
          csv: path.basename(csvPath), csvSha256,
          manifest: path.basename(manifestPath), manifestSha256,
          sidecar: path.basename(sidecarPath), sidecarSha256,
          rows: stats.rows,
          pairedCohortEligible: stats.cohort.eligible,
          keyringSaltFingerprint: saltFingerprint,
          generatedAt,
        }, null, 2)}\n`);
      } catch (err) {
        // Never leave a half-published export without its marker.
        removePartialDir(outDirReal);
        if (err && err.code === 'SHA256_REVERIFY_FAILED') {
          fail('SHA256_REVERIFY_FAILED', csvPath);
        }
        throw err;
      }

      console.log(`exported ${stats.rows} DEMO trades -> ${csvPath}`);
      console.log(`manifest -> ${manifestPath}`);
      console.log(`sha256 sidecar -> ${sidecarPath} (csv ${csvSha256})`);
      console.log(`completion marker (atomic, written last) -> ${completePath}`);
      console.log(`keyring (KEEP ON OPERATOR HOST) -> ${keyDirReal}`);
      console.log('copy the CSV + manifest + .sha256 sidecar + .complete.json '
        + 'marker to /home/z/my-project/data/v1-demo-trade-history/ in the '
        + 'research sandbox; NEVER copy the keyring');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => fail('EXPORT_ERROR', sanitizeError(err)));
}
