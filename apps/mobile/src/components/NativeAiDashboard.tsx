import { useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import type { BrokerConnectionView } from "@irexpro/types";
import type {
  TradingSessionView,
  AiAutomationRuntimeStatusView,
  TradeExecutionView,
  ClosedTradeReportSummaryView,
} from "@irexpro/types/execution";
import type {
  MarketIntelligenceView,
  MarketIntelligenceRequest,
} from "@irexpro/types/market-intelligence";
import type { LivePositionRowView } from "@irexpro/types/live-account";
import { createMarketIntelligenceApi } from "@irexpro/api-client/market-intelligence";
import { api } from "../lib/api";
import { useThemedStyles } from "../lib/use-native-theme";
import {
  chartCandles,
  chartSeries,
  cumulativePnl,
  positionMark,
  scopedReadiness,
  selectedSession,
  matchesScannerEvaluation,
} from "../screens/native-ai-dashboard.logic";
import {
  deriveTradeReadinessUiState,
  deriveFastMarkFeedUiState,
  hasM1TacticalStatusUiShape,
  type M1TacticalStatusView,
} from "@irexpro/types/trading-readiness";
import { TradingHelp } from "./TradingHelp";
import { ActionDialog } from "./ui";
import type { projectAccountSnapshot } from "../screens/trade-web-parity.logic";

const marketApi = createMarketIntelligenceApi(api);
const PAIRS = ["EURUSD", "AUDUSD", "USDCAD", "USDJPY", "GBPUSD", "USDCHF"];
const TIMEFRAMES = ["M1", "M5", "M15", "H1", "H4"] as const;
const TONES = ["#ef4444", "#f97316", "#eab308", "#22c55e"];
const money = (v: string | null | undefined, c: string | null | undefined) =>
  v == null ? "—" : c ? c + " " + v : v;
const time = (v: string | null | undefined) =>
  v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString() : "—";
const statusLabel = (value: string | null | undefined) =>
  value?.replaceAll("_", " ") ?? "Unavailable";
type Styles = ReturnType<typeof useThemedStyles<typeof base>>;

function Chip({
  label,
  selected,
  onPress,
  s,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  s: Styles;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[s.chip, selected && s.chipSelected]}
    >
      <Text style={[s.chipText, selected && s.chipSelectedText]}>{label}</Text>
    </Pressable>
  );
}
function Value({
  label,
  value,
  s,
}: {
  label: string;
  value: string;
  s: Styles;
}) {
  return (
    <View style={s.metric}>
      <Text style={s.muted}>{label}</Text>
      <Text style={s.value}>{value}</Text>
    </View>
  );
}
function LineGraph({
  values,
  s,
  accessibleLabel,
}: {
  values: number[];
  s: Styles;
  accessibleLabel: string;
}) {
  const [width, setWidth] = useState(0);
  if (!values.length)
    return <Text style={s.muted}>No verified completed trades yet.</Text>;
  const lo = Math.min(...values, 0),
    hi = Math.max(...values, 0),
    range = hi - lo || 1;
  const w = Math.max(0, width - 16),
    h = 112,
    px = (i: number) =>
      8 + (values.length === 1 ? w / 2 : (i * w) / (values.length - 1)),
    py = (v: number) => 8 + ((hi - v) / range) * h;
  return (
    <View
      accessible
      accessibilityLabel={accessibleLabel}
      accessibilityRole="image"
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={s.graph}
    >
      {width > 0 && (
        <>
          <View style={[s.zeroLine, { top: py(0) }]} />
          {values.slice(1).map((v, i) => {
            const x1 = px(i),
              y1 = py(values[i]),
              x2 = px(i + 1),
              y2 = py(v),
              length = Math.hypot(x2 - x1, y2 - y1),
              angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
            return (
              <View
                key={i}
                style={{
                  position: "absolute",
                  left: (x1 + x2) / 2 - length / 2,
                  top: (y1 + y2) / 2,
                  width: length,
                  height: 2,
                  backgroundColor: "#14b8a6",
                  transform: [{ rotate: angle + "deg" }],
                }}
              />
            );
          })}
          {values.map((v, i) => (
            <View
              key={i}
              style={{
                position: "absolute",
                left: px(i) - 2,
                top: py(v) - 2,
                width: 4,
                height: 4,
                borderRadius: 2,
                backgroundColor: "#14b8a6",
              }}
            />
          ))}
        </>
      )}
    </View>
  );
}
function Gauge({ score, s }: { score: number | null; s: Styles }) {
  const { width, fontScale } = useWindowDimensions();
  const size = Math.min(
      290,
      Math.max(148, width - 110),
      fontScale > 1.5 ? 230 : 290,
    ),
    r = size * 0.44;
  return (
    <View
      style={{ alignItems: "center", gap: 6 }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={
        score === null
          ? "Trade readiness score unavailable"
          : `Displayed model score ${score} out of 100`
      }
    >
      <View style={{ width: size, height: r + 34, position: "relative" }}>
        {Array.from({ length: 41 }, (_, i) => {
          const a = Math.PI + (i * Math.PI) / 40;
          return (
            <View
              key={i}
              style={{
                position: "absolute",
                width: 5,
                height: 19,
                left: size / 2 + r * Math.cos(a) - 2.5,
                top: r + 8 + r * Math.sin(a) - 7,
                backgroundColor: TONES[Math.min(3, Math.floor(i / 10.25))],
                borderRadius: 2,
                opacity: score === null ? 0.25 : 1,
                transform: [{ rotate: (a * 180) / Math.PI - 90 + "deg" }],
              }}
            />
          );
        })}
        {score !== null &&
          (() => {
            const a = Math.PI + (score * Math.PI) / 100,
              length = r * 0.76;
            return (
              <View
                style={[
                  s.needle,
                  {
                    width: length,
                    left: size / 2 + (Math.cos(a) * length) / 2 - length / 2,
                    top: r + 8 + (Math.sin(a) * length) / 2,
                    transform: [{ rotate: (a * 180) / Math.PI + "deg" }],
                  },
                ]}
              />
            );
          })()}
        <Text style={[s.muted, { position: "absolute", left: 0, bottom: 0 }]}>
          0
        </Text>
        <Text style={[s.muted, { position: "absolute", right: 0, bottom: 0 }]}>
          100
        </Text>
      </View>
      <Text style={s.big}>
        {score === null ? "—" : score}
        <Text style={s.muted}> / 100</Text>
      </Text>
    </View>
  );
}
function MarketPanel({
  id,
  paused,
  pairs,
  s,
}: {
  id: string | null;
  paused: boolean;
  pairs: string[];
  s: Styles;
}) {
  const [instrument, setInstrument] = useState(pairs[0] ?? "EURUSD");
  const [frame, setFrame] =
    useState<MarketIntelligenceRequest["timeframe"]>("M1");
  const [kind, setKind] = useState<"Candles" | "Line" | "Area">("Candles");
  const [windowSize, setWindowSize] = useState(40);
  const [offset, setOffset] = useState(0);
  const [state, setState] = useState<{
    key: string;
    data: MarketIntelligenceView | null;
    error: boolean;
  } | null>(null);
  const key = id + ":" + instrument + ":" + frame;
  useEffect(() => {
    if (!pairs.includes(instrument)) setInstrument(pairs[0] ?? "EURUSD");
  }, [pairs, instrument]);
  useEffect(() => {
    setOffset(0);
    if (!id || paused) return;
    let active = true,
      pending = false;
    async function load() {
      if (!id || pending) return;
      pending = true;
      try {
        const data = await marketApi.getSnapshot({
          brokerConnectionId: id,
          instrument,
          timeframe: frame,
          limit: 90,
        });
        if (active)
          setState({
            key,
            data:
              data?.instrument === instrument &&
              data.timeframe === frame &&
              data.source === "BROKER"
                ? data
                : null,
            error: false,
          });
      } catch {
        if (active) setState({ key, data: null, error: true });
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [key, id, paused, instrument, frame]);
  const data = !paused && state?.key === key ? state.data : null;
  const candles = chartCandles(data?.candles ?? []);
  const series = chartSeries(candles, windowSize, offset);
  const [width, setWidth] = useState(0);
  const H = 132;
  return (
    <View style={s.card}>
      <TradingHelp topic="market" title="Market" />
      <Text style={s.muted}>
        Broker chart · viewing does not change the AI strategy
      </Text>
      <View style={s.row}>
        {pairs.map((p) => (
          <Chip
            key={p}
            label={p}
            selected={instrument === p}
            onPress={() => setInstrument(p)}
            s={s}
          />
        ))}
      </View>
      <View style={s.row}>
        {TIMEFRAMES.map((f) => (
          <Chip
            key={f}
            label={f}
            selected={frame === f}
            onPress={() => setFrame(f)}
            s={s}
          />
        ))}
      </View>
      <View style={s.row}>
        {(["Candles", "Line", "Area"] as const).map((k) => (
          <Chip
            key={k}
            label={k}
            selected={kind === k}
            onPress={() => setKind(k)}
            s={s}
          />
        ))}
      </View>
      {!id ? (
        <Text style={s.muted}>Select a broker account to view prices.</Text>
      ) : paused ? (
        <Text style={s.muted}>
          Market closed. Live chart requests are paused.
        </Text>
      ) : !data || !series.length ? (
        <Text style={s.muted}>
          {state?.key === key && state.error
            ? "Market data could not be verified."
            : "Waiting for broker candles…"}
        </Text>
      ) : (
        <>
          <View style={s.row}>
            <Value
              label={instrument + " bid"}
              value={data.quote?.bid ?? "—"}
              s={s}
            />
            <Value label="Spread" value={data.quote?.spread ?? "—"} s={s} />
            <Value
              label="Freshness"
              value={
                data.status === "FRESH" && data.quote?.freshness === "FRESH"
                  ? "Fresh"
                  : "Stale / unverified"
              }
              s={s}
            />
          </View>
          {kind === "Candles" ? (
            <View
              accessible
              accessibilityRole="image"
              accessibilityLabel={
                instrument + " " + frame + " historical candlestick chart"
              }
              onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
              style={[s.graph, { height: H + 16 }]}
            >
              {width > 0 &&
                series.map((c, i) => {
                  const cell = (width - 12) / series.length,
                    x = 6 + i * cell + cell / 2,
                    color = c.up ? "#14b8a6" : "#ef4444",
                    y = (n: number) => 8 + (n / 100) * H;
                  return (
                    <View
                      key={c.timestamp}
                      style={{
                        position: "absolute",
                        left: x - cell / 2,
                        top: 0,
                        width: cell,
                        height: H + 16,
                      }}
                    >
                      <View
                        style={{
                          position: "absolute",
                          left: cell / 2 - 0.5,
                          top: y(c.high),
                          height: Math.max(1, y(c.low) - y(c.high)),
                          width: 1,
                          backgroundColor: color,
                        }}
                      />
                      <View
                        style={{
                          position: "absolute",
                          left: cell * 0.19,
                          top: y(Math.min(c.open, c.close)),
                          height: Math.max(
                            2,
                            (Math.abs(c.open - c.close) * H) / 100,
                          ),
                          width: Math.max(2, cell * 0.62),
                          backgroundColor: color,
                        }}
                      />
                    </View>
                  );
                })}
            </View>
          ) : kind === "Line" ? (
            <LineGraph
              values={series.map((c) => 100 - c.close)}
              s={s}
              accessibleLabel={
                instrument +
                " " +
                frame +
                " historical price line, normalized chart scale"
              }
            />
          ) : (
            <View
              style={[s.graph, s.area]}
              accessible
              accessibilityRole="image"
              accessibilityLabel={
                instrument + " " + frame + " historical price area chart"
              }
            >
              {series.map((c) => (
                <View
                  key={c.timestamp}
                  style={{
                    flex: 1,
                    height: Math.max(1, ((100 - c.close) / 100) * 110),
                    backgroundColor: "#14b8a6",
                    opacity: 0.65,
                  }}
                />
              ))}
            </View>
          )}
          <Text style={s.muted}>
            {time(series[0]?.timestamp)} · {time(series.at(-1)?.timestamp)}
          </Text>
          <View style={s.row}>
            {[
              [
                "Earlier",
                () =>
                  setOffset((v) =>
                    Math.min(
                      Math.max(0, candles.length - windowSize),
                      v + Math.ceil(windowSize / 2),
                    ),
                  ),
              ],
              [
                "Later",
                () =>
                  setOffset((v) => Math.max(0, v - Math.ceil(windowSize / 2))),
              ],
              ["Zoom +", () => setWindowSize((v) => Math.max(10, v - 10))],
              [
                "Zoom −",
                () => {
                  setOffset(0);
                  setWindowSize((v) => Math.min(90, v + 10));
                },
              ],
            ].map(([label, action]) => (
              <Chip
                key={label as string}
                label={label as string}
                selected={false}
                onPress={action as () => void}
                s={s}
              />
            ))}
          </View>
          <View style={s.row}>
            {(["open", "high", "low", "close"] as const).map((k) => (
              <Value
                key={k}
                label={k.toUpperCase()}
                value={candles.at(-1)?.[k] ?? "—"}
                s={s}
              />
            ))}
          </View>
        </>
      )}
    </View>
  );
}
function PositionDetails({
  position,
  s,
  onClose,
}: {
  position: LivePositionRowView;
  s: Styles;
  onClose: () => void;
}) {
  const mark = positionMark(position);
  return (
    <View style={s.position}>
      <View style={s.between}>
        <Text style={s.value}>
          {position.instrument} · {position.direction}
        </Text>
        <Text style={s.muted}>
          {position.lotSize} lots · {statusLabel(position.status)}
        </Text>
      </View>
      <View style={s.row}>
        <Value
          label="Entry"
          value={position.fillPrice ?? position.requestedEntryPrice ?? "—"}
          s={s}
        />
        <Value
          label={mark.current ? "Current price" : "Last known price"}
          value={mark.price ?? "—"}
          s={s}
        />
        <Value
          label={mark.current ? "Open P&L" : "Last known P&L"}
          value={money(mark.pnl, position.accountCurrency)}
          s={s}
        />
        <Value label="Stop loss" value={position.stopLoss ?? "—"} s={s} />
        <Value label="Take profit" value={position.takeProfit ?? "—"} s={s} />
        <Value
          label="Commission / swap"
          value={
            money(position.commission, position.accountCurrency) +
            " / " +
            money(position.swap, position.accountCurrency)
          }
          s={s}
        />
      </View>
      <Text style={s.muted}>
        Opened {time(position.openedAt)} · Mark {time(position.markObservedAt)}
      </Text>
      {position.pathDiagnostics && (
        <Text style={s.muted}>
          Peak{" "}
          {money(
            position.pathDiagnostics.maxFavorablePnl,
            position.accountCurrency,
          )}{" "}
          · Giveback{" "}
          {money(
            position.pathDiagnostics.profitGiveback,
            position.accountCurrency,
          )}
        </Text>
      )}
      {position.status === "OPEN" && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Close ${position.instrument} ${position.direction} position`}
          onPress={onClose}
          style={s.close}
        >
          <Text style={s.closeText}>Close position</Text>
        </Pressable>
      )}
    </View>
  );
}
export function NativeAiDashboard({
  broker,
  connections,
  sessions,
  financials,
  summary,
  closed,
  recent,
  marketClosed,
  onRefresh,
  onOpenReports,
}: {
  broker: BrokerConnectionView | null;
  connections: BrokerConnectionView[];
  sessions: TradingSessionView[] | null;
  financials: ReturnType<typeof projectAccountSnapshot>;
  summary: ClosedTradeReportSummaryView | null;
  closed: TradeExecutionView[] | null;
  recent: TradeExecutionView[] | null;
  marketClosed: boolean;
  onRefresh: () => void;
  onOpenReports?: () => void;
}) {
  const s = useThemedStyles(base);
  const { width } = useWindowDimensions();
  const session = selectedSession(sessions, broker?.id ?? null);
  const environment =
    broker?.brokerId === "paper-broker"
      ? "PAPER"
      : (broker?.accountType ?? "NO ACCOUNT");
  const [scanner, setScanner] = useState<{
    m1: M1TacticalStatusView;
    broad: unknown;
  } | null>(null);
  const [runtimeState, setRuntimeState] = useState<{
    id: string;
    data: AiAutomationRuntimeStatusView | null;
  } | null>(null);
  const runtime =
    session && runtimeState?.id === session.id ? runtimeState.data : null;
  const [layout, setLayout] = useState<"Grid" | "Table">("Grid");
  const [confirmation, setConfirmation] = useState<{
    brokerId: string;
    rows: LivePositionRowView[];
  } | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true,
      pending = false;
    if (!session?.id) return;
    const id = session.id;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const r = await api.getAutomationRuntimeStatus(id);
        if (active)
          setRuntimeState({
            id,
            data: r?.trading_session_id === id ? r : null,
          });
      } catch {
        if (active) setRuntimeState({ id, data: null });
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), 8000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [session?.id]);
  useEffect(() => {
    setScanner(null);
    let active = true,
      pending = false;
    if (!broker || !session) return;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const [m1, broad] = await Promise.all([
          api.request<unknown>("/ai/external/vps-forex/m1-tactical/status"),
          api.request<unknown>("/ai/external/vps-forex/status"),
        ]);
        if (active)
          setScanner(hasM1TacticalStatusUiShape(m1) ? { m1, broad } : null);
      } catch {
        if (active) setScanner(null);
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), 8000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [broker?.id, session?.id]);
  const decision = scanner?.m1.latestDecision;
  const matchingAccounts = connections.filter(
    (c) =>
      (c.brokerId === "paper-broker" ? "PAPER" : c.accountType) === environment,
  ).length;
  const scoped =
    !!session &&
    session.status === "ACTIVE" &&
    !marketClosed &&
    matchesScannerEvaluation({
      environment,
      matchingAccounts,
      startedAt: session.startedAt,
      evaluatedAccountType: decision?.evaluatedAccountType,
      evaluatedAt: decision?.evaluatedAt,
      now: Date.now(),
    });
  const marketCache =
    typeof scanner?.broad === "object" &&
    scanner.broad !== null &&
    "marketCache" in scanner.broad
      ? scanner.broad.marketCache
      : null;
  const webReadiness =
    scoped && scanner && decision
      ? deriveTradeReadinessUiState({
          automationOn: true,
          sessionStatusKnown: true,
          brokerAccountType: broker?.accountType,
          brokerId: broker?.brokerId,
          brokerAuthorizationStatus: broker?.authorizationStatus,
          scannerStatus: null,
          m1TacticalStatus: scanner.m1,
          fastMarkState: deriveFastMarkFeedUiState(
            marketCache,
            decision.instrument,
          ).state,
        })
      : null;
  const readiness = webReadiness
    ? {
        score: webReadiness.scoreUnavailable ? null : webReadiness.score,
        label: webReadiness.headline,
        detail: webReadiness.detail,
      }
    : scopedReadiness({
        sessionId: session?.id ?? null,
        status: session?.status ?? null,
        runtime,
        marketClosed,
      });
  const scopedSummary =
    summary?.accountCurrency === financials.currency ? summary : null;
  const pnl = useMemo(
    () => cumulativePnl(closed ?? [], financials.currency),
    [closed, financials.currency],
  );
  const pairs = useMemo(() => {
    const reported =
      runtime?.instruments?.filter((p) => PAIRS.includes(p)) ?? [];
    return reported.length ? [...new Set(reported)] : PAIRS;
  }, [runtime?.instruments]);
  const rows = financials.rows;
  const availableRows =
    rows?.filter(
      (p) => p.status === "OPEN" && p.brokerConnectionId === broker?.id,
    ) ?? [];
  function requestClose(r: LivePositionRowView[]) {
    if (!broker || busyRef.current || !r.length) return;
    setNotice("");
    setConfirmation({ brokerId: broker.id, rows: r });
  }
  async function confirmClose() {
    if (
      !confirmation ||
      busyRef.current ||
      confirmation.brokerId !== broker?.id
    )
      return;
    const expected = confirmation.rows;
    busyRef.current = true;
    setBusy(true);
    let confirmed = 0;
    let unresolved = 0;
    try {
      for (const p of expected) {
        if (!availableRows.some((row) => row.id === p.id)) {
          unresolved++;
          continue;
        }
        try {
          const result = await api.closePosition(p.id);
          if (result?.status === "CLOSED") confirmed++;
          else unresolved++;
        } catch {
          unresolved++;
        }
      }
      setNotice(
        `${confirmed} closure(s) confirmed · ${unresolved} unresolved. Verify broker positions before retrying.`,
      );
    } finally {
      setBusy(false);
      busyRef.current = false;
      setConfirmation(null);
      onRefresh();
    }
  }
  return (
    <>
      <View style={width >= 1000 ? s.overviewRow : undefined}>
        <View style={[s.card, width >= 1000 && s.overviewCard]}>
          <TradingHelp topic="readiness" title="Trade Readiness" />
          <Text style={s.eyebrow}>
            {environment} · {statusLabel(session?.status)}
          </Text>
          <Gauge score={readiness.score} s={s} />
          <Text style={s.value}>{readiness.label}</Text>
          <Text style={s.muted}>{readiness.detail}</Text>
          {webReadiness && (
            <Text style={s.muted}>
              {decision?.instrument} · {decision?.direction} · Evaluated{" "}
              {time(decision?.evaluatedAt)} · Readiness is not permission to
              trade.
            </Text>
          )}
          <View style={s.row}>
            <Value
              label="Confidence gate"
              value={
                runtime?.confidence_threshold != null
                  ? `${(runtime.confidence_threshold * 100).toFixed(1)}%`
                  : "—"
              }
              s={s}
            />
            <Value
              label="Last evaluation"
              value={time(runtime?.last_confidence_at)}
              s={s}
            />
          </View>
        </View>
        <View style={[s.card, width >= 1000 && s.overviewCard]}>
          <TradingHelp topic="performance" title="Recent Performance" />
          <Text style={s.eyebrow}>REALIZED RESULTS · LAST 24 HOURS</Text>
          <View style={s.row}>
            {(
              [
                ["Net P&L", financials.realised],
                ["Total profit", scopedSummary?.grossProfit],
                ["Total loss", scopedSummary?.grossLoss],
                ["Total costs", scopedSummary?.totalExplicitCosts],
              ] as const
            ).map(([label, v]) => (
              <Value
                key={label}
                label={label}
                value={money(v, financials.currency)}
                s={s}
              />
            ))}
            <Value
              label="Closed trades"
              value={summary ? String(summary.totalTrades) : "—"}
              s={s}
            />
            <Value
              label="Win rate"
              value={
                scopedSummary?.winRate == null
                  ? "—"
                  : `${(scopedSummary.winRate * 100).toFixed(1)}%`
              }
              s={s}
            />
          </View>
          <LineGraph
            values={pnl}
            s={s}
            accessibleLabel="Cumulative realized P&L for recent closed trades in account currency"
          />
          <Text style={s.muted}>
            {closed === null
              ? "Recent closed trades unverified"
              : `Last ${pnl.length} completed trades in ${financials.currency ?? "verified currency"} · historical results`}
          </Text>
          <TradingHelp topic="profitQuality" title="Profit quality" compact />
          <View style={s.row}>
            <Value
              label="Profit factor"
              value={scopedSummary?.profitFactor?.toFixed(2) ?? "—"}
              s={s}
            />
            <Value
              label="Avg win"
              value={money(scopedSummary?.averageWin, financials.currency)}
              s={s}
            />
            <Value
              label="Avg loss"
              value={money(scopedSummary?.averageLoss, financials.currency)}
              s={s}
            />
            <Value
              label="Expectancy / trade"
              value={money(
                scopedSummary?.expectancyPerTrade,
                financials.currency,
              )}
              s={s}
            />
          </View>
        </View>
      </View>
      <MarketPanel
        id={broker?.id ?? null}
        paused={marketClosed}
        pairs={pairs}
        s={s}
      />
      <View style={s.card}>
        <TradingHelp topic="analysis" title="Current AI view" />
        <View style={s.row}>
          <Value
            label="Last model decision"
            value={
              webReadiness
                ? statusLabel(decision?.outcomeState)
                : statusLabel(runtime?.last_decision)
            }
            s={s}
          />
          <Value
            label="Reason"
            value={statusLabel(runtime?.last_reason)}
            s={s}
          />
          <Value
            label="Market timestamp"
            value={time(runtime?.last_market_data_at)}
            s={s}
          />
          <Value
            label="Instruments"
            value={runtime?.instruments?.join(" · ") || "—"}
            s={s}
          />
        </View>
      </View>
      <View style={s.card}>
        <TradingHelp topic="positions" title="Open Positions" />
        <View style={s.row}>
          <Value
            label="Total unrealized P&L"
            value={money(financials.open, financials.currency)}
            s={s}
          />
          <Value
            label="Tracked positions"
            value={
              financials.count === null
                ? "Unverified"
                : String(financials.count)
            }
            s={s}
          />
        </View>
        <View style={s.row}>
          {(["Grid", "Table"] as const).map((l) => (
            <Chip
              key={l}
              label={l}
              selected={layout === l}
              onPress={() => setLayout(l)}
              s={s}
            />
          ))}
          {availableRows.length > 0 && (
            <Pressable
              style={s.close}
              accessibilityRole="button"
              onPress={() => requestClose(availableRows)}
            >
              <Text style={s.closeText}>Close displayed</Text>
            </Pressable>
          )}
        </View>
        {notice !== "" && (
          <Text accessibilityRole="alert" style={s.muted}>
            {notice}
          </Text>
        )}
        {rows === null ? (
          <Text style={s.muted}>
            Current positions not verified. Refresh to retry.
          </Text>
        ) : rows.length === 0 ? (
          <Text style={s.muted}>No tracked open positions reported.</Text>
        ) : layout === "Grid" ? (
          rows.map((p) => (
            <PositionDetails
              key={p.id}
              position={p}
              s={s}
              onClose={() => requestClose([p])}
            />
          ))
        ) : (
          <ScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator
            accessibilityLabel="Open positions table"
          >
            <View style={{ minWidth: 870, gap: 6 }}>
              <View style={s.tableRow}>
                {[
                  "Instrument",
                  "Lots",
                  "Entry",
                  "Current",
                  "P&L",
                  "Stop loss",
                  "Take profit",
                  "Action",
                ].map((h) => (
                  <Text key={h} style={s.tableHead}>
                    {h}
                  </Text>
                ))}
              </View>
              {rows.map((p) => {
                const mark = positionMark(p);
                return (
                  <View key={p.id} style={s.tableRow}>
                    {[
                      p.instrument + " · " + p.direction,
                      p.lotSize,
                      p.fillPrice ?? p.requestedEntryPrice,
                      mark.current
                        ? (mark.price ?? "—")
                        : "Last " + (mark.price ?? "—"),
                      (mark.current ? "" : "Last ") +
                        money(mark.pnl, p.accountCurrency),
                      p.stopLoss,
                      p.takeProfit,
                    ].map((value, i) => (
                      <Text key={i} style={s.tableCell}>
                        {value ?? "—"}
                      </Text>
                    ))}
                    <View style={{ width: 102 }}>
                      {p.status === "OPEN" ? (
                        <Pressable
                          style={s.close}
                          accessibilityRole="button"
                          accessibilityLabel={
                            "Close " + p.instrument + " position"
                          }
                          onPress={() => requestClose([p])}
                        >
                          <Text style={s.closeText}>Close</Text>
                        </Pressable>
                      ) : (
                        <Text style={s.muted}>Unresolved</Text>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        )}
      </View>
      <View style={s.card}>
        <TradingHelp topic="closed" title="Closed Trades" />
        <Text style={s.muted}>
          Recent records · Full history and filters are under Reports.
        </Text>
        {onOpenReports && (
          <Pressable
            accessibilityRole="button"
            onPress={onOpenReports}
            style={s.chip}
          >
            <Text style={s.chipText}>View all reports</Text>
          </Pressable>
        )}
        {closed === null ? (
          <Text style={s.muted}>Closed trades not verified.</Text>
        ) : closed.length === 0 ? (
          <Text style={s.muted}>No closed trades reported.</Text>
        ) : (
          closed.map((t) => <TradeRow key={t.id} t={t} s={s} />)
        )}
      </View>
      <View style={s.card}>
        <TradingHelp topic="activity" title="Recent AI Activity" />
        {recent === null ? (
          <Text style={s.muted}>Recent activity not verified.</Text>
        ) : recent.length === 0 ? (
          <Text style={s.muted}>No recent execution reported.</Text>
        ) : (
          recent.map((t) => <TradeRow key={t.id} t={t} s={s} />)
        )}
      </View>
      <View style={s.card}>
        <TradingHelp topic="model" title="Active decision engine" />
        <View style={s.row}>
          <Value
            label="Model policy (session)"
            value={
              session
                ? `${environment} ${statusLabel(session.executionMode)} · ${statusLabel(session.status)}`
                : "Unverified"
            }
            s={s}
          />
          <Value label="Model" value={runtime?.model_version ?? "—"} s={s} />
          <Value
            label="Engine"
            value={statusLabel(runtime?.model_mode)}
            s={s}
          />
        </View>
        <TradingHelp
          topic="safeguards"
          title="Automatic risk protection"
          compact
        />
        <Text style={s.muted}>
          Server risk, broker and authorization checks remain authoritative.
        </Text>
      </View>
      <ActionDialog
        visible={confirmation !== null}
        kicker={environment + " · POSITION CLOSURE"}
        title={
          "Close " +
          (confirmation?.rows.length ?? 0) +
          " displayed position(s)?"
        }
        message="This submits a close request to the broker through the existing execution service. The final price and P&L may differ. New entries are not stopped by this action."
        detailLines={
          confirmation?.rows.map(
            (p) =>
              p.instrument + " · " + p.direction + " · " + p.lotSize + " lots",
          ) ?? []
        }
        confirmLabel="Request closure"
        danger
        busy={busy}
        onConfirm={() => void confirmClose()}
        onCancel={() => {
          if (!busyRef.current) setConfirmation(null);
        }}
      />
    </>
  );
}
function TradeRow({ t, s }: { t: TradeExecutionView; s: Styles }) {
  return (
    <View style={s.position}>
      <View style={s.between}>
        <Text style={s.value}>
          {t.instrument} · {t.direction}
        </Text>
        <Text style={s.muted}>{statusLabel(t.status)}</Text>
      </View>
      <View style={s.row}>
        <Value label="Lots" value={t.lotSize} s={s} />
        <Value
          label="Entry / exit"
          value={
            (t.fillPrice ?? t.requestedEntryPrice) +
            " / " +
            (t.exitPrice ?? "—")
          }
          s={s}
        />
        <Value
          label="Realized P&L"
          value={money(t.realisedPnl, t.accountCurrency)}
          s={s}
        />
      </View>
      <Text style={s.muted}>
        {time(t.closedAt ?? t.openedAt ?? t.createdAt)} ·{" "}
        {statusLabel(t.closeReason ?? t.executionReasonCode)}
      </Text>
    </View>
  );
}
const base = StyleSheet.create({
  overviewRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    alignItems: "stretch",
  },
  overviewCard: { flexGrow: 1, flexBasis: 300, minWidth: 280 },
  card: {
    borderWidth: 1,
    borderColor: "#34465e",
    backgroundColor: "#111d2d",
    borderRadius: 20,
    padding: 14,
    gap: 10,
    marginBottom: 14,
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 1,
    color: "#5eead4",
  },
  muted: { color: "#9aa7c7", fontSize: 12, lineHeight: 18 },
  value: { fontSize: 14, fontWeight: "800", color: "#f4f7ff", flexShrink: 1 },
  big: { fontSize: 34, fontWeight: "900", color: "#f4f7ff" },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    alignItems: "stretch",
  },
  between: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    justifyContent: "space-between",
  },
  metric: {
    minWidth: 110,
    flexGrow: 1,
    flexBasis: "46%",
    backgroundColor: "#142338",
    borderRadius: 12,
    padding: 10,
    gap: 5,
  },
  chip: {
    minHeight: 44,
    paddingHorizontal: 10,
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#34465e",
    borderRadius: 10,
    backgroundColor: "#172033",
  },
  chipSelected: { borderColor: "#14b8a6", backgroundColor: "#0d2928" },
  chipText: { fontWeight: "700", color: "#cbd5e1", fontSize: 12 },
  chipSelectedText: { color: "#5eead4" },
  graph: {
    height: 128,
    borderRadius: 10,
    backgroundColor: "#0d1426",
    overflow: "hidden",
    position: "relative",
  },
  zeroLine: {
    position: "absolute",
    height: 1,
    left: 8,
    right: 8,
    backgroundColor: "#526781",
  },
  area: { flexDirection: "row", alignItems: "flex-end", padding: 8 },
  needle: {
    height: 3,
    position: "absolute",
    backgroundColor: "#14b8a6",
    borderRadius: 2,
  },
  tableRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderColor: "#34465e",
  },
  tableHead: { width: 102, color: "#9aa7c7", fontWeight: "800", fontSize: 12 },
  tableCell: { width: 102, color: "#f4f7ff", fontSize: 12 },
  position: {
    borderWidth: 1,
    borderColor: "#34465e",
    borderRadius: 12,
    padding: 10,
    gap: 8,
  },
  close: {
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
    borderRadius: 9,
    backgroundColor: "#3b171c",
    borderWidth: 1,
    borderColor: "#7f1d1d",
  },
  closeText: { color: "#fecaca", fontWeight: "700", fontSize: 12 },
});
