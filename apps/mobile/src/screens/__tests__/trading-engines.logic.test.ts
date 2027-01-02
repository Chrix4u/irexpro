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

// ═══════════════════════════════════════════════════════════════════════
// Full configuration parity (P1-3)
// ═══════════════════════════════════════════════════════════════════════
import {
  buildEngineConfigPayload,
  configInputFromPayload,
  harvestWindowOptions,
  summarizeEngineConfig,
} from "../trading-engines.logic";

describe("mobile configuration parity (P1-3)", () => {
  it("harvest windows include the 3-minute window for ESE; RSE keeps 30/60s", () => {
    expect(harvestWindowOptions("EXTENDED_SCALPING")).toEqual([60, 120, 180, 300]);
    expect(harvestWindowOptions("RAPID_SCALPING")).toEqual([30, 60]);
    expect(harvestWindowOptions("STANDARD_AI")).toEqual([]);
  });

  it("buildEngineConfigPayload emits EVERY schema field (no silent default resets)", () => {
    const payload = buildEngineConfigPayload({
      harvestWindowSeconds: 180,
      requestedConcurrentPositions: 4,
      profitTargetMode: "FIXED_MONETARY",
      fixedNetTarget: "7.50",
      riskFraction: 0.8,
      adaptiveGivebackMultiple: 1.5,
      lotSizingPreference: "FIXED_LOTS",
      fixedLots: "0.02",
      apgEnabled: true,
      recoveryEnabled: true,
      maxRecoverySeconds: 900,
      maxConcurrentRecovery: 2,
      maxConcurrentPositions: 5,
    });
    expect(payload).toEqual({
      window: { harvestWindowSeconds: 180 },
      batch: { requestedConcurrentPositions: 4 },
      profitTarget: {
        mode: "FIXED_MONETARY",
        fixedNetTarget: "7.50",
        riskFraction: 0.8,
        adaptiveGivebackMultiple: 1.5,
      },
      lotSizing: { preference: "FIXED_LOTS", fixedLots: "0.02" },
      apg: { enabled: true },
      recovery: { enabled: true, maxRecoverySeconds: 900, maxConcurrentRecovery: 2 },
      risk: { maxConcurrentPositions: 5 },
    });
  });

  it("configInputFromPayload seeds stored values and fails closed to legal defaults", () => {
    const seeded = configInputFromPayload("EXTENDED_SCALPING", {
      window: { harvestWindowSeconds: 180 },
      profitTarget: { mode: "ADAPTIVE", adaptiveGivebackMultiple: 2.0 },
      recovery: { enabled: true, maxRecoverySeconds: 3600, maxConcurrentRecovery: 3 },
    });
    expect(seeded.harvestWindowSeconds).toBe(180);
    expect(seeded.profitTargetMode).toBe("ADAPTIVE");
    expect(seeded.adaptiveGivebackMultiple).toBe(2.0);
    expect(seeded.maxRecoverySeconds).toBe(3600);

    // Illegal stored window fails closed to the first legal window.
    const illegal = configInputFromPayload("RAPID_SCALPING", { window: { harvestWindowSeconds: 999 } });
    expect(illegal.harvestWindowSeconds).toBe(30);

    // Null payload → defaults.
    const defaults = configInputFromPayload("STANDARD_AI", null);
    expect(defaults.lotSizingPreference).toBe("RISK_BASED");
    expect(defaults.apgEnabled).toBe(true);
  });

  it("summarizeEngineConfig renders window, target, lots, APG, recovery and limits", () => {
    const summary = summarizeEngineConfig(
      "EXTENDED_SCALPING",
      configInputFromPayload("EXTENDED_SCALPING", {
        window: { harvestWindowSeconds: 180 },
        profitTarget: { mode: "FIXED_MONETARY", fixedNetTarget: "5.00" },
        lotSizing: { preference: "FIXED_LOTS", fixedLots: "0.02" },
        recovery: { enabled: true, maxRecoverySeconds: 1800, maxConcurrentRecovery: 2 },
        risk: { maxConcurrentPositions: 3 },
      }),
    );
    expect(summary).toContain("window 180s");
    expect(summary).toContain("target 5.00 net");
    expect(summary).toContain("lots 0.02");
    expect(summary).toContain("APG on");
    expect(summary).toContain("recovery ≤30min/2");
    expect(summary).toContain("max 3 concurrent");
  });
});
