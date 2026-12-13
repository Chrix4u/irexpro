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
  it("shows $0.00 for a verified empty LIVE report in the selected broker currency",()=>{
    const live = {...broker!, id:"live-b", accountType:"LIVE" as const, accountCurrency:"USD"};
    const empty = {...report!, brokerConnectionId:"live-b", summary:{...report!.summary,
      totalTrades:0,pnlTradeCount:0,unresolvedPnlCount:0,wins:0,losses:0,flats:0,
      netRealisedPnl:null,accountCurrency:null,currencyBreakdown:[],winRate:null}};
    const {rerender}=render(<SimpleTraderOverview {...base} broker={live} allocation={null} report={empty}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("$0.00");
    expect(screen.getByText("No closed trades · 24h")).toBeTruthy();
    rerender(<SimpleTraderOverview {...base} broker={live} allocation={null} report={{...empty,refreshFailed:true}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("$0.00");
    expect(screen.getByText("Refresh failed · previous report only")).toBeTruthy();
    rerender(<SimpleTraderOverview {...base} broker={{...live,accountCurrency:null}} allocation={null} report={empty}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    rerender(<SimpleTraderOverview {...base} broker={live} allocation={null} report={null}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    rerender(<SimpleTraderOverview {...base} broker={live} allocation={null} report={{...empty,summary:{...empty.summary,totalTrades:1,unresolvedPnlCount:1}}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    rerender(<SimpleTraderOverview {...base} broker={live} allocation={{...allocation!,brokerConnectionId:"live-b",accountCurrency:"EUR"}} report={empty}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
  });
  it("shows exact zero after completed trades without treating missing P&L as zero",()=>{
    const {rerender}=render(<SimpleTraderOverview {...base} report={{...report!,summary:{...report!.summary,netRealisedPnl:"0.0000"}}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("$0.00");
    rerender(<SimpleTraderOverview {...base} report={{...report!,summary:{...report!.summary,netRealisedPnl:null}}}/>);
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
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
  it("shows only runtime evidence belonging to the selected active session",()=>{
    const session={id:"session-a",brokerConnectionId:"demo-a",status:"ACTIVE",startedAt:"2026-12-03T19:00:00Z"} as SimpleTraderOverviewProps["session"];
    const sessionRuntime={trading_session_id:"session-a",enabled:true,registered:true,active:true,last_run_at:"2026-12-03T20:02:00Z",last_market_data_at:null,last_decision:"SIGNAL_PUBLISHED",last_publish_failed:false};
    const {rerender}=render(<SimpleTraderOverview {...base} session={session} sessionRuntime={sessionRuntime}/>);
    expect(screen.getByText("Signal published; execution not confirmed")).toBeTruthy();
    rerender(<SimpleTraderOverview {...base} session={session} sessionRuntime={{...sessionRuntime,last_run_at:"2026-12-03T18:59:00Z"}}/>);
    expect(screen.queryByText("Signal published; execution not confirmed")).toBeNull();
    expect(screen.getAllByText("Not verified").length).toBeGreaterThan(0);
    rerender(<SimpleTraderOverview {...base} session={session} sessionRuntime={{...sessionRuntime,last_publish_failed:true}}/>);
    expect(screen.getByText("Signal publication failed")).toBeTruthy();
    expect(screen.getByText("2026-12-03T20:02:00Z")).toBeTruthy();
    rerender(<SimpleTraderOverview {...base} session={session} sessionRuntime={{...sessionRuntime,trading_session_id:"other-session"}}/>);
    expect(screen.queryByText("Signal published; execution not confirmed")).toBeNull();
    rerender(<SimpleTraderOverview {...base} session={session} sessionRuntime={sessionRuntime} runtimeWarning="Runtime refresh failed"/>);
    expect(screen.queryByText("2026-12-03T20:02:00Z")).toBeNull();
  });
  it("displays exact account allocation and server reported costs without inventing a return",()=>{
    render(<SimpleTraderOverview {...base} allocation={{...allocation!,hasAllocation:true,allocatedCapital:"250.00",committedCapital:"70.00",availableCapital:"180.00"}} report={{...report!,summary:{...report!.summary,totalExplicitCosts:"6.40",grossProfit:"25.00",grossLoss:"31.00",expectancyPerTrade:"-1.77"}}}/>);
    expect(screen.getByText("250.00 USD")).toBeTruthy();
    expect(screen.getByText("70.00 USD")).toBeTruthy();
    expect(screen.getByText("6.40 USD")).toBeTruthy();
    expect(screen.getByText("-1.77 USD")).toBeTruthy();
  });
  it("distinguishes LIVE and PAPER while refusing another account's financial data",()=>{
    const {rerender}=render(<SimpleTraderOverview {...base} broker={{...broker!,id:"live-b",accountType:"LIVE"}}/>);
    expect(screen.getByText("LIVE")).toBeTruthy();
    expect(screen.getByTestId("simple-broker-equity").textContent).toBe("Unavailable");
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
    rerender(<SimpleTraderOverview {...base} broker={{...broker!,id:"paper-c",brokerId:"paper-broker"}}/>);
    expect(screen.getByText("PAPER")).toBeTruthy();
    expect(screen.getByTestId("simple-broker-equity").textContent).toBe("Unavailable");
    expect(screen.getByTestId("simple-realised-pnl").textContent).toBe("Unavailable");
  });
  it("marks stale trade counts and win rate as last known",()=>{
    render(<SimpleTraderOverview {...base} report={{...report!,refreshFailed:true}}/>);
    expect(screen.getByText("Last known closed · 24h")).toBeTruthy();
    expect(screen.getByText("Last known win rate · 24h")).toBeTruthy();
  });
  it("keeps blocked active sessions visually non-active",()=>{
    const session={brokerConnectionId:"demo-a",status:"ACTIVE"} as SimpleTraderOverviewProps["session"];
    const {container}=render(<SimpleTraderOverview {...base} session={session} protectionMessage="Risk protection active"/>);
    expect(screen.getByText("Risk protection active")).toBeTruthy();
    expect(container.querySelector(".simple-trader__dial")?.getAttribute("data-active")).toBe("false");
  });
});
