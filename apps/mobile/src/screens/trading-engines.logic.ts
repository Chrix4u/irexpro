/**
 * Trading Engines section logic (mobile, assignment §10) — pure helpers so
 * the UI stays thin and the behaviour is unit-testable without React Native.
 *
 * Engine selection on mobile is three INDEPENDENT switches (never radio
 * buttons); toggling is a preference write, never an authority grant.
 */

export type MobileEngineCode = "STANDARD_AI" | "RAPID_SCALPING" | "EXTENDED_SCALPING";

export interface MobileEngineRow {
  code: MobileEngineCode;
  displayName: string;
  enabled: boolean;
  effectiveStatus: "ACTIVE" | "DRAINING" | "SHADOW" | "INACTIVE" | "UNKNOWN";
  inactivityReasons: string[];
  researchStatus: string;
}

export interface MobileEngineListPayload {
  engines?: Array<{
    code: string;
    displayName?: string;
    defaultEnabled?: boolean;
    researchStatus?: string;
    harvestWindowSeconds?: number[];
    configs?: Record<
      "DEMO" | "LIVE",
      { enabled?: boolean; config?: Record<string, unknown>; revision?: number } | undefined
    >;
  }>;
}

export interface MobileEngineStatusPayload {
  engines?: Array<{
    engine: string;
    effectiveStatus?: string;
    inactivityReasons?: string[];
  }>;
}

/** Normalize API payloads (list + status) into renderable rows. */
export function engineRowsFromPayloads(
  list: MobileEngineListPayload | null | undefined,
  status: MobileEngineStatusPayload | null | undefined,
  accountType: "DEMO" | "LIVE",
): MobileEngineRow[] {
  const statusByEngine = new Map<string, { effectiveStatus?: string; inactivityReasons?: string[] }>();
  for (const s of status?.engines ?? []) statusByEngine.set(s.engine, s);

  return (list?.engines ?? [])
    .filter((e): e is NonNullable<typeof e> => Boolean(e))
    .map((e) => {
      const st = statusByEngine.get(e.code);
      const effective =
        st?.effectiveStatus === "ACTIVE" ||
        st?.effectiveStatus === "DRAINING" ||
        st?.effectiveStatus === "SHADOW" ||
        st?.effectiveStatus === "INACTIVE"
          ? st.effectiveStatus
          : "UNKNOWN";
      return {
        code: e.code as MobileEngineCode,
        displayName: e.displayName ?? e.code,
        enabled: e.configs?.[accountType]?.enabled ?? e.defaultEnabled ?? false,
        effectiveStatus: effective,
        inactivityReasons: st?.inactivityReasons ?? [],
        researchStatus: e.researchStatus ?? "",
      };
    });
}

/** Accessibility label for a row's switch — specific per engine. */
export function engineToggleA11yLabel(row: MobileEngineRow): string {
  return `Enable ${row.displayName}`;
}

/** One-line status summary under each switch. */
export function summarizeEngineRow(row: MobileEngineRow): string {
  const reasons = row.inactivityReasons.length > 0 ? ` (${row.inactivityReasons.join(", ")})` : "";
  const research = row.researchStatus === "RESEARCH_SHADOW_ONLY" ? " — research SHADOW only" : "";
  switch (row.effectiveStatus) {
    case "ACTIVE":
      return `Active — new entries enabled${research}`;
    case "DRAINING":
      return `Draining — open positions managed, no new entries${reasons}`;
    case "SHADOW":
      return `Shadow — evidence only, no orders${reasons}`;
    case "INACTIVE":
      return `Inactive${reasons}${research}`;
    default:
      return `Status unavailable${research}`;
  }
}

/** The switch must be disabled exactly when a toggle write is in flight. */
export function switchDisabled(busyEngine: MobileEngineCode | null, row: MobileEngineRow): boolean {
  return busyEngine === row.code;
}

/**
 * Account-type scope: mobile follows the active broker connection's account
 * type so DEMO and LIVE engine preferences never bleed into each other.
 */
export function engineAccountTypeFor(
  activeConnection: { accountType?: string } | null | undefined,
): "DEMO" | "LIVE" {
  return activeConnection?.accountType === "LIVE" ? "LIVE" : "DEMO";
}

// ═══════════════════════════════════════════════════════════════════════
// Full configuration parity (P1-3): the mobile app configures the SAME
// field set as the web app — harvest windows (including the 3-minute
// window), monetary / risk-adjusted / adaptive targets, lot sizing, APG,
// recovery duration/capacity, and concurrent limits.
// ═══════════════════════════════════════════════════════════════════════

export interface MobileEngineConfigInput {
  harvestWindowSeconds: number;
  requestedConcurrentPositions: number;
  profitTargetMode: "FIXED_MONETARY" | "RISK_ADJUSTED" | "ADAPTIVE";
  fixedNetTarget: string;
  riskFraction: number;
  adaptiveGivebackMultiple: number;
  lotSizingPreference: "RISK_BASED" | "FIXED_LOTS";
  fixedLots: string;
  apgEnabled: boolean;
  recoveryEnabled: boolean;
  maxRecoverySeconds: number;
  maxConcurrentRecovery: number;
  maxConcurrentPositions: number;
}

/** COMPLETE config payload — every schema field, so a save never resets
 *  unspecified parts to defaults (same contract as the web editor). */
export function buildEngineConfigPayload(input: MobileEngineConfigInput): Record<string, unknown> {
  return {
    window: { harvestWindowSeconds: input.harvestWindowSeconds },
    batch: { requestedConcurrentPositions: input.requestedConcurrentPositions },
    profitTarget: {
      mode: input.profitTargetMode,
      fixedNetTarget: input.fixedNetTarget,
      riskFraction: input.riskFraction,
      adaptiveGivebackMultiple: input.adaptiveGivebackMultiple,
    },
    lotSizing: { preference: input.lotSizingPreference, fixedLots: input.fixedLots },
    apg: { enabled: input.apgEnabled },
    recovery: {
      enabled: input.recoveryEnabled,
      maxRecoverySeconds: input.maxRecoverySeconds,
      maxConcurrentRecovery: input.maxConcurrentRecovery,
    },
    risk: { maxConcurrentPositions: input.maxConcurrentPositions },
  };
}

/** Legal harvest windows per engine (ESE includes the 3-minute window). */
export function harvestWindowOptions(code: MobileEngineCode): number[] {
  if (code === "RAPID_SCALPING") return [30, 60];
  if (code === "EXTENDED_SCALPING") return [60, 120, 180, 300];
  return [];
}

export const RECOVERY_DURATION_OPTIONS = [300, 900, 1800, 3600, 14400] as const;
export const RECOVERY_CAPACITY_OPTIONS = [1, 2, 3, 4, 5] as const;
export const CONCURRENT_LIMIT_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

/** Default config input seeded from a stored config payload (parser-safe). */
export function configInputFromPayload(
  code: MobileEngineCode,
  config: Record<string, unknown> | undefined | null,
): MobileEngineConfigInput {
  const c = (config ?? {}) as {
    window?: { harvestWindowSeconds?: number };
    batch?: { requestedConcurrentPositions?: number };
    profitTarget?: {
      mode?: string;
      fixedNetTarget?: string;
      riskFraction?: number;
      adaptiveGivebackMultiple?: number;
    };
    lotSizing?: { preference?: string; fixedLots?: string };
    apg?: { enabled?: boolean };
    recovery?: { enabled?: boolean; maxRecoverySeconds?: number; maxConcurrentRecovery?: number };
    risk?: { maxConcurrentPositions?: number };
  };
  const windows = harvestWindowOptions(code);
  return {
    harvestWindowSeconds:
      c.window?.harvestWindowSeconds && windows.includes(c.window.harvestWindowSeconds)
        ? c.window.harvestWindowSeconds
        : windows[0] ?? 0,
    requestedConcurrentPositions: c.batch?.requestedConcurrentPositions ?? 3,
    profitTargetMode:
      c.profitTarget?.mode === "FIXED_MONETARY" || c.profitTarget?.mode === "ADAPTIVE"
        ? c.profitTarget.mode
        : "RISK_ADJUSTED",
    fixedNetTarget: c.profitTarget?.fixedNetTarget ?? "5.00",
    riskFraction: c.profitTarget?.riskFraction ?? 0.6,
    adaptiveGivebackMultiple: c.profitTarget?.adaptiveGivebackMultiple ?? 1.0,
    lotSizingPreference: c.lotSizing?.preference === "FIXED_LOTS" ? "FIXED_LOTS" : "RISK_BASED",
    fixedLots: c.lotSizing?.fixedLots ?? "0.01",
    apgEnabled: c.apg?.enabled ?? true,
    recoveryEnabled: c.recovery?.enabled ?? true,
    maxRecoverySeconds: c.recovery?.maxRecoverySeconds ?? 1800,
    maxConcurrentRecovery: c.recovery?.maxConcurrentRecovery ?? 2,
    maxConcurrentPositions: c.risk?.maxConcurrentPositions ?? 3,
  };
}

/** One-line effective-config summary (parity with the web status surface). */
export function summarizeEngineConfig(
  code: MobileEngineCode,
  input: MobileEngineConfigInput,
): string {
  const window =
    input.harvestWindowSeconds > 0 ? `window ${input.harvestWindowSeconds}s` : "no windowed harvest";
  const target =
    input.profitTargetMode === "FIXED_MONETARY"
      ? `target ${input.fixedNetTarget} net`
      : input.profitTargetMode === "ADAPTIVE"
        ? `target adaptive ${input.adaptiveGivebackMultiple.toFixed(1)}x`
        : `target ${input.riskFraction.toFixed(1)}R`;
  const lots =
    input.lotSizingPreference === "FIXED_LOTS" ? `lots ${input.fixedLots}` : "risk-based lots";
  const apg = input.apgEnabled ? "APG on" : "APG off";
  const recovery = input.recoveryEnabled
    ? `recovery ≤${input.maxRecoverySeconds / 60}min/${input.maxConcurrentRecovery}`
    : "recovery off";
  const limits = `max ${input.maxConcurrentPositions} concurrent`;
  return [window, target, lots, apg, recovery, limits].filter(Boolean).join(" · ");
}
