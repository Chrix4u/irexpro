import { render, screen } from "@testing-library/react";
import { SimpleTraderOverview, type SimpleTraderOverviewProps } from "./SimpleTraderOverview";

const broker = { id:"demo-a", brokerId:"pepperstone-ctrader", brokerName:"Pepperstone", displayName:"Demo", accountType:"DEMO" } as SimpleTraderOverviewProps["broker"];
const allocation = { brokerConnectionId:"demo-a", brokerEquity:"10000.00", accountCurrency:"USD" } as SimpleTraderOverviewProps["allocation"];
const report = { brokerConnectionId:"demo-a", windowEnd:"2026-12-03T20:00:00Z", summary:{ netRealisedPnl:"-12.40", accountCurrency:"USD", totalTrades:7, wins:4, losses:3, unresolvedPnlCount:0, winRate:4/7 } } as SimpleTraderOverviewProps["report"];
const base: SimpleTraderOverviewProps = {
  broker, allocation, report, sessionKnown:true, session:null, controlsVerified:true, protectionMessage:null, runtimeWarning:null,
  brokerAuthorizationRequired:false, positions:[], positionFeedStatus:"CURRENT", paperExecutionScope:null,
  formatMoney:(v,c)=>v==null?"—":v+" "+c, formatSignedMoney:(v,c)=>v==null?"—":v+" "+c,
  formatTimestamp:(v)=>v??"—", sumDecimalStrings:()=>null, historyHref:"/trade/history?brokerConnectionId=demo-a",
};
describe("Simple Mode broker-scoped presentation",()=>{
  it("shows negative realized result, verified equity and individual-trade win rate",()=>{
    render(<SimpleTraderOverview {...base}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("-12.40 USD");
    expect(screen.getByText("10000.00 USD")).toBeTruthy();
    expect(screen.getByText("57.1%")).toBeTruthy();
    expect(screen.getByText("4 wins")).toBeTruthy();
    expect(screen.getByText("3 losses")).toBeTruthy();
    expect(screen.getByText("Session stopped")).toBeTruthy();
  });
  it("never substitutes another account's report or equity",()=>{
    render(<SimpleTraderOverview {...base} broker={{...broker!,id:"live-b",accountType:"LIVE"}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    expect(screen.queryByText("10000.00 USD")).toBeNull();
    expect(screen.queryByText("57.1%")).toBeNull();
  });
  it("does not show complete profit when broker settlement is unresolved",()=>{
    render(<SimpleTraderOverview {...base} report={{...report!,summary:{...report!.summary,unresolvedPnlCount:1}}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    expect(screen.getByText("Broker settlement pending")).toBeTruthy();
    expect(screen.queryByText("Closed trade outcomes · 24h")).toBeNull();
  });
  it("does not present unknown session state or stale positions as stopped or zero",()=>{
    render(<SimpleTraderOverview {...base} sessionKnown={false} positionFeedStatus="STALE"/>);
    expect(screen.getByText("Status unverified")).toBeTruthy();
    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.queryByText("Session stopped")).toBeNull();
    expect(screen.queryByText("0 USD")).toBeNull();
  });
  it("identifies retained results after a refresh failure and does not color them as current",()=>{
    const {container}=render(<SimpleTraderOverview {...base} report={{...report!,refreshFailed:true}}/>);
    expect(screen.getByText("Last known net P&L · 24h")).toBeTruthy();
    expect(screen.getByText("Refresh failed · previous report only")).toBeTruthy();
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("-12.40 USD");
    expect(container.querySelector(".simple-trader__dial")?.getAttribute("data-tone")).toBe("neutral");
  });
  it("labels engine evidence as shared and not an account-specific execution signal",()=>{
    render(<SimpleTraderOverview {...base} lastEngineEvaluationAt="2026-12-03T20:01:00Z"/>);
    expect(screen.getByText("2026-12-03T20:01:00Z")).toBeTruthy();
    expect(screen.getByText(/shared engine observation/i)).toBeTruthy();
  });
  it("does not chart inconsistent broker outcome counts",()=>{
    render(<SimpleTraderOverview {...base} report={{...report!,summary:{...report!.summary,wins:8}}}/>);
    expect(screen.queryByText("Closed trade outcomes · 24h")).toBeNull();
  });
  it("keeps blocked active sessions visually non-active",()=>{
    const session={brokerConnectionId:"demo-a",status:"ACTIVE"} as SimpleTraderOverviewProps["session"];
    const {container}=render(<SimpleTraderOverview {...base} session={session} protectionMessage="Risk protection active"/>);
    expect(screen.getByText("Risk protection active")).toBeTruthy();
    expect(container.querySelector(".simple-trader__dial")?.getAttribute("data-active")).toBe("false");
  });
});
