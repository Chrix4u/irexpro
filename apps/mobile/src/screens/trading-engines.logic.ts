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
    configs?: Record<
      "DEMO" | "LIVE",
      { enabled?: boolean } | undefined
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
