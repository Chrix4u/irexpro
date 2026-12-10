import type { BrokerConnectionView } from "@irexpro/types";
import type {
  ActiveTradingSessionResponse,
  AiAutomationRuntimeStatusView,
  TradingSessionView,
  UserCapitalAllocationView,
} from "@irexpro/types/execution";

/** Read-only projection of server evidence; not an execution or admission gate. */
export function reportedSessions(response: ActiveTradingSessionResponse): TradingSessionView[] {
  return Array.isArray(response.sessions)
    ? response.sessions
    : response.session ? [response.session] : [];
}

export function simpleTraderOverview(input: {
  broker: BrokerConnectionView | null;
  sessions: readonly TradingSessionView[] | null;
  allocation: UserCapitalAllocationView | null;
  runtime: AiAutomationRuntimeStatusView | null;
  runtimeWarning: string | null;
}) {
  const { broker, sessions } = input;
  const matching = sessions?.filter((s) => s.brokerConnectionId === broker?.id);
  const session = matching?.length === 1 ? matching[0] : null;
  const known = !!broker && sessions !== null && (matching?.length ?? 0) <= 1;
  const allocation = broker && input.allocation?.brokerConnectionId === broker.id
    ? input.allocation : null;
  const runtime = known && session?.status === "ACTIVE" && !input.runtimeWarning &&
    input.runtime?.trading_session_id === session.id ? input.runtime : null;
  const status = !broker ? "No account selected" : !known ? "Unverified"
    : session ? session.status.replaceAll("_", " ") : "No reported session";
  return {
    environment: !broker ? "NO ACCOUNT" : broker.brokerId === "paper-broker" ? "PAPER" : broker.accountType,
    status,
    allocation,
    runtime,
    active: session?.status === "ACTIVE" && runtime?.registered === true &&
      runtime.enabled && runtime.active && broker?.status === "CONNECTED",
  };
}
