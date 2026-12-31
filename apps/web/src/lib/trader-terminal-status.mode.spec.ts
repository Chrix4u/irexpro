import { describeCurrentTradingSession, describeLiveModePermission, describeProviderSessionModes, type TraderTerminalStatus } from "./trader-terminal-status";

jest.mock("@/lib/api", () => ({ api: {} }));

describe("provider session modes", () => {
  const terminal = {
    sessionStateKnown: true,
    brokers: [
      { id: "demo", accountType: "DEMO", brokerId: "ctrader" },
      { id: "live", accountType: "LIVE", brokerId: "ctrader" },
      { id: "paper", accountType: "DEMO", brokerId: "paper-broker" },
    ],
    sessions: [
      { brokerConnectionId: "demo", executionMode: "FULL_AUTO", status: "ACTIVE" },
      { brokerConnectionId: "live", executionMode: "SEMI_AUTO", status: "PAUSED" },
      { brokerConnectionId: "paper", executionMode: "PAPER_ONLY", status: "ACTIVE" },
    ],
  } as Pick<TraderTerminalStatus, "sessions" | "brokers" | "sessionStateKnown">;

  it("shows actual DEMO and LIVE session states independently of the paper simulator", () => {
    expect(describeProviderSessionModes(terminal, "DEMO")).toBe("FULL AUTO · ACTIVE");
    expect(describeProviderSessionModes(terminal, "LIVE")).toBe("SEMI AUTO · PAUSED");
  });

  it("does not claim a stopped or active session when the read is unverified", () => {
    expect(describeProviderSessionModes({ ...terminal, sessionStateKnown: false }, "LIVE")).toBe("Unverified");
    expect(describeProviderSessionModes({ ...terminal, brokers: [] }, "LIVE")).toBe("Unverified binding");
  });

  it("distinguishes the absence of a current session", () => {
    expect(describeProviderSessionModes({ ...terminal, sessions: [] }, "LIVE")).toBe("No current session");
  });
});

describe("LIVE permission readout", () => {
  it.each([
    ["PAPER_ONLY", "PAPER ONLY · New LIVE orders blocked"],
    ["SEMI_AUTO", "SEMI AUTO · Confirmation required"],
    ["FULL_AUTO", "FULL AUTO · Other safeguards apply"],
    [null, "Unverified"],
    ["unknown", "Unverified"],
  ])("describes the saved %s permission without claiming active authority", (value, label) => {
    expect(describeLiveModePermission(value)).toBe(label);
  });
});

describe("current trading session identity", () => {
  const live = { id: "live", accountType: "LIVE", brokerId: "pepperstone-ctrader" };
  const demo = { id: "demo", accountType: "DEMO", brokerId: "ctrader" };
  const paper = { id: "paper", accountType: "DEMO", brokerId: "paper-broker" };
  const terminal = {
    sessionStateKnown: true,
    session: { brokerConnectionId: "live", executionMode: "FULL_AUTO", status: "ACTIVE" },
    brokers: [live, demo, paper],
  } as Pick<TraderTerminalStatus, "session" | "brokers" | "sessionStateKnown">;

  it("shows the bound LIVE session regardless of other broker or scanner policy", () => {
    expect(describeCurrentTradingSession(terminal)).toBe("LIVE FULL AUTO · ACTIVE");
  });

  it("preserves DEMO, semi-auto, and paused distinctions", () => {
    expect(describeCurrentTradingSession({
      ...terminal, session: { ...terminal.session!, brokerConnectionId: "demo", executionMode: "SEMI_AUTO", status: "PAUSED" },
    })).toBe("DEMO SEMI AUTO · PAUSED");
  });

  it("distinguishes paper-only mode from live-money execution", () => {
    expect(describeCurrentTradingSession({
      ...terminal, session: { ...terminal.session!, executionMode: "PAPER_ONLY" },
    })).toBe("PAPER ONLY (LIVE account) · ACTIVE");
    expect(describeCurrentTradingSession({
      ...terminal, session: { ...terminal.session!, brokerConnectionId: "paper", executionMode: "PAPER_ONLY" },
    })).toBe("PAPER ONLY · ACTIVE");
  });

  it("does not show active full-auto when suspended, ended, missing, or unverified", () => {
    expect(describeCurrentTradingSession({
      ...terminal, session: { ...terminal.session!, status: "SUSPENDED_RISK_LIMIT" },
    })).toBe("LIVE FULL AUTO · SUSPENDED RISK LIMIT");
    expect(describeCurrentTradingSession({ ...terminal, session: { ...terminal.session!, status: "ENDED" } })).toBe("No current session");
    expect(describeCurrentTradingSession({ ...terminal, session: null })).toBe("No current session");
    expect(describeCurrentTradingSession({ ...terminal, sessionStateKnown: false })).toBe("Unverified");
    expect(describeCurrentTradingSession({ ...terminal, brokers: terminal.brokers.filter((broker) => broker.id === "demo") })).toBe("Unverified binding");
  });
});
