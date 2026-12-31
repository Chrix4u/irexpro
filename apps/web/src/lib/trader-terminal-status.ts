import type { BrokerConnectionView } from "@irexpro/types";
import type {
  TradingSessionStatus,
  TradingSessionView,
} from "@irexpro/types/execution";
import { api } from "@/lib/api";

// The authoritative session contract now lives in the shared types package
// (Sprint 56 correction round 5 — issues #292/#293/#295/#298): the session
// carries the durable executionMode + authorityGeneration, and
// GET /trading/sessions/active returns the `{ session }` envelope.
// `TradingSessionStatusView` keeps the historical web-local name for callers.
export type {
  TradingSessionStatus as TradingSessionStatusView,
  TradingSessionView,
};

/** GET /risk/status — authoritative risk-gate summary. */
export interface RiskStatusView {
  killSwitchActive: boolean;
  brokerConnected: boolean;
  canTrade: boolean;
  /** Server-saved LIVE permission; missing/unknown from older APIs is unverified. */
  liveModePermission?: "PAPER_ONLY" | "SEMI_AUTO" | "FULL_AUTO";
  latestViolation?: {
    rejectionCode: string;
    rejectionReason: string;
    evaluatedAt: string;
  } | null;
  latestDailyLossViolation?: {
    rejectionCode: string;
    rejectionReason: string;
    evaluatedAt: string;
  } | null;
  latestRiskSuspensionViolation?: {
    rejectionCode: string;
    rejectionReason: string;
    evaluatedAt: string;
  } | null;
  limits: {
    maxDailyLossPercent: string;
    maxDrawdownPercent: string;
    positionCountPolicy: "UNBOUNDED";
    dailyTradeCountPolicy: "UNBOUNDED";
    maxPositionSizeLot: string;
    allowedInstruments: string[] | "ALL";
    maxVolatilityScore: string;
  };
}

/**
 * Broker fields the terminal is allowed to consume. This intentionally omits
 * the historical frontend type's userId assumption because the backend's
 * BrokerConnectionResponseDto does not expose userId.
 *
 * `liveTradingEnabled` stays in the Pick only as a COMPATIBILITY MIRROR —
 * it is never the authoritative trading state (the session executionMode +
 * authorization/executable gates are). `authorizationStatus` and the
 * identity fields feed the execution-authority truthfulness UI (Sprint 56
 * correction round 5).
 */
export type TerminalBrokerView = Pick<
  BrokerConnectionView,
  | "id"
  | "brokerId"
  | "brokerName"
  | "displayName"
  | "accountType"
  | "status"
  | "authorizationStatus"
  | "demoValidated"
  | "liveTradingEnabled"
  | "providerBrokerIdentity"
  | "logicalAccountKey"
  | "lastHealthCheckAt"
  | "lastErrorMessage"
> & { accountCurrency?: string | null };

export interface TraderTerminalStatus {
  /** Null means the authoritative risk read could not be validated. */
  risk: RiskStatusView | null;
  /**
   * Null means the API authoritatively reported no active session only when
   * sessionStateKnown=true. If false, null means unknown and MUST fail closed.
   */
  session: TradingSessionView | null;
  /** Every open session, one per logical broker account (DEMO/LIVE independent). */
  sessions: TradingSessionView[];
  sessionStateKnown: boolean;
  brokers: TerminalBrokerView[];
  /** Broker bound to the active session, when one exists and is visible. */
  sessionBroker: TerminalBrokerView | null;
  /** Read-only broker scope for recent ended-session risk messaging. */
  lastEndedSession?: TradingSessionView | null;
  /** Best broker to surface when there is no active-session match. */
  primaryBroker: TerminalBrokerView | null;
  /** Non-fatal control-state failures that must not erase broker identity. */
  controlWarnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNetworkReadFailure(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.statusCode === 0) return true;
  const message =
    typeof error.message === "string" ? error.message.toLowerCase() : "";
  return (
    message.includes("network error contacting api") ||
    message.includes("failed to fetch") ||
    message.includes("network request failed")
  );
}

async function readWithSingleNetworkRetry<T>(
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isNetworkReadFailure(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return read();
  }
}

function isTradingSessionStatus(
  value: unknown,
): value is TradingSessionView["status"] {
  return (
    value === "ACTIVE" ||
    value === "PAUSED" ||
    value === "SUSPENDED_RISK_LIMIT" ||
    value === "SUSPENDED_BROKER" ||
    value === "ENDED"
  );
}

function isExecutionMode(
  value: unknown,
): value is TradingSessionView["executionMode"] {
  return (
    value === "PAPER_ONLY" || value === "SEMI_AUTO" || value === "FULL_AUTO"
  );
}

function isBrokerStatus(value: unknown): value is TerminalBrokerView["status"] {
  return (
    value === "CONNECTING" ||
    value === "CONNECTED" ||
    value === "DISCONNECTED" ||
    value === "ERROR" ||
    value === "SUSPENDED"
  );
}

function isRiskStatus(value: unknown): value is RiskStatusView {
  if (!isRecord(value) || !isRecord(value.limits)) return false;
  const limits = value.limits;
  const allowed = limits.allowedInstruments;
  const allowedIsValid =
    allowed === "ALL" ||
    (Array.isArray(allowed) &&
      allowed.every((instrument) => typeof instrument === "string"));
  const latestViolation = value.latestViolation;
  const latestViolationIsValid =
    latestViolation === undefined ||
    latestViolation === null ||
    (isRecord(latestViolation) &&
      typeof latestViolation.rejectionCode === "string" &&
      typeof latestViolation.rejectionReason === "string" &&
      typeof latestViolation.evaluatedAt === "string");
  const latestDailyLossViolation = value.latestDailyLossViolation;
  const latestDailyLossViolationIsValid =
    latestDailyLossViolation === undefined ||
    latestDailyLossViolation === null ||
    (isRecord(latestDailyLossViolation) &&
      typeof latestDailyLossViolation.rejectionCode === "string" &&
      typeof latestDailyLossViolation.rejectionReason === "string" &&
      typeof latestDailyLossViolation.evaluatedAt === "string");
  const latestRiskSuspensionViolation = value.latestRiskSuspensionViolation;
  const latestRiskSuspensionViolationIsValid =
    latestRiskSuspensionViolation === undefined ||
    latestRiskSuspensionViolation === null ||
    (isRecord(latestRiskSuspensionViolation) &&
      typeof latestRiskSuspensionViolation.rejectionCode === "string" &&
      typeof latestRiskSuspensionViolation.rejectionReason === "string" &&
      typeof latestRiskSuspensionViolation.evaluatedAt === "string");

  return (
    typeof value.killSwitchActive === "boolean" &&
    typeof value.brokerConnected === "boolean" &&
    typeof value.canTrade === "boolean" &&
    latestViolationIsValid &&
    latestDailyLossViolationIsValid &&
    latestRiskSuspensionViolationIsValid &&
    typeof limits.maxDailyLossPercent === "string" &&
    typeof limits.maxDrawdownPercent === "string" &&
    limits.positionCountPolicy === "UNBOUNDED" &&
    limits.dailyTradeCountPolicy === "UNBOUNDED" &&
    typeof limits.maxPositionSizeLot === "string" &&
    allowedIsValid &&
    typeof limits.maxVolatilityScore === "string"
  );
}

function normalizeAuthorityGeneration(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }

  // Some JSON/database transport layers serialize integer columns as strings.
  // Accept only a canonical positive integer string and normalize it before the
  // value reaches execution-authority UI logic.
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }

  return null;
}

function normalizeTradingSession(value: unknown): TradingSessionView | null {
  if (!isRecord(value)) return null;

  const authorityGeneration = normalizeAuthorityGeneration(
    value.authorityGeneration,
  );
  if (
    typeof value.id !== "string" ||
    typeof value.brokerConnectionId !== "string" ||
    !isExecutionMode(value.executionMode) ||
    authorityGeneration === null ||
    !isTradingSessionStatus(value.status) ||
    typeof value.startedAt !== "string"
  ) {
    return null;
  }

  return {
    id: value.id,
    brokerConnectionId: value.brokerConnectionId,
    executionMode: value.executionMode,
    authorityGeneration,
    status: value.status,
    startedAt: value.startedAt,
  };
}

/**
 * Normalize GET /trading/sessions/active without weakening authority checks.
 *
 * The canonical API returns a bare session DTO (or null). During rolling
 * deployments/proxy transitions we also tolerate { session } and generic
 * { data } JSON envelopes. Only those transport wrappers are tolerated; the
 * inner session must still pass the exact authority-field validation above.
 * Unknown shapes continue to fail closed.
 */
function normalizeActiveTradingSessionPayload(
  value: unknown,
  depth = 0,
): { known: true; session: TradingSessionView | null; sessions: TradingSessionView[] } | null {
  if (depth > 2) return null;

  if (value === null) {
    return { known: true, session: null, sessions: [] };
  }

  const direct = normalizeTradingSession(value);
  if (direct) {
    return { known: true, session: direct, sessions: [direct] };
  }

  if (!isRecord(value)) return null;

  // Concurrent account authority: accept the explicit `sessions` array and
  // keep the legacy single session only when it is unambiguous.
  if (Array.isArray(value.sessions)) {
    const sessions = value.sessions
      .map((item) => normalizeTradingSession(item))
      .filter((item): item is TradingSessionView => item !== null);
    const single = normalizeTradingSession(value.session);
    return {
      known: true,
      session: single ?? (sessions.length === 1 ? sessions[0]! : null),
      sessions,
    };
  }

  for (const key of ["session", "data"] as const) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const nested = normalizeActiveTradingSessionPayload(value[key], depth + 1);
    if (nested) return nested;
  }

  return null;
}
function normalizeTerminalBroker(value: unknown): TerminalBrokerView | null {
  if (!isRecord(value)) return null;

  // Security/identity-critical fields must be present and valid. We never
  // fabricate a broker identity, account environment, or connection state.
  if (
    typeof value.id !== "string" ||
    typeof value.brokerId !== "string" ||
    typeof value.brokerName !== "string" ||
    (value.accountType !== "DEMO" && value.accountType !== "LIVE") ||
    !isBrokerStatus(value.status)
  ) {
    return null;
  }

  const authorizationStatus = isTerminalBrokerAuthorizationStatus(
    value.authorizationStatus,
  )
    ? value.authorizationStatus
    : "NOT_CONNECTED";

  // Historical/rolling-deploy rows may omit non-authoritative presentation
  // metadata. Normalize those fields instead of rejecting the entire broker
  // collection. Missing execution metadata always degrades fail-closed.
  return {
    id: value.id,
    brokerId: value.brokerId,
    brokerName: value.brokerName,
    displayName:
      typeof value.displayName === "string" ? value.displayName : null,
    accountType: value.accountType,
    accountCurrency: typeof value.accountCurrency === "string" && /^[A-Z]{3}$/.test(value.accountCurrency)
      ? value.accountCurrency : null,
    status: value.status,
    authorizationStatus,
    demoValidated:
      typeof value.demoValidated === "boolean" ? value.demoValidated : false,
    liveTradingEnabled:
      typeof value.liveTradingEnabled === "boolean"
        ? value.liveTradingEnabled
        : false,
    providerBrokerIdentity:
      typeof value.providerBrokerIdentity === "string"
        ? value.providerBrokerIdentity
        : null,
    logicalAccountKey:
      typeof value.logicalAccountKey === "string"
        ? value.logicalAccountKey
        : null,
    lastHealthCheckAt:
      typeof value.lastHealthCheckAt === "string"
        ? value.lastHealthCheckAt
        : null,
    lastErrorMessage:
      typeof value.lastErrorMessage === "string"
        ? value.lastErrorMessage
        : null,
  };
}

function isTerminalBrokerAuthorizationStatus(
  value: unknown,
): value is TerminalBrokerView["authorizationStatus"] {
  return (
    value === "NOT_CONNECTED" ||
    value === "CONNECTING" ||
    value === "CONNECTED" ||
    value === "VERIFYING" ||
    value === "AUTHORIZATION_REQUIRED" ||
    value === "AUTHORIZED" ||
    value === "READY" ||
    value === "ACTIVE" ||
    value === "SUSPENDED" ||
    value === "REVOKED" ||
    value === "ERROR" ||
    value === "DISCONNECTED"
  );
}

/**
 * Read-only optional risk-history enrichment. A long-running query must not
 * block the broker, risk and active session reads that guard user controls.
 */
export async function loadLatestEndedTradingSession(): Promise<TradingSessionView | null> {
  const payload = await readWithSingleNetworkRetry(() =>
    api.request<unknown>("/trading/sessions/latest-ended"),
  );
  const normalized = normalizeActiveTradingSessionPayload(payload);
  return normalized?.known && normalized.session?.status === "ENDED"
    ? normalized.session
    : null;
}

/** Independent current-session read for Stop; no risk/broker/activity dependency. */
export async function loadVerifiedTradingSession(): Promise<{
  known: boolean;
  session: TradingSessionView | null;
  sessions: TradingSessionView[];
}> {
  try {
    const payload = await readWithSingleNetworkRetry(() =>
      api.request<unknown>("/trading/sessions/active"),
    );
    return (
      normalizeActiveTradingSessionPayload(payload) ?? {
        known: false,
        session: null,
        sessions: [],
      }
    );
  } catch {
    return { known: false, session: null, sessions: [] };
  }
}

/**
 * Compose existing authoritative API contracts for the trading workspace.
 *
 * This function does not infer balances, P&L, positions, AI confidence, market
 * regime, or execution quality. Those values remain absent until dedicated
 * backend contracts exist. Runtime checks fail closed when an API response does
 * not match the expected frontend-safe contract.
 */
export async function loadTraderTerminalStatus(): Promise<TraderTerminalStatus> {
  // Only authoritative control reads belong to this critical path.
  // The optional ended-session HISTORY lookup must never hold up account
  // loading (or cause a visually dormant AI cockpit).
  const [riskResult, sessionResult, brokerResult] = await Promise.allSettled([
    readWithSingleNetworkRetry(() => api.request<unknown>("/risk/status")),
    readWithSingleNetworkRetry(() =>
      api.request<unknown>("/trading/sessions/active"),
    ),
    readWithSingleNetworkRetry(() => api.listBrokerConnections()),
  ]);
  // Broker inventory is independently meaningful. If it cannot be loaded or
  // validated we have no truthful broker state and the page may fail normally.
  if (brokerResult.status === "rejected") {
    throw brokerResult.reason;
  }
  if (!Array.isArray(brokerResult.value)) {
    throw new Error("Broker connection contract mismatch");
  }

  const normalized = brokerResult.value.map(normalizeTerminalBroker);
  if (normalized.some((broker) => broker === null)) {
    throw new Error("Broker connection contract mismatch");
  }
  const brokers = normalized as TerminalBrokerView[];

  const controlWarnings: string[] = [];

  let risk: RiskStatusView | null = null;
  if (riskResult.status === "fulfilled" && isRiskStatus(riskResult.value)) {
    risk = riskResult.value;
  } else {
    controlWarnings.push(
      "Risk protection status could not be verified. AI Trading controls are temporarily disabled.",
    );
  }

  let session: TradingSessionView | null = null;
  let sessions: TradingSessionView[] = [];
  let sessionStateKnown = false;
  const normalizedSession =
    sessionResult.status === "fulfilled"
      ? normalizeActiveTradingSessionPayload(sessionResult.value)
      : null;

  if (normalizedSession) {
    session = normalizedSession.session;
    sessions = normalizedSession.sessions;
    sessionStateKnown = normalizedSession.known;
  } else {
    controlWarnings.push(
      "AI session status could not be verified. Start/Stop is temporarily disabled.",
    );
  }

  // Populated by the independent read-only poll after the broker controls
  // are visible; does not influence broker-side session authorization.
  const lastEndedSession: TradingSessionView | null = null;

  const sessionBroker =
    sessionStateKnown && session
      ? (brokers.find((broker) => broker.id === session.brokerConnectionId) ??
        null)
      : null;

  const primaryBroker =
    sessionBroker ??
    brokers.find((broker) => broker.status === "CONNECTED") ??
    brokers[0] ??
    null;

  return {
    risk,
    session,
    sessions,
    sessionStateKnown,
    brokers,
    sessionBroker,
    lastEndedSession,
    primaryBroker,
    controlWarnings,
  };
}

/** Workspace session identity from the verified session and its exact bound broker.
 * Never use the global scanner policy, selected broker fallback, or permission
 * ceiling as a substitute for session mode. This is descriptive, not authorization.
 */
export function describeCurrentTradingSession(
  terminal: Pick<TraderTerminalStatus, "session" | "brokers" | "sessionStateKnown"> | null,
): string {
  if (!terminal?.sessionStateKnown) return "Unverified";
  const session = terminal.session;
  if (!session || session.status === "ENDED") return "No current session";
  const broker = terminal.brokers.find((candidate) => candidate.id === session.brokerConnectionId);
  if (!broker || !["DEMO", "LIVE"].includes(broker.accountType)) return "Unverified binding";
  const mode = session.executionMode.replaceAll("_", " ");
  const status = session.status.replaceAll("_", " ");
  const label = broker.brokerId === "paper-broker"
    ? (mode === "PAPER ONLY" ? mode : `PAPER ${mode}`)
    : mode === "PAPER ONLY"
      ? `${mode} (${broker.accountType} account)`
      : `${broker.accountType} ${mode}`;
  return `${label} · ${status}`;
}

/** Exact provider-account session state, independently from scanner routing. */
export function describeProviderSessionModes(
  terminal: Pick<TraderTerminalStatus, "sessions" | "brokers" | "sessionStateKnown"> | null,
  accountType: "DEMO" | "LIVE",
): string {
  if (!terminal?.sessionStateKnown) return "Unverified";
  const openSessions = terminal.sessions.filter((session) => session.status !== "ENDED");
  const matching = openSessions.filter((session) =>
    terminal.brokers.some((broker) =>
      broker.id === session.brokerConnectionId &&
      broker.accountType === accountType &&
      broker.brokerId !== "paper-broker",
    ),
  );
  const labels = matching.map((session) =>
    `${session.executionMode.replaceAll("_", " ")} · ${session.status.replaceAll("_", " ")}`,
  );
  const unmapped = openSessions.some((session) =>
    !terminal.brokers.some((broker) => broker.id === session.brokerConnectionId),
  );
  if (unmapped) labels.push("Unverified binding");
  return labels.length ? labels.join(" / ") : "No current session";
}

/** Label the permission ceiling separately from active session and scanner mode. */
export function describeLiveModePermission(mode: unknown): string {
  switch (mode) {
    case "PAPER_ONLY": return "PAPER ONLY · New LIVE orders blocked";
    case "SEMI_AUTO": return "SEMI AUTO · Confirmation required";
    case "FULL_AUTO": return "FULL AUTO · Other safeguards apply";
    default: return "Unverified";
  }
}
