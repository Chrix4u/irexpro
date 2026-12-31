import { expect, test } from "@playwright/test";
import type { LivePositionRowView } from "@irexpro/types/live-account";
import {
  assertNoConsoleErrors,
  assertNoExternalRequests,
  assertNoFailedRequests,
  assertNoHorizontalOverflow,
  mockAuthTokens,
  mockAuthUser,
  mockBrokerConnections,
  setupErrorCollectors,
} from "./fixtures";

const executionPosition = {
  id: "55555555-5555-4555-8555-555555555555",
  instrument: "EURUSD",
  direction: "BUY",
  lotSize: "0.1000",
  requestedEntryPrice: "1.10000000",
  fillPrice: "1.10010000",
  stopLoss: "1.09500000",
  takeProfit: "1.11000000",
  trailingStopPips: null,
  status: "OPEN",
  exitPrice: null,
  accountCurrency: "USD",
  realisedPnl: null,
  commission: "0.20",
  swap: "0",
  closeReason: null,
  openedAt: "2026-08-31T00:45:00.000Z",
  closedAt: null,
  createdAt: "2026-08-31T00:44:00.000Z",
  updatedAt: "2026-08-31T00:45:00.000Z",
};

const closedExecution = {
  ...executionPosition,
  id: "55555555-5555-4555-8555-555555555556",
  status: "CLOSED",
  exitPrice: "1.10177000",
  realisedPnl: "16.70",
  executionReasonCode: null,
  closeReason: "TAKE_PROFIT_HIT",
  openedAt: "2026-08-31T00:31:00.000Z",
  closedAt: "2026-08-31T00:35:00.000Z",
  createdAt: "2026-08-31T00:30:00.000Z",
  updatedAt: "2026-08-31T00:35:00.000Z",
};

const rejectedExecution = {
  ...executionPosition,
  id: "55555555-5555-4555-8555-555555555557",
  status: "REJECTED",
  fillPrice: null,
  exitPrice: null,
  realisedPnl: null,
  executionReasonCode: "MARKET_SAFETY_PRICE_DEVIATION_EXCESSIVE",
  openedAt: null,
  closedAt: null,
  createdAt: "2026-08-31T00:50:00.000Z",
  updatedAt: "2026-08-31T00:50:00.000Z",
};

const livePosition = {
  id: executionPosition.id,
  brokerConnectionId: mockBrokerConnections[0].id,
  brokerName: "Paper Trading Broker",
  environment: "DEMO",
  instrument: "EURUSD",
  direction: "BUY",
  lotSize: "0.1000",
  requestedEntryPrice: "1.10000000",
  fillPrice: "1.10010000",
  accountCurrency: "USD",
  currentPrice: "1.10420000",
  markSource: "STREAM",
  markObservedAt: "2026-08-31T01:00:15.000Z",
  markIsStale: false,
  unrealisedPnl: "41.00",
  pathDiagnostics: null,
  commission: "0.20",
  swap: "0",
  stopLoss: "1.09500000",
  takeProfit: "1.11000000",
  trailingStopPips: null,
  status: "OPEN",
  openedAt: "2026-08-31T00:45:00.000Z",
  createdAt: "2026-08-31T00:44:00.000Z",
} satisfies LivePositionRowView;

const marketSnapshot = {
  instrument: "EURUSD",
  timeframe: "H1",
  source: "BROKER",
  status: "FRESH",
  retrievedAt: "2026-08-31T01:00:30.000Z",
  latestCandleAt: "2026-08-31T01:00:00.000Z",
  quote: {
    bid: "1.17001",
    ask: "1.17013",
    spread: "0.00012",
    timestamp: "2026-08-31T01:00:15.000Z",
    freshness: "FRESH",
  },
  candles: [
    {
      timestamp: "2026-08-31T01:00:00.000Z",
      open: "1.16965",
      high: "1.17030",
      low: "1.16955",
      close: "1.17005",
      volume: "1200",
    },
  ],
};

async function gotoAiTrader(
  page: Parameters<typeof setupErrorCollectors>[0],
  options: {
    active?: boolean;
    onStart?: () => void;
    onStop?: () => void;
    failExecutionReads?: boolean;
    failPositionRead?: boolean;
    noOpenPositions?: boolean;
    noLivePositions?: boolean;
    dropFirstRiskRead?: boolean;
    onRiskRead?: () => void;
    brokerPayload?: unknown[];
    riskContractMismatch?: boolean;
    sessionContractMismatch?: boolean;
    sessionExecutionMode?: "PAPER_ONLY" | "SEMI_AUTO" | "FULL_AUTO";
    globalDemoPolicy?: boolean;
    sessionEnvelope?: boolean;
    sessionDataEnvelope?: boolean;
    sessionGenerationString?: boolean;
    failAllocationRead?: boolean;
    recentClosedTradeAt?: string;
    incompleteSettlement?: boolean;
    marketClosed?: boolean;
    marketClosedReads?: number;
    onMarketRead?: (instrument: string, timeframe: string, limit: string | null) => Promise<void>;
  } = {},
) {
  setupErrorCollectors(page);
  let riskReadCount = 0;
  let marketStatusReadCount = 0;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname.split("/api/v1/")[1] ?? "";
    const fulfill = (status: number, body: unknown) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });

    if (apiPath === "auth/refresh") return fulfill(200, mockAuthTokens);
    if (apiPath === "auth/me") return fulfill(200, mockAuthUser);
    if (apiPath === "auth/logout")
      return fulfill(200, { message: "Logged out" });
    if (apiPath === "risk/status") {
      riskReadCount += 1;
      options.onRiskRead?.();
      if (options.dropFirstRiskRead && riskReadCount === 1) {
        return route.abort("connectionreset");
      }
      if (options.riskContractMismatch) {
        return fulfill(200, {
          killSwitchActive: false,
          brokerConnected: true,
          canTrade: true,
          limits: { positionCountPolicy: "UNBOUNDED" },
        });
      }
      return fulfill(200, {
        killSwitchActive: false,
        brokerConnected: true,
        canTrade: true,
        limits: {
          maxDailyLossPercent: "5",
          maxDrawdownPercent: "10",
          positionCountPolicy: "UNBOUNDED",
          dailyTradeCountPolicy: "UNBOUNDED",
          maxPositionSizeLot: "0.1000",
          allowedInstruments: "ALL",
          maxVolatilityScore: "0.85",
        },
      });
    }
    if (apiPath === "trading/sessions/active") {
      if (options.sessionContractMismatch) {
        return fulfill(200, { status: "ACTIVE" });
      }
      if (options.active === false) {
        if (options.sessionDataEnvelope) return fulfill(200, { data: null });
        return fulfill(200, options.sessionEnvelope ? { session: null } : null);
      }
      const session = {
        id: "44444444-4444-4444-8444-444444444444",
        brokerConnectionId: mockBrokerConnections[0].id,
        executionMode: options.sessionExecutionMode ?? "PAPER_ONLY",
        authorityGeneration: options.sessionGenerationString ? "1" : 1,
        status: "ACTIVE",
        startedAt: "2026-08-31T00:30:00.000Z",
      };
      if (options.sessionDataEnvelope) return fulfill(200, { data: session });
      return fulfill(200, options.sessionEnvelope ? { session } : session);
    }
    // Simulate a successful but incomplete status response during a mixed
    // release. Optional APG/ATI panels must not unmount trading controls.
    if (apiPath === "trading/apg/status" || apiPath === "trading/ati/status") {
      return fulfill(200, {});
    }
    if (apiPath === "trading/daily-loss/protection-settings" && route.request().method() === "GET") {
      return fulfill(200, { mode: "AUTOMATIC_PROTECTION" });
    }
    if (apiPath === "execution/account-live-risk-policy" && route.request().method() === "GET") {
      return fulfill(200, {
        active: { version: 1, maxTradeRiskPercent: "2", maxDailyLossPercent: "4", maxEffectiveLeverage: 30, preferredLots: "0.04" },
        proposal: null,
        proposalOnly: true,
        approvedPolicyActive: false,
        approvedPolicyStale: false,
        brokerLeverage: 500,
        independentLimits: { currencyExposureReducePercent: "2", currencyExposureBlockPercent: "3" },
      });
    }
    if (apiPath === "broker/connections") {
      return fulfill(200, options.brokerPayload ?? mockBrokerConnections);
    }
    if (apiPath === "execution/positions/open") {
      return options.failExecutionReads
        ? fulfill(500, { statusCode: 500, message: "Internal Server Error" })
        : fulfill(200, options.noOpenPositions ? [] : [executionPosition]);
    }
    if (apiPath === "execution/trades/recent") {
      return options.failExecutionReads
        ? fulfill(500, { statusCode: 500, message: "Internal Server Error" })
        : fulfill(200, [
            rejectedExecution,
            executionPosition,
            options.incompleteSettlement
              ? {
                  ...closedExecution,
                  exitPrice: null,
                  realisedPnl: null,
                  commission: null,
                  swap: null,
                }
              : options.recentClosedTradeAt
              ? {
                  ...closedExecution,
                  openedAt: options.recentClosedTradeAt,
                  closedAt: options.recentClosedTradeAt,
                  createdAt: options.recentClosedTradeAt,
                  updatedAt: options.recentClosedTradeAt,
                }
              : closedExecution,
          ]);
    }
    if (apiPath === "execution/trades/closed") {
      return options.failExecutionReads
        ? fulfill(500, { statusCode: 500, message: "Internal Server Error" })
        : fulfill(200, [
            options.incompleteSettlement
              ? {
                  ...closedExecution,
                  exitPrice: null,
                  realisedPnl: null,
                  commission: null,
                  swap: null,
                }
              : options.recentClosedTradeAt
              ? {
                  ...closedExecution,
                  openedAt: options.recentClosedTradeAt,
                  closedAt: options.recentClosedTradeAt,
                  createdAt: options.recentClosedTradeAt,
                  updatedAt: options.recentClosedTradeAt,
                }
              : closedExecution,
          ]);
    }
    if (apiPath === "live-account/positions") {
      return options.failPositionRead
        ? fulfill(500, { statusCode: 500, message: "Internal Server Error" })
        : fulfill(200, {
            positions: options.noOpenPositions || options.noLivePositions ? [] : [livePosition],
            total: options.noOpenPositions || options.noLivePositions ? 0 : 1,
          });
    }
    if (apiPath === "execution/capital-allocation") {
      if (options.failAllocationRead) {
        return fulfill(500, {
          statusCode: 500,
          message: "Internal Server Error",
        });
      }
      return fulfill(200, {
        brokerConnectionId: mockBrokerConnections[0].id,
        logicalAccountKey: "paper-broker|demo|demo-001",
        accountCurrency: "USD",
        brokerEquity: "10000.00000000",
        hasAllocation: true,
        allocatedCapital: "2500.00000000",
        committedCapital: "250.00000000",
        inFlightCommitments: "25.00000000",
        pendingOrderCommitments: "50.00000000",
        openPositionCommitments: "175.00000000",
        availableCapital: "2250.00000000",
      });
    }
    if (apiPath === "ai/external/vps-forex/m1-tactical/status" && options.globalDemoPolicy) {
      return fulfill(200, {
        enabled: true,
        phase: "DEMO_EARLY_TRANSITION_PROFESSIONAL",
        authorityMode: "DEMO_FULL_AUTO",
        primaryEngineCode: "irexpro-multimodel-ensemble-v1",
        lastRunAt: new Date().toISOString(),
        lastError: null,
        latestDecision: null,
      });
    }
    if (apiPath === "ai/external/vps-forex/status") {
      if (options.marketClosed === undefined) return fulfill(200, {});
      marketStatusReadCount += 1;
      const marketClosed =
        options.marketClosed === true &&
        (options.marketClosedReads === undefined ||
          marketStatusReadCount <= options.marketClosedReads);
      return fulfill(200, {
        enabled: true,
        activeEngineCode: "irexpro-multimodel-ensemble-v1",
        executionAuthority: "PAPER_ONLY",
        ensembleThresholds: {
          candidateConfidenceFloor: 0.64,
          metaProbabilityFloor: 0.40828402366863903,
          grossExpectedRFloor: 0.08,
          paperNetExpectedRFloor: 0,
          promotionNetExpectedRFloor: 0.08,
          sleeveCoreMinClosedTrades: 100,
        },
        marketSchedule: marketClosed
          ? {
              paused: true,
              reason: "WEEKEND",
              nextEligibleScanAt: "2026-10-18T21:00:00.000Z",
            }
          : {
              paused: false,
              reason: null,
              nextEligibleScanAt: "2026-10-17T13:00:00.000Z",
            },
        lastEnsembleDecision: {
          reasons: [],
          governance: {
            paperNetExpectedRPassed: false,
            paperExecutionEligible: false,
            paperExecutionBlockers: ["ENSEMBLE_NOT_ADMITTED"],
            paperPromotionEligible: false,
          },
          macroEventAssessment: null,
          highConvictionOverlay: null,
        },
        ensembleCampaign: {
          sleeves: [],
          highConvictionOverlayCounts: {},
          highConvictionOverlayPerformance: { CONFIRM: {}, CONFLICT: {}, ABSTAIN: {} },
          profitProtection: { counterfactuals: [] },
        },
        highConvictionChallenger: { frozenConsensus: null, historicalValidation: null },
        expertRegistry: { entries: [] },
        marketCache: {},
        postEntryShadow: { evidenceMinimums: {} },
        pairSideReliability: [],
      });
    }
    if (apiPath === "market-data/intelligence") {
      const instrument = url.searchParams.get("instrument") ?? marketSnapshot.instrument;
      const timeframe = url.searchParams.get("timeframe") ?? marketSnapshot.timeframe;
      if (options.onMarketRead) await options.onMarketRead(instrument, timeframe, url.searchParams.get("limit"));
      return fulfill(200, { ...marketSnapshot, instrument, timeframe });
    }
    if (
      apiPath.startsWith("trading/sessions/") &&
      apiPath.endsWith("/automation-status")
    ) {
      return fulfill(200, {
        enabled: true,
        registered: true,
        trading_session_id: "44444444-4444-4444-8444-444444444444",
        active: true,
        instruments: [
          "EURUSD",
          "GBPUSD",
          "USDJPY",
          "AUDUSD",
          "USDCAD",
          "USDCHF",
        ],
        timeframe: "H1",
        interval_seconds: 60,
        source: "broker",
        last_run_at: "2026-09-19T11:30:00.000Z",
        next_run_at: "2026-09-19T11:31:00.000Z",
        last_decision: "NO_TRADE",
        last_reason: "confidence_below_threshold",
        last_confidence_score: 0.54,
        confidence_threshold: 0.6,
        last_publish_failed: false,
      });
    }
    if (apiPath === "trading/sessions/start") {
      options.onStart?.();
      return fulfill(201, {
        id: "55555555-5555-4555-8555-555555555555",
        brokerConnectionId: mockBrokerConnections[0].id,
        executionMode: "PAPER_ONLY",
        authorityGeneration: 1,
        status: "ACTIVE",
        startedAt: "2026-09-18T12:00:00.000Z",
      });
    }
    if (apiPath.startsWith("trading/sessions/") && apiPath.endsWith("/stop")) {
      options.onStop?.();
      return fulfill(200, {
        message:
          "AI Trading stopped and all 1 AI-opened positions were confirmed closed.",
        sessionId: "44444444-4444-4444-8444-444444444444",
        positionCloseSummary: {
          state: "COMPLETE",
          targetCount: 1,
          closedCount: 1,
          unresolvedCount: 0,
        },
      });
    }
    return fulfill(200, {});
  });

  await page.goto("/trade");
  await expect(page.getByTestId("ai-trader-workspace")).toBeVisible();
  if (options.marketClosed) {
    await expect(
      page.getByRole("heading", { level: 1, name: "Forex market is closed" }),
    ).toBeVisible();
  } else {
    await expect(
      page.getByRole("heading", { level: 1, name: "AI Trader" }),
    ).toBeVisible();
  }
}

test("shows the LIVE model policy for the verified LIVE session and hides the global preset", async ({ page }) => {
  await gotoAiTrader(page, {
    sessionExecutionMode: "FULL_AUTO",
    globalDemoPolicy: true,
    sessionEnvelope: true,
    noLivePositions: true,
    brokerPayload: [
      { ...mockBrokerConnections[0], accountType: "LIVE", brokerId: "pepperstone-ctrader" },
    ],
  });
  await page.locator(".ai-engine-advanced > summary").click();
  const engine = page.getByRole("region", { name: "Active AI decision engine" });
  const session = engine.getByTestId("active-model-session-mode");
  await expect(session).toHaveText("Model policy (session): LIVE FULL AUTO · ACTIVE");
  await expect(session).toBeVisible();
  expect(await session.evaluate((element) => Boolean(element.closest(".ai-active-model-strip__signals")))).toBe(false);
  const globalPolicy = page.getByText("Model policy (global): DEMO FULL AUTO", { exact: true });
  await expect(globalPolicy).toHaveCount(1);
  await expect(globalPolicy).not.toBeVisible();
  await page.getByText("Global policy diagnostics", { exact: true }).click();
  await expect(globalPolicy).toBeVisible();
  assertNoExternalRequests(page);
});

test("places the LIVE start warning title above the explanation", async ({ page }) => {
  let startRequests = 0;
  await gotoAiTrader(page, {
    active: false,
    noLivePositions: true,
    brokerPayload: [
      { ...mockBrokerConnections[0], accountType: "LIVE", brokerId: "pepperstone-ctrader" },
    ],
    onStart: () => { startRequests += 1; },
  });

  await page.getByRole("combobox", { name: "Broker account" }).selectOption(mockBrokerConnections[0].id);
  await expect(page.getByTestId("apg-status-error")).toContainText("Status unavailable");
  await expect(page.getByTestId("ati-status-error")).toContainText("Status unavailable");
  await page.getByRole("button", { name: "Start AI Trading", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Start AI Trading?" });
  const warning = dialog.getByRole("status").filter({ hasText: "You selected a real-money LIVE account." });
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("If certification is incomplete, no session is started.");
  const geometry = await warning.evaluate((alert) => {
    const title = alert.querySelector("strong")!.getBoundingClientRect();
    const walker = document.createTreeWalker(alert, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.textContent?.includes("Confirming requests")) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      const description = range.getClientRects()[0];
      return { titleBottom: title.bottom, descriptionTop: description.top, offset: Math.abs(description.left - title.left) };
    }
    throw new Error("LIVE warning explanation not found");
  });
  expect(geometry.descriptionTop).toBeGreaterThanOrEqual(geometry.titleBottom);
  expect(geometry.offset).toBeLessThan(2);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(startRequests).toBe(0);
  assertNoExternalRequests(page);
});

test("scrolls the Trade page through position and history panels at their lower edge", async ({ page }) => {
  await gotoAiTrader(page, { noOpenPositions: true });
  await expect(page.getByText("No positions open right now")).toBeVisible();
  const mobile = page.viewportSize()!.width <= 700;
  const input = mobile ? await page.context().newCDPSession(page) : null;
  await input?.send("Emulation.setTouchEmulationEnabled", { enabled: true });

  for (const selector of [
    ".ai-positions-viewport",
    ".ai-section--closed-trades .ai-history-viewport",
    ".ai-section--activity .ai-history-viewport",
  ]) {
    const panel = page.locator(selector);
    // Test real phone swipes on all three panels; desktop uses a separate
    // main scroll pane, so check its wheel handoff from Open Positions.
    if (!mobile && selector !== ".ai-positions-viewport") {
      await expect(panel).toHaveCSS("overscroll-behavior-y", "auto");
      await expect(panel.locator(".ai-activity-list--scroll")).toHaveCSS("overscroll-behavior-y", "auto");
      continue;
    }
    await panel.evaluate((element) => {
      element.scrollIntoView({ block: "end" });
      element.scrollTop = element.scrollHeight;
      for (const child of element.querySelectorAll(".ai-activity-list--scroll")) {
        child.scrollTop = child.scrollHeight;
      }
    });
    const box = (await panel.boundingBox())!;
    const x = Math.round(box.x + box.width * 0.6);
    const y = Math.round(box.y + box.height * 0.45);
    if (input) {
      await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (const delta of [15, 30, 50, 70, 90, 110, 130]) {
        await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - delta }] });
      }
      await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, 110);
    }
    await expect.poll(async () => (await panel.boundingBox())!.y, { message: `A gesture over ${selector} should scroll the page` }).toBeLessThan(box.y - 25);
  }
});

test("opens LIVE policy as a scrollable native modal without changing Trade page height", async ({ page }) => {
  await gotoAiTrader(page, {
    active: false,
    brokerPayload: [{ ...mockBrokerConnections[0], accountType: "LIVE", brokerId: "pepperstone-ctrader" }],
  });

  await page.getByRole("combobox", { name: "Broker account" }).selectOption(mockBrokerConnections[0].id);
  await expect(page.getByTestId("apg-status-error")).toContainText("Status unavailable");
  await expect(page.getByTestId("ati-status-error")).toContainText("Status unavailable");
  const group = page.getByRole("region", { name: "Risk settings" });
  const trigger = group.getByRole("button", { name: "Edit LIVE risk policy settings" });
  const daily = group.getByRole("button", { name: "Edit daily-loss protection" });
  const dialog = page.getByRole("dialog", { name: "LIVE risk policy settings" });
  const trade = page.getByTestId("ai-trader-workspace");
  await expect(trigger).toBeVisible();
  await expect(group.getByRole("status", { name: "Saved protection mode" })).toHaveText("Automatic Protection");
  await expect(group.getByRole("status", { name: "Current LIVE policy limits" })).toContainText("Up to 1 position");
  // Both cards share a row of equal width on tablet and desktop,
  // and reflow into a single column on narrow phones.
  const cards = group.locator(".risk-settings__row");
  await expect(cards).toHaveCount(2);
  const first = (await cards.nth(0).boundingBox())!;
  const second = (await cards.nth(1).boundingBox())!;
  expect(Math.abs(first.width - second.width)).toBeLessThanOrEqual(2);
  if (page.viewportSize()!.width >= 768) {
    expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(2);
    expect(second.x).toBeGreaterThan(first.x + first.width - 1);
    expect(Math.abs(first.height - second.height)).toBeLessThanOrEqual(2);
  } else {
    expect(Math.abs(first.x - second.x)).toBeLessThanOrEqual(2);
    expect(second.y).toBeGreaterThan(first.y + first.height - 1);
  }
  await expect(page.getByRole("radio", { name: "Automatic Protection" })).toHaveCount(0);
  await daily.click();
  const dailyDialog = page.getByRole("dialog", { name: "Daily-loss protection" });
  await expect(dailyDialog.getByRole("radio", { name: "Automatic Protection" })).toBeChecked();
  await dailyDialog.getByRole("radio", { name: "Disabled" }).check();
  await dailyDialog.getByRole("button", { name: "Close" }).click();
  await expect(daily).toBeFocused();
  await expect(group.getByRole("status", { name: "Saved protection mode" })).toHaveText("Automatic Protection");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel("Preferred lot size", { exact: true })).toHaveCount(0);
  // The first execution/positions refresh can change KPI and performance
  // card height independently of the modal. Measure only after the mocked
  // closed-trade data and all four financial cards have settled.
  await expect(trade.locator(".ai-kpi-card")).toHaveCount(4);
  await expect(trade.locator('.ai-kpi-card[aria-busy="true"]')).toHaveCount(0);
  await expect(trade.locator(".ai-section--closed-trades").getByText("CLOSED", { exact: true })).toBeVisible();
  const height = await trade.evaluate(element => element.scrollHeight);
  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog.getByLabel("Preferred lot size", { exact: true })).toBeHidden();
  await expect(dialog.getByRole("button", { name: "Explain Preferred lot size", exact: true })).toBeHidden();
  await dialog.getByText("Advanced settings", { exact: true }).click();
  await expect(dialog.getByLabel("Preferred lot size", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Preferred lot size", { exact: true })).toHaveValue("0.04");
  await expect(dialog.getByRole("button", { name: "Explain Preferred lot size", exact: true })).toBeVisible();
  expect(await dialog.evaluate(element => element.matches(":modal"))).toBe(true);
  expect(await trade.evaluate(element => element.scrollHeight)).toBe(height);
  const close = dialog.getByRole("button", { name: "Close" });
  await expect(close).toBeInViewport();
  await assertNoHorizontalOverflow(page);

  // A tall viewport can fit the entire form. Constrain only its height to
  // exercise actual overflow without changing the responsive width.
  const viewport = page.viewportSize()!;
  const scroller = dialog.locator(".live-policy-modal__body");
  const overflows = () => scroller.evaluate(element => element.scrollHeight > element.clientHeight);
  const shorten = !(await overflows());
  if (shorten) await page.setViewportSize({ width: viewport.width, height: 600 });
  await expect.poll(overflows).toBe(true);
  expect(await scroller.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  })).toBeGreaterThan(0);
  await expect(close).toBeInViewport();
  if (shorten) await page.setViewportSize(viewport);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
});

test.describe("AI Trader market schedule", () => {
  test("replaces the AI workspace with the closed-market state during the weekend pause", async ({ page }) => {
    await gotoAiTrader(page, { marketClosed: true });

    await expect(page.getByTestId("market-closed-state")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Forex market is closed" })).toBeVisible();
    await expect(page.getByText(/Sunday, October 18, 2026/)).toBeVisible();
    await expect(page.getByText(/resumes automatically/i)).toBeVisible();
    await expect(page.getByTestId("market-reopen-countdown")).toBeVisible();
    await expect(page.getByRole("region", { name: "AI trading controls" })).toHaveCount(0);
  });

  test("automatically restores the AI workspace when the authoritative market schedule reopens", async ({ page }) => {
    await gotoAiTrader(page, { marketClosed: true, marketClosedReads: 2 });

    await expect(page.getByTestId("market-closed-state")).toBeVisible();
    await expect(page.getByRole("region", { name: "AI trading controls" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("market-closed-state")).toHaveCount(0);
  });
});

test.describe("focused four-pair trader charts", () => {
  test("keeps the existing chart mounted and labelled while another instrument loads", async ({ page }) => {
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    // Exercise the real broker chart path. The default paper fixture has no
    // scanner status and intentionally pauses market-history requests.
    await gotoAiTrader(page, {
      brokerPayload: [{ ...mockBrokerConnections[0], brokerId: "pepperstone-ctrader", brokerName: "Pepperstone", displayName: "Demo broker account" }],
      onMarketRead: async (instrument, _timeframe, limit) => {
        if (instrument === "AUDUSD" && limit !== "1") await delayed;
      },
    });
    await expect(page.getByTestId("ati-status-error")).toContainText("Status unavailable");
    const chart = page.locator(".ai-market-chart");
    await expect(chart).toHaveAttribute("data-series-key", "EURUSD-M1");
    await chart.getByRole("button", { name: "Line", exact: true }).click();
    const svg = chart.getByRole("img", { name: "Interactive line market chart" });
    await expect(svg).toBeVisible();
    const before = await page.locator(".ai-cockpit__chart-card").boundingBox();
    try {
      await page.getByLabel("Active trading chart instruments").getByRole("button", { name: "AUDUSD" }).click();
      await expect(chart).toHaveAttribute("aria-busy", "true");
      await expect(chart).toHaveAttribute("data-series-key", "EURUSD-M1");
      await expect(svg).toBeVisible();
      await expect(page.locator(".ai-chart-load-status")).toContainText("AUDUSD");
      await expect(page.locator(".ai-cockpit__chart-head .ai-cockpit__label")).toHaveText("EURUSD");
      const during = await page.locator(".ai-cockpit__chart-card").boundingBox();
      expect(Math.abs(during!.height - before!.height)).toBeLessThanOrEqual(1);
    } finally { release(); }
    await expect(chart).toHaveAttribute("data-series-key", "AUDUSD-M1");
    await expect(chart).toHaveAttribute("aria-busy", "false");
    await expect(svg).toBeVisible();
    await expect(page.locator(".ai-cockpit__chart-head .ai-cockpit__label")).toHaveText("AUDUSD");
    await assertNoHorizontalOverflow(page);
  });

  test("shows the current four-pair fallback and excludes paused pairs even when the legacy automation runtime supplies all six", async ({ page }) => {
    await gotoAiTrader(page);
    const chartPairs = page.getByLabel("Active trading chart instruments");
    await expect(chartPairs.getByRole("button")).toHaveText(["EURUSD", "AUDUSD", "USDCAD", "USDJPY"]);
    await expect(chartPairs.getByRole("button", { name: "EURUSD" })).toHaveClass(/is-active/);

    await chartPairs.getByRole("button", { name: "AUDUSD" }).click();
    await expect(chartPairs.getByRole("button", { name: "AUDUSD" })).toHaveClass(/is-active/);
    await expect(chartPairs.getByRole("button", { name: "USDJPY" })).toBeVisible();
    await expect(chartPairs.getByRole("button", { name: "GBPUSD" })).toHaveCount(0);
    await expect(chartPairs.getByRole("button", { name: "USDCAD" })).toBeVisible();
    await expect(chartPairs.getByRole("button", { name: "USDCHF" })).toHaveCount(0);
  });
});

test.describe("Simple Mode presentation", () => {
  test("aligns all three capital cards on tablet and desktop only", async ({ page }, testInfo) => {
    await gotoAiTrader(page, { active: false });
    await page.getByRole("button", { name: "Simple Mode", exact: true }).click();
    const allocation = page.locator(".simple-trader__capital").filter({
      has: page.getByText("AI capital allocation", { exact: true }),
    });
    const cards = allocation.locator(".simple-trader__metrics > div");
    await expect(cards).toHaveCount(3);
    await expect(cards.locator("span")).toHaveText(["Allocated", "Committed", "Available"]);
    const rows = await cards.evaluateAll((elements) =>
      elements.map((element) => Math.round(element.getBoundingClientRect().top)),
    );
    expect(new Set(rows).size).toBe(testInfo.project.name.startsWith("mobile") ? 2 : 1);
    await assertNoHorizontalOverflow(page);
    assertNoExternalRequests(page);
  });

  test("animates only decorative ring layers and respects reduced motion", async ({page}) => {
    let writes=0;
    await page.emulateMedia({reducedMotion:"no-preference"});
    await gotoAiTrader(page,{active:true,onStart:()=>{writes+=1;},onStop:()=>{writes+=1;}});
    await page.getByRole("button",{name:"Simple Mode",exact:true}).click();
    const dial=page.locator(".simple-trader__dial");
    await expect(dial).toHaveAttribute("data-active","true");
    const arc=dial.locator(".simple-trader__arc");
    const ticks=dial.locator(".simple-trader__ticks");
    const inner=dial.locator(".simple-trader__inner");
    await expect(arc).toHaveCSS("animation-name","simple-ring-orbit, simple-session-breathe");
    await expect(ticks).toHaveCSS("animation-name","simple-ring-ticks");
    await expect(inner).toHaveCSS("animation-name","simple-ring-inner");
    await expect(dial.locator(".simple-trader__dial-content")).toHaveCSS("animation-name","none");
    await page.emulateMedia({reducedMotion:"reduce"});
    for(const layer of [arc,ticks,inner]) await expect(layer).toHaveCSS("animation-name","none");
    expect(writes).toBe(0);
    await assertNoHorizontalOverflow(page);
    assertNoExternalRequests(page);
  });

  test("persists view preference without issuing trading mutations", async ({page}) => {
    let writes = 0;
    await gotoAiTrader(page, { onStart: () => { writes += 1; }, onStop: () => { writes += 1; } });
    const simple = page.getByRole("button", {name:"Simple Mode", exact:true});
    const professional = page.getByRole("button", {name:"Professional Mode", exact:true});
    await expect(professional).toHaveAttribute("aria-pressed","true");
    await simple.click();
    await expect(page.getByTestId("simple-trader-overview")).toBeVisible();
    await expect(page.getByRole("button",{name:"Stop AI Trading",exact:true})).toBeVisible();
    await page.reload();
    await expect(simple).toHaveAttribute("aria-pressed","true");
    await expect(page.getByTestId("simple-trader-overview")).toBeVisible();
    await professional.click();
    await expect(page.getByTestId("ai-financial-overview")).toBeVisible();
    await expect(page.getByTestId("simple-trader-overview")).toHaveCount(0);
    expect(writes).toBe(0);
    await assertNoHorizontalOverflow(page);
    assertNoExternalRequests(page);
  });

  test("preserves the existing confirmation and cancellation in Simple Mode", async ({page}) => {
    let stops=0;
    await gotoAiTrader(page,{onStop:()=>{stops+=1;}});
    await page.getByRole("button",{name:"Simple Mode",exact:true}).click();
    await page.getByRole("button",{name:"Stop AI Trading",exact:true}).click();
    const dialog=page.getByRole("alertdialog",{name:"Stop AI Trading and close AI positions?"});
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("navigation",{name:"Simple trader navigation"})).toHaveCount(0);
    await dialog.getByRole("button",{name:"Keep AI Trading Running"}).click();
    await expect(dialog).toHaveCount(0);
    expect(stops).toBe(0);
    assertNoExternalRequests(page);
  });
});

test.describe("AI Trader novice workflow", () => {
  test("shows broker, allocation, one automation control, positions and AI activity", async ({
    page,
  }) => {
    await gotoAiTrader(page);

    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toHaveValue(mockBrokerConnections[0].id);

    await expect(page.getByTestId("ai-financial-overview")).toBeVisible();
    await expect(page.getByText("Equity", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("AI Allocation", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("24h Net P&L", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Open P&L", { exact: true }).first()).toBeVisible();

    const readiness = page.getByRole("meter", { name: "Current model entry score, not trade formation progress" });
    await expect(readiness).toBeVisible();
    await expect(page.getByRole("heading", { name: "Trade Readiness" })).toBeVisible();
    await expect(page.getByText(/Setup forming|Waiting for a stronger setup|Final checks in progress/).first()).toBeVisible();

    await expect(page.getByText(/Research PAPER UAT/i)).toHaveCount(0);
    await expect(page.getByText(/Strategy identity & promotion path/i)).toHaveCount(0);
    await expect(page.getByText(/External signal evidence/i)).toHaveCount(0);
    await expect(page.getByText("Technical details", { exact: true })).toHaveCount(0);

    await expect(
      page.getByText("10,000.00 USD", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText("2,500.00 USD", { exact: true }).first(),
    ).toBeVisible();
    await expect(page.locator(".ai-account-advanced")).not.toHaveAttribute("open", "");
    await page.locator(".ai-account-advanced > summary").click();
    const pool = page.getByLabel("AI capital pool breakdown");
    await expect(pool.getByText("Available", { exact: true })).toBeVisible();
    await expect(pool.getByText("2,250.00 USD", { exact: true })).toBeVisible();
    await expect(
      pool.getByText("Capital in use", { exact: true }),
    ).toBeVisible();
    await expect(pool.getByText("250.00 USD", { exact: true })).toBeVisible();
    await expect(
      pool.getByText("Pending orders", { exact: true }),
    ).toBeVisible();
    await expect(pool.getByText("50.00 USD", { exact: true })).toBeVisible();
    await expect(pool.getByText("In-flight decisions", { exact: true })).toHaveCount(0);
    await expect(
      page.locator(".ai-control-card--broker").getByText(/Shared across multiple AI trades/i),
    ).toBeVisible();
    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Stop AI Trading" }),
    ).toBeVisible();

    await expect(
      page.getByRole("heading", { level: 2, name: "Market" }),
    ).toBeVisible();
    await expect(page.locator(".ai-engine-advanced .ai-active-model-strip")).not.toBeVisible();
    await page.locator(".ai-engine-advanced > summary").click();
    const engine = page.getByRole("region", { name: "Active AI decision engine" });
    await expect(engine.getByText("SCANNING", { exact: true })).toBeVisible();
    await expect(page.getByText("60.00% gate", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Candidate .* floor/i)).toHaveCount(0);
    await expect(page.getByText(/Meta .* gate/i)).toHaveCount(0);
    await expect(page.getByText(/provider-enriched/i)).toHaveCount(0);
    await expect(page.getByText(/replay close/i)).toHaveCount(0);
    await expect(page.getByText(/Research PAPER/i)).toHaveCount(0);

    await expect(
      page.getByRole("heading", { level: 2, name: "Open Positions" }),
    ).toBeVisible();
    await expect(
      page.getByLabel("Total unrealized profit or loss"),
    ).toContainText("+41.00 USD");
    const positionsTable = page.getByRole("table", {
      name: "Open positions live performance",
    });
    await expect(positionsTable).toBeVisible();
    await expect(
      positionsTable.getByText("EURUSD", { exact: true }),
    ).toBeVisible();
    await expect(
      positionsTable.getByText("+41.00 USD", { exact: true }),
    ).toBeVisible();
    await expect(
      positionsTable.getByRole("columnheader", { name: "Current" }),
    ).toBeVisible();
    await expect(
      positionsTable.getByRole("columnheader", { name: "Unrealized P&L" }),
    ).toBeVisible();

    await expect(page.locator(".ai-section--activity")).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "Recent AI Activity" }),
    ).toBeVisible();
    await expect(page.getByText("OPEN", { exact: true }).first()).toBeVisible();
    await expect(
      page.getByText(
        /market moved too far before the order could open/i,
      ),
    ).toBeVisible();

    const closedTrades = page.locator(".ai-section--closed-trades");
    await expect(
      closedTrades.getByText("CLOSED", { exact: true }),
    ).toBeVisible();
    await expect(
      closedTrades.getByText("+16.70 USD", { exact: true }),
    ).toBeVisible();
    await expect(
      closedTrades.getByText("Entry", { exact: true }),
    ).toBeVisible();
    await expect(
      closedTrades.getByText("1.10010000", { exact: true }),
    ).toBeVisible();
    await expect(closedTrades.getByText("Exit", { exact: true })).toBeVisible();
    await expect(
      closedTrades.getByText("1.10177000", { exact: true }),
    ).toBeVisible();
    await expect(
      closedTrades.getByText("TAKE PROFIT HIT", { exact: true }),
    ).toBeVisible();

    const recentActivity = page.locator(".ai-section--activity");
    const positionsSection = page.locator(".ai-section--positions");
    const closedScroll = closedTrades.locator(".ai-activity-list--scroll");
    const activityScroll = recentActivity.locator(".ai-activity-list--scroll");
    await expect(closedScroll).toBeVisible();
    await expect(activityScroll).toBeVisible();
    await expect(closedScroll).toHaveCSS("overflow-y", "auto");
    await expect(activityScroll).toHaveCSS("overflow-y", "auto");

    const viewport = page.viewportSize();
    if (viewport && viewport.width > 980) {
      const [positionsBox, closedBox, activityBox] = await Promise.all([
        positionsSection.boundingBox(),
        closedTrades.boundingBox(),
        recentActivity.boundingBox(),
      ]);
      expect(positionsBox).not.toBeNull();
      expect(closedBox).not.toBeNull();
      expect(activityBox).not.toBeNull();
      expect(closedBox!.y).toBeGreaterThan(positionsBox!.y);
      expect(Math.abs(closedBox!.y - activityBox!.y)).toBeLessThan(2);
      expect(activityBox!.x).toBeGreaterThan(closedBox!.x);
    }

    await expect(page.getByText(/execution mode selector/i)).toHaveCount(0);
    await expect(page.getByText(/trading experience/i)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /configure.*risk/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /configure.*risk/i })).toHaveCount(0);

    await assertNoHorizontalOverflow(page);
    assertNoConsoleErrors(page);
    assertNoFailedRequests(page);
    assertNoExternalRequests(page);
  });

  test("trading notices expand naturally and show complete warnings without nested scrolling", async ({ page }) => {
    await gotoAiTrader(page, { active: true });
    const notices = page.getByLabel("Trading notices");
    await expect(notices).toBeVisible();
    const result = await notices.evaluate(el => {
      const original = el.innerHTML;
      const before = el.getBoundingClientRect().height;
      const alert = document.createElement("div");
      alert.className = "portfolio-brake-alert";
      alert.innerHTML = "<strong>Loss-pattern warning</strong><p>" + "Recent losses detected. Please review the account. ".repeat(25) + "</p>";
      el.replaceChildren(alert);
      const after = el.getBoundingClientRect().height;
      const result = { before, after, overflow: getComputedStyle(el).overflowY, clipped: el.scrollHeight > el.clientHeight + 1, warningFits: alert.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1 };
      el.innerHTML = original;
      return result;
    });
    expect(result.overflow).toBe("visible");
    expect(result.clipped).toBe(false);
    expect(result.warningFits).toBe(true);
    expect(result.after).toBeGreaterThan(result.before);
    await assertNoHorizontalOverflow(page);
  });

  test("keeps default dashboard stable across changing messages and trade-list sizes", async ({ page }) => {
    await gotoAiTrader(page, { active: true });
    const main = page.getByTestId("ai-trader-workspace");
    await expect(main.getByRole("meter")).toBeVisible();
    for (const selector of [".ai-performance-panel", ".ai-performance-quality", ".ai-section--positions", ".ai-section--closed-trades", ".ai-section--activity"]) {
      await expect(main.locator(selector)).toBeVisible();
    }
    await expect(main.locator(".ai-history-viewport")).toHaveCount(2);
    for (const selector of [".ai-readiness__advanced", ".ai-control-advanced", ".ai-account-advanced", ".ai-market-advanced", ".ai-engine-advanced"]) {
      await expect(main.locator(selector)).toHaveCount(1);
      await expect(main.locator(selector)).not.toHaveAttribute("open", "");
    }
    const result = await main.evaluate((root) => {
      const changed = [".ai-readiness__simple-status", ".ai-positions-viewport", ".ai-section--closed-trades .ai-history-viewport", ".ai-section--activity .ai-history-viewport"].map(selector => root.querySelector<HTMLElement>(selector)!);
      const anchors = [".ai-control-deck", ".ai-production-overview", ".ai-section--positions", ".ai-section--closed-trades", ".ai-engine-advanced"].map(selector => root.querySelector<HTMLElement>(selector)!);
      const read = () => anchors.map(el => el.getBoundingClientRect().top);
      const saved = changed.map(el => el.innerHTML);
      changed.forEach(el => { el.textContent = "Short"; });
      const before = read();
      changed.forEach(el => { el.textContent = "Long changing live content ".repeat(300); });
      const after = read();
      changed.forEach((el, i) => { el.innerHTML = saved[i]; });
      return { before, after };
    });
    expect(result.after).toEqual(result.before);
    await assertNoHorizontalOverflow(page);
  });

  test("shows a moving green scan tongue independently of the calibrated score", async ({ page }) => {
    await gotoAiTrader(page, { active: true });
    const meter = page.getByRole("meter", { name: "Current model entry score, not trade formation progress" });
    const sweep = meter.getByTestId("readiness-scan-sweep");
    await expect(sweep).toBeVisible();
    const first = await sweep.getAttribute("style");
    const score = await meter.getAttribute("aria-valuenow");
    await expect.poll(() => sweep.getAttribute("style"), { timeout: 5000 }).not.toBe(first);
    await expect(meter).toHaveAttribute("aria-valuenow", score!);
    await expect(meter.locator("[data-gauge-tick]")).toHaveCount(6);
  });

  test("does not animate the readiness scan tongue while AI trading is stopped", async ({ page }) => {
    await gotoAiTrader(page, { active: false });
    await expect(page.getByRole("meter", { name: "Current model entry score, not trade formation progress" })).toBeVisible();
    await expect(page.getByTestId("readiness-scan-sweep")).toHaveCount(0);
  });

  test("keeps numbered readiness gauge and live text layout stable", async ({ page }) => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await gotoAiTrader(page, { active: true });
      const meter = page.getByRole("meter", { name: "Current model entry score, not trade formation progress" });
      await expect(meter).toBeVisible();
      await expect(meter.locator("[data-gauge-tick]")).toHaveCount(6);
      for (const tick of [0, 20, 40, 60, 80, 100]) {
        await expect(meter.locator(`[data-gauge-tick="${tick}"] text`)).toHaveText(String(tick));
      }
      await expect(page.locator(".ai-readiness__advanced .ai-readiness__copy")).not.toBeVisible();
      await page.locator(".ai-readiness__advanced > summary").click();
      const sizes = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>(".ai-readiness")!;
        const copy = panel.querySelector<HTMLElement>(".ai-readiness__copy")!;
        const evidence = panel.querySelector<HTMLElement>(".ai-readiness__entry-evidence")!;
        const scan = panel.querySelector<HTMLElement>(".ai-readiness__scan-copy")!;
        const controls = document.querySelector<HTMLElement>(".ai-control-deck")!;
        const targets = [copy, evidence, scan];
        const original = targets.map((el) => el.innerHTML);
        const measure = () => ({
          panelHeight: panel.getBoundingClientRect().height,
          controlsTop: controls.getBoundingClientRect().top,
          heights: targets.map((el) => el.getBoundingClientRect().height),
        });
        targets.forEach((el) => { el.textContent = "Short"; });
        const short = measure();
        targets.forEach((el) => { el.textContent = "Long diagnostic message with complete details. ".repeat(80); });
        const long = measure();
        const scrollable = targets.every((el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === "auto");
        targets.forEach((el, i) => { el.innerHTML = original[i]; });
        return { short, long, scrollable };
      });
      expect(sizes.long.panelHeight).toBeCloseTo(sizes.short.panelHeight, 0);
      expect(sizes.long.controlsTop).toBeCloseTo(sizes.short.controlsTop, 0);
      expect(sizes.long.heights).toEqual(sizes.short.heights);
      expect(sizes.scrollable).toBe(true);
      await assertNoHorizontalOverflow(page);
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("history cards keep settlement warnings full-width and details responsive", async ({ page }) => {
    await gotoAiTrader(page, { incompleteSettlement: true });

    for (const selector of [".ai-section--closed-trades", ".ai-section--activity"]) {
      const card = page.locator(selector);
      const row = card.locator(".ai-activity-row").filter({
        has: page.getByText(/Broker settlement incomplete\. Missing:/),
      });
      const warning = row.getByRole("status").filter({
        hasText: /Broker settlement incomplete/,
      });
      await expect(warning).toBeVisible();
      await expect(warning).toHaveCSS("grid-column-start", "1");
      await expect(warning).toHaveCSS("grid-column-end", "-1");
      const layout = await row.evaluate((element) => {
        const detail = element.querySelector(".ai-order-detail-grid")!;
        const note = element.querySelector(".ai-activity-row__settlement-note[role='status']")!;
        return {
          detailWidth: detail.getBoundingClientRect().width,
          warningWidth: note.getBoundingClientRect().width,
          columns: getComputedStyle(detail).gridTemplateColumns.split(" ").length,
          hasOverflow: element.scrollWidth > element.clientWidth + 1,
        };
      });
      expect(layout.warningWidth).toBeGreaterThanOrEqual(layout.detailWidth - 2);
      expect(layout.columns).toBeGreaterThanOrEqual(1);
      expect(layout.columns).toBeLessThanOrEqual(3);
      expect(layout.hasOverflow).toBe(false);
    }
    await assertNoHorizontalOverflow(page);
  });

  test("stacks every position metric on its own desktop row", async ({
    page,
  }) => {
    await gotoAiTrader(page);

    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    if (!viewport || viewport.width <= 700) {
      test.skip();
      return;
    }

    await page.getByRole("button", { name: "Grid" }).click();
    const metrics = page.locator(".ai-trade-metrics").first();
    await expect(metrics).toBeVisible();

    const rows = metrics.locator(":scope > div");
    const metricLabels = [
      "Entry",
      "Current",
      "Peak P&L",
      "Profit give-back",
      "Worst excursion",
      "Stop loss",
      "Take profit",
      "Commission charged so far",
      "Swap",
    ];
    for (const label of metricLabels) {
      await expect(metrics.getByText(label, { exact: true })).toBeVisible();
    }

    const rowCount = await rows.count();
    expect(rowCount).toBe(metricLabels.length);
    const boxes = await Promise.all(
      Array.from({ length: rowCount }, (_, index) => rows.nth(index).boundingBox()),
    );
    for (let index = 1; index < boxes.length; index += 1) {
      expect(boxes[index]).not.toBeNull();
      expect(boxes[index - 1]).not.toBeNull();
      expect(boxes[index]!.y).toBeGreaterThan(boxes[index - 1]!.y);
      expect(Math.abs(boxes[index]!.x - boxes[index - 1]!.x)).toBeLessThan(1);
    }

    await assertNoHorizontalOverflow(page);
    assertNoConsoleErrors(page);
    assertNoFailedRequests(page);
    assertNoExternalRequests(page);
  });

  test("accepts the active-session envelope during rolling deployments", async ({
    page,
  }) => {
    await gotoAiTrader(page, { sessionEnvelope: true });

    await expect(
      page.getByRole("button", { name: "Stop AI Trading" }),
    ).toBeEnabled();
    await expect(
      page.getByText(/AI session status could not be verified/i),
    ).toHaveCount(0);
    await expect(
      page
        .getByLabel("Trading session")
        .getByText("ACTIVE", {
          exact: true,
        }),
    ).toBeVisible();

    assertNoExternalRequests(page);
  });

  test("accepts deployed data-envelope and canonical string session generation", async ({
    page,
  }) => {
    await gotoAiTrader(page, {
      sessionDataEnvelope: true,
      sessionGenerationString: true,
    });

    await expect(
      page.getByRole("button", { name: "Stop AI Trading" }),
    ).toBeEnabled();
    await expect(
      page.getByText(/AI session status could not be verified/i),
    ).toHaveCount(0);
    await expect(
      page
        .getByLabel("Trading session")
        .getByText("ACTIVE", {
          exact: true,
        }),
    ).toBeVisible();

    const allocationInput = page.getByRole("textbox", {
      name: "AI capital allocation amount",
    });
    const allocateButton = page.getByRole("button", { name: "Allocate" });
    const [inputBox, buttonBox] = await Promise.all([
      allocationInput.boundingBox(),
      allocateButton.boundingBox(),
    ]);
    expect(inputBox?.height).toBe(buttonBox?.height);

    assertNoExternalRequests(page);
  });

  test("keeps an already-connected broker visible when optional broker metadata is omitted", async ({
    page,
  }) => {
    const historicalConnectedBroker = {
      id: mockBrokerConnections[0].id,
      brokerId: mockBrokerConnections[0].brokerId,
      brokerName: mockBrokerConnections[0].brokerName,
      accountType: "DEMO",
      status: "CONNECTED",
      // Intentionally omit displayName, authorizationStatus,
      // liveTradingEnabled, health/error metadata and newer identity fields.
      // The UI must preserve the connected account while execution metadata
      // degrades fail-closed.
    };

    await gotoAiTrader(page, {
      active: false,
      brokerPayload: [historicalConnectedBroker],
    });

    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toHaveValue(mockBrokerConnections[0].id);
    await expect(
      page.getByText("No broker connected", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Start AI Trading" }),
    ).toBeVisible();
    await expect(
      page.getByText(/Something went wrong\. Please try again\./i),
    ).toHaveCount(0);

    assertNoExternalRequests(page);
  });

  test("keeps the connected broker visible when risk and session control state are unavailable", async ({
    page,
  }) => {
    await gotoAiTrader(page, {
      riskContractMismatch: true,
      sessionContractMismatch: true,
    });

    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toHaveValue(mockBrokerConnections[0].id);
    await expect(
      page.getByText("No broker connected", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Connect broker" }),
    ).toHaveCount(0);
    await expect(
      page.getByText(/Risk protection status could not be verified/i),
    ).toBeVisible();
    await expect(
      page.getByText(/AI session status could not be verified/i),
    ).toBeVisible();

    const verificationButton = page.getByRole("button", { name: "Verifying AI session" });
    await expect(verificationButton).toBeVisible();
    await expect(verificationButton).toBeDisabled();
    await expect(page.getByText("STATUS UNVERIFIED", { exact: true })).toBeVisible();
    await expect(page.getByText("Session status unverified", { exact: true })).toBeVisible();
    await expect(page.getByText("STOPPED", { exact: true })).toHaveCount(0);
    await expect(
      page
        .getByLabel("Trading session")
        .getByText("Checking", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(/Something went wrong\. Please try again\./i),
    ).toHaveCount(0);

    assertNoExternalRequests(page);
  });

  test("keeps broker identity visible when capital allocation temporarily fails", async ({
    page,
  }) => {
    await gotoAiTrader(page, { active: false, failAllocationRead: true });

    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toHaveValue(mockBrokerConnections[0].id);
    await expect(
      page.getByText("No broker connected", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText(
        /broker account is connected, but its AI capital allocation could not be loaded/i,
      ),
    ).toBeVisible();
    await expect(
      page.getByText(/Something went wrong\. Please try again\./i),
    ).toHaveCount(0);

    assertNoExternalRequests(page);
  });

  test("keeps Start/Stop controls usable when activity and position reads return 5xx", async ({
    page,
  }) => {
    await gotoAiTrader(page, {
      active: false,
      failExecutionReads: true,
      failPositionRead: true,
    });

    await expect(
      page.getByText(
        /Recent activity and open position details could not be refreshed/i,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Start AI Trading" }),
    ).toBeVisible();
    await expect(page.getByText(/Unable to reach the server/i)).toHaveCount(0);
    const unknownPositionCard = page.locator(".ai-empty-card").filter({
      hasText: "Current positions not verified",
    });
    await expect(unknownPositionCard).toBeVisible();
    await expect(unknownPositionCard.getByText(/Position feed:.*Positions unavailable/i)).toBeVisible();
    await expect(page.getByText(/No positions open right now/i)).toHaveCount(0);
    await expect(unknownPositionCard.getByText(/Current unrealized P&L:.*0\.00/i)).toHaveCount(0);
    await expect(page.getByText(/No execution activity yet/i)).toBeVisible();

    assertNoExternalRequests(page);
  });

  test("keeps a PAPER ledger position visible when live-account enrichment is empty", async ({
    page,
  }) => {
    await gotoAiTrader(page, { noLivePositions: true });

    await expect(page.getByText(/No positions open right now/i)).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Open positions live performance" })).toBeVisible();
    const openPositions = page.getByRole("table", { name: "Open positions live performance" });
    await expect(openPositions.getByText("EURUSD", { exact: true })).toBeVisible();
    await expect(openPositions.getByText("0.1000", { exact: true })).toBeVisible();
    await expect(openPositions.getByText("OPEN", { exact: true })).toBeVisible();

    assertNoExternalRequests(page);
  });

  test("shows recent 24-hour execution evidence when no position is currently open", async ({
    page,
  }) => {
    const recentClosedTradeAt = new Date(Date.now() - 60 * 60_000).toISOString();
    await gotoAiTrader(page, { noOpenPositions: true, recentClosedTradeAt });

    const emptyPositionCard = page
      .locator(".ai-empty-card")
      .filter({ hasText: "No positions open right now" });

    await expect(emptyPositionCard).toBeVisible();
    await expect(emptyPositionCard.getByText(/AI traded in the last 24 hours/i)).toBeVisible();
    await expect(emptyPositionCard.getByText(/1 execution.*1 win.*0 losses.*16\.70 USD/i)).toBeVisible();
  });

  test("surfaces the latest completed AI trade when there are no open positions", async ({
    page,
  }) => {
    await gotoAiTrader(page, { noOpenPositions: true });

    const emptyPositionCard = page
      .locator(".ai-empty-card")
      .filter({ hasText: "No positions open right now" });

    await expect(emptyPositionCard).toBeVisible();
    await expect(
      emptyPositionCard.getByText(/Latest completed AI trade/i),
    ).toBeVisible();
    await expect(
      emptyPositionCard.getByText(/EURUSD.*BUY.*0\.1000 lot.*\+?16\.70 USD/i),
    ).toBeVisible();
    await expect(
      emptyPositionCard.getByText(
        /See Closed Trades below for the full execution history/i,
      ),
    ).toBeVisible();

    assertNoExternalRequests(page);
  });

  test("recovers from a transient network reset on a core AI Trading read", async ({
    page,
  }) => {
    let riskReads = 0;
    await gotoAiTrader(page, {
      dropFirstRiskRead: true,
      onRiskRead: () => {
        riskReads += 1;
      },
    });

    // The heading is static and renders before the async terminal reads finish.
    // Wait for a broker-backed control so the assertion proves the one-shot
    // network retry actually completed.
    await expect(
      page.getByRole("combobox", { name: "Broker account" }),
    ).toHaveValue(mockBrokerConnections[0].id);
    await expect(
      page.getByRole("button", { name: "Stop AI Trading" }),
    ).toBeVisible();
    await expect(page.getByText(/Unable to reach the server/i)).toHaveCount(0);
    expect(riskReads).toBe(2);

    await assertNoHorizontalOverflow(page);
    // The deliberately injected connection reset is expected to emit
    // net::ERR_CONNECTION_RESET in Chromium's console; do not treat that
    // synthetic transport failure itself as an application console defect.
    assertNoExternalRequests(page);
  });

  test("requires explicit confirmation before starting AI Trading", async ({
    page,
  }) => {
    let startRequests = 0;
    await gotoAiTrader(page, {
      active: false,
      onStart: () => {
        startRequests += 1;
      },
    });

    await page.locator(".ai-account-advanced > summary").click();
    await expect(
      page.getByLabel("AI capital pool breakdown").getByText("2,250.00 USD", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Start AI Trading" }).click();

    const dialog = page.getByRole("alertdialog", { name: "Start AI Trading?" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(/begin trading this broker account automatically/i),
    ).toBeVisible();
    expect(startRequests).toBe(0);

    await dialog.getByRole("button", { name: "Start AI Trading" }).click();
    expect(startRequests).toBe(1);
    await expect(dialog).toHaveCount(0);

    assertNoExternalRequests(page);
  });

  test("requires confirmation before stopping and warns that AI positions will close", async ({
    page,
  }) => {
    let stopRequests = 0;
    await gotoAiTrader(page, {
      onStop: () => {
        stopRequests += 1;
      },
    });

    await page.getByRole("button", { name: "Stop AI Trading" }).click();

    const dialog = page.getByRole("alertdialog", {
      name: "Stop AI Trading and close AI positions?",
    });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(/stopping also closes ai-opened positions/i),
    ).toBeVisible();
    expect(stopRequests).toBe(0);

    await dialog
      .getByRole("button", { name: "Stop & Close AI Positions" })
      .click();
    // Stop performs an additional authoritative session GET before POST.
    await expect.poll(() => stopRequests).toBe(1);
    await expect(dialog).toHaveCount(0);
    expect(stopRequests).toBe(1);

    assertNoExternalRequests(page);
  });

  test("remains responsive across the nine release viewports", async ({
    page,
  }) => {
    const viewports = [
      { width: 320, height: 568 },
      { width: 360, height: 800 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1366, height: 768 },
      { width: 1440, height: 900 },
    ];

    await gotoAiTrader(page);
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      await assertNoHorizontalOverflow(page);
      await expect(page.getByTestId("ai-trader-workspace")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Stop AI Trading" }),
      ).toBeVisible();
    }

    assertNoConsoleErrors(page);
    assertNoFailedRequests(page);
    assertNoExternalRequests(page);
  });
});

test.describe("AI Trading contextual help", () => {
  test("opens section explanations without changing trading state", async ({page}) => {
    let writes = 0;
    await gotoAiTrader(page,{onStart:()=>{writes+=1;},onStop:()=>{writes+=1;}});
    await expect(page.getByRole("link",{name:"Open user guide",exact:true})).toHaveAttribute("href","/help");
    const help = page.getByRole("button",{name:"Explain AI capital allocation",exact:true});
    await expect(help).toHaveAttribute("aria-expanded","false");
    await help.click();
    await expect(help).toHaveAttribute("aria-expanded","true");
    await expect(page.getByText("This is the amount you choose to make available to the AI, not a deposit or a fixed amount for each order.",{exact:false})).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(help).toHaveAttribute("aria-expanded","false");
    await expect(help).toBeFocused();
    await help.press("Enter");
    await expect(help).toHaveAttribute("aria-expanded","true");
    await assertNoHorizontalOverflow(page);
    expect(writes).toBe(0);
  });

  test("keeps preparation and user guide available on a closed market weekend",async ({page})=>{
    await gotoAiTrader(page,{marketClosed:true});
    await expect(page.getByRole("heading",{name:"Get ready while the market is closed"})).toBeVisible();
    await expect(page.getByRole("link",{name:"Open user guide",exact:true})).toHaveAttribute("href","/help");
    await expect(page.getByRole("region",{name:"AI trading controls"})).toHaveCount(0);
    await assertNoHorizontalOverflow(page);
  });
});
