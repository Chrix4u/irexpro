/**
 * Strategy Intelligence panel e2e (directive 2026-12-02, section 10):
 * expandable panel on the trade cockpit, real endpoint interception, honest
 * probability display, no console errors, no failed or external requests,
 * no horizontal overflow across viewports.
 *
 * Route interception contract (fixed after the 2026-12-01 CI failure): the
 * panel only renders when the trade page has a SELECTED BROKER, which the
 * shared auth fixtures provide. A blanket catch-all API route registered
 * here would take precedence over setupAuthInterception and starve the page
 * of every fixture — so ONLY the strategy-intelligence endpoint is
 * intercepted, with a URL-specific pattern, and everything else falls
 * through to the shared fixtures.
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
      blockers: ["CROSS_STRATEGY_AUTHORITY_BINDING_ARBITRATION_DISABLED_SHADOW_ONLY"],
      crossStrategy: {
        snapshotFingerprint:
          "css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2",
        provenance: "BROKER_NATIVE",
        primaryWindow: 480,
        complete: true,
        stalenessReasons: [],
        dataCompleteness: {
          m1Available: 480,
          m1Requested: 480,
          m5Available: 96,
          windows: [
            { window: 60, bars: 60, available: true, contiguous: true },
            { window: 480, bars: 480, available: true, contiguous: true },
          ],
          historyProvenance: {
            deepHistoryRequested: 480,
            deepHistoryAvailable: 480,
            deepHistoryUsed: true,
            deepHistoryLoadMs: 41,
            tacticalM1Bars: 60,
          },
        },
        arbitration: {
          decision: "BUY",
          outcome: "AUTHORIZE_CONTINUATION",
          selectedFamily: "TREND_CONTINUATION",
          confidence: 0.79,
          afterCostExpectedR: 1.42,
          decisionId: "csa-1234abcd",
          snapshotFingerprint:
            "css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2",
          ruleTrace: [
            { rule: "R1_CONTINUATION_VS_WEAK_REVERSAL", detail: "longR1=true", outcome: "APPLY" },
          ],
          authorized: false,
          mode: "shadow",
        },
        mode: "shadow",
        executionAuthorityPath: "PRIMARY_PLAN_B",
        authorityBinding: null,
        authorityBindingRefusalReason: "ARBITRATION_DISABLED_SHADOW_ONLY",
        scope: {
          accountType: "DEMO",
          ownerVerified: true,
          marketDataAuthority: "BROKER_NATIVE",
          reason: null,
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
      currency: "USD",
      closedTrades: 12,
      unsettledTrades: 1,
      grossGains: 210.5,
      grossLosses: -180.25,
      commissions: 72,
      swaps: -1.5,
      netPnl: -41.25,
    },
  ],
  readOnly: true,
  executionAuthority: "NONE",
};

test("strategy intelligence panel expands and shows arbitration evidence", async ({ page }) => {
  setupErrorCollectors(page);
  await setupAuthInterception(page);

  // Intercept ONLY the strategy-intelligence endpoint. Later-registered
  // routes take precedence for their URL; every other request falls through
  // to the shared auth fixtures (broker connections included) so the trade
  // page actually renders the panel.
  await page.route("**/api/v1/ai/strategy-intelligence**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(strategyIntelligenceFixture),
    }),
  );

  await page.goto("/trade");

  const summary = page.getByText("Strategy Intelligence");
  await expect(summary).toBeVisible();
  await summary.click();

  // Role-scoped locators: the same strategy names also appear in the
  // evidence details list, so plain getByText would be ambiguous.
  await expect(
    page.getByRole("cell", { name: "Bullish Trend Continuation" }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "Bearish Confirmed Reversal" }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "Bearish Early Transition" }),
  ).toBeVisible();
  await expect(page.getByText("AUTHORIZE_CONTINUATION")).toBeVisible();
  await expect(page.getByText("uncalibrated").first()).toBeVisible();
  await expect(page.getByText(/no execution authority|shadow/i).first()).toBeVisible();
  // Money amounts carry the account-currency column, not a hard-coded $.
  await expect(page.getByRole("cell", { name: "-41.25" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "USD" })).toBeVisible();
  await expect(
    page.getByText("CROSS_STRATEGY_AUTHORITY_BINDING_ARBITRATION_DISABLED_SHADOW_ONLY").first(),
  ).toBeVisible();

  await assertNoHorizontalOverflow(page);
  assertNoConsoleErrors(page);
  assertNoFailedRequests(page);
  assertNoExternalRequests(page);
});
