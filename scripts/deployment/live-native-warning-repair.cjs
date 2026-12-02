"use strict";
// Operator-only warning reconciliation. Never sends, modifies, or closes a
// broker order; never edits trades, fills, allocations, balances or P&L.
// Default dry run. Apply requires a fresh exact-plan digest and complete
// account/position/history proof. Receipts contain private identifiers.
const fs = require("fs"),
  path = require("path"),
  crypto = require("crypto"),
  { createRequire } = require("module");
const root = path.resolve(
    process.env.STAGING_ROOT || "/home/lightworld/webapps/irexpro-staging",
    "apps/api",
  ),
  req = createRequire(path.join(root, "package.json"));
const receiptDir = process.env.IREXPRO_WARNING_RECEIPT_DIR;
const apply = process.argv.includes("--apply");
if (
  !receiptDir ||
  !path.isAbsolute(receiptDir) ||
  !fs.statSync(receiptDir).isDirectory() ||
  (fs.statSync(receiptDir).mode & 0o077) !== 0
)
  throw Error("PRIVATE_RECEIPT_DIRECTORY_REQUIRED");
if (
  apply &&
  !/^[a-f0-9]{64}$/.test(process.env.IREXPRO_WARNING_PLAN_SHA256 || "")
)
  throw Error("EXACT_PLAN_APPROVAL_REQUIRED");
const e = req("dotenv").parse(fs.readFileSync(path.join(root, ".env"))),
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
  let accounts, targets, warnings;
  try {
    await db.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const owner = [e.VPS_FOREX_SCANNER_USER_ID];
    if (!owner[0]) throw Error("OWNER_SCOPE_REQUIRED");
    accounts = (
      await db.query(
        "SELECT id,user_id,broker_id,account_id,account_currency,credential_generation,encrypted_credentials,credential_iv,credential_tag,encryption_key_id FROM broker.broker_connections WHERE user_id=$1 AND account_type='LIVE' AND broker_id='pepperstone-ctrader' AND provider_broker_identity='pepperstone' AND account_currency='USD' AND status='CONNECTED' AND credential_status='VERIFIED' AND authorization_status='ACTIVE' AND deleted_at IS NULL",
        owner,
      )
    ).rows;
    targets = (
      await db.query(
        `SELECT DISTINCT row_to_json(t)::jsonb || jsonb_build_object('row_version',t.xmin::text,'lot_size',t.lot_size::text,'fill_price',t.fill_price::text,'exit_price',t.exit_price::text,'realised_pnl',t.realised_pnl::text,'commission',t.commission::text,'swap',t.swap::text) AS t
FROM trading.trades t JOIN reconciliation.discrepancies d ON d.internal_ref_id=t.id::text AND d.user_id=t.user_id AND d.broker_connection_id=t.broker_connection_id
JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id
WHERE t.user_id=$1 AND b.account_type='LIVE' AND t.status='CLOSED' AND d.status='OPEN' AND d.severity='WARNING' AND d.internal_ref_type='TRADE' AND d.discrepancy_type IN ('UNRESOLVED_EXECUTION_RESULT','POSITION_CLOSED_EXTERNALLY')`,
        owner,
      )
    ).rows;
    warnings = (
      await db.query(
        `SELECT d.id,d.xmin::text AS row_version,d.user_id,d.broker_connection_id,d.internal_ref_id AS trade_id,d.provider_ref,d.discrepancy_type
FROM reconciliation.discrepancies d JOIN trading.trades t ON t.id::text=d.internal_ref_id AND t.user_id=d.user_id AND t.broker_connection_id=d.broker_connection_id
WHERE d.user_id=$1 AND d.status='OPEN' AND d.severity='WARNING' AND d.internal_ref_type='TRADE' AND t.status='CLOSED'
AND d.discrepancy_type IN ('UNRESOLVED_EXECUTION_RESULT','POSITION_CLOSED_EXTERNALLY')
AND d.broker_connection_id=ANY($2::uuid[]) AND d.provider_ref IN (t.external_position_id,t.external_order_id)
ORDER BY d.id`,
        [owner[0], accounts.map((a) => a.id)],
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
    schema: 2,
    observedAt: new Date().toISOString(),
    mode: apply ? "APPLY_REQUESTED" : "DRY_RUN",
    cohort: targets.length,
    accounts: [],
    rows: [],
  };
  for (const a of accounts) {
    let client, adapter, creds;
    const cohort = targets.filter((x) => x.t.broker_connection_id === a.id);
    const summary = {
      broker: a.broker_id,
      cohort: cohort.length,
      verified: false,
      openPositions: null,
      workingOrders: null,
      requests: 0,
      completeWindows: 0,
      incompleteWindows: 0,
      historyFailureCategories: {},
      proofOutcomes: {},
    };
    const outcome = (x, reason, proof) => {
      summary.proofOutcomes[reason] = (summary.proofOutcomes[reason] || 0) + 1;
      receipt.rows.push({
        tradeId: x.t.id,
        connectionId: a.id,
        reason,
        ...(proof ? { proof } : {}),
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
      adapter.setMode(BrokerMode.LIVE);
      const acc = await adapter.connect(creds);
      if (
        !acc.success ||
        String(acc.accountId) !== String(a.account_id) ||
        acc.accountType !== "LIVE"
      )
        throw Error("SCOPE");
      const session = adapter.requireCurrentSession();
      const info = await adapter.getAccountInfo();
      if (
        info.accountId !== a.account_id ||
        info.currency !== a.account_currency ||
        info.currency !== "USD"
      )
        throw Error("CURRENCY_OR_ACCOUNT_SCOPE");
      const initial = await adapter.fetchReconcile(session);
      const positions = initial.positions.map((p) => ({
          externalOrderId: String(p.positionId),
        })),
        working = initial.orders;
      summary.openPositions = positions.length;
      summary.workingOrders = working.length;
      summary.verified = true;
      if (positions.length || working.length)
        throw Error("LIVE_EXPOSURE_PRESENT");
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
            "LIVE",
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
          opened = date(t.opened_at),
          closed = date(t.closed_at),
          from = +opened - 60000,
          to = +closed + 60000;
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
        if (!t.external_position_id || !ref || !/^[1-9]\d*$/.test(ref)) {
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
          !posInt(d.filledVolume) ||
          d.filledVolume !== z.closedVolume ||
          d.volume !== d.filledVolume ||
          !Number.isFinite(z.entryPrice) ||
          z.entryPrice <= 0 ||
          d.tradeSide !== (t.direction === "BUY" ? 2 : 1) ||
          !posInt(d.orderId) ||
          !posInt(d.dealId) ||
          !posInt(z.closedVolume) ||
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
        if (
          !t.external_position_id ||
          String(t.external_position_id) !== pId ||
          t.account_currency !== "USD" ||
          ![pId, String(entry.orderId)].includes(String(t.external_order_id))
        ) {
          outcome(x, "EXACT_TERMINAL_POSITION_UNPROVEN");
          continue;
        }
        if (
          !eq(mapped.lotSize, t.lot_size) ||
          !eq(mapped.openPrice, t.fill_price) ||
          !eq(mapped.closePrice, t.exit_price) ||
          !eq(mapped.realisedPnl, t.realised_pnl) ||
          !eq(mapped.commission, t.commission) ||
          !eq(mapped.swap, t.swap) ||
          Math.abs(+mapped.closedAt - +closed) > 60000 ||
          +mapped.closedAt < +opened
        ) {
          outcome(x, "CLOSING_ECONOMICS_OR_TIME_MISMATCH");
          continue;
        }
        const proof = {
          positionId: pId,
          entryOrderId: String(entry.orderId),
          entryDealId: String(entry.dealId),
          orderId: String(d.orderId),
          dealId: String(d.dealId),
          openedAt: new Date(entry.executionTimestamp).toISOString(),
          closedAt: mapped.closedAt.toISOString(),
          quantity: mapped.lotSize,
          entryPrice: mapped.openPrice,
          exitPrice: mapped.closePrice,
          grossPnl: mapped.realisedPnl,
          commission: mapped.commission,
          swap: mapped.swap,
        };
        used.set(proof.dealId, (used.get(proof.dealId) || 0) + 1);
        outcome(x, "EXACT_PROOF_CANDIDATE", proof);
      }
      const final = await adapter.fetchReconcile(session);
      if (final.positions.length || final.orders.length)
        throw Error("LIVE_EXPOSURE_PRESENT_AT_FINAL_SNAPSHOT");
      summary.finalSnapshotAt = new Date().toISOString();
      for (const row of receipt.rows.filter(
        (r) => r.connectionId === a.id && r.reason === "EXACT_PROOF_CANDIDATE",
      ))
        if (used.get(row.proof.dealId) !== 1) {
          delete row.proof;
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
        row.reason = "ACCOUNT_PROOF_INCOMPLETE";
      }
      const seen = new Set(receipt.rows.map((r) => r.tradeId));
      for (const x of cohort)
        if (!seen.has(x.t.id)) outcome(x, "ACCOUNT_HISTORY_UNAVAILABLE");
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
    console.log("COHORT_ACCOUNT_RESULT", JSON.stringify(summary));
  }
  const proofRows = receipt.rows.filter(
    (r) => r.reason === "EXACT_PROOF_CANDIDATE",
  );
  const candidates = warnings
    .flatMap((w) => {
      const match = proofRows.filter(
        (r) =>
          r.tradeId === w.trade_id && r.connectionId === w.broker_connection_id,
      );
      const t = targets.find((x) => x.t.id === w.trade_id)?.t;
      const a = accounts.find((x) => x.id === w.broker_connection_id);
      if (
        match.length !== 1 ||
        !t ||
        !a ||
        !t.row_version ||
        !w.row_version ||
        ![match[0].proof.positionId, match[0].proof.entryOrderId].includes(
          w.provider_ref,
        )
      )
        return [];
      return [
        {
          warning: w,
          tradeVersion: t.row_version,
          scope: {
            id: a.id,
            userId: a.user_id,
            accountId: a.account_id,
            credentialGeneration: a.credential_generation,
            currency: a.account_currency,
          },
          proof: match[0].proof,
        },
      ];
    })
    .sort((a, b) => a.warning.id.localeCompare(b.warning.id));
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(candidates))
    .digest("hex");
  receipt.candidates = candidates;
  receipt.planSha256 = digest;
  const file = path.join(
    receiptDir,
    "live-warning-plan-" + Date.now() + ".json",
  );
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    "PLAN",
    JSON.stringify({
      cohort: receipt.cohort,
      proofCandidates: proofRows.length,
      warningRows: candidates.length,
      planSha256: digest,
      receipt: path.basename(file),
    }),
  );
  if (!apply) return;
  if (
    !candidates.length ||
    candidates.length !== warnings.length ||
    proofRows.length !== targets.length ||
    digest !== process.env.IREXPRO_WARNING_PLAN_SHA256 ||
    receipt.accounts.some(
      (a) =>
        a.failure ||
        !a.finalSnapshotAt ||
        Date.now() - Date.parse(a.finalSnapshotAt) > 15000,
    )
  )
    throw Error("FRESH_EXACT_PLAN_NOT_PROVEN");
  const writer = new Client({
    host: e.DB_HOST,
    port: +e.DB_PORT,
    database: e.DB_NAME,
    user: e.DB_USER,
    password: e.DB_PASSWORD,
    connectionTimeoutMillis: 4000,
    statement_timeout: 12000,
  });
  try {
    await writer.connect();
    await writer.query("BEGIN");
    await writer.query("SET LOCAL lock_timeout='2s'");
    for (const conn of [...new Set(candidates.map((c) => c.scope.id))].sort()) {
      const key =
        crypto.createHash("sha256").update(conn).digest().readUInt32BE(0) &
        0x7fffffff;
      await writer.query("SELECT pg_advisory_xact_lock($1)", [key]);
    }
    for (const c of candidates) {
      const w = c.warning,
        p = c.proof,
        a = c.scope;
      const scope = await writer.query(
        `SELECT t.id FROM trading.trades t JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id
  WHERE t.id=$1::uuid AND t.xmin::text=$2 AND t.status='CLOSED' AND t.user_id=$3::uuid AND t.broker_connection_id=$4::uuid
  AND t.external_position_id=$5 AND t.account_currency=$6 AND b.account_id=$7 AND b.credential_generation=$8 AND b.account_type='LIVE'
  AND b.broker_id='pepperstone-ctrader' AND b.provider_broker_identity='pepperstone' AND b.account_currency=$6 AND b.status='CONNECTED'
  AND b.credential_status='VERIFIED' AND b.authorization_status='ACTIVE' AND b.deleted_at IS NULL FOR SHARE OF t,b`,
        [
          w.trade_id,
          c.tradeVersion,
          a.userId,
          a.id,
          p.positionId,
          a.currency,
          a.accountId,
          a.credentialGeneration,
        ],
      );
      if (scope.rowCount !== 1) throw Error("TRADE_OR_ACCOUNT_CHANGED");
      const result = await writer.query(
        `UPDATE reconciliation.discrepancies SET status='RESOLVED',resolved_at=NOW(),resolved_by='AUTO',updated_at=NOW(),
  resolution=$1 WHERE id=$2::uuid AND xmin::text=$3 AND user_id=$4::uuid AND broker_connection_id=$5::uuid AND internal_ref_type='TRADE'
  AND internal_ref_id=$6 AND provider_ref=$7 AND discrepancy_type=$8 AND severity='WARNING' AND status='OPEN' RETURNING id`,
        [
          "Independently matched complete native opening and closing deals; exact terminal economics and current account no-exposure verified. Proof SHA256 " +
            digest,
          w.id,
          w.row_version,
          a.userId,
          a.id,
          w.trade_id,
          w.provider_ref,
          w.discrepancy_type,
        ],
      );
      if (result.rowCount !== 1) throw Error("WARNING_CHANGED");
    }
    if (
      receipt.accounts.some(
        (a) => Date.now() - Date.parse(a.finalSnapshotAt) > 15000,
      )
    )
      throw Error("PROVIDER_SNAPSHOT_EXPIRED");
    await writer.query("COMMIT");
    console.log(
      "APPLIED",
      JSON.stringify({
        resolvedWarnings: candidates.length,
        planSha256: digest,
        financialRowsChanged: 0,
        brokerWrites: 0,
      }),
    );
  } catch (err) {
    try {
      await writer.query("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    await writer.end();
  }
})().catch((err) => {
  console.log("WARNING_REPAIR_FAILURE", code(err));
  process.exitCode = 1;
});
