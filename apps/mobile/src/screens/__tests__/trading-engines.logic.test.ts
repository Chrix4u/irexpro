import {
  engineAccountTypeFor,
  engineRowsFromPayloads,
  engineToggleA11yLabel,
  summarizeEngineRow,
  switchDisabled,
} from "../trading-engines.logic";

const LIST_PAYLOAD: import("../trading-engines.logic").MobileEngineListPayload = {
  engines: [
    { code: "STANDARD_AI", displayName: "Standard AI Trading", defaultEnabled: true, researchStatus: "PRODUCTION_PIPELINE" },
    {
      code: "RAPID_SCALPING",
      displayName: "Rapid AI Scalping",
      defaultEnabled: false,
      researchStatus: "RESEARCH_SHADOW_ONLY",
      configs: { DEMO: { enabled: true }, LIVE: undefined },
    },
    {
      code: "EXTENDED_SCALPING",
      displayName: "Extended AI Scalping",
      defaultEnabled: false,
      researchStatus: "RESEARCH_SHADOW_ONLY",
      configs: { DEMO: { enabled: false }, LIVE: { enabled: true } },
    },
  ],
};

const STATUS_PAYLOAD: import("../trading-engines.logic").MobileEngineStatusPayload = {
  engines: [
    // (rows with missing fields are exercised in the malformed-payload test below)
    { engine: "STANDARD_AI", effectiveStatus: "ACTIVE", inactivityReasons: [] },
    { engine: "RAPID_SCALPING", effectiveStatus: "DRAINING", inactivityReasons: ["ENGINE_DISABLED_BY_USER"] },
    { engine: "EXTENDED_SCALPING", effectiveStatus: "SHADOW", inactivityReasons: ["OPERATING_MODE_SHADOW"] },
  ],
};

describe("Trading Engines mobile logic (three independent switches, §10)", () => {
  it("normalizes list + status payloads into three rows", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, STATUS_PAYLOAD, "DEMO");
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.code)).toEqual(["STANDARD_AI", "RAPID_SCALPING", "EXTENDED_SCALPING"]);
    // DEMO config used for DEMO scope.
    expect(rows.find((r) => r.code === "RAPID_SCALPING")?.enabled).toBe(true);
    expect(rows.find((r) => r.code === "EXTENDED_SCALPING")?.enabled).toBe(false);
  });

  it("LIVE scope reads the LIVE configuration (independent from DEMO)", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, STATUS_PAYLOAD, "LIVE");
    expect(rows.find((r) => r.code === "EXTENDED_SCALPING")?.enabled).toBe(true);
    expect(rows.find((r) => r.code === "RAPID_SCALPING")?.enabled).toBe(false);
  });

  it("summarizes DRAINING honestly (positions managed, no new entries)", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, STATUS_PAYLOAD, "DEMO");
    const draining = rows.find((r) => r.code === "RAPID_SCALPING")!;
    const summary = summarizeEngineRow(draining);
    expect(summary).toContain("Draining");
    expect(summary).toContain("no new entries");
    expect(summary).toContain("ENGINE_DISABLED_BY_USER");
  });

  it("summarizes SHADOW as evidence-only", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, STATUS_PAYLOAD, "DEMO");
    expect(summarizeEngineRow(rows.find((r) => r.code === "EXTENDED_SCALPING")!)).toContain(
      "evidence only",
    );
  });

  it("unknown/missing status falls back to UNKNOWN, never fabricates ACTIVE", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, null, "DEMO");
    expect(rows.every((r) => r.effectiveStatus === "UNKNOWN")).toBe(true);
  });

  it("tolerates malformed payloads defensively", () => {
    const rows = engineRowsFromPayloads({}, { engines: [{} as unknown as { engine: string }] }, "DEMO");
    expect(rows).toEqual([]);
    const partial = engineRowsFromPayloads({ engines: [{ code: "RAPID_SCALPING" }] }, undefined, "DEMO");
    expect(partial[0].enabled).toBe(false);
    expect(partial[0].effectiveStatus).toBe("UNKNOWN");
  });

  it("a11y labels are engine-specific; busy engine disables only its own switch", () => {
    const rows = engineRowsFromPayloads(LIST_PAYLOAD, STATUS_PAYLOAD, "DEMO");
    expect(engineToggleA11yLabel(rows[1])).toBe("Enable Rapid AI Scalping");
    expect(switchDisabled("RAPID_SCALPING", rows[1])).toBe(true);
    expect(switchDisabled("RAPID_SCALPING", rows[0])).toBe(false);
    expect(switchDisabled(null, rows[2])).toBe(false);
  });

  it("account-type scope follows the active connection (DEMO default)", () => {
    expect(engineAccountTypeFor({ accountType: "LIVE" })).toBe("LIVE");
    expect(engineAccountTypeFor({ accountType: "DEMO" })).toBe("DEMO");
    expect(engineAccountTypeFor(null)).toBe("DEMO");
    expect(engineAccountTypeFor(undefined)).toBe("DEMO");
  });
});
