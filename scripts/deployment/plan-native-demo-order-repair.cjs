#!/usr/bin/env node
"use strict";
// Read-only maintenance plan. Never executes a broker order or changes a
// database row. Actual account identifiers and receipts remain private.
// Require a fresh, separately reviewed accounting transaction before apply.
const fs = require("fs"),
  path = require("path"),
  { createRequire } = require("module");
// Works from BOTH layouts: repository checkout (scripts/deployment) and the
// authenticated hosted runtime (api/maintenance). Private configuration is
// never packaged; it comes from IREXPRO_PRIVATE_CONFIG or the checkout .env.
const maintenancePaths = require("./maintenance-runtime-paths.cjs");
const root = maintenancePaths.resolveApiRoot(process.env),
  req = createRequire(path.join(root, "package.json"));
const crypto = require("node:crypto");
const receiptDir = process.env.IREXPRO_DEMO_PLAN_DIR;
if (
  !receiptDir ||
  !path.isAbsolute(receiptDir) ||
  !fs.statSync(receiptDir).isDirectory() ||
  (fs.statSync(receiptDir).mode & 0o077) !== 0
)
  throw Error("PRIVATE_RECEIPT_DIRECTORY_REQUIRED");
if (process.argv.slice(2).length) throw Error("READ_ONLY_PLAN_ONLY");
const e = maintenancePaths.loadPrivateEnvironment(root, process.env),
  { Client } = req("pg"),
  { ConfigService } = req("@nestjs/config");
const dist = (p) => req("./dist/" + p);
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
const {
  CTRADER_PAYLOAD_TYPE,
  volumeCentsToLotString,
  wirePriceToDecimalString,
  moneyToDecimalString,
} = dist("modules/broker/adapters/ctrader/ctrader-message-types");
const { ExactDecimal } = dist("common/utils/exact-decimal");
const { proveAgedCtraderDemoClosedOrderFill } = dist(
  "modules/execution/reconciliation/closed-demo-order-deal-proof",
);
const eq = (a, b) => {
  try {
    return ExactDecimal.parse(String(a)).eq(ExactDecimal.parse(String(b)));
  } catch {
    return false;
  }
};
const posInt = (x) => Number.isSafeInteger(x) && x > 0;
const norm = (x) =>
  /^[A-Za-z]{3}\/?[A-Za-z]{3}$/.test(String(x))
    ? String(x).replace("/", "").toUpperCase()
    : String(x);
const date = (x) => (x == null ? null : new Date(x));
// Health/balance refreshes change xmin even when the authenticated account
// and encrypted credential generation are unchanged. Bind the exact security
// and authorization fields; the full account xmin is diagnostic only.
// The digest and all account references stay in the private plan.
const accountIdentityFields = [
  "id",
  "user_id",
  "broker_id",
  "account_id",
  "account_currency",
  "account_type",
  "provider_broker_identity",
  "credential_generation",
  "credential_status",
  "authorization_status",
  "status",
  "deleted_at",
  "encrypted_credentials",
  "credential_iv",
  "credential_tag",
  "encryption_key_id",
];
const accountIdentityDigest = (a) => {
  if (
    !a ||
    accountIdentityFields.some(
      (k) => !Object.prototype.hasOwnProperty.call(a, k),
    )
  )
    throw Error("ACCOUNT_IDENTITY_FIELDS_MISSING");
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(accountIdentityFields.map((k) => a[k])))
    .digest("hex");
};

const code = (err) =>
  String(err.code || err.name || "UNKNOWN")
    .replace(/[^A-Za-z0-9_]/g, "")
    .slice(0, 60);
(async () => {
  const db = new Client({
    host: e.DB_HOST,
    port: +e.DB_PORT,
    database: e.DB_NAME,
    user: e.DB_USER,
    password: e.DB_PASSWORD,
    connectionTimeoutMillis: 4000,
    statement_timeout: 12000,
  });
  let accounts, targets, booked, orders;
  try {
    await db.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const owner = [e.VPS_FOREX_SCANNER_USER_ID];
    if (!owner[0]) throw Error("OWNER_SCOPE_REQUIRED");
    const drain = (
      await db.query(`SELECT
(SELECT count(*)::int FROM trading.trading_sessions WHERE status<>'ENDED') sessions,
(SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) trades,
(SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) inflight,
(SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) grants,
(SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) confirmations`)
    ).rows[0];
    if (Object.values(drain).some((v) => v !== 0))
      throw Error("NONQUIESCENT_DATABASE");
    accounts = (
      await db.query(
        "SELECT id,user_id,broker_id,account_id,account_currency,account_type,provider_broker_identity,credential_generation,credential_status,authorization_status,status,deleted_at,xmin::text AS row_version,encrypted_credentials,credential_iv,credential_tag,encryption_key_id FROM broker.broker_connections WHERE user_id=$1 AND account_type='DEMO' AND broker_id IN ('ctrader','pepperstone-ctrader') AND status='CONNECTED' AND deleted_at IS NULL",
        owner,
      )
    ).rows;
    targets = (
      await db.query(
        "SELECT row_to_json(o)::jsonb || jsonb_build_object('row_version',o.xmin::text,'requested_quantity',o.requested_quantity::text,'filled_quantity',o.filled_quantity::text,'avg_fill_price',o.avg_fill_price::text) AS o,row_to_json(t)::jsonb || jsonb_build_object('row_version',t.xmin::text,'lot_size',t.lot_size::text,'fill_price',t.fill_price::text,'exit_price',t.exit_price::text,'realised_pnl',t.realised_pnl::text,'commission',t.commission::text,'swap',t.swap::text) AS t FROM trading.orders o JOIN trading.trades t ON t.id=o.trade_id AND t.user_id=o.user_id AND t.broker_connection_id=o.broker_connection_id JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id WHERE t.user_id=$1 AND b.account_type='DEMO' AND o.status='RECONCILIATION_PENDING' AND t.status='CLOSED' ORDER BY t.opened_at,o.id",
        owner,
      )
    ).rows;
    booked = (
      await db.query(
        "SELECT f.broker_connection_id,f.provider_deal_id,f.order_id FROM trading.order_fill_evidence f JOIN trading.orders o ON o.id=f.order_id AND o.broker_connection_id=f.broker_connection_id WHERE o.user_id=$1 AND f.provider_deal_id IS NOT NULL",
        owner,
      )
    ).rows;
    orders = (
      await db.query(
        "SELECT id,broker_connection_id,provider_order_id,provider_deal_id FROM trading.orders WHERE user_id=$1 AND (provider_order_id IS NOT NULL OR provider_deal_id IS NOT NULL)",
        owner,
      )
    ).rows;
    await db.query("ROLLBACK");
  } finally {
    await db.end();
  }
  const cfg = new ConfigService({
    BROKER_ENCRYPTION_KEY: e.BROKER_ENCRYPTION_KEY,
    broker: {
      ctraderClientId: e.CTRADER_CLIENT_ID,
      ctraderClientSecret: e.CTRADER_CLIENT_SECRET,
    },
  });
  const receipt = {
    schema: 5,
    observedAt: new Date().toISOString(),
    readOnly: true,
    cohort: targets.length,
    accounts: [],
    rows: [],
  };
  for (const a of accounts) {
    let client, adapter, creds;
    const cohort = targets.filter((x) => x.t.broker_connection_id === a.id);
    const summary = {
      broker: a.broker_id,
      connectionId: a.id,
      accountIdentitySha256: accountIdentityDigest(a),
      cohort: cohort.length,
      verified: false,
      openPositions: null,
      workingOrders: null,
      requests: 0,
      nativeOrderReads: 0,
      completeWindows: 0,
      incompleteWindows: 0,
      historyFailureCategories: {},
      proofOutcomes: {},
    };
    const outcome = (x, reason, proof) => {
      summary.proofOutcomes[reason] = (summary.proofOutcomes[reason] || 0) + 1;
      receipt.rows.push({
        orderId: x.o.id,
        tradeId: x.t.id,
        connectionId: a.id,
        reason,
        ...(proof
          ? {
              proof,
              scope: {
                ownerId: a.user_id,
                accountId: a.account_id,
                currency: a.account_currency,
                credentialGeneration: a.credential_generation,
                accountVersion: a.row_version,
                accountIdentitySha256: accountIdentityDigest(a),
                orderVersion: x.o.row_version,
                tradeVersion: x.t.row_version,
              },
            }
          : {}),
      });
    };
    try {
      creds = new CredentialEncryptionService(cfg).decrypt({
        ciphertext: a.encrypted_credentials,
        iv: a.credential_iv,
        tag: a.credential_tag,
        keyId: a.encryption_key_id || "env-key-v1",
      });
      if (String(creds.accountId) !== String(a.account_id))
        throw Error("SCOPE");
      client = new CTraderClientService(cfg);
      adapter = new CTraderAdapter(client, a.broker_id);
      adapter.setMode(BrokerMode.DEMO);
      const acc = await adapter.connect(creds);
      if (
        !acc.success ||
        String(acc.accountId) !== String(a.account_id) ||
        acc.accountType !== "DEMO"
      )
        throw Error("SCOPE");
      const session = adapter.requireCurrentSession();
      const info = await adapter.getAccountInfo();
      if (
        info.accountId !== a.account_id ||
        info.currency !== a.account_currency
      )
        throw Error("ACCOUNT_CURRENCY_UNPROVEN");
      const snapshot = await adapter.fetchReconcile(session);
      const positions = snapshot.positions.map((p) => ({
          externalOrderId: String(p.positionId),
        })),
        working = snapshot.orders;
      summary.openPositions = positions.length;
      summary.workingOrders = working.length;
      summary.verified = true;
      if (positions.length || working.length)
        throw Error("DEMO_EXPOSURE_PRESENT");
      await adapter.fetchSymbolsList(session);
      const ranges = cohort
        .map((x) => ({
          from: +date(x.t.opened_at) - 60000,
          to: +date(x.t.closed_at) + 60000,
        }))
        .filter(
          (r) =>
            Number.isSafeInteger(r.from) &&
            Number.isSafeInteger(r.to) &&
            r.from > 0 &&
            r.to > r.from &&
            r.to - r.from <= 7 * 86400000,
        )
        .sort((a, b) => a.from - b.from);
      const combined = [];
      for (const r of ranges) {
        const l = combined.at(-1);
        if (l && r.from <= l.to + 1) l.to = Math.max(l.to, r.to);
        else combined.push({ ...r });
      }
      const complete = [],
        dealMap = new Map();
      let conflict = false;
      const miss = (reason) => {
        summary.incompleteWindows++;
        summary.historyFailureCategories[reason] =
          (summary.historyFailureCategories[reason] || 0) + 1;
      };
      async function page(from, to) {
        if (summary.requests >= 600) {
          summary.incompleteWindows++;
          return;
        }
        summary.requests++;
        await new Promise((resolve) => setTimeout(resolve, 550));
        try {
          const res = await client.request(
            "DEMO",
            CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
            {
              ctidTraderAccountId: Number(a.account_id),
              fromTimestamp: from,
              toTimestamp: to,
              maxRows: 200,
            },
          );
          const p = res.payload || {},
            ds = p.deal;
          if (res.payloadType !== CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES) {
            miss("NON_HISTORY_RESPONSE");
            return;
          }
          if (String(p.ctidTraderAccountId) !== String(a.account_id)) {
            miss("ACCOUNT_MISMATCH");
            return;
          }
          if (!Array.isArray(ds)) {
            miss("ARRAY_UNAVAILABLE");
            return;
          }
          if (p.hasMore === true || ds.length >= 200) {
            if (to - from < 1000) {
              summary.incompleteWindows++;
              return;
            }
            const m = Math.floor((from + to) / 2);
            await page(from, m);
            await page(m + 1, to);
            return;
          }
          if (
            p.hasMore !== false ||
            ds.some(
              (d) =>
                !posInt(d.dealId) ||
                !posInt(d.positionId) ||
                !Number.isSafeInteger(d.executionTimestamp) ||
                d.executionTimestamp < from ||
                d.executionTimestamp > to,
            ) ||
            new Set(ds.map((d) => d.dealId)).size !== ds.length
          ) {
            summary.incompleteWindows++;
            return;
          }
          for (const d of ds) {
            const old = dealMap.get(d.dealId);
            if (old && JSON.stringify(old) !== JSON.stringify(d))
              conflict = true;
            dealMap.set(d.dealId, d);
          }
          complete.push({ from, to });
          summary.completeWindows++;
        } catch (error) {
          miss("REQUEST_" + code(error));
        }
      }
      for (const r of combined)
        for (let from = r.from; from <= r.to; ) {
          const to = Math.min(r.to, from + 6 * 3600000 - 1);
          await page(from, to);
          from = to + 1;
        }
      complete.sort((a, b) => a.from - b.from);
      const coverage = [];
      for (const r of complete) {
        const l = coverage.at(-1);
        if (l && r.from <= l.to + 1) l.to = Math.max(l.to, r.to);
        else coverage.push({ ...r });
      }
      const native = [...dealMap.values()];
      const symbols = new Map(
        (
          await adapter.fetchSymbolDetails(session, [
            ...new Set(native.map((d) => d.symbolId)),
          ])
        ).map((s) => [s.symbolId, s]),
      );
      const used = new Map();
      for (const x of cohort) {
        const t = x.t,
          o = x.o,
          opened = date(t.opened_at),
          closed = date(t.closed_at),
          from = +opened - 60000,
          to = +closed + 60000;
        if (
          t.account_currency !== a.account_currency ||
          o.provider_deal_id !== null ||
          o.provider_position_id !== null ||
          !["BUY", "SELL"].includes(t.direction) ||
          !["BUY", "SELL"].includes(o.direction) ||
          !t.row_version ||
          !o.row_version ||
          !a.row_version
        ) {
          outcome(x, "DURABLE_SCOPE_UNPROVEN");
          continue;
        }
        if (targets.filter((y) => y.t.id === t.id).length !== 1) {
          outcome(x, "MULTIPLE_UNRESOLVED_ORDERS");
          continue;
        }
        if (
          conflict ||
          !opened ||
          !closed ||
          !coverage.some((r) => r.from <= from && r.to >= to)
        ) {
          outcome(x, "COMPLETE_NATIVE_HISTORY_UNPROVEN");
          continue;
        }
        const deals = native.filter(
            (d) => d.executionTimestamp >= from && d.executionTimestamp <= to,
          ),
          ref = t.external_position_id || t.external_order_id;
        if (!ref || !/^[1-9]\d*$/.test(ref)) {
          outcome(x, "LOCAL_REFERENCE_MISSING");
          continue;
        }
        const entries = deals.filter(
          (d) =>
            d.closePositionDetail == null &&
            Math.abs(d.executionTimestamp - +opened) <= 60000 &&
            (t.external_position_id
              ? String(d.positionId) === ref
              : String(d.positionId) === ref || String(d.orderId) === ref),
        );
        if (entries.length !== 1) {
          outcome(
            x,
            entries.length ? "OPENING_ID_AMBIGUOUS" : "OPENING_ID_ABSENT",
          );
          continue;
        }
        const entry = entries[0],
          sym = symbols.get(entry.symbolId);
        if (
          !sym ||
          !posInt(sym.lotSize) ||
          !posInt(entry.orderId) ||
          !posInt(entry.dealId) ||
          !posInt(entry.positionId) ||
          !Number.isFinite(entry.executionPrice) ||
          entry.executionPrice <= 0 ||
          entry.dealStatus !== 2 ||
          !posInt(entry.filledVolume) ||
          entry.volume !== entry.filledVolume ||
          entry.tradeSide !== (t.direction === "BUY" ? 1 : 2) ||
          norm(adapter.symbolName(session, entry.symbolId)) !==
            norm(t.instrument) ||
          !eq(
            volumeCentsToLotString(entry.filledVolume, sym.lotSize),
            t.lot_size,
          ) ||
          !eq(wirePriceToDecimalString(entry.executionPrice), t.fill_price)
        ) {
          outcome(x, "OPENING_ECONOMICS_UNPROVEN");
          continue;
        }
        const pId = String(entry.positionId);
        if (
          ![pId, String(entry.orderId)].includes(String(t.external_order_id))
        ) {
          outcome(x, "OPENING_REFERENCE_UNPROVEN");
          continue;
        }
        if (positions.some((p) => p.externalOrderId === pId)) {
          outcome(x, "POSITION_STILL_OPEN");
          continue;
        }
        const same = deals.filter((d) => String(d.positionId) === pId);
        if (same.filter((d) => d.closePositionDetail == null).length !== 1) {
          outcome(x, "MULTIPLE_OPENING_DEALS");
          continue;
        }
        const closing = same.filter((d) => d.closePositionDetail != null);
        if (closing.length !== 1) {
          outcome(
            x,
            closing.length ? "MULTIPLE_CLOSING_DEALS" : "CLOSING_DEAL_ABSENT",
          );
          continue;
        }
        const d = closing[0],
          z = d.closePositionDetail;
        if (
          d.dealStatus !== 2 ||
          d.tradeSide !== (t.direction === "BUY" ? 2 : 1) ||
          !posInt(d.orderId) ||
          !posInt(d.dealId) ||
          !posInt(z.closedVolume) ||
          !posInt(d.filledVolume) ||
          d.volume !== d.filledVolume ||
          d.filledVolume !== z.closedVolume ||
          z.closedVolume !== entry.filledVolume ||
          !Number.isFinite(z.entryPrice) ||
          z.entryPrice <= 0 ||
          !eq(wirePriceToDecimalString(z.entryPrice), t.fill_price) ||
          !Number.isFinite(d.executionPrice) ||
          d.executionPrice <= 0 ||
          !Number.isSafeInteger(z.grossProfit) ||
          !Number.isSafeInteger(z.commission) ||
          !Number.isSafeInteger(z.swap) ||
          !Number.isInteger(z.moneyDigits) ||
          z.moneyDigits < 0 ||
          z.moneyDigits > 8 ||
          d.symbolId !== entry.symbolId
        ) {
          outcome(x, "CLOSING_EVIDENCE_FIELDS_UNPROVEN");
          continue;
        }
        const mapped = {
          externalOrderId: pId,
          instrument: t.instrument,
          direction: d.tradeSide === 1 ? "BUY" : "SELL",
          lotSize: volumeCentsToLotString(z.closedVolume, sym.lotSize),
          openPrice: wirePriceToDecimalString(z.entryPrice),
          closePrice: wirePriceToDecimalString(d.executionPrice),
          realisedPnl: moneyToDecimalString(z.grossProfit, z.moneyDigits),
          commission: moneyToDecimalString(z.commission, z.moneyDigits),
          swap: moneyToDecimalString(z.swap, z.moneyDigits),
          closedAt: new Date(d.executionTimestamp),
          openedAt: new Date(entry.executionTimestamp),
          providerDealId: String(d.dealId),
          providerNativeOrderId: String(d.orderId),
        };
        const order = {
          userId: o.user_id,
          brokerConnectionId: o.broker_connection_id,
          tradeId: o.trade_id,
          status: o.status,
          providerOrderId: o.provider_order_id,
          orderKind: o.order_kind,
          instrument: o.instrument,
          direction: o.direction,
          requestedQuantity: o.requested_quantity,
          filledQuantity: o.filled_quantity,
          avgFillPrice: o.avg_fill_price,
          createdAt: date(o.created_at),
          submittedAt: date(o.submitted_at),
        };
        const trade = {
          id: t.id,
          userId: t.user_id,
          brokerConnectionId: t.broker_connection_id,
          status: t.status,
          instrument: t.instrument,
          direction: t.direction,
          externalPositionId: pId,
          externalOrderId: t.external_order_id,
          lotSize: t.lot_size,
          openedAt: opened,
          closedAt: closed,
          exitPrice: t.exit_price,
          realisedPnl: t.realised_pnl,
        };
        const proof = proveAgedCtraderDemoClosedOrderFill({
          brokerId: a.broker_id,
          accountType: "DEMO",
          accountUserId: a.user_id,
          accountConnectionId: a.id,
          order,
          trade,
          providerClosedDeals: [mapped],
          observedAt: new Date(),
        });
        if (!proof.matched) {
          outcome(x, proof.reason);
          continue;
        }
        if (!eq(mapped.commission, t.commission) || !eq(mapped.swap, t.swap)) {
          outcome(x, "FEE_OR_SWAP_MISMATCH");
          continue;
        }
        if (
          booked.some(
            (b) =>
              b.broker_connection_id === a.id &&
              b.provider_deal_id === proof.dealId &&
              b.order_id !== o.id,
          ) ||
          orders.some(
            (b) =>
              b.broker_connection_id === a.id &&
              b.id !== o.id &&
              (b.provider_order_id === proof.orderId ||
                b.provider_deal_id === proof.dealId),
          )
        ) {
          outcome(x, "NATIVE_ID_ALREADY_ATTRIBUTED");
          continue;
        }
        if (
          !/^[1-9][0-9]*$/.test(proof.dealId || "") ||
          !/^[1-9][0-9]*$/.test(proof.orderId || "") ||
          !/^[1-9][0-9]*$/.test(proof.positionRef || "")
        ) {
          outcome(x, "NATIVE_IDS_UNPROVEN");
          continue;
        }
        // A closing deal alone does not establish a MARKET-order fill:
        // protective SL/TP executions have their own native orders.
        let nativeOrder;
        try {
          if (++summary.nativeOrderReads > 1000)
            throw Error("NATIVE_ORDER_READ_LIMIT");
          await new Promise((resolve) => setTimeout(resolve, 350));
          const response = await client.request(
            "DEMO",
            CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ,
            {
              ctidTraderAccountId: Number(a.account_id),
              orderId: Number(proof.orderId),
            },
          );
          const payload = response.payload || {};
          const n = payload.order;
          const ds = payload.deal;
          if (
            response.payloadType !== CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES ||
            String(payload.ctidTraderAccountId) !== String(a.account_id) ||
            !n ||
            String(n.orderId) !== proof.orderId ||
            String(n.positionId) !== proof.positionRef ||
            n.orderStatus !== 2 ||
            n.closingOrder !== true ||
            !Array.isArray(ds) ||
            ds.length !== 1
          )
            throw Error("NATIVE_ORDER_SCOPE");
          const detail = ds[0];
          if (
            String(detail.dealId) !== proof.dealId ||
            String(detail.orderId) !== proof.orderId ||
            String(detail.positionId) !== proof.positionRef ||
            detail.dealStatus !== 2 ||
            detail.filledVolume !== d.filledVolume ||
            detail.volume !== d.volume ||
            detail.closePositionDetail?.closedVolume !== z.closedVolume ||
            detail.executionPrice !== d.executionPrice ||
            detail.executionTimestamp !== d.executionTimestamp ||
            detail.symbolId !== d.symbolId ||
            detail.tradeSide !== d.tradeSide ||
            n.executedVolume !== d.filledVolume ||
            n.executionPrice !== d.executionPrice ||
            n.tradeData?.symbolId !== d.symbolId ||
            n.tradeData?.tradeSide !== d.tradeSide
          )
            throw Error("NATIVE_ORDER_DEAL_MISMATCH");
          if (n.orderType !== 1) {
            outcome(x, "NATIVE_CLOSE_NOT_MARKET");
            continue;
          }
          nativeOrder = {
            accountId: String(payload.ctidTraderAccountId),
            orderId: String(n.orderId),
            dealId: String(detail.dealId),
            positionRef: String(n.positionId),
            orderType: n.orderType,
            orderStatus: n.orderStatus,
            closingOrder: n.closingOrder,
            dealStatus: detail.dealStatus,
            volume: detail.filledVolume,
            executedVolume: n.executedVolume,
            closedVolume: detail.closePositionDetail.closedVolume,
            price: wirePriceToDecimalString(detail.executionPrice),
            executedAt: detail.executionTimestamp,
          };
        } catch {
          outcome(x, "NATIVE_MARKET_CLOSE_UNPROVEN");
          continue;
        }
        used.set(proof.dealId, (used.get(proof.dealId) || 0) + 1);
        outcome(x, "EXACT_PROOF_CANDIDATE", {
          ...proof,
          nativeMarketClose: nativeOrder,
        });
      }
      const final = await adapter.fetchReconcile(session);
      if (final.positions.length || final.orders.length)
        throw Error("FINAL_DEMO_EXPOSURE_PRESENT");
      summary.finalSnapshotAt = new Date().toISOString();
      for (const row of receipt.rows.filter(
        (r) => r.connectionId === a.id && r.reason === "EXACT_PROOF_CANDIDATE",
      ))
        if (used.get(row.proof.dealId) !== 1) {
          delete row.proof;
          delete row.scope;
          row.reason = "NON_UNIQUE_COHORT_DEAL";
          summary.proofOutcomes.EXACT_PROOF_CANDIDATE--;
          summary.proofOutcomes.NON_UNIQUE_COHORT_DEAL =
            (summary.proofOutcomes.NON_UNIQUE_COHORT_DEAL || 0) + 1;
        }
    } catch (err) {
      summary.failure = code(err);
      for (const row of receipt.rows.filter(
        (r) => r.connectionId === a.id && r.reason === "EXACT_PROOF_CANDIDATE",
      )) {
        delete row.proof;
        delete row.scope;
        row.reason = "ACCOUNT_PROOF_INCOMPLETE";
        summary.proofOutcomes.EXACT_PROOF_CANDIDATE--;
        summary.proofOutcomes.ACCOUNT_PROOF_INCOMPLETE =
          (summary.proofOutcomes.ACCOUNT_PROOF_INCOMPLETE || 0) + 1;
      }
      const seen = new Set(receipt.rows.map((r) => r.orderId));
      for (const x of cohort)
        if (!seen.has(x.o.id)) outcome(x, "ACCOUNT_HISTORY_UNAVAILABLE");
    } finally {
      if (creds) for (const k of Object.keys(creds)) creds[k] = null;
      try {
        await adapter?.disconnect();
      } catch {}
      try {
        await client?.onModuleDestroy();
      } catch {}
    }
    receipt.accounts.push(summary);
    const publicSummary = { ...summary };
    delete publicSummary.connectionId;
    delete publicSummary.accountIdentitySha256;
    console.log("COHORT_ACCOUNT_RESULT", JSON.stringify(publicSummary));
  }
  // The additional per-order checks can outlast the earlier account
  // snapshots. Refresh every authenticated account immediately before the
  // final DB version check; never extend the existing freshness windows.
  for (const a of accounts) {
    const summary = receipt.accounts.find((x) => x.connectionId === a.id);
    if (!summary?.verified || summary.failure)
      throw Error("ACCOUNT_HISTORY_INCOMPLETE");
    let creds, client, adapter;
    try {
      creds = new CredentialEncryptionService(cfg).decrypt({
        ciphertext: a.encrypted_credentials,
        iv: a.credential_iv,
        tag: a.credential_tag,
        keyId: a.encryption_key_id || "env-key-v1",
      });
      if (String(creds.accountId) !== String(a.account_id))
        throw Error("SCOPE");
      client = new CTraderClientService(cfg);
      adapter = new CTraderAdapter(client, a.broker_id);
      adapter.setMode(BrokerMode.DEMO);
      const acc = await adapter.connect(creds);
      if (
        !acc.success ||
        String(acc.accountId) !== String(a.account_id) ||
        acc.accountType !== "DEMO"
      )
        throw Error("SCOPE");
      const info = await adapter.getAccountInfo();
      if (
        info.accountId !== a.account_id ||
        info.currency !== a.account_currency
      )
        throw Error("ACCOUNT_CURRENCY_UNPROVEN");
      const final = await adapter.fetchReconcile(
        adapter.requireCurrentSession(),
      );
      if (final.positions.length || final.orders.length)
        throw Error("FINAL_DEMO_EXPOSURE_PRESENT");
      summary.finalSnapshotAt = new Date().toISOString();
    } finally {
      if (creds) for (const k of Object.keys(creds)) creds[k] = null;
      try {
        await adapter?.disconnect();
      } catch {}
      try {
        await client?.onModuleDestroy();
      } catch {}
    }
  }
  // Revalidate the exact private cohort after all provider reads, without
  // modifying or locking any production financial record.
  const recheck = new Client({
    host: e.DB_HOST,
    port: +e.DB_PORT,
    database: e.DB_NAME,
    user: e.DB_USER,
    password: e.DB_PASSWORD,
    connectionTimeoutMillis: 4000,
    statement_timeout: 12000,
  });
  try {
    await recheck.connect();
    await recheck.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const currentAccounts = (
      await recheck.query(
        "SELECT id,user_id,broker_id,account_id,account_currency,account_type,provider_broker_identity,credential_generation,credential_status,authorization_status,status,deleted_at,encrypted_credentials,credential_iv,credential_tag,encryption_key_id FROM broker.broker_connections WHERE user_id=$1 AND account_type='DEMO' AND broker_id IN ('ctrader','pepperstone-ctrader') AND status='CONNECTED' AND deleted_at IS NULL",
        [e.VPS_FOREX_SCANNER_USER_ID],
      )
    ).rows;
    const proofRows = receipt.rows.filter(
      (r) => r.reason === "EXACT_PROOF_CANDIDATE",
    );
    const versions = (
      await recheck.query(
        `SELECT o.id::text AS order_id,o.xmin::text AS order_version,t.xmin::text AS trade_version
       FROM trading.orders o JOIN trading.trades t ON t.id=o.trade_id AND t.user_id=o.user_id AND t.broker_connection_id=o.broker_connection_id
       WHERE o.id=ANY($1::uuid[]) AND o.status='RECONCILIATION_PENDING' AND t.status='CLOSED'`,
        [proofRows.map((r) => r.orderId)],
      )
    ).rows;
    const byId = new Map(versions.map((v) => [v.order_id, v]));
    const identities = new Map(
      currentAccounts.map((a) => [a.id, accountIdentityDigest(a)]),
    );
    if (
      identities.size !== receipt.accounts.length ||
      receipt.accounts.some(
        (a) => identities.get(a.connectionId) !== a.accountIdentitySha256,
      )
    )
      throw Error("ACCOUNT_SNAPSHOT_SET_OR_IDENTITY_CHANGED");
    const stale = proofRows.filter((r) => {
      const v = byId.get(r.orderId);
      return (
        !v ||
        v.order_version !== r.scope.orderVersion ||
        v.trade_version !== r.scope.tradeVersion ||
        identities.get(r.connectionId) !== r.scope.accountIdentitySha256
      );
    });
    if (stale.length) throw Error("COHORT_OR_AUTHENTICATED_IDENTITY_CHANGED");
    const drain = (
      await recheck.query(`SELECT
      (SELECT count(*)::int FROM trading.trading_sessions WHERE status<>'ENDED') sessions,
      (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) trades,
      (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) inflight,
      (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) grants,
      (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) confirmations`)
    ).rows[0];
    if (Object.values(drain).some((v) => v !== 0))
      throw Error("NONQUIESCENT_DATABASE_AFTER_HISTORY");
    await recheck.query("ROLLBACK");
    receipt.currentIdentityAndVersionsVerifiedAt = new Date().toISOString();
    receipt.currentIdentityAndVersionsVerifiedCount = proofRows.length;
  } finally {
    await recheck.end();
  }
  const candidates = receipt.rows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  receipt.planSha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify(candidates))
    .digest("hex");
  receipt.completedAt = new Date().toISOString();
  const file = path.join(
    receiptDir,
    "native-demo-maintenance-plan-" + Date.now() + ".json",
  );
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    "PRIVATE_EVIDENCE_SAVED",
    JSON.stringify({
      cohort: receipt.cohort,
      rows: receipt.rows.length,
      proofCandidates: receipt.rows.filter(
        (r) => r.reason === "EXACT_PROOF_CANDIDATE",
      ).length,
      noProductionMutation: true,
      planSha256: receipt.planSha256,
      filename: path.basename(file),
    }),
  );
})().catch((err) => {
  console.log("READ_ONLY_COHORT_FAILURE", code(err));
  process.exitCode = 1;
});
