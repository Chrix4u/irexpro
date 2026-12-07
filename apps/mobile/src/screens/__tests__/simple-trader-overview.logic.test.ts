import type { BrokerConnectionView } from "@irexpro/types";
import type { AiAutomationRuntimeStatusView, TradingSessionView, UserCapitalAllocationView } from "@irexpro/types/execution";
import { reportedSessions, simpleTraderOverview } from "../simple-trader-overview.logic";

const demo = { id: "demo", brokerId: "ctrader", accountType: "DEMO", status: "CONNECTED" } as BrokerConnectionView;
const live = { ...demo, id: "live", accountType: "LIVE" } as BrokerConnectionView;
const session = { id: "demo-session", brokerConnectionId: "demo", status: "ACTIVE" } as TradingSessionView;
const liveSession = { ...session, id: "live-session", brokerConnectionId: "live", status: "PAUSED" } as TradingSessionView;
const allocation = { brokerConnectionId: "demo", brokerEquity: "100.00", accountCurrency: "USD" } as UserCapitalAllocationView;
const runtime = { trading_session_id: "demo-session", registered: true, enabled: true, active: true } as AiAutomationRuntimeStatusView;
const base = { broker: demo, sessions: [session, liveSession], allocation, runtime, runtimeWarning: null };

describe("native Simple Mode evidence", () => {
  it("preserves all server sessions instead of the ambiguous legacy singleton", () => {
    expect(reportedSessions({ session: null, sessions: [session, liveSession] })).toEqual([session, liveSession]);
    expect(reportedSessions({ session })).toEqual([session]);
  });
  it("labels LIVE separately and never leaks DEMO allocation or runtime", () => {
    const view = simpleTraderOverview({ ...base, broker: live });
    expect(view).toMatchObject({ environment: "LIVE", status: "PAUSED", allocation: null, runtime: null, active: false });
  });
  it("requires account-scoped active runtime", () => {
    expect(simpleTraderOverview(base).active).toBe(true);
    expect(simpleTraderOverview({ ...base, runtimeWarning: "refresh failed" }).active).toBe(false);
    expect(simpleTraderOverview({ ...base, runtime: { ...runtime, trading_session_id: "other" } }).runtime).toBeNull();
  });
  it("does not infer a stopped session from unknown or duplicate observations", () => {
    expect(simpleTraderOverview({ ...base, sessions: null }).status).toBe("Unverified");
    expect(simpleTraderOverview({ ...base, sessions: [session, session] }).status).toBe("Unverified");
    expect(simpleTraderOverview({ ...base, sessions: [] }).status).toBe("No reported session");
  });
  it("distinguishes paper from external DEMO", () => {
    expect(simpleTraderOverview({ ...base, broker: { ...demo, brokerId: "paper-broker" } }).environment).toBe("PAPER");
  });
});
