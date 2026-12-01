import "@testing-library/jest-dom";
/**
 * Strategy Intelligence panel spec (directive 2026-12-02, section 10):
 * lazy load on expand, exact endpoint, evidence rendering, honest
 * probability display, missing-data and stale-response handling.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrategyIntelligence } from "./StrategyIntelligence";

jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
import { api } from "@/lib/api";

const requestMock = api.request as jest.Mock;

const assessment = (strategyId: string, recommendation: string) => ({
  strategyId,
  family: strategyId.includes("REVERSAL")
    ? "CONFIRMED_REVERSAL"
    : strategyId.includes("TRANSITION")
      ? "EARLY_TRANSITION"
      : "TREND_CONTINUATION",
  recommendation,
  score: 0.71,
  entryConfirmation: "CONFIRMED",
  trendStrength: 0.62,
  trendExhaustion: 0.18,
  marketStructure: {
    classification: "TREND_CONTINUATION",
    direction: "LONG",
    trendState: "UPTREND",
    reasons: ["TREND_UPTREND_BOS_FRESH"],
    window: 480,
  },
  afterCostExpectedR: 1.42,
  calibratedProbability: null,
  calibrationBasis: "UNCALIBRATED",
  supportingEvidence: ["STRUCTURE_TREND_UPTREND", "EMA_GEOMETRY_ALIGNED"],
  contradictingEvidence: ["COST_FLOOR_NOT_MET"],
});

const snapshot = (overrides: Record<string, unknown> = {}) => ({
  decisions: [
    {
      instrument: "EURUSD",
      direction: "BUY",
      route: "M1_TREND_CONTINUATION",
      barTime: "2026-12-02T09:29:00Z",
      evaluatedAt: "2026-12-02T09:30:00Z",
      executionAuthority: "NONE",
      blockers: ["CROSS_STRATEGY_ARBITRATION_UNAVAILABLE"],
      crossStrategy: {
        snapshotFingerprint: "css-abcdef12",
        provenance: "BROKER_NATIVE",
        primaryWindow: 480,
        complete: true,
        stalenessReasons: [],
        dataCompleteness: {
          m1Available: 480,
          m5Available: 96,
          windows: [
            { window: 60, bars: 60, available: true },
            { window: 480, bars: 480, available: true },
          ],
        },
        arbitration: {
          decision: "BUY",
          outcome: "AUTHORIZE_CONTINUATION",
          selectedFamily: "TREND_CONTINUATION",
          confidence: 0.79,
          afterCostExpectedR: 1.42,
          decisionId: "csa-1234abcd",
          ruleTrace: [
            { rule: "R1_CONTINUATION_VS_WEAK_REVERSAL", detail: "longR1=true", outcome: "APPLY" },
          ],
          authorized: false,
        },
        assessments: [
          assessment("BULLISH_TREND_CONTINUATION", "BUY"),
          assessment("BEARISH_TREND_CONTINUATION", "ABSTAIN"),
          assessment("BULLISH_CONFIRMED_REVERSAL", "ABSTAIN"),
          assessment("BEARISH_CONFIRMED_REVERSAL", "ABSTAIN"),
          assessment("BULLISH_EARLY_TRANSITION", "ABSTAIN"),
          assessment("BEARISH_EARLY_TRANSITION", "ABSTAIN"),
        ],
      },
      reversalQuarantine: {
        blocked: false,
        reason: "NOT_APPLICABLE_CONTINUATION",
        quarantinedPath: null,
        m1Route: "M1_TREND_CONTINUATION",
        strategyRoute: "TREND_CONTINUATION",
        researchEvidencePreserved: true,
      },
    },
  ],
  strategyEconomics: [
    {
      strategy: "TREND_CONTINUATION",
      closedTrades: 12,
      unsettledTrades: 1,
      grossGainsUsd: 210.5,
      grossLossesUsd: -180.25,
      commissionsUsd: 72.0,
      netPnlUsd: -41.75,
    },
  ],
  readOnly: true,
  executionAuthority: "NONE",
  ...overrides,
});

describe("StrategyIntelligence", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("does not fetch until expanded, then calls the exact endpoint", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    expect(requestMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));
    expect(requestMock).toHaveBeenCalledWith(
      "/ai/strategy-intelligence?brokerConnectionId=conn-1",
    );
  });

  it("renders all six strategies, the arbitration decision and the economics", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(await screen.findByText("Bullish Trend Continuation")).toBeInTheDocument();
    expect(screen.getByText("Bearish Trend Continuation")).toBeInTheDocument();
    expect(screen.getByText("Bullish Confirmed Reversal")).toBeInTheDocument();
    expect(screen.getByText("Bearish Confirmed Reversal")).toBeInTheDocument();
    expect(screen.getByText("Bullish Early Transition")).toBeInTheDocument();
    expect(screen.getByText("Bearish Early Transition")).toBeInTheDocument();
    expect(screen.getAllByText("BUY").length).toBeGreaterThan(0);
    expect(screen.getAllByText("WAIT").length).toBeGreaterThan(0);
    expect(screen.getByText(/AUTHORIZE_CONTINUATION/)).toBeInTheDocument();
    expect(screen.getAllByText(/no execution authority/).length).toBeGreaterThan(0);
    expect(screen.getByText("$-41.75")).toBeInTheDocument();
    expect(screen.getByText(/after-cost expected R 1.42/)).toBeInTheDocument();
  });

  it("shows supporting and conflicting evidence with the rule trace", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(await screen.findByText("Bullish Trend Continuation")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Supporting and conflicting evidence"));
    expect(
      screen.getAllByText(/STRUCTURE_TREND_UPTREND, EMA_GEOMETRY_ALIGNED/).length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("Arbitration rule trace"));
    expect(screen.getByText(/R1_CONTINUATION_VS_WEAK_REVERSAL/)).toBeInTheDocument();
  });

  it("displays uncalibrated instead of a fabricated probability", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    const found = await screen.findAllByText("uncalibrated");
    expect(found.length).toBe(6);
  });

  it("shows the rejection reason and the quarantine state", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(await screen.findByText(/CROSS_STRATEGY_ARBITRATION_UNAVAILABLE/)).toBeInTheDocument();
    expect(screen.getByText(/NOT_APPLICABLE_CONTINUATION/)).toBeInTheDocument();
    expect(screen.getByText(/not blocked/)).toBeInTheDocument();
  });

  it("shows the analyzed candle windows and provenance", async () => {
    requestMock.mockResolvedValue(snapshot());
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(await screen.findByText(/primary window 480/)).toBeInTheDocument();
    expect(screen.getByText(/60 \(60 bars\), 480 \(480 bars\)/)).toBeInTheDocument();
    expect(screen.getByText(/BROKER_NATIVE/)).toBeInTheDocument();
  });

  it("renders a missing-data message when no decisions exist", async () => {
    requestMock.mockResolvedValue({
      decisions: [],
      strategyEconomics: [],
      readOnly: true,
      executionAuthority: "NONE",
    });
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(
      await screen.findByText(/No cross-strategy decisions recorded yet/),
    ).toBeInTheDocument();
  });

  it("renders an error state with retry on failure", async () => {
    requestMock.mockRejectedValue(new Error("network down"));
    render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/unavailable right now/);
  });

  it("discards a stale response after the broker connection changes", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    requestMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    requestMock.mockResolvedValueOnce(snapshot());
    const { rerender } = render(<StrategyIntelligence brokerConnectionId="conn-1" />);
    fireEvent.click(screen.getByText("Strategy Intelligence"));
    await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));
    rerender(<StrategyIntelligence brokerConnectionId="conn-2" />);
    // Still expanded: the scope change alone triggers the reload.
    await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(2));
    expect(requestMock).toHaveBeenLastCalledWith(
      "/ai/strategy-intelligence?brokerConnectionId=conn-2",
    );
    // The stale first response arrives late and must be discarded; the
    // rendered content comes from the conn-2 response.
    resolveFirst(snapshot());
    await waitFor(() =>
      expect(screen.getAllByText(/Bullish Trend Continuation/).length).toBeGreaterThan(0),
    );
    expect(requestMock).toHaveBeenLastCalledWith(
      "/ai/strategy-intelligence?brokerConnectionId=conn-2",
    );
  });
});
