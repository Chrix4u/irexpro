/**
 * Strategy Intelligence panel e2e (directive 2026-12-02, section 10):
 * expandable panel on the trade cockpit, real endpoint interception, honest
 * probability display, no console errors, no failed or external requests,
 * no horizontal overflow across viewports.
 */
import { test, expect } from "@playwright/test";
import {
  assertNoConsoleErrors,
  assertNoExternalRequests,
  assertNoFailedRequests,
  assertNoHorizontalOverflow,
  setupAuthInterception,
  setupErrorCollectors,
} from "./fixtures";

const strategyIntelligenceFixture = {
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
          "BULLISH_TREND_CONTINUATION",
          "BEARISH_TREND_CONTINUATION",
          "BULLISH_CONFIRMED_REVERSAL",
          "BEARISH_CONFIRMED_REVERSAL",
          "BULLISH_EARLY_TRANSITION",
          "BEARISH_EARLY_TRANSITION",
        ].map((strategyId) => ({
          strategyId,
          family: strategyId.includes("REVERSAL")
            ? "CONFIRMED_REVERSAL"
            : strategyId.includes("TRANSITION")
              ? "EARLY_TRANSITION"
              : "TREND_CONTINUATION",
          recommendation: strategyId === "BULLISH_TREND_CONTINUATION" ? "BUY" : "ABSTAIN",
          score: strategyId === "BULLISH_TREND_CONTINUATION" ? 0.71 : 0.3,
          entryConfirmation: strategyId === "BULLISH_TREND_CONTINUATION" ? "CONFIRMED" : "REJECTED",
          trendStrength: 0.62,
          trendExhaustion: 0.18,
          marketStructure: {
            classification:
              strategyId === "BULLISH_TREND_CONTINUATION" ? "TREND_CONTINUATION" : "UNDEFINED",
            direction: strategyId === "BULLISH_TREND_CONTINUATION" ? "LONG" : "NEUTRAL",
            trendState: strategyId === "BULLISH_TREND_CONTINUATION" ? "UPTREND" : "UNDEFINED",
            reasons: [],
            window: 480,
          },
          afterCostExpectedR: 1.42,
          calibratedProbability: null,
          calibrationBasis: "UNCALIBRATED",
          supportingEvidence:
            strategyId === "BULLISH_TREND_CONTINUATION" ? ["STRUCTURE_TREND_UPTREND"] : [],
          contradictingEvidence: [],
        })),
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
      commissionsUsd: 72,
      netPnlUsd: -41.75,
    },
  ],
  readOnly: true,
  executionAuthority: "NONE",
};

test("strategy intelligence panel expands and shows arbitration evidence", async ({ page }) => {
  setupErrorCollectors(page);
  await setupAuthInterception(page);

  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname.split("/api/v1/")[1] ?? "";
    if (apiPath === "ai/strategy-intelligence") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(strategyIntelligenceFixture),
      });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.goto("/trade");

  const summary = page.getByText("Strategy Intelligence");
  await expect(summary).toBeVisible();
  await summary.click();

  await expect(page.getByText("Bullish Trend Continuation")).toBeVisible();
  await expect(page.getByText("Bearish Confirmed Reversal")).toBeVisible();
  await expect(page.getByText("Bearish Early Transition")).toBeVisible();
  await expect(page.getByText("AUTHORIZE_CONTINUATION")).toBeVisible();
  await expect(page.getByText("uncalibrated").first()).toBeVisible();
  await expect(page.getByText(/no execution authority/).first()).toBeVisible();
  await expect(page.getByText("$-41.75")).toBeVisible();
  await expect(page.getByText("CROSS_STRATEGY_ARBITRATION_UNAVAILABLE").first()).toBeVisible();

  await assertNoHorizontalOverflow(page);
  assertNoConsoleErrors(page);
  assertNoFailedRequests(page);
  assertNoExternalRequests(page);
});
