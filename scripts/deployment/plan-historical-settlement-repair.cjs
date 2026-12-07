#!/usr/bin/env node
"use strict";

// Read-only producer for the historical NULL-only DEMO settlement plan.
// Never executes a broker order, never writes a database row, never prints
// account identifiers, credentials or monetary values. The plan file is
// written to a private directory and must be consumed immediately (within
// sixty seconds) by the independently reviewed maintenance orchestrator,
// which binds the fence-owned approval and the transactional repair.
//
// Environment:
//   IREXPRO_SETTLEMENT_PLAN_DIR  absolute owner-only directory for the plan
//   STAGING_ROOT                 repository root (default: parent of scripts/)
//
// Targets: CLOSED DEMO trades with ALL FOUR economics NULL, a retained
// RECONCILIATION_PENDING order, and recovered native position/order ids.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
// Works from BOTH layouts: repository checkout (scripts/deployment) and the
// authenticated hosted runtime (api/maintenance). Private configuration is
// never packaged; it comes from IREXPRO_PRIVATE_CONFIG or the checkout .env.
const maintenancePaths = require("./maintenance-runtime-paths.cjs");
const {
  credentialDecryptBundle,
  linkedPositionHint,
  positionScopedProofCandidate,
  requiresCompleteOpeningDealProof,
} = require("./historical-settlement-planner-contract.cjs");

const apiRoot = maintenancePaths.resolveApiRoot(process.env);
const req = createRequire(path.join(apiRoot, "package.json"));

const receiptDir = process.env.IREXPRO_SETTLEMENT_PLAN_DIR;
if (
  !receiptDir ||
  !path.isAbsolute(receiptDir) ||
  !fs.statSync(receiptDir).isDirectory() ||
  (fs.statSync(receiptDir).mode & 0o077) !== 0
)
  throw Error("PRIVATE_PLAN_DIRECTORY_REQUIRED");

const e = maintenancePaths.loadPrivateEnvironment(apiRoot, process.env);
const { Client } = req("pg");
const { ConfigService } = req("@nestjs/config");
const dist = (p) => req(path.join(apiRoot, "dist/" + p));
const { CredentialEncryptionService } = dist(
  "modules/broker/services/credential-encryption.service",
);
const { CTraderClientService } = dist(
  "modules/broker/adapters/ctrader/ctrader-client.service",
);
const { CTraderAdapter } = dist(
  "modules/broker/adapters/ctrader/ctrader.adapter",
);
const { BrokerMode } = dist(
  "modules/broker/interfaces/broker-adapter.interface",
);
const { CTRADER_PAYLOAD_TYPE, wirePriceToDecimalString } = dist(
  "modules/broker/adapters/ctrader/ctrader-message-types",
);
const { readDemoPositionHistory } = dist(
  "modules/broker/adapters/ctrader/ctrader-position-history",
);
const { inspectHistoricalPositionSettlement } = dist(
  "modules/broker/adapters/ctrader/ctrader-historical-position-settlement",
);
const {
  validateHistoricalSettlementPlan,
  historicalSettlementHash,
  resolveHistoricalSettlementPositionIdentity,
} = dist(
  "modules/broker/adapters/ctrader/ctrader-historical-settlement-repair",
);
const { ExactDecimal } = dist("common/utils/exact-decimal");

const eq = (a, b) => {
  try {
    return ExactDecimal.parse(String(a)).eq(ExactDecimal.parse(String(b)));
  } catch {
    return false;
  }
};
const positiveInt = (v) => Number.isSafeInteger(Number(v)) && Number(v) > 0;

function code(error) {
  return String(error?.message ?? error)
    .split("\n")[0]
    .slice(0, 200);
}

(async () => {
  // Declared BEFORE the try block: the finally handler scrubs broker
  // credentials and disconnects adapters even when the read-only cohort
  // query refuses early (an out-of-scope reference previously masked the
  // honest refusal with a ReferenceError).
  const connections = new Map();
  const db = new Client({
    host: e.DB_HOST,
    port: +e.DB_PORT,
    database: e.DB_NAME,
    user: e.DB_USER,
    password: e.DB_PASSWORD,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  });
  await db.connect();
  try {
    // Read-only, repeatable snapshot of the NULL-only settlement cohort.
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const targets = (
      await db.query(`
        SELECT t.id::text trade_id, t.user_id::text, t.broker_connection_id::text,
               t.account_currency, t.instrument, t.direction, t.lot_size::text,
               t.fill_price::text,
               floor(extract(epoch FROM t.opened_at)*1000)::bigint local_opened_at,
               floor(extract(epoch FROM t.closed_at)*1000)::bigint local_closed_at,
               t.external_position_id, t.external_order_id,
               ARRAY(SELECT DISTINCT o.provider_position_id
                 FROM trading.orders o
                 WHERE o.trade_id=t.id AND o.user_id=t.user_id
                   AND o.broker_connection_id=t.broker_connection_id
                   AND o.status IN ('FILLED', 'RECONCILIATION_PENDING')
                   AND o.provider_position_id IS NOT NULL
                 ORDER BY o.provider_position_id) AS linked_position_hints,
               b.id::text connection_id, b.xmin::text account_version, b.account_id,
               b.broker_id, b.encrypted_credentials, b.credential_iv, b.credential_tag,
               b.encryption_key_id
        FROM trading.trades t
        JOIN broker.broker_connections b
          ON b.id=t.broker_connection_id AND b.user_id=t.user_id
         AND b.account_type='DEMO' AND b.broker_id IN ('ctrader','pepperstone-ctrader')
         AND b.status='CONNECTED' AND b.deleted_at IS NULL
        WHERE t.status='CLOSED' AND t.exit_price IS NULL AND t.realised_pnl IS NULL
          AND t.commission IS NULL AND t.swap IS NULL
          AND (t.external_position_id ~ '^[1-9][0-9]*$'
                OR t.external_position_id IS NULL)
          AND t.external_order_id ~ '^[1-9][0-9]*$'
          AND EXISTS (SELECT 1 FROM trading.orders o
                WHERE o.trade_id=t.id AND o.user_id=t.user_id
                  AND o.broker_connection_id=t.broker_connection_id
                  AND o.status='RECONCILIATION_PENDING')
        ORDER BY t.closed_at`)
    ).rows;
    if (targets.length === 0 || targets.length > 20)
      throw Error("SETTLEMENT_COHORT_OUT_OF_RANGE");
    const rows = [];
    for (const target of targets) {
      if (!connections.has(target.connection_id)) {
        connections.set(target.connection_id, {
          client: null,
          adapter: null,
          creds: null,
        });
      }
      const state = connections.get(target.connection_id);
      try {
        if (!state.client) {
          const cfg = new ConfigService({
            BROKER_ENCRYPTION_KEY: e.BROKER_ENCRYPTION_KEY,
            broker: {
              ctraderClientId: e.CTRADER_CLIENT_ID,
              ctraderClientSecret: e.CTRADER_CLIENT_SECRET,
            },
          });
          const encryption = new CredentialEncryptionService(cfg);
          // EncryptedCredentialBundle contract (ciphertext/iv/tag/keyId),
          // exactly as the working native DEMO reconciliation planner maps
          // it — the inherited encryptedCredentials/authTag mapping failed
          // closed with DECRYPTION_FAILED for every target.
          state.creds = encryption.decrypt(credentialDecryptBundle(target));
          state.client = new CTraderClientService(cfg);
          state.adapter = new CTraderAdapter(state.client, target.broker_id);
          state.adapter.setMode(BrokerMode.DEMO);
          const acc = await state.adapter.connect(state.creds);
          if (
            !acc.success ||
            String(acc.accountId) !== String(target.account_id)
          )
            throw Error("ACCOUNT_SCOPE");
        }
        const reconcile = await state.adapter.fetchReconcile(
          state.adapter.requireCurrentSession(),
        );
        if (reconcile.positions.length || reconcile.orders.length)
          throw Error("FINAL_DEMO_EXPOSURE_PRESENT");
        const now = Date.now();
        // Two fail-closed identity paths, decided by the pure contract
        // (requiresCompleteOpeningDealProof): a retained local position id
        // NEVER issues the previously refused complete opening-deal history
        // request (its opening evidence comes from the strictly
        // position-scoped authenticated pages below), and a missing local
        // position id proves the candidate FIRST from those same strictly
        // position-scoped pages — only an unproven candidate ever reaches
        // the broad complete-page proof. A position id is never guessed or
        // operator-asserted.
        const localPositionId =
          target.external_position_id &&
          /^[1-9][0-9]*$/.test(target.external_position_id)
            ? target.external_position_id
            : null;
        // Missing local position id (2026-12 historical exceptions): the
        // retained reference is only a CANDIDATE, never trusted identity.
        // Round 2 (legacy NULL-position reference): for EVERY
        // missing-position-id target the strictly position-scoped identity
        // proof runs FIRST — the candidate is validated from the position's
        // OWN authenticated pages (DealListByPositionId /
        // OrderListByPositionId), so the previously refused broad complete
        // opening-deal history request is NEVER issued for a proven
        // candidate. Without a linked order hint, an unproven legacy
        // reference retains its existing fallback contract. A supplied
        // linked hint must instead prove its exact identity or refuse.
        // A position id is never guessed or operator-asserted.
        const linkedHint = linkedPositionHint(
          localPositionId,
          target.linked_position_hints,
        );
        let positionScopedProof = null;
        if (!localPositionId) {
          positionScopedProof = await state.adapter.proveDemoPositionScopedIdentity(
            {
              reference: linkedHint ?? String(target.external_order_id),
              instrument: target.instrument,
              direction: target.direction === "BUY" ? "BUY" : "SELL",
              lotSize: String(target.lot_size),
              fillPrice: String(target.fill_price),
              openedAt: new Date(Number(target.local_opened_at)),
            },
          );
        }
        // A linked order reference must be proven independently and agree
        // with the scoped native position. Never coalesce it as trusted local
        // identity or silently fall back when retained evidence conflicts.
        if (
          !localPositionId && linkedHint &&
          (!positionScopedProofCandidate(positionScopedProof) ||
            String(positionScopedProof.positionId) !== linkedHint)
        ) throw Error("LINKED_POSITION_HINT_UNPROVEN");
        let provenPositionId = null;
        if (requiresCompleteOpeningDealProof(localPositionId, positionScopedProof)) {
          const recovered = await state.adapter.getDemoOpeningPositionRef({
            reference: String(target.external_order_id),
            instrument: target.instrument,
            direction: target.direction === "BUY" ? "BUY" : "SELL",
            lotSize: String(target.lot_size),
            fillPrice: String(target.fill_price),
            openedAt: new Date(Number(target.local_opened_at)),
          });
          if (!recovered || !/^[1-9][0-9]*$/.test(recovered))
            throw Error("OPENING_POSITION_ID_UNPROVEN");
          provenPositionId = Number(recovered);
        }
        const scope = {
          accountId: Number(target.account_id),
          positionId: localPositionId
            ? Number(localPositionId)
            : positionScopedProof
              ? positionScopedProof.positionId
              : provenPositionId,
          fromTimestamp: Number(target.local_opened_at) - 60000,
          toTimestamp: now,
        };
        const history = await readDemoPositionHistory(
          (env, payloadType, payload) =>
            state.client.request(env, payloadType, payload, 10000),
          scope,
        );
        const entry = history.deals.find((d) => d.closePositionDetail == null);
        const openingOrder = entry
          ? history.orders.find(
              (o) => Number(o.orderId) === Number(entry.orderId),
            )
          : null;
        if (!entry || !openingOrder) throw Error("OPENING_EVIDENCE_INCOMPLETE");
        // The resolver cross-checks the adapter's position-scoped proof
        // against the planner's OWN independent scoped read on BOTH native
        // ids (position id and opening order id); two sources of truth can
        // never disagree — a disagreement refuses the target.
        const identity = resolveHistoricalSettlementPositionIdentity({
          localPositionId,
          localOpeningReference: target.external_order_id,
          provenPositionId,
          nativeEntryOrderId: Number(entry.orderId),
          positionScopedProof,
        });
        if (!identity.resolved) throw Error(identity.reason);
        const entryPrice = wirePriceToDecimalString(entry.executionPrice);
        if (!eq(entryPrice, target.fill_price))
          throw Error("ENTRY_PRICE_UNPROVEN");
        const anchor = {
          positionId: identity.positionId,
          openingOrderId: identity.openingOrderId,
          symbolId: Number(openingOrder.tradeData?.symbolId),
          openingSide: Number(entry.tradeSide),
          volumeCents: Number(entry.volume),
          entryPrice,
          observedAt: now,
          localClosedAt: Number(target.local_closed_at),
          economics: {
            exitPrice: null,
            realisedPnl: null,
            commission: null,
            swap: null,
          },
        };
        if (
          !positiveInt(anchor.positionId) ||
          !positiveInt(anchor.openingOrderId) ||
          !positiveInt(anchor.symbolId) ||
          !positiveInt(anchor.volumeCents) ||
          ![1, 2].includes(anchor.openingSide)
        )
          throw Error("ANCHOR_INCOMPLETE");
        // Round 2: per-target settlement economics proof from the SAME
        // scoped pages, BEFORE any plan row is accepted — matched single
        // full close, per-deal commission split summing exactly to the
        // position total, zero conversion fee, and the local economics
        // genuinely missing (NULL-only). Nothing weaker can produce a plan
        // row; the validator re-proves the same economics on the written
        // plan pages later.
        const economics = inspectHistoricalPositionSettlement(
          anchor,
          history.deals,
          history.orders,
        );
        if (
          !economics.matched ||
          economics.closeKind === "OTHER" ||
          economics.missing.length !== 4 ||
          economics.conflicting.length !== 0 ||
          !eq(economics.conversionFee, "0")
        )
          throw Error("SETTLEMENT_ECONOMICS_UNPROVEN");
        rows.push({
          tradeId: target.trade_id,
          tradeVersion: (
            await db.query(
              "SELECT xmin::text v FROM trading.trades WHERE id=$1",
              [target.trade_id],
            )
          ).rows[0].v,
          connectionId: target.connection_id,
          accountVersion: target.account_version,
          accountId: String(target.account_id),
          currency: target.account_currency,
          instrument: target.instrument,
          providerInstrument: target.instrument,
          symbolLotSizeCents:
            Number(entry.volume) === Number(target.lot_size) * 10000000
              ? 10000000
              : Math.round(Number(entry.volume) / Number(target.lot_size)),
          snapshotAt: now,
          openPositions: 0,
          workingOrders: 0,
          anchor,
          localOpenedAt: Number(target.local_opened_at),
          historyFrom: scope.fromTimestamp,
          historyTo: now,
          dealPage: {
            payloadType: CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_RES,
            payload: {
              ctidTraderAccountId: scope.accountId,
              hasMore: false,
              deal: history.deals,
            },
          },
          orderPage: {
            payloadType: CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_RES,
            payload: {
              ctidTraderAccountId: scope.accountId,
              hasMore: false,
              order: history.orders,
            },
          },
        });
      } catch (err) {
        throw Error("TARGET_FAILED:" + code(err));
      }
    }
    await db.query("ROLLBACK");
    const plan = {
      schema: 1,
      ownerId: targets[0].user_id,
      completedAt: Date.now(),
      rows,
    };
    // Fail closed against the real validator before writing anything.
    const selfCheck = {
      ownerId: plan.ownerId,
      receiptHash: historicalSettlementHash(plan),
      count: rows.length,
      revision: "1",
      token: crypto.randomUUID(),
    };
    validateHistoricalSettlementPlan(plan, selfCheck);
    const file = path.join(
      receiptDir,
      "historical-settlement-plan-" + Date.now() + ".json",
    );
    fs.writeFileSync(file, JSON.stringify(plan, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    console.log(
      "PRIVATE_SETTLEMENT_PLAN_SAVED",
      JSON.stringify({
        settlements: rows.length,
        noProductionMutation: true,
        planDigest: selfCheck.receiptHash,
        filename: path.basename(file),
      }),
    );
  } finally {
    for (const state of connections.values()) {
      if (state?.creds)
        for (const k of Object.keys(state.creds)) state.creds[k] = null;
      try {
        await state?.adapter?.disconnect();
      } catch {}
      try {
        await state?.client?.onModuleDestroy();
      } catch {}
    }
    await db.end();
  }
})().catch((err) => {
  console.log("READ_ONLY_SETTLEMENT_PLAN_FAILURE", code(err));
  process.exitCode = 1;
});
