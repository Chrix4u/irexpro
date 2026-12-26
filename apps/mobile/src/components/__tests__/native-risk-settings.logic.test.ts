import { readDailyLossMode, readLivePolicyLimits } from "../native-risk-settings.logic";

describe("native risk settings", () => {
  it("reads only supported owner modes", () => {
    expect(readDailyLossMode({ mode: "OWNER_DECISION" })).toBe("Owner Decision");
    expect(readDailyLossMode({ mode: "BY_PASS" })).toBeNull();
    expect(readDailyLossMode(null)).toBeNull();
  });

  it("uses active limits rather than an unapproved proposal", () => {
    expect(readLivePolicyLimits({
      proposalOnly: true, approvedPolicyActive: false, approvedPolicyStale: false,
      active: { version: 1, maxConcurrentPositions: 1, maxLotsPerOrder: "1.00" },
      proposal: { version: 1, maxConcurrentPositions: 5, maxLotsPerOrder: "10" },
    })).toEqual({ positions: 1, lots: 1 });
  });

  it("does not show stale, mismatched, or malformed limits", () => {
    const active = { version: 1, profileRevision: 5, maxLotsPerOrder: "4.30", maxConcurrentPositions: 3 };
    const base = { proposalOnly: true, approvedPolicyActive: true, approvedPolicyStale: false, active };
    expect(readLivePolicyLimits({ ...base, profileRevision: 5 })).toEqual({ positions: 3, lots: 4.3 });
    expect(readLivePolicyLimits({ ...base, profileRevision: 6 })).toBeNull();
    expect(readLivePolicyLimits({ ...base, profileRevision: 5, approvedPolicyStale: true })).toBeNull();
    expect(readLivePolicyLimits({ ...base, profileRevision: 5, active: { ...active, maxLotsPerOrder: "11" } })).toBeNull();
  });
});
