type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableRecord(value: unknown): boolean {
  return value === null || isRecord(value);
}

function isNullableFiniteNumber(value: unknown): boolean {
  return (
    value === null || (typeof value === "number" && Number.isFinite(value))
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isNullableTimestamp(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isFastMarkProviderRow(value: unknown): value is UnknownRecord {
  if (!isRecord(value)) return false;
  return (
    isStringArray(value.freshInstruments) &&
    typeof value.freshInstrumentCount === "number" &&
    Number.isInteger(value.freshInstrumentCount) &&
    value.freshInstrumentCount >= 0 &&
    isStringArray(value.staleInstruments) &&
    isNullableTimestamp(value.latestObservedAt) &&
    isNullableTimestamp(value.latestReceivedAt) &&
    isNullableFiniteNumber(value.latestSourceLagMs) &&
    isNullableFiniteNumber(value.maxFreshSourceLagMs)
  );
}

function isFastMarkComparison(value: unknown): value is UnknownRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.instrument === "string" &&
    typeof value.streamProvider === "string" &&
    typeof value.timestampSkewMs === "number" &&
    Number.isFinite(value.timestampSkewMs) &&
    typeof value.divergencePips === "number" &&
    Number.isFinite(value.divergencePips) &&
    typeof value.divergenceBps === "number" &&
    Number.isFinite(value.divergenceBps) &&
    typeof value.streamObservedAt === "string" &&
    typeof value.referenceObservedAt === "string"
  );
}

function isFastMarkProviderHealth(value: unknown): value is UnknownRecord {
  if (
    !isRecord(value) ||
    !isRecord(value.providers) ||
    !isRecord(value.executionReference)
  ) {
    return false;
  }

  const providerRows = Object.values(value.providers);
  const reference = value.executionReference;
  return (
    typeof value.freshnessMaxAgeMs === "number" &&
    Number.isFinite(value.freshnessMaxAgeMs) &&
    value.freshnessMaxAgeMs > 0 &&
    providerRows.length > 0 &&
    providerRows.every(isFastMarkProviderRow) &&
    typeof reference.comparisonMaxSkewMs === "number" &&
    Number.isFinite(reference.comparisonMaxSkewMs) &&
    typeof reference.comparisonCount === "number" &&
    Number.isInteger(reference.comparisonCount) &&
    reference.comparisonCount >= 0 &&
    Array.isArray(reference.comparisons) &&
    reference.comparisons.every(isFastMarkComparison) &&
    isNullableFiniteNumber(reference.maxDivergencePips) &&
    isNullableFiniteNumber(reference.averageDivergencePips)
  );
}

export interface FastMarkFeedUiState {
  state: "LIVE" | "DEGRADED" | "M5_FALLBACK" | "UNAVAILABLE";
  provider: string | null;
  freshCount: number;
  expectedCount: number;
  streamingCount: number;
  fallbackCount: number;
  selectedInstrumentFallback: boolean;
  latestObservedAt: string | null;
  latestSourceLagMs: number | null;
  maxFreshSourceLagMs: number | null;
  divergencePips: number | null;
  divergenceBps: number | null;
  badgeLabel: string;
  badgeVariant: "success" | "warning" | "info";
}

const EXPECTED_FAST_MARK_INSTRUMENTS = 6;
const MAX_BLOCKED_GATE_SCORE = 95;
const MAX_BLOCKED_READINESS_SCORE = 69;

export type TradeReadinessBand = "WAITING" | "FORMING" | "READY";

/** The 0–100 needle is a point-in-time model score, NEVER a progress bar.
 * Repeated scans can leave it unchanged or decrease it without a stalled job. */
export function explainTradeReadinessScore(score: number, tradeExpected: boolean): string {
  const safeScore = Number.isFinite(score)
    ? Math.round(Math.max(0, Math.min(100, score)))
    : 0;
  return tradeExpected
    ? `${safeScore}/100 is the current model score, not a guaranteed broker fill.`
    : `${safeScore}/100 is a model score, not ${safeScore}% of a trade completed. Scanning continues; a new order requires separate model admission, timing, and risk approval.`;
}

export interface TradeReadinessUiState {
  score: number;
  /** Unknown is not a measured zero; consumers must hide the numeric dial. */
  scoreUnavailable?: boolean;
  band: TradeReadinessBand;
  headline: string;
  detail: string;
  /** Additional currently failing gates, distinct from the primary reason. */
  secondaryChecks?: string[];
  /** Scenario calculation only: cannot block or authorize execution. */
  researchNote?: string;
  tradeExpected: boolean;
  instrument: string | null;
  direction: "BUY" | "SELL" | null;
}

export interface DemoFocusedEntryDiagnosticView {
  scope: "ACTIVE_CTRADER_DEMO" | "NO_ACTIVE_CTRADER_DEMO_SESSION";
  windowMinutes: 60;
  evaluatedDecisions: number;
  candidateDecisions: number;
  brokerAuthorizedDecisions: number;
  executionSucceeded: number;
  sessionInactiveDecisions: number;
  sessionAgeMinutes: number;
  lastDecisionAgeSeconds: number | null;
  planBAdmittedDecisions: number;
  planBReversalTimingHeldDecisions: number;
  planBReversalM1AbstainedDecisions: number;
  planBAdmittedM1ContinuationRouteMismatchDecisions: number;
  rolloverRegimeDecisions: number;
  primaryPathDecisions: number;
  primaryReliabilityVetoDecisions: number;
  eligibleFallbackProbationVetoDecisions: number;
  operatingState:
    | "NO_ACTIVE_SESSION"
    | "NO_RECENT_SCANS"
    | "STALE_SCAN_EVIDENCE"
    | "NO_RECENT_CANDIDATES"
    | "SCANNING_NO_APPROVED_ENTRY"
    | "RECENT_ENTRY_AUTHORIZATION";
  leadingBlockers: Array<{ code: string; label: string; count: number }>;
  leadingPlanBReasons: Array<{ code: string; label: string; count: number }>;
  onlyCurrentSession: true;
}

/** Validate server evidence; a client cannot construct execution authority. */
export function hasDemoFocusedEntryDiagnosticUiShape(
  value: unknown,
): value is DemoFocusedEntryDiagnosticView {
  if (!isRecord(value) ||
    !["ACTIVE_CTRADER_DEMO", "NO_ACTIVE_CTRADER_DEMO_SESSION"].includes(String(value.scope)) ||
    value.windowMinutes !== 60 ||
    value.onlyCurrentSession !== true ||
    !Array.isArray(value.leadingBlockers) ||
    value.leadingBlockers.length > 3 ||
    !Array.isArray(value.leadingPlanBReasons) ||
    value.leadingPlanBReasons.length > 3) return false;
  const numbers = [
    value.evaluatedDecisions,
    value.candidateDecisions,
    value.brokerAuthorizedDecisions,
    value.executionSucceeded,
    value.sessionInactiveDecisions,
    value.sessionAgeMinutes,
    value.planBAdmittedDecisions,
    value.planBReversalTimingHeldDecisions,
    value.planBReversalM1AbstainedDecisions,
    value.planBAdmittedM1ContinuationRouteMismatchDecisions,
    value.rolloverRegimeDecisions,
    value.primaryPathDecisions,
    value.primaryReliabilityVetoDecisions,
    value.eligibleFallbackProbationVetoDecisions,
  ];
  if (!numbers.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0))
    return false;
  if (![
    "NO_ACTIVE_SESSION",
    "NO_RECENT_SCANS",
    "STALE_SCAN_EVIDENCE",
    "NO_RECENT_CANDIDATES",
    "SCANNING_NO_APPROVED_ENTRY",
    "RECENT_ENTRY_AUTHORIZATION",
  ].includes(String(value.operatingState))) return false;
  if (value.lastDecisionAgeSeconds !== null && (
    typeof value.lastDecisionAgeSeconds !== "number" ||
    !Number.isSafeInteger(value.lastDecisionAgeSeconds) ||
    value.lastDecisionAgeSeconds < 0
  )) return false;
  if (value.scope === "ACTIVE_CTRADER_DEMO" &&
      (value.evaluatedDecisions as number) > 0 &&
      value.lastDecisionAgeSeconds === null) return false;
  if (value.operatingState === "STALE_SCAN_EVIDENCE" && (
      (value.evaluatedDecisions as number) === 0 ||
      value.lastDecisionAgeSeconds === null ||
      value.lastDecisionAgeSeconds < 240
  )) return false;
  const candidateCount = value.candidateDecisions as number;
  const evaluatedCount = value.evaluatedDecisions as number;
  const primaryCount = value.primaryPathDecisions as number;
  if ((value.planBReversalM1AbstainedDecisions as number) >
        (value.planBReversalTimingHeldDecisions as number) ||
      (value.planBReversalTimingHeldDecisions as number) > evaluatedCount ||
      (value.planBAdmittedM1ContinuationRouteMismatchDecisions as number) >
        (value.planBAdmittedDecisions as number) ||
      (value.planBAdmittedM1ContinuationRouteMismatchDecisions as number) > candidateCount ||
      (value.rolloverRegimeDecisions as number) > evaluatedCount ||
      primaryCount > candidateCount ||
    (value.planBAdmittedDecisions as number) > candidateCount ||
    (value.primaryReliabilityVetoDecisions as number) > primaryCount ||
    (value.eligibleFallbackProbationVetoDecisions as number) > candidateCount)
    return false;
  if (value.scope === "NO_ACTIVE_CTRADER_DEMO_SESSION" && (
      value.operatingState !== "NO_ACTIVE_SESSION" || value.sessionAgeMinutes !== 0 ||
      value.lastDecisionAgeSeconds !== null
    )) return false;
  const validReason = (reason: unknown): boolean =>
    isRecord(reason) &&
    typeof reason.code === "string" && reason.code.length < 100 &&
    typeof reason.label === "string" && reason.label.length < 120 &&
    typeof reason.count === "number" &&
    Number.isSafeInteger(reason.count) && reason.count > 0;
  return value.leadingBlockers.every(validReason) &&
    value.leadingPlanBReasons.every((reason) =>
      validReason(reason) && (reason.count as number) <= candidateCount);
}

export interface DemoEntryEvidenceSummary {
  headline: string;
  detail: string;
  delayed: boolean;
}

/**
 * Account-scoped executed/authorized funnel rather than the animated scanner
 * stage. The numbers are repeated model decisions, not independent trade
 * opportunities, and never imply execution permission.
 */
export function summarizeDemoEntryEvidence(
  evidence: DemoFocusedEntryDiagnosticView | null,
): DemoEntryEvidenceSummary | null {
  if (!evidence || evidence.scope !== "ACTIVE_CTRADER_DEMO") return null;
  const headline =
    `Last 60 min: ${evidence.evaluatedDecisions.toLocaleString("en-US")} model checks · ` +
    `${evidence.planBAdmittedDecisions.toLocaleString("en-US")} Plan B admitted · ` +
    `${evidence.brokerAuthorizedDecisions.toLocaleString("en-US")} broker-authorized · ` +
    `${evidence.executionSucceeded.toLocaleString("en-US")} executed`;
  if (
    evidence.operatingState === "STALE_SCAN_EVIDENCE" ||
    evidence.operatingState === "NO_RECENT_SCANS"
  ) {
    return {
      headline,
      detail:
        "Decision evidence is delayed. Moving scanner graphics do not prove a fresh model decision.",
      delayed: true,
    };
  }
  if (evidence.brokerAuthorizedDecisions === 0) {
    const leading = evidence.leadingBlockers[0];
    return {
      headline,
      detail: leading
        ? `No broker-authorized entry. Most frequent gate: ${leading.label} (${leading.count} repeated decisions).`
        : "No broker-authorized entry in this window; model admission and entry timing still govern.",
      delayed: false,
    };
  }
  return {
    headline,
    detail:
      "Authorization is not an executed fill. Broker dispatch and reconciliation determine actual trades.",
    delayed: false,
  };
}

export interface M1TacticalStatusView {
  enabled: boolean;
  phase: string;
  primaryEngineCode?: string;
  primaryEngineDisplayName?: string;
  authorityMode?: "DEMO_FULL_AUTO" | "PAPER_RESEARCH" | "SHADOW" | string;
  m1TacticalRole?: string;
  /** Broker-native DEMO pairs allowed to submit new positions (server-authoritative). */
  demoEntryInstruments?: string[];
  /** Watched pairs that only generate research decisions, never new entries. */
  researchOnlyInstruments?: string[];
  /** Server-authoritative current reversal/early-transition DEMO experiment. */
  advisoryAlternatePilot?: {
    enabled: boolean;
    activeNow: boolean;
    startsAt: string;
    /** Null means the authorized continuous DEMO trial has no quota. */
    endsAt: string | null;
    maxEntries: number | null;
    maxLot: number;
    exactBroker: string;
    allowedRoutes: string[];
  };
  /** Owner-scoped broker DEMO-only authorization window; display, not an execution control. */
  counterDemoPilot?: {
    enabled: boolean;
    activeNow: boolean;
    startsAt: string;
    endsAt: string;
    maxEntries: number;
    maxLot: number;
    exactBroker: string;
  };
  lastRunAt: string | null;
  lastError: string | null;
  marketReadiness?: Record<
    string,
    {
      ready: boolean;
      reason: string;
      authority: string | null;
      observedAt: string;
      /** UTC broker candle age evidence, never an execution override. */
      detail?: string;
    }
  >;
  latestDecision: {
    instrument: string;
    direction: "BUY" | "SELL";
    route: string;
    barTime: string;
    /** Optional for older API releases. Never infer from the scanner policy. */
    evaluatedAccountType?: "LIVE" | "DEMO" | "PAPER" | null;
    evaluatedAt?: string | null;
    confidence: number;
    netExpectedR: number;
    executionAuthority: "NONE" | "PAPER_ONLY_RESEARCH" | "BROKER_NATIVE";
    blockers: string[];
    outcomeState: string | null;
    primaryEngineCode?: string | null;
    primaryConfidence?: number | null;
    primaryNetExpectedR?: number | null;
    planBRoute?: string | null;
    planBRegime?: string | null;
    planBRegimeAllowed?: boolean | null;
    planBPaperAdmitted?: boolean | null;
    multimodelExecutable?: boolean | null;
    multimodelAuthorityPath?: string | null;
    multimodelRescueVolumeCap?: number | null;
    trainedExpertState?: string | null;
    trainedExpertReason?: string | null;
    trainedExpertDirection?: "BUY" | "SELL" | null;
    trainedExpertConfidence?: number | null;
    trainedExpertLongVotes?: number | null;
    trainedExpertShortVotes?: number | null;
    m1TacticalRole?: string | null;
    m1TimingRoute?: string;
    m1TimingReason?: string | null;
    primaryBlockerGroup?: string | null;
    primaryBlockerCode?: string | null;
    modelDriftState?: string | null;
    modelDriftDiagnostics?: string[];
    brokerCommissionResearchReason?: string | null;
    brokerCommissionSampleCount?: number | null;
    brokerCommissionP90CostR?: number | null;
    m1EstimatedNetAfterCommissionR?: number | null;
    planBEstimatedNetAfterCommissionR?: number | null;
    demoCostBreakEvenStopPrice?: number | null;
    demoAlternativeCostR?: number | null;
  } | null;
}

export function hasM1TacticalStatusUiShape(
  value: unknown,
): value is M1TacticalStatusView {
  if (
    !isRecord(value) ||
    typeof value.enabled !== "boolean" ||
    typeof value.phase !== "string"
  ) {
    return false;
  }
  if (
    !isNullableTimestamp(value.lastRunAt) ||
    !(value.lastError === null || typeof value.lastError === "string")
  ) {
    return false;
  }
  if (
    (value.demoEntryInstruments !== undefined &&
      !isStringArray(value.demoEntryInstruments)) ||
    (value.researchOnlyInstruments !== undefined &&
      !isStringArray(value.researchOnlyInstruments))
  ) return false;
  if (value.advisoryAlternatePilot !== undefined) {
    const pilot = value.advisoryAlternatePilot;
    if (!isRecord(pilot) ||
        typeof pilot.enabled !== "boolean" ||
        typeof pilot.activeNow !== "boolean" ||
        typeof pilot.startsAt !== "string" ||
        !isNullableTimestamp(pilot.startsAt) ||
        !isNullableTimestamp(pilot.endsAt) ||
        !(
          pilot.continuousEvidence === true
            ? pilot.endsAt === null && pilot.maxEntries === null
            : typeof pilot.endsAt === "string" &&
              Number.isSafeInteger(pilot.maxEntries) &&
              (pilot.maxEntries as number) >= 1
        ) ||
        typeof pilot.maxLot !== "number" ||
        !Number.isFinite(pilot.maxLot) ||
        pilot.maxLot <= 0 ||
        typeof pilot.exactBroker !== "string" ||
        pilot.exactBroker.length > 80 ||
        !isStringArray(pilot.allowedRoutes)) return false;
  }
  if (value.counterDemoPilot !== undefined) {
    const pilot = value.counterDemoPilot;
    if (!isRecord(pilot) ||
        typeof pilot.enabled !== "boolean" ||
        typeof pilot.activeNow !== "boolean" ||
        typeof pilot.startsAt !== "string" ||
        !isNullableTimestamp(pilot.startsAt) ||
        typeof pilot.endsAt !== "string" ||
        !isNullableTimestamp(pilot.endsAt) ||
        !Number.isSafeInteger(pilot.maxEntries) ||
        (pilot.maxEntries as number) < 1 ||
        typeof pilot.maxLot !== "number" ||
        !Number.isFinite(pilot.maxLot) ||
        pilot.maxLot <= 0 ||
        typeof pilot.exactBroker !== "string" ||
        pilot.exactBroker.length > 80) return false;
  }
  if (value.latestDecision === null) return true;
  if (!isRecord(value.latestDecision)) return false;
  const decision = value.latestDecision;
  const commissionNumbers = [
    "brokerCommissionSampleCount",
    "brokerCommissionP90CostR",
    "m1EstimatedNetAfterCommissionR",
    "planBEstimatedNetAfterCommissionR",
  ];
  if (
    commissionNumbers.some(
      (key) =>
        decision[key] !== undefined &&
        decision[key] !== null &&
        (typeof decision[key] !== "number" || !Number.isFinite(decision[key])),
    ) ||
    (decision.brokerCommissionResearchReason !== undefined &&
      decision.brokerCommissionResearchReason !== null &&
      typeof decision.brokerCommissionResearchReason !== "string") ||
    (decision.trainedExpertReason !== undefined &&
      decision.trainedExpertReason !== null &&
      (typeof decision.trainedExpertReason !== "string" ||
        decision.trainedExpertReason.length > 100))
  )
    return false;
  if (
    (decision.modelDriftState !== undefined &&
      decision.modelDriftState !== null &&
      typeof decision.modelDriftState !== "string") ||
    (decision.modelDriftDiagnostics !== undefined &&
      (!isStringArray(decision.modelDriftDiagnostics) ||
        decision.modelDriftDiagnostics.length > 8))
  )
    return false;
  return (
    typeof decision.instrument === "string" &&
    (decision.direction === "BUY" || decision.direction === "SELL") &&
    typeof decision.route === "string" &&
    typeof decision.barTime === "string" &&
    typeof decision.confidence === "number" &&
    Number.isFinite(decision.confidence) &&
    typeof decision.netExpectedR === "number" &&
    Number.isFinite(decision.netExpectedR) &&
    (decision.executionAuthority === "NONE" ||
      decision.executionAuthority === "PAPER_ONLY_RESEARCH" ||
      decision.executionAuthority === "BROKER_NATIVE") &&
    isStringArray(decision.blockers) &&
    (decision.outcomeState === null ||
      typeof decision.outcomeState === "string")
  );
}

export interface ActiveModelUiState {
  label: string;
  engineCode: string;
  authorityLabel: string;
  evaluatedAccountLabel: string;
  planBLabel: string;
  trainedExpertLabel: string;
  m1TimingLabel: string;
  executable: boolean;
}

function routeLabel(value: string | null | undefined): string {
  if (!value) return "Awaiting route";
  const phrase = value
    .replace(/^M1_/, "")
    .split("_")
    .filter(Boolean)
    .map((part) => part.toLowerCase())
    .join(" ");
  return phrase
    ? phrase.charAt(0).toUpperCase() + phrase.slice(1)
    : "Awaiting route";
}

/** Explain persisted model-feature deviations without treating confidence as execution approval. */
function driftEvidenceLabel(diagnostics: string[] | undefined): string | null {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  const features: Record<string, string> = {
    confidence: "model confidence",
    extensionAtr: "price extension versus ATR",
    volatilityScore: "market volatility",
    emaSeparation: "moving-average separation",
    mtfStrength: "higher-timeframe strength",
    rsi14: "RSI",
    directionalMomentumAtr: "directional momentum versus ATR",
  };
  const reasons: Record<string, string> = {
    HARD_HIGH: "above the hard validation range",
    HARD_LOW: "below the hard validation range",
    STRESSED_HIGH: "above the usual validation range",
    STRESSED_LOW: "below the usual validation range",
    INVALID: "not a valid numeric observation",
  };
  const labels = diagnostics.slice(0, 3).flatMap((diagnostic) => {
    const [feature, reason] = diagnostic.split(":");
    return features[feature] && reasons[reason]
      ? [`${features[feature]} ${reasons[reason]}`]
      : [];
  });
  return labels.length ? labels.join("; ") : null;
}

function percentLabel(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`
    : "—";
}

export function deriveActiveModelUiState(value: unknown): ActiveModelUiState {
  const status = hasM1TacticalStatusUiShape(value) ? value : null;
  const decision = status?.latestDecision ?? null;
  const engineCode =
    status?.primaryEngineCode ??
    decision?.primaryEngineCode ??
    "irexpro-m1-tactical";
  const multimodel = engineCode === "irexpro-multimodel-ensemble-v1";
  const authorityLabel = status?.authorityMode
    ? status.authorityMode.replaceAll("_", " ")
    : "RESEARCH";
  const account = decision?.evaluatedAccountType;
  const evaluationTime = decision?.evaluatedAt;
  const evaluatedAccountLabel =
    (account === "LIVE" || account === "DEMO" || account === "PAPER") &&
    typeof evaluationTime === "string" &&
    Number.isFinite(Date.parse(evaluationTime))
      ? `${account} · ${new Date(evaluationTime).toISOString().slice(0, 16).replace("T", " ")} UTC`
      : "Unverified";
  // Plan-B keeps a legacy strategyRoute even when the current market regime
  // is rejected. Never describe that fallback label as a qualified setup.
  const planBLabel =
    decision?.multimodelAuthorityPath === "FORECAST_SHADOW_CONSENSUS"
      ? "DEMO model consensus · predicted economics in shadow"
      : decision?.planBRegimeAllowed === false
      ? `No qualified strategy route · ${routeLabel(decision.planBRegime)}`
      : decision?.planBPaperAdmitted === false
        ? `Plan-B not admitted · ${routeLabel(decision.planBRoute)}`
        : decision?.planBRoute
          ? `${routeLabel(decision.planBRoute)} · ${percentLabel(decision.primaryConfidence)}`
          : "Plan-B · awaiting consensus";
  const direction = decision?.trainedExpertDirection ?? null;
  const longVotes = finite(decision?.trainedExpertLongVotes);
  const shortVotes = finite(decision?.trainedExpertShortVotes);
  const totalVotes = (longVotes ?? 0) + (shortVotes ?? 0);
  const directionalVotes =
    direction === "BUY" ? longVotes : direction === "SELL" ? shortVotes : null;
  const expertRoleLabel =
    decision?.multimodelAuthorityPath === "FORECAST_SHADOW_CONSENSUS"
      ? "DEMO unanimous forecast-shadow authority"
      : decision?.multimodelAuthorityPath === "HIGH_CONVICTION_RESCUE"
        ? "High-conviction authority"
        : "Shadow challenger";
  const trainedExpertLabel =
    direction && directionalVotes != null && totalVotes > 0
      ? `${expertRoleLabel} · ${directionalVotes}/${totalVotes} ${direction} votes · ${percentLabel(decision?.trainedExpertConfidence)}`
      : decision?.trainedExpertState === "UNAVAILABLE" &&
          decision?.trainedExpertReason === "BROKER_MARKET_DATA_UNAVAILABLE"
        ? "Shadow challenger · waiting for broker MTF history"
        : decision?.trainedExpertState
          ? `${expertRoleLabel} · ${decision.trainedExpertState.replaceAll("_", " ")}`
        : `${expertRoleLabel} · awaiting score`;
  const m1Route = decision?.m1TimingRoute ?? decision?.route;
  const m1Reason = decision?.m1TimingReason;
  const waitingForM1 =
    m1Route === "ABSTAIN" &&
    typeof m1Reason === "string" &&
    m1Reason.length > 0;
  const reversalMismatch =
    decision?.planBPaperAdmitted === true &&
    decision?.planBRoute === "CONFIRMED_REVERSAL" &&
    m1Route === "M1_TREND_CONTINUATION";
  const m1TimingLabel = waitingForM1
    ? `M1 timing · Wait: ${routeLabel(m1Reason)}`
    : reversalMismatch
      ? "M1 timing · Trend continuation (reversal not confirmed)"
      : `M1 timing · ${routeLabel(m1Route)}`;
  // Missing or invalid decision is never executable. A failed dispatch
  // cannot be called quorum-ready, even if the model had once admitted it.
  const executable = Boolean(decision) &&
    (decision?.multimodelExecutable === true ||
      (decision?.multimodelExecutable == null &&
        decision?.executionAuthority !== "NONE")) &&
    decision?.blockers?.length === 0 &&
    (decision.outcomeState == null || decision.outcomeState === "EXECUTION_SUCCEEDED");

  return {
    label: multimodel
      ? "Multi-model ensemble · ACTIVE"
      : "M1 tactical · ACTIVE",
    engineCode,
    authorityLabel,
    evaluatedAccountLabel,
    planBLabel,
    trainedExpertLabel,
    m1TimingLabel,
    executable,
  };
}

export interface TradeReadinessUiInput {
  automationOn: boolean;
  /** False means the authoritative session read is pending, failed or stale. */
  sessionStatusKnown?: boolean;
  // The exact selected session broker's server-reported automation authority.
  // A RUNNING UI session is not sufficient when provider authorization is CONNECTED.
  brokerAccountType?: string | null;
  brokerId?: string | null;
  brokerAuthorizationStatus?: string | null;
  scannerStatus: unknown;
  m1TacticalStatus?: unknown;
  fastMarkState?: FastMarkFeedUiState["state"] | null;
  fallbackConfidence?: number | null;
  fallbackThreshold?: number | null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizedProgress(
  value: number | null,
  target: number | null,
): number {
  if (value == null || target == null || target <= 0) return 0;
  return Math.max(0, Math.min(1, value / target));
}

/**
 * Customer-facing summary of the current trading gates.
 *
 * This is presentation-only. It never grants execution authority and can only
 * enter the green zone when the backend has already declared the current PAPER
 * setup execution-eligible. Fast-mark health can reduce readiness, never raise it.
 */
export function deriveTradeReadinessUiState(
  input: TradeReadinessUiInput,
): TradeReadinessUiState {
  const waiting = (
    score: number,
    headline: string,
    detail: string,
    instrument: string | null = null,
    direction: "BUY" | "SELL" | null = null,
  ): TradeReadinessUiState => ({
    score: Math.max(0, Math.min(100, Math.round(score))),
    band: score >= 40 ? "FORMING" : "WAITING",
    headline,
    detail,
    tradeExpected: false,
    instrument,
    direction,
  });

  if (input.sessionStatusKnown === false) {
    return {
      ...waiting(0, "Verifying AI session — status unknown", "The session status could not be verified yet. This is a dashboard data delay, not confirmation that trading has stopped. Current readiness is unavailable until a verified response returns. Server-side protections and existing Start/Stop requirements remain unchanged."),
      scoreUnavailable: true,
    };
  }

  if (!input.automationOn) {
    return waiting(
      0,
      "AI Trading is stopped",
      "Start AI Trading when you want iRexPro to evaluate and execute qualified opportunities.",
    );
  }

  const m1Status = hasM1TacticalStatusUiShape(input.m1TacticalStatus)
    ? input.m1TacticalStatus
    : null;
  const m1Decision =
    m1Status?.enabled === true ? m1Status.latestDecision : null;
  if (
    input.brokerAccountType === "DEMO" &&
    input.brokerId !== "paper-broker" &&
    typeof input.brokerAuthorizationStatus === "string" &&
    input.brokerAuthorizationStatus !== "ACTIVE"
  ) {
    return waiting(
      9,
      "DEMO broker automation inactive — new trades paused",
      `Your DEMO broker authorization is ${input.brokerAuthorizationStatus}, not ACTIVE. The AI session can be running while the broker refuses new orders. Use Enable DEMO automation to request activation through the existing validated broker endpoint; model and risk gates remain enforced.`,
      m1Decision?.instrument ?? null,
      m1Decision?.direction ?? null,
    );
  }
  // A broad scanner's 90–100% confidence cannot authorize Pepperstone DEMO
  // execution if its independent Plan B/M1 decision is missing or malformed.
  if (input.brokerAccountType === "DEMO" &&
      input.brokerId !== "paper-broker" && !m1Decision) {
    return waiting(
      49,
      "Awaiting verified Plan-B decision — no trade authorized",
      "DEMO is connected, but its current Plan B/M1 execution decision is unavailable or not qualified. Scanner confidence and green animations cannot authorize a broker order.",
    );
  }
  if (m1Decision) {
    const selectedReadiness =
      m1Status?.marketReadiness?.[m1Decision.instrument] ?? null;
    if (
      selectedReadiness?.ready === false &&
      selectedReadiness.reason.startsWith("BROKER_")
    ) {
      // Server-generated historical bar provenance, displayed as UTC only.
      // Missing/malformed detail never changes readiness or execution status.
      const lastClosedRaw =
        typeof selectedReadiness.detail === "string"
          ? selectedReadiness.detail.split("lastClosedAt=")[1]?.split(" ")[0]
          : undefined;
      const closedAtMs = lastClosedRaw ? Date.parse(lastClosedRaw) : NaN;
      const lastClosedNote = Number.isFinite(closedAtMs)
        ? ` Last verified broker candle closed at ${new Date(closedAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC.`
        : "";
      if (selectedReadiness.reason === "BROKER_M1_STALE") {
        return waiting(
          8,
          "Broker M1 feed stale — trading paused",
          `The latest broker-native M1 candle is stale, so iRexPro has paused new entries rather than trade on old prices. Scanning and execution resume automatically when fresh broker candles return.${lastClosedNote}`,
          m1Decision.instrument,
          m1Decision.direction,
        );
      }
      if (selectedReadiness.reason === "BROKER_M5_CONTEXT_STALE") {
        return waiting(
          12,
          "Broker M5 candles stale — trading paused",
          `The latest completed broker-native M5 candle is missing or older than the required 10-minute freshness limit. iRexPro is refreshing M5 context and will reevaluate the setup automatically; other trade gates still apply.${lastClosedNote}`,
          m1Decision.instrument,
          m1Decision.direction,
        );
      }
      if (selectedReadiness.reason === "BROKER_M15_CONTEXT_STALE") {
        return waiting(
          12,
          "Broker M15 candles stale — trading paused",
          `The latest completed broker-native M15 candle is missing or older than the required 20-minute freshness limit. New entries remain paused until context is valid, after which all model and risk gates are evaluated again.${lastClosedNote}`,
          m1Decision.instrument,
          m1Decision.direction,
        );
      }
      if (selectedReadiness.reason === "BROKER_FEATURE_CONTEXT_UNAVAILABLE") {
        return waiting(
          12,
          "Broker feature history incomplete — trading paused",
          "The broker-native M1/M5/M15/H1/H4 history is not sufficient to calculate the required tactical features. A market-data connection alone does not make the setup executable; collection and risk checks remain fail-closed.",
          m1Decision.instrument,
          m1Decision.direction,
        );
      }
      if (
        selectedReadiness.reason === "BROKER_SPREAD_UNAVAILABLE" ||
        selectedReadiness.reason === "BROKER_SPREAD_UNUSABLE"
      ) {
        return waiting(
          15,
          "Broker execution spread unavailable — trading paused",
          "iRexPro cannot verify a usable live broker spread, so it is refusing new entries until execution-cost evidence recovers automatically.",
          m1Decision.instrument,
          m1Decision.direction,
        );
      }
      return waiting(
        10,
        "Broker market data unavailable — trading paused",
        "The broker-native market-data path is not ready, so iRexPro is refusing new entries until fresh execution-grade data returns automatically.",
        m1Decision.instrument,
        m1Decision.direction,
      );
    }

    const blockers = m1Decision.blockers;
    const multimodelPrimary =
      m1Decision.primaryEngineCode === "irexpro-multimodel-ensemble-v1" ||
      m1Status?.primaryEngineCode === "irexpro-multimodel-ensemble-v1";
    const finalExecutionBlocked =
      m1Decision.outcomeState != null &&
      m1Decision.outcomeState !== "EXECUTION_SUCCEEDED";
    const executionEligible =
      (m1Decision.multimodelExecutable ??
        m1Decision.executionAuthority !== "NONE") === true &&
      blockers.length === 0 &&
      !finalExecutionBlocked;
    const primaryConfidence =
      finite(m1Decision.primaryConfidence) ?? m1Decision.confidence;
    let score = Math.max(0, Math.min(100, primaryConfidence * 100));
    if (!executionEligible) {
      score = Math.min(score, MAX_BLOCKED_READINESS_SCORE);
    }

    const newsBlocked = blockers.includes("EVENT_RISK_HIGH_IMPACT_BLOCK");
    // A news-calendar embargo is not an account balance or exposure rejection.
    // This fallback also handles older API servers that classified EVENT_RISK
    // as the generic RISK_OR_ACCOUNT group.
    const actualAccountGuard = blockers.some((blocker) =>
      /^(ACCOUNT_|M1_PORTFOLIO_NET_LOSS_STREAK_BRAKE|M1_FAST_STOP_REGIME_BRAKE|M1_DEMO_ACCOUNT_|M1_SESSION_INACTIVE)/.test(blocker),
    );
    const accountRiskPrimary =
      actualAccountGuard ||
      (m1Decision.primaryBlockerGroup === "RISK_OR_ACCOUNT" &&
        m1Decision.primaryBlockerCode !== "EVENT_RISK_HIGH_IMPACT_BLOCK" &&
        !newsBlocked);
    const newsPrimary = newsBlocked && !accountRiskPrimary;
    const driftBlocked = blockers.includes("DRIFT_OUT_OF_DISTRIBUTION");
    const routeShadow = blockers.includes("M1_PHASE_ROUTE_SHADOW");
    const reliabilityBlocked = blockers.some((blocker) =>
      blocker.includes("RELIABILITY"),
    );
    if (driftBlocked) {
      // Drift remains an execution veto, but the meter should still communicate
      // the model's actual setup strength. The general blocked cap above keeps
      // blocked setups out of the READY zone without compressing 55–69% setups
      // back into WAITING.
    } else if (reliabilityBlocked) score = Math.min(score, 58);
    if (routeShadow) score = Math.min(score, 59);

    const rounded = Math.round(score);
    if (finalExecutionBlocked) {
      return {
        score: Math.min(rounded, 59),
        band: "FORMING",
        headline: "Final risk check blocked this setup",
        detail:
          m1Decision.outcomeState === "RISK_REJECTED"
            ? "The model setup qualified, but the final account-risk check rejected dispatch. iRexPro will keep scanning for the next executable setup."
            : "The model setup qualified, but the final execution path did not complete. iRexPro will keep scanning for the next executable setup.",
        tradeExpected: false,
        instrument: m1Decision.instrument,
        direction: m1Decision.direction,
      };
    }
    // Scanning six pairs does not make the three research-only pairs
    // executable. Surface the true instrument scope before quality warnings.
    const researchOnlyDecision =
      blockers.includes("M1_DEMO_INSTRUMENT_RESEARCH_ONLY") ||
      (m1Status?.authorityMode === "DEMO_FULL_AUTO" &&
        m1Status.researchOnlyInstruments?.includes(m1Decision.instrument) ===
          true);
    if (researchOnlyDecision) {
      const entryPairs = m1Status?.demoEntryInstruments?.length
        ? m1Status.demoEntryInstruments.join(", ")
        : "the approved DEMO entry pairs";
      const expectedR =
        typeof m1Decision.netExpectedR === "number" &&
        Number.isFinite(m1Decision.netExpectedR)
          ? ` This baseline signal estimate is ${m1Decision.netExpectedR.toFixed(2)}R after estimated spread/slippage; it is distinct from the shadow-only historical commission estimate.`
          : "";
      return {
        score: Math.min(rounded, 59),
        band: "WAITING",
        headline: "Research-only pair — no DEMO entry",
        detail:
          `${m1Decision.instrument} is scanned for research, not broker execution. Only ${entryPairs} are eligible to open trades under the current cTrader DEMO policy.` +
          expectedR +
          " The separate historical commission gate is shadow-only and cannot change this pair's status.",
        tradeExpected: false,
        instrument: m1Decision.instrument,
        direction: m1Decision.direction,
      };
    }

    if (executionEligible) {
      const forecastShadowConsensus =
        m1Decision.multimodelAuthorityPath === "FORECAST_SHADOW_CONSENSUS";
      const highConvictionRescue =
        m1Decision.multimodelAuthorityPath === "HIGH_CONVICTION_RESCUE";
      const rescueCap = finite(m1Decision.multimodelRescueVolumeCap);
      return {
        score: rounded,
        band: "READY",
        headline: forecastShadowConsensus
          ? "Qualified DEMO consensus — forecasts shadow-only"
          : highConvictionRescue
            ? "High-conviction DEMO setup ready"
            : "Trade conditions ready",
        detail: forecastShadowConsensus
          ? "The direction, entry timing and three fresh broker-native trained experts agree. Forecast profit and historical commission estimates are collected for research, not used as vetoes for this capped 0.20-lot DEMO route. Actual broker spread validity, stop-loss, model drift, economic-news, account, portfolio and risk checks remain mandatory."
          : highConvictionRescue
          ? `The high-conviction DEMO rescue is active: three trained experts are unanimously aligned with this broker-native setup, expectancy and execution-cost checks are positive, and the older admission/drift veto has been simplified. This rescue path is capped at ${(rescueCap ?? 0.2).toFixed(2)} lot and still passes the final account-risk engine.`
          : multimodelPrimary
            ? "The promoted PAPER champion has passed its original Plan-B admission and governance gates; M1 is supplying timing and trade geometry, while the trained XGBoost challenger remains shadow-only evidence."
            : "The active M1 broker-native setup has passed its model, market, risk and execution gates.",
        tradeExpected: true,
        instrument: m1Decision.instrument,
        direction: m1Decision.direction,
      };
    }

    const trainedExpertBlocked = blockers.some((blocker) =>
      blocker.startsWith("MULTIMODEL_TRAINED_EXPERT_"),
    );
    const planBBlocked = blockers.includes("MULTIMODEL_PLAN_B_NOT_ADMITTED");
    const trendExtendedNotQualified =
      planBBlocked &&
      m1Decision.planBRegimeAllowed === false &&
      m1Decision.planBRegime === "TREND_EXTENDED";
    const m1HigherTimeframeConflict =
      m1Decision.m1TimingRoute === "ABSTAIN" &&
      m1Decision.m1TimingReason === "HIGHER_TIMEFRAME_CONFLICT";
    const m1TimingConfirmed =
      m1Decision.m1TimingRoute === "M1_TREND_CONTINUATION" &&
      m1Decision.m1TimingReason === "TREND_STRUCTURE_ALIGNED";
    let detail = multimodelPrimary
      ? "The multi-model ensemble is evaluating fresh broker-native data, but the current quorum still has execution blockers."
      : "The active M1 engine is evaluating fresh broker-native data, but this setup still has execution blockers.";
    if (trainedExpertBlocked) {
      detail =
        "The multi-model ensemble is active, but the trained three-expert model has not confirmed this direction yet.";
    } else if (planBBlocked) {
      detail =
        "The multi-model ensemble is active, but the current setup has not passed Plan-B admission yet.";
    } else if (driftBlocked && routeShadow) {
      detail =
        "The current M1 setup is active, but drift is outside the execution distribution and this route remains shadow-only.";
    } else if (driftBlocked) {
      detail =
        "The current M1 setup is active, but drift is outside the execution distribution, so execution remains blocked.";
    } else if (reliabilityBlocked) {
      detail =
        "The current M1 setup is active, but pair/side reliability evidence is not yet strong enough for execution.";
    } else if (routeShadow) {
      detail =
        "The current M1 setup is active, but this route is still shadow-only in the present rollout phase.";
    }

    // Separate the underlying economic/model/entry cause from wrapper veto
    // strings. This is informational only; all original vetoes still apply.
    if (newsPrimary) {
      detail =
        "A high-impact economic event is inside its restricted trading window. New entries are paused automatically and will be checked again when the window ends. Other model checks can still prevent an entry afterward.";
    } else if (m1Decision.primaryBlockerGroup === "MODEL_EXPECTANCY") {
      detail =
        "Plan B has not met its own signal-quality admission requirements, which can include its gross expected-return and meta-model criteria. Estimated after-cost and historical commission thresholds run in shadow research; neither independently rejects a qualified trade.";
    } else if (m1Decision.primaryBlockerGroup === "MODEL_DRIFT") {
      detail =
        "The model classifies this market as outside its validated distribution. It is collecting evidence without dispatching an unqualified order.";
    } else if (m1Decision.primaryBlockerGroup === "ENTRY_TIMING") {
      detail =
        m1Decision.planBPaperAdmitted === true && m1Decision.m1TimingReason
          ? `Plan-B admitted this setup, but the M1 entry specialist rejected its timing: ${routeLabel(m1Decision.m1TimingReason)}. The entry remains paused until a valid, aligned signal appears; model admission does not guarantee a profitable trade.`
          : "The higher-timeframe trade hypothesis has not received the required confirmed M1 entry timing.";
    } else if (m1Decision.primaryBlockerGroup === "MODEL_ADMISSION") {
      detail =
        "The multi-model entry has not passed its calibrated model-confidence and signal-quality checks.";
    } else if (m1Decision.primaryBlockerGroup === "RISK_OR_ACCOUNT") {
      detail = actualAccountGuard
        ? "A specific account-exposure or account safety limit is blocking this entry. The AI will not override the broker or account protection."
        : "A risk or session rule is preventing this entry. Other model checks may also be active.";
    }

    // Plan B admission is an independent prerequisite. An OOD flag on a
    // setup that was never admitted is not the sole cause of no trading.
    if (
      planBBlocked &&
      m1Decision.primaryBlockerGroup !== "MODEL_EXPECTANCY" &&
      m1Decision.primaryBlockerGroup !== "RISK_OR_ACCOUNT" &&
      !newsPrimary
    ) {
      detail =
        m1Decision.planBRegimeAllowed === false
          ? m1Decision.planBRegime === "ROLLOVER_RISK"
            ? "The Sunday reopening or New York rollover market is not a qualified Plan B trading regime. Session quality, model drift and M1 entry timing may also prevent a trade. Predicted after-cost and historical commission thresholds are shadow-only research and do not independently veto orders."
            : trendExtendedNotQualified
              ? m1HigherTimeframeConflict
                ? `Plan B has not admitted an entry: it sees an extended trend rather than a qualified new-entry regime. The proposed ${m1Decision.direction} also conflicts with the higher-timeframe trend, so M1 has abstained. Neither a positive predicted return nor the readiness score overrides these independent checks. Predicted after-cost and historical commission thresholds remain shadow-only research.`
                : m1TimingConfirmed
                  ? `M1 ${m1Decision.direction} entry timing is aligned, but Plan B has not admitted an entry: it still classifies this as an extended trend without a qualified new-entry route. Agreement on timing alone does not authorize a trade. Predicted after-cost and historical commission thresholds remain shadow-only research.`
                  : "Plan B has not admitted an entry: it sees an extended trend without a qualified new-entry route. M1 has not independently confirmed a valid entry. Predicted after-cost and historical commission thresholds remain shadow-only research."
              : "This market is outside the currently qualified Plan B strategy regimes. Plan B has not admitted an entry; drift and signal-quality checks may also reject it. Predicted after-cost and historical commission thresholds remain shadow-only research."
          : "Plan B has not admitted this entry. The meter is not an execution instruction; independent model quality, drift and account-risk restrictions may still be active. Predicted after-cost and historical commission thresholds are research-only.";
    }
    const driftEvidence = driftBlocked
      ? driftEvidenceLabel(m1Decision.modelDriftDiagnostics)
      : null;
    const afterCostRejected =
      blockers.includes("PAPER_NET_EXPECTED_R") &&
      typeof m1Decision.netExpectedR === "number" &&
      Number.isFinite(m1Decision.netExpectedR) &&
      m1Decision.netExpectedR <= 0;
    if (afterCostRejected && !newsPrimary && !accountRiskPrimary) {
      detail = `The model estimates ${m1Decision.netExpectedR.toFixed(2)}R after baseline spread/slippage; this is below the expected-return floor. This is separate from the additional historical p90 commission gate, now shadow-only on cTrader DEMO. Other model and timing vetoes may also apply.`;
    }
    if (driftEvidence && !newsPrimary && !accountRiskPrimary) {
      detail += ` Drift evidence: ${driftEvidence}. This does not grant permission to trade.`;
    }
    const planBPrimary = !accountRiskPrimary && !newsPrimary && !afterCostRejected && planBBlocked;
    const driftPrimary = !accountRiskPrimary && !newsPrimary && !afterCostRejected && !planBPrimary && driftBlocked;
    const timingPrimary =
      !accountRiskPrimary && !newsPrimary && !planBPrimary &&
      m1Decision.primaryBlockerGroup === "ENTRY_TIMING";
    const secondaryChecks = [
      ...(newsBlocked && !newsPrimary ? ["High-impact economic-news restriction"] : []),
      ...(actualAccountGuard && !accountRiskPrimary ? ["Account/exposure safety limit"] : []),
      ...(planBBlocked && !planBPrimary ? ["Plan B model has not admitted this setup"] : []),
      ...(driftBlocked && !driftPrimary ? ["Market outside the validated model range"] : []),
      ...(blockers.includes("MULTIMODEL_CONTINUATION_TIMING_NOT_READY") && !timingPrimary
        ? [m1HigherTimeframeConflict
          ? `Higher-timeframe trend conflicts with proposed ${m1Decision.direction}`
          : m1Decision.m1TimingReason === "DIRECTION_EDGE_TOO_SMALL"
            ? "M1 directional evidence is too weak"
            : "M1 entry timing is not confirmed"]
        : []),
      ...(blockers.includes("MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED")
        ? ["M1 reversal is not confirmed"]
        : []),
      ...(afterCostRejected && (newsPrimary || accountRiskPrimary)
        ? ["Baseline after-cost expectation is too low"]
        : []),
    ].slice(0, 4);
    let researchNote: string | undefined;
    const historicalCommissionR = m1Decision.brokerCommissionP90CostR;
    const afterCommissionR = m1Decision.m1EstimatedNetAfterCommissionR;
    if (
      m1Decision.brokerCommissionResearchReason ===
        "CAUSAL_FEE_EVIDENCE_READY" &&
      typeof historicalCommissionR === "number" &&
      Number.isFinite(historicalCommissionR) &&
      historicalCommissionR >= 0 &&
      typeof afterCommissionR === "number" &&
      Number.isFinite(afterCommissionR)
    ) {
      const planB = m1Decision.planBEstimatedNetAfterCommissionR;
      const planBExplanation =
        typeof planB === "number" && Number.isFinite(planB)
          ? ` Plan-B after commission: ${planB.toFixed(2)}R.`
          : "";
      researchNote = `Historical p90 commission/financing estimate: ${historicalCommissionR.toFixed(2)}R. M1 estimated net after those fees: ${afterCommissionR.toFixed(2)}R.${planBExplanation} This is a shadow-only scenario, NOT an active trading blocker or approval.`;
    } else if (
      m1Decision.brokerCommissionResearchReason ===
        "INSUFFICIENT_PRIOR_CLOSED_TRADES" ||
      m1Decision.brokerCommissionResearchReason === "FEE_LOOKUP_UNAVAILABLE"
    ) {
      researchNote =
        "Historical broker-fee research does not yet have sufficient verified evidence. This does not block the entry.";
    }
    const reversalEarlyTransitionDisagreement =
      m1Decision.planBPaperAdmitted === true &&
      m1Decision.planBRoute === "CONFIRMED_REVERSAL" &&
      m1Decision.m1TimingRoute === "M1_EARLY_TRANSITION" &&
      blockers.includes("MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED");
    const earlyTransitionReliabilityVeto = blockers.some((blocker) =>
      blocker === "M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED" ||
      blocker === "M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED",
    );
    const explainRouteDisagreement = reversalEarlyTransitionDisagreement &&
      !accountRiskPrimary && !newsPrimary && !afterCostRejected &&
      !planBBlocked && !driftBlocked &&
      m1Decision.primaryBlockerGroup !== "MODEL_EXPECTANCY";
    if (explainRouteDisagreement) {
      detail = `Plan B classified the ${m1Decision.direction} setup as a confirmed reversal; M1 classified the same proposed side as an early transition. The reversal timing confirmation is not satisfied. These route labels describe different entry conditions, not opposite directions.`;
      const expertSide = m1Decision.trainedExpertDirection;
      if (expertSide === "BUY" || expertSide === "SELL") {
        detail += expertSide === m1Decision.direction
          ? ` The recorded trained-expert side is also ${expertSide}, but this alone does not establish the required corroboration.`
          : ` The recorded trained-expert side is ${expertSide}, opposite the proposed ${m1Decision.direction}.`;
      }
      if (earlyTransitionReliabilityVeto) {
        detail += " An independent early-transition pair/side reliability check also blocked this setup.";
      }
      detail += " Directional agreement does not grant execution authority.";
    }
    const planBAdmittedM1HtfConflict =
      m1Decision.planBPaperAdmitted === true &&
      m1Decision.m1TimingRoute === "ABSTAIN" &&
      m1Decision.m1TimingReason === "HIGHER_TIMEFRAME_CONFLICT";
    return {
      score: rounded,
      band: rounded >= 40 ? "FORMING" : "WAITING",
      headline: accountRiskPrimary
        ? "Account safety limit — entry blocked"
        : newsPrimary
          ? "High-impact news — new entries paused"
          : afterCostRejected
            ? "Negative after-cost expectancy — trade rejected"
            : m1Decision.primaryBlockerGroup === "MODEL_EXPECTANCY"
            ? "Plan-B signal quality not met — trade blocked"
            : planBBlocked
            ? m1Decision.planBRegimeAllowed === false
              ? "Current setup has no qualified route — trade blocked"
              : "Plan-B admission not met — trade blocked"
            : driftBlocked
              ? "Model drift — execution blocked"
              : planBAdmittedM1HtfConflict
                ? "Plan-B admitted — M1 timing conflict"
                : explainRouteDisagreement
                  ? "Same side, different entry routes — trade blocked"
                : rounded >= 40
                  ? "Setup forming — not yet executable"
                  : "Waiting for a stronger setup",
      detail,
      secondaryChecks,
      researchNote,
      tradeExpected: false,
      instrument: m1Decision.instrument,
      direction: m1Decision.direction,
    };
  }

  const status = isRecord(input.scannerStatus) ? input.scannerStatus : null;
  const schedule =
    status && isRecord(status.marketSchedule) ? status.marketSchedule : null;
  if (schedule?.paused === true) {
    return waiting(
      8,
      "Market paused",
      "The AI is ready to resume automatically when the authoritative market window reopens.",
    );
  }

  const decision =
    status && isRecord(status.lastEnsembleDecision)
      ? status.lastEnsembleDecision
      : null;
  const governance =
    decision && isRecord(decision.governance) ? decision.governance : null;
  const thresholds =
    status && isRecord(status.ensembleThresholds)
      ? status.ensembleThresholds
      : null;
  const instrument =
    decision && typeof decision.instrument === "string"
      ? decision.instrument
      : null;
  const direction =
    decision?.direction === "BUY" || decision?.direction === "SELL"
      ? decision.direction
      : null;

  if (!decision || !thresholds) {
    const confidence = finite(input.fallbackConfidence);
    const threshold = finite(input.fallbackThreshold);
    const progress = normalizedProgress(confidence, threshold);
    const score = Math.min(64, 24 + progress * 40);
    return waiting(
      score,
      confidence == null ? "Scanning the market" : "Setup forming",
      "The AI is evaluating market quality, risk and execution conditions before it can trade.",
      instrument,
      direction,
    );
  }

  const candidateConfidence = finite(decision.candidateConfidence);
  const candidateFloor = finite(thresholds.candidateConfidenceFloor);
  const metaProbability = finite(decision.metaProbability);
  const metaFloor = finite(thresholds.metaProbabilityFloor);
  const expectedR = finite(decision.expectedR);
  const grossFloor = finite(thresholds.grossExpectedRFloor);
  const consensusPassed = finite(decision.consensusPassed);
  const consensusRequired = finite(decision.consensusRequired);

  let score = 0;
  score += normalizedProgress(candidateConfidence, candidateFloor) * 20;
  score += normalizedProgress(metaProbability, metaFloor) * 15;
  score += normalizedProgress(expectedR, grossFloor) * 15;
  score += normalizedProgress(consensusPassed, consensusRequired) * 15;
  score += governance?.paperNetExpectedRPassed === true ? 10 : 0;
  score += governance?.paperDriftPassed === true ? 8 : 0;
  score += governance?.eventRisk === "CLEAR" ? 7 : 0;
  score +=
    decision.paperAdmitted === true || decision.admitted === true ? 5 : 0;
  score += governance?.paperExecutionEligible === true ? 5 : 0;

  const executionEligible = governance?.paperExecutionEligible === true;
  if (!executionEligible) {
    // Preserve the full 0–69 forming range instead of pinning every strong-but-
    // blocked setup at 69. The blocked score is normalized against the maximum
    // points available before execution eligibility (95). Green remains reserved
    // exclusively for backend-declared execution-eligible setups.
    score = Math.min(
      MAX_BLOCKED_READINESS_SCORE,
      (score / MAX_BLOCKED_GATE_SCORE) * MAX_BLOCKED_READINESS_SCORE,
    );
  }

  if (
    governance?.eventRisk === "HIGH_IMPACT_BLOCK" ||
    governance?.eventRisk === "UNVERIFIED"
  ) {
    score = Math.min(score, 49);
  }

  if (input.fastMarkState === "DEGRADED") score = Math.min(score, 64);
  if (input.fastMarkState === "M5_FALLBACK") score = Math.min(score, 54);
  if (input.fastMarkState === "UNAVAILABLE") score = Math.min(score, 49);

  const rounded = Math.max(0, Math.min(100, Math.round(score)));
  const tradeExpected =
    executionEligible &&
    rounded >= 70 &&
    input.fastMarkState !== "DEGRADED" &&
    input.fastMarkState !== "M5_FALLBACK" &&
    input.fastMarkState !== "UNAVAILABLE";

  if (tradeExpected) {
    return {
      score: rounded,
      band: "READY",
      headline: "Trade conditions ready",
      detail:
        "The current setup has passed the active model, risk and execution checks. An order may open when final dispatch conditions remain valid.",
      tradeExpected: true,
      instrument,
      direction,
    };
  }

  if (rounded >= 40) {
    return {
      score: rounded,
      band: "FORMING",
      headline:
        decision.paperAdmitted === true
          ? "Final checks in progress"
          : "Setup forming",
      detail:
        "Several conditions are aligned, but at least one required trade check is still holding the setup back.",
      tradeExpected: false,
      instrument,
      direction,
    };
  }

  return {
    score: rounded,
    band: "WAITING",
    headline: "Waiting for a stronger setup",
    detail:
      "The AI is monitoring the market and will stay out until enough conditions align.",
    tradeExpected: false,
    instrument,
    direction,
  };
}

/**
 * Converts optional scanner market-cache telemetry into one fail-closed UI state.
 * This describes the read-only fast-mark feed only; it never implies execution authority.
 */
export function deriveFastMarkFeedUiState(
  marketCache: unknown,
  selectedInstrument: string,
): FastMarkFeedUiState {
  const unavailable: FastMarkFeedUiState = {
    state: "UNAVAILABLE",
    provider: null,
    freshCount: 0,
    expectedCount: EXPECTED_FAST_MARK_INSTRUMENTS,
    streamingCount: 0,
    fallbackCount: 0,
    selectedInstrumentFallback: false,
    latestObservedAt: null,
    latestSourceLagMs: null,
    maxFreshSourceLagMs: null,
    divergencePips: null,
    divergenceBps: null,
    badgeLabel: "MARKET FEED · VERIFYING",
    badgeVariant: "info",
  };

  if (
    !isRecord(marketCache) ||
    !isFastMarkProviderHealth(marketCache.providerHealth)
  ) {
    return unavailable;
  }

  const health = marketCache.providerHealth;
  const providers = health.providers as UnknownRecord;
  const reference = health.executionReference as UnknownRecord;
  const comparisons = reference.comparisons as UnknownRecord[];
  const instrument = selectedInstrument.trim().toUpperCase();
  const selectedComparison = comparisons.find(
    (row) => String(row.instrument).toUpperCase() === instrument,
  );

  const candidates = Object.entries(providers)
    .filter(
      ([, row]) =>
        isFastMarkProviderRow(row) && Number(row.freshInstrumentCount) > 0,
    )
    .sort((left, right) => {
      const freshDelta =
        Number((right[1] as UnknownRecord).freshInstrumentCount) -
        Number((left[1] as UnknownRecord).freshInstrumentCount);
      return freshDelta !== 0 ? freshDelta : left[0].localeCompare(right[0]);
    });

  let active = candidates[0] ?? null;
  if (selectedComparison) {
    const comparisonProvider = String(selectedComparison.streamProvider);
    const comparisonRow = providers[comparisonProvider];
    if (
      isFastMarkProviderRow(comparisonRow) &&
      Number(comparisonRow.freshInstrumentCount) > 0
    ) {
      active = [comparisonProvider, comparisonRow];
    }
  }
  if (!active) return unavailable;

  const [provider, providerRowValue] = active;
  const providerRow = providerRowValue as UnknownRecord;
  const streamingInstruments = isStringArray(marketCache.streamingInstruments)
    ? marketCache.streamingInstruments.map((symbol) => symbol.toUpperCase())
    : [];
  const fallbackInstruments = isStringArray(
    marketCache.fastMarkFallbackInstruments,
  )
    ? marketCache.fastMarkFallbackInstruments.map((symbol) =>
        symbol.toUpperCase(),
      )
    : [];
  const freshCount = Number(providerRow.freshInstrumentCount);
  const streamingCount =
    typeof marketCache.streamingInstrumentCount === "number" &&
    Number.isFinite(marketCache.streamingInstrumentCount)
      ? marketCache.streamingInstrumentCount
      : streamingInstruments.length;
  const selectedInstrumentFallback = fallbackInstruments.includes(instrument);

  let state: FastMarkFeedUiState["state"];
  if (selectedInstrumentFallback) {
    state = "M5_FALLBACK";
  } else if (
    freshCount >= EXPECTED_FAST_MARK_INSTRUMENTS &&
    streamingCount >= EXPECTED_FAST_MARK_INSTRUMENTS &&
    streamingInstruments.includes(instrument)
  ) {
    state = "LIVE";
  } else {
    state = "DEGRADED";
  }

  const badgeLabel =
    state === "M5_FALLBACK"
      ? `M5 FALLBACK · ${instrument}`
      : `${provider} · ${state} · ${freshCount}/${EXPECTED_FAST_MARK_INSTRUMENTS}`;

  return {
    state,
    provider,
    freshCount,
    expectedCount: EXPECTED_FAST_MARK_INSTRUMENTS,
    streamingCount,
    fallbackCount: fallbackInstruments.length,
    selectedInstrumentFallback,
    latestObservedAt:
      typeof providerRow.latestObservedAt === "string"
        ? providerRow.latestObservedAt
        : null,
    latestSourceLagMs:
      typeof providerRow.latestSourceLagMs === "number"
        ? providerRow.latestSourceLagMs
        : null,
    maxFreshSourceLagMs:
      typeof providerRow.maxFreshSourceLagMs === "number"
        ? providerRow.maxFreshSourceLagMs
        : null,
    divergencePips:
      selectedComparison &&
      typeof selectedComparison.divergencePips === "number"
        ? selectedComparison.divergencePips
        : null,
    divergenceBps:
      selectedComparison && typeof selectedComparison.divergenceBps === "number"
        ? selectedComparison.divergenceBps
        : null,
    badgeLabel,
    badgeVariant: state === "LIVE" ? "success" : "warning",
  };
}

function isPairSideReliabilityRow(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.instrument === "string" &&
    (value.direction === "BUY" || value.direction === "SELL") &&
    (value.state === "NOT_APPLICABLE" ||
      value.state === "COLLECTING" ||
      value.state === "HEALTHY" ||
      value.state === "RESEARCH_ONLY") &&
    typeof value.episodes === "number" &&
    Number.isInteger(value.episodes) &&
    value.episodes >= 0 &&
    isNullableFiniteNumber(value.profitFactor) &&
    isNullableFiniteNumber(value.sharpe) &&
    isNullableFiniteNumber(value.maxDrawdown) &&
    isNullableFiniteNumber(value.positiveWindowFraction) &&
    typeof value.fullSizeEligible === "boolean" &&
    typeof value.researchFallbackRequested === "boolean" &&
    typeof value.reason === "string"
  );
}

/**
 * Minimal runtime shape required by the AI Trading cockpit.
 *
 * The scanner endpoint is secondary evidence: a rolling deployment or a
 * malformed response must degrade to "unavailable", never crash Start/Stop
 * or the rest of the Trade workspace. This intentionally validates the
 * nested containers the page dereferences while leaving scalar evolution to
 * the versioned API contract.
 */
export function hasVpsScannerUiShape(value: unknown): boolean {
  if (!isRecord(value)) return false;

  const marketSchedule = value.marketSchedule;
  const thresholds = value.ensembleThresholds;
  const lastDecision = value.lastEnsembleDecision;
  const campaign = value.ensembleCampaign;
  const challenger = value.highConvictionChallenger;
  const pairSideReliability = value.pairSideReliability;
  const registry = value.expertRegistry;
  const marketCache = value.marketCache;

  if (
    !isRecord(marketSchedule) ||
    !isRecord(thresholds) ||
    typeof thresholds.candidateConfidenceFloor !== "number" ||
    typeof thresholds.metaProbabilityFloor !== "number" ||
    typeof thresholds.grossExpectedRFloor !== "number" ||
    typeof thresholds.paperNetExpectedRFloor !== "number" ||
    typeof thresholds.promotionNetExpectedRFloor !== "number" ||
    typeof thresholds.sleeveCoreMinClosedTrades !== "number" ||
    typeof marketSchedule.paused !== "boolean" ||
    typeof marketSchedule.nextEligibleScanAt !== "string" ||
    !isRecord(lastDecision) ||
    !Array.isArray(lastDecision.reasons) ||
    !isNullableRecord(lastDecision.governance) ||
    !isNullableRecord(lastDecision.macroEventAssessment) ||
    !isNullableRecord(lastDecision.highConvictionOverlay) ||
    (lastDecision.paperAdmitted !== undefined &&
      typeof lastDecision.paperAdmitted !== "boolean") ||
    !isRecord(campaign) ||
    !Array.isArray(campaign.sleeves) ||
    !isRecord(campaign.highConvictionOverlayCounts) ||
    !isRecord(campaign.highConvictionOverlayPerformance) ||
    !isRecord(campaign.highConvictionOverlayPerformance.CONFIRM) ||
    !isRecord(campaign.highConvictionOverlayPerformance.CONFLICT) ||
    !isRecord(campaign.highConvictionOverlayPerformance.ABSTAIN) ||
    !isRecord(campaign.profitProtection) ||
    !Array.isArray(campaign.profitProtection.counterfactuals) ||
    !isRecord(challenger) ||
    !Array.isArray(pairSideReliability) ||
    !pairSideReliability.every(isPairSideReliabilityRow) ||
    !isNullableRecord(challenger.frozenConsensus) ||
    !isNullableRecord(challenger.historicalValidation) ||
    !isRecord(registry) ||
    !Array.isArray(registry.entries) ||
    !isRecord(marketCache)
  ) {
    return false;
  }

  if (
    (marketCache.fastMarkFallbackInstruments !== undefined &&
      !isStringArray(marketCache.fastMarkFallbackInstruments)) ||
    (marketCache.providerHealth !== undefined &&
      !isFastMarkProviderHealth(marketCache.providerHealth))
  ) {
    return false;
  }

  if (isRecord(lastDecision.governance)) {
    if (
      typeof lastDecision.governance.paperNetExpectedRPassed !== "boolean" ||
      (lastDecision.governance.paperDriftPassed !== undefined &&
        typeof lastDecision.governance.paperDriftPassed !== "boolean") ||
      typeof lastDecision.governance.paperExecutionEligible !== "boolean" ||
      !Array.isArray(lastDecision.governance.paperExecutionBlockers) ||
      typeof lastDecision.governance.paperPromotionEligible !== "boolean"
    ) {
      return false;
    }
  }

  if (value.postEntryShadow !== undefined) {
    if (
      !isRecord(value.postEntryShadow) ||
      !isRecord(value.postEntryShadow.evidenceMinimums)
    ) {
      return false;
    }
  }

  return (
    typeof value.enabled === "boolean" &&
    typeof value.activeEngineCode === "string" &&
    (value.executionAuthority === "SHADOW_ONLY" ||
      value.executionAuthority === "PAPER_ONLY")
  );
}
/** Fail closed on malformed legacy-provider evidence without taking down Trade. */
export function hasExternalProviderPerformanceUiShape(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !isRecord(value.observed) ||
    !isRecord(value.checks)
  ) {
    return false;
  }
  if (typeof value.observed.strategyRealisedPnl !== "number") return false;

  if (
    value.strategyIdentity !== undefined &&
    !isRecord(value.strategyIdentity)
  ) {
    return false;
  }
  if (value.profitProtectionShadow !== undefined) {
    if (
      !isRecord(value.profitProtectionShadow) ||
      !isRecord(value.profitProtectionShadow.losingTradesThatReached)
    )
      return false;
  }
  if (value.driftDiagnostics !== undefined) {
    if (
      !isRecord(value.driftDiagnostics) ||
      !isRecord(value.driftDiagnostics.recent) ||
      !isRecord(value.driftDiagnostics.reference) ||
      typeof value.driftDiagnostics.recent.realisedPnl !== "number"
    )
      return false;
  }
  if (value.shadowCalibration !== undefined) {
    if (
      !isRecord(value.shadowCalibration) ||
      !Array.isArray(value.shadowCalibration.confidenceBins) ||
      !Array.isArray(value.shadowCalibration.pairDirection)
    )
      return false;
  }
  if (value.v8ProspectiveShadow !== undefined) {
    if (
      !isRecord(value.v8ProspectiveShadow) ||
      !isRecord(value.v8ProspectiveShadow.screeningChecks) ||
      typeof value.v8ProspectiveShadow.realisedPnl !== "number" ||
      typeof value.v8ProspectiveShadow.rejectedRealisedPnl !== "number"
    )
      return false;
  }
  if (value.planBEnsembleShadow !== undefined) {
    if (
      !isRecord(value.planBEnsembleShadow) ||
      !isRecord(value.planBEnsembleShadow.pairSideRouteCounts) ||
      !isRecord(value.planBEnsembleShadow.regimeCounts) ||
      typeof value.planBEnsembleShadow.realisedPnl !== "number"
    )
      return false;
  }
  return true;
}
