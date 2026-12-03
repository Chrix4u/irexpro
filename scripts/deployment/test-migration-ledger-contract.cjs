const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  migrationInventory,
  planUpgrade,
  assertLedger,
  planLegacyRehearsalUpgrade,
  assertLegacyRehearsalRollbackLedger,
} = require("./migration-ledger-contract.cjs");
const a = { name: "Base1000000000000", timestamp: "1000000000000" };
const b = { name: "Second1000000000001", timestamp: "1000000000001" };
const c = { name: "Added1000000000002", timestamp: "1000000000002" };
test("exact old prefix advances by new migration only", () =>
  assert.deepEqual(planUpgrade([a, b, c], [b, a]), [c]));
test("identical revisions need no migration", () =>
  assert.deepEqual(planUpgrade([a, b], [a, b]), []));
test("old restored schema is not accepted by candidate verify", () =>
  assert.throws(() => assertLedger([a, b, c], [a, b])));
test("fresh and upgraded candidate must have exact compiled ledger", () =>
  assertLedger([a, b, c], [c, a, b]));
test("predecessor accepts only its unchanged prefix with appended migrations", () =>
  assertLedger([a, b], [a, b, c], true));
test("missing predecessor entry, unexpected name and duplicate fail", () => {
  for (const rows of [
    [a, c],
    [a, { ...b, name: "Wrong1000000000001" }],
    [a, a],
  ])
    assert.throws(() => planUpgrade([a, b, c], rows));
});
test("same timestamp or intervening migration fails", () => {
  assert.throws(() =>
    planUpgrade([a, b, { ...b, name: "ZLater1000000000001" }], [a, b]),
  );
  assert.throws(() => planUpgrade([a, b, c], [a, c]));
});
test("unverifiable or empty ledger fails closed", () => {
  assert.throws(() => planUpgrade([a, b, c], []));
  assert.throws(() =>
    assertLedger([a, b], [a, { ...b, timestamp: "1000000000009" }]),
  );
});
test("TypeORM migration names and numeric timestamps normalize consistently", () =>
  assert.deepEqual(
    migrationInventory([
      { name: b.name, timestamp: Number(b.timestamp) },
      { name: a.name },
    ]),
    [a, b],
  ));
test("production orphan ledger record plans exactly the six reviewed pending migrations", () => {
  // The applied production record whose source was never committed, now
  // carried by the compiled compatibility placeholder at its exact position.
  const orphan = {
    name: "BackfillBrokerCloseBarrierReasons1793495100000",
    timestamp: "1793495100000",
  };
  const inventory = [
    {
      name: "AddDirectMt5AccountEnvironment1793444200000",
      timestamp: "1793444200000",
    },
    orphan,
    {
      name: "AddDirectMt5ConnectorHostMode1793510000000",
      timestamp: "1793510000000",
    },
    {
      name: "CreateLiveRelativeProtectionReceipts1796245200000",
      timestamp: "1796245200000",
    },
    {
      name: "CreateHistoricalDemoSettlementReceipts1796262000000",
      timestamp: "1796262000000",
    },
    {
      name: "ConcurrentAccountSessionAuthority1796270000000",
      timestamp: "1796270000000",
    },
    {
      name: "ScopeConcurrentSessionGrants1796270001000",
      timestamp: "1796270001000",
    },
    {
      name: "CreateHistoricalDemoClosureObservations1796270002000",
      timestamp: "1796270002000",
    },
    {
      name: "CreateAccountPerformanceReportingPeriods1796270003000",
      timestamp: "1796270003000",
    },
    {
      name: "AddProviderClosedUnattributedOrderDisposition1796270004000",
      timestamp: "1796270004000",
    },
  ];
  const ledger = inventory.slice(0, 4); // 86-record production shape ends at the receipts migration
  const pending = planUpgrade(inventory, ledger);
  assert.equal(pending.length, 6);
  assert.deepEqual(
    pending.map((m) => m.name),
    inventory.slice(4).map((m) => m.name),
  );
  // A ledger MISSING the orphan record is not an exact prefix: the upgrade
  // must refuse rather than re-execute a phantom.
  assert.throws(() =>
    planUpgrade(
      inventory,
      ledger.filter((row) => row !== orphan),
    ),
  );
  // A ledger with a FOREIGN record appended is refused as well.
  assert.throws(() =>
    planUpgrade(inventory, [
      ...ledger,
      {
        name: "ForeignOperatorMigration1799999999999",
        timestamp: "1799999999999",
      },
    ]),
  );
});

test("disposable legacy rehearsal permits only the exact missing no-op placeholder", () => {
  const earlier = { name: "Earlier1793495000000", timestamp: "1793495000000" };
  const compat = { name: "BackfillBrokerCloseBarrierReasons1793495100000", timestamp: "1793495100000" };
  const later = { name: "Later1793510000000", timestamp: "1793510000000" };
  const tail = { name: "Tail1793520000000", timestamp: "1793520000000" };
  const next = { name: "Next1796270000000", timestamp: "1796270000000" };
  const candidate = [earlier, compat, later, tail, next];
  const legacy = [earlier, later, tail];
  assert.deepEqual(planLegacyRehearsalUpgrade(candidate, legacy), [compat, next]);
  assert.deepEqual(planLegacyRehearsalUpgrade(candidate, [earlier, compat, later, tail]), [next]);
  assert.doesNotThrow(() => assertLegacyRehearsalRollbackLedger(legacy, candidate));
  assert.throws(() => planUpgrade(candidate, legacy));
  assert.throws(() => assertLedger(legacy, candidate, true));
  assert.throws(() => planLegacyRehearsalUpgrade(candidate, [earlier, tail]));
  assert.throws(() => planLegacyRehearsalUpgrade(candidate, [later, tail]));
  assert.throws(() => planLegacyRehearsalUpgrade(candidate, [earlier, {...later, name:"Foreign1793510000000"}, tail]));
  assert.throws(() => planLegacyRehearsalUpgrade(candidate, [...legacy, later]));
  assert.throws(() => planLegacyRehearsalUpgrade(candidate, [...legacy, {name:"Foreign1796260000000",timestamp:"1796260000000"}]));
  assert.throws(() => assertLegacyRehearsalRollbackLedger(legacy, [earlier, compat, tail, next]));
  assert.throws(() => planLegacyRehearsalUpgrade([earlier, {...compat, name:"Other1793495100000"}, later, tail, next], legacy));
});
