"use strict";

// Offline ownership consistency checks for sanitized synthetic/exported
// identity metadata. No broker, database, session control or write access.
// The result is a diagnostic only, not accounting proof or admission.
const TYPES = ["DEMO", "LIVE"];
const KINDS = ["connections", "sessions", "trades", "orders"];
const isId = (x) => typeof x === "string" && x.length > 0 &&
  x.length <= 128 && x.trim() === x;

function accountOwnershipDiagnostics(input) {
  const issues = new Map();
  const note = (code) => issues.set(code, (issues.get(code) ?? 0) + 1);
  const report = Object.fromEntries(TYPES.map((type) => [type,
    { connections: 0, sessions: 0, trades: 0, orders: 0 }]));
  const records = {};
  const ambiguous = {};
  for (const kind of KINDS) {
    records[kind] = new Map();
    ambiguous[kind] = new Set();
    const rows = input?.[kind];
    if (!Array.isArray(rows)) {
      note("MISSING_COLLECTION:" + kind);
      continue;
    }
    for (const row of rows) {
      if (!row || !isId(row.id)) {
        note("INVALID_RECORD_ID:" + kind);
        continue;
      }
      if (records[kind].has(row.id)) {
        ambiguous[kind].add(row.id);
        note("DUPLICATE_RECORD_ID:" + kind);
      } else records[kind].set(row.id, row);
    }
  }

  // Resolve connection ownership exactly, never by default account, current
  // session, external deal id or user alone. Historical deleted connections
  // are allowed as identity metadata but not a claim of current readiness.
  const owners = Object.fromEntries(KINDS.map((kind) => [kind, new Map()]));
  const same = (a, b) => a && b &&
    a.connectionId === b.connectionId && a.userId === b.userId;
  for (const [id, row] of records.connections) {
    if (ambiguous.connections.has(id)) continue;
    if (!isId(row.userId) || !TYPES.includes(row.accountType)) {
      note("INVALID_CONNECTION_OWNERSHIP");
      continue;
    }
    const owner = { connectionId: id, userId: row.userId, type: row.accountType };
    owners.connections.set(id, owner);
    report[owner.type].connections++;
  }

  for (const kind of ["sessions", "trades", "orders"]) {
    for (const [id, row] of records[kind]) {
      if (ambiguous[kind].has(id)) continue;
      const owner = owners.connections.get(row.brokerConnectionId);
      if (!owner) {
        note("UNRESOLVED_CONNECTION:" + kind);
        continue;
      }
      if (!isId(row.userId) || row.userId !== owner.userId) {
        note("USER_OWNERSHIP_MISMATCH:" + kind);
        continue;
      }
      const link = kind === "trades" ? ["sessions", "tradingSessionId"] :
        kind === "orders" ? ["trades", "tradeId"] : null;
      if (link) {
        const [targetKind, field] = link;
        // Null means explicitly no link (legacy records). Missing field is
        // incomplete evidence, not implicit null.
        if (row[field] !== null) {
          const target = owners[targetKind].get(row[field]);
          if (!target) {
            note("UNRESOLVED_LINK:" + kind);
            continue;
          }
          if (!same(owner, target)) {
            note("CROSS_CONNECTION_LINK:" + kind);
            continue;
          }
        }
      }
      owners[kind].set(id, owner);
      report[owner.type][kind]++;
    }
  }

  // Expose only aggregate counts and fixed codes; never identifiers or
  // raw row contents. Partial results cannot be mistaken for certification.
  return {
    status: issues.size ? "OWNERSHIP_EVIDENCE_INCOMPLETE" :
      "REPORTED_OWNERSHIP_CONSISTENT_NOT_CERTIFIED",
    accounts: report,
    issues: [...issues].sort(([a], [b]) => a.localeCompare(b))
      .map(([code, count]) => ({ code, count })),
    inputCounts: Object.fromEntries(KINDS.map((kind) => [
      kind, Array.isArray(input?.[kind]) ? input[kind].length : null,
    ])),
    tradingAdmission: "UNCHANGED_EXISTING_CONTROLS",
  };
}
module.exports = { accountOwnershipDiagnostics };
