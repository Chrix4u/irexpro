import { useEffect, useRef, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { BrokerConnectionView } from "@irexpro/types";
import { api } from "../lib/api";
import { useThemedStyles } from "../lib/use-native-theme";
import { TradingHelp } from "./TradingHelp";

type Obj = Record<string, unknown>;
const record = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const str = (v: unknown) => (typeof v === "string" ? v : "—");
const pct = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v)
    ? (v * 100).toFixed(1) + "%"
    : "—";
const qty = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(2) : "—";
const MODES = [
  ["INTELLIGENT_AUTOMATIC", "Intelligent Automatic"],
  ["QUICK_PROFIT", "Quick Profit"],
  ["TREND_TRADING", "Trend Trading"],
  ["EXTENDED_TRADING", "Extended Trading"],
] as const;
const modeLabel = (v: unknown) =>
  MODES.find(([code]) => code === v)?.[1] ?? "Unavailable";
export function NativeResearchPanels({
  broker,
}: {
  broker: BrokerConnectionView;
}) {
  const s = useThemedStyles(styles);
  const [ati, setAti] = useState<Obj | null>(null),
    [apg, setApg] = useState<Obj | null>(null),
    [forecasts, setForecasts] = useState(false),
    [configure, setConfigure] = useState(false),
    [draft, setDraft] = useState<string>(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const pendingSave = useRef(false);
  const account = broker.accountType === "LIVE" ? "LIVE" : "DEMO";
  const accountKey = account === "LIVE" ? "live" : "demo";
  const preferences = record(ati?.userPreference) ? ati.userPreference : null;
  const operating = record(ati?.operatingMode) ? ati.operatingMode : null;
  const mhpe = record(ati?.mhpe) ? ati.mhpe : null;
  const validPref =
    preferences && MODES.some(([c]) => c === preferences[accountKey]);
  const scope = "?brokerConnectionId=" + encodeURIComponent(broker.id);
  useEffect(() => {
    let mounted = true,
      pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const [a, g] = await Promise.all([
          api.request<unknown>("/trading/ati/status" + scope).catch(() => null),
          account === "LIVE"
            ? api
                .request<unknown>("/trading/apg/status" + scope)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (mounted) {
          setAti(
            record(a) &&
              a.liveReachable === false &&
              record(a.operatingMode) &&
              record(a.userPreference) &&
              Array.isArray(a.positions) &&
              Array.isArray(a.forecasts)
              ? a
              : null,
          );
          setApg(
            record(g) &&
              g.liveReachable === false &&
              typeof g.operatingMode === "string" &&
              [
                "DISABLED",
                "SHADOW",
                "DEMO_ACTIVE",
                "LIVE_REVIEW_REQUIRED",
              ].includes(g.operatingMode)
              ? g
              : null,
          );
        }
      } finally {
        pending = false;
      }
    }
    void load();
    const t = setInterval(() => void load(), 30000);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [scope, account]);
  const rows = Array.isArray(ati?.positions)
    ? ati.positions.filter((p) => record(p) && p.accountType === account)
    : [];
  const forecastsRows = Array.isArray(ati?.forecasts)
    ? ati.forecasts.filter(
        (f) =>
          record(f) &&
          f.accountType === account &&
          (!f.brokerConnectionId || f.brokerConnectionId === broker.id),
      )
    : [];
  const save = async () => {
    if (pendingSave.current || !MODES.some(([c]) => c === draft) || !validPref)
      return;
    pendingSave.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await api.request<unknown>("/trading/ati/preferences", {
        method: "PUT",
        body: JSON.stringify({ accountType: account, strategyMode: draft }),
      });
      if (
        !record(response) ||
        response[
          account === "LIVE" ? "liveStrategyMode" : "demoStrategyMode"
        ] !== draft
      )
        throw new Error("Saved preference not verified");
      setAti((v) =>
        v && record(v.userPreference)
          ? {
              ...v,
              userPreference: { ...v.userPreference, [accountKey]: draft },
            }
          : v,
      );
      setConfigure(false);
    } catch {
      setError("Preference could not be verified. Refresh before retrying.");
    } finally {
      pendingSave.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      {account === "LIVE" && (
        <View style={s.card}>
          <TradingHelp topic="apg" />
          <Text style={s.value}>
            {apg
              ? str(apg.operatingMode).replaceAll("_", " ")
              : "Status unavailable"}
          </Text>
          <Text style={s.muted}>
            {apg?.operatingMode === "SHADOW"
              ? "Observation only; no executions."
              : "Server-reported operating mode. LIVE activation is not available through this panel."}
          </Text>
          {record(apg?.evidence) &&
            Object.entries(apg.evidence)
              .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
              .map(([k, v]) => (
                <Text key={k} style={s.muted}>
                  {k}: {String(v)}
                </Text>
              ))}
          {Array.isArray(apg?.models) &&
            apg.models.filter(record).map((m, i) => (
              <Text key={i} style={s.muted}>
                {str(m.version)} · {str(m.qualification)}
              </Text>
            ))}
        </View>
      )}
      <View style={s.card}>
        <TradingHelp topic="ati" />
        <Text style={s.value}>
          {account} · {str(operating?.[accountKey])}
        </Text>
        <Text style={s.muted}>
          Research tier {str(ati?.researchMode)} · Prediction engine{" "}
          {str(mhpe?.tier)}. Forecasts do not grant permission to execute
          trades.
        </Text>
        <View style={s.row}>
          <Text style={s.value}>
            Strategy: {modeLabel(preferences?.[accountKey])}
          </Text>
          {validPref && (
            <Pressable
              accessibilityRole="button"
              style={s.button}
              onPress={() => {
                setDraft(String(preferences?.[accountKey]));
                setError("");
                setConfigure(true);
              }}
            >
              <Text style={s.buttonText}>Configure</Text>
            </Pressable>
          )}
        </View>
        {rows.length === 0 ? (
          <Text style={s.muted}>
            {ati
              ? "No observed positions for this account type."
              : "Intelligence status unavailable."}
          </Text>
        ) : (
          rows.map((p, i) => (
            <View key={String(p.positionId ?? i)} style={s.detail}>
              <Text style={s.value}>
                {str(p.family)} · {str(p.lifecycleState)}
              </Text>
              <Text style={s.muted}>
                Net {qty(p.currentNetR)}R · Peak {qty(p.peakNetR)}R · Retention{" "}
                {pct(p.profitRetention)}
              </Text>
              <Text style={s.muted}>
                Continuation {pct(p.continuationProbability30)} · Reversal{" "}
                {pct(p.reversalProbability30)}
              </Text>
              <Text style={s.value}>{str(p.recommendedAction)}</Text>
              <Text style={s.muted}>{str(p.decisionExplanation)}</Text>
              <Text style={s.muted}>
                {p.executed === true
                  ? "Reported executed"
                  : "Not reported executed"}
              </Text>
            </View>
          ))
        )}
        {ati && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: forecasts }}
            onPress={() => setForecasts((v) => !v)}
            style={s.button}
          >
            <Text style={s.buttonText}>
              {forecasts
                ? "Hide multi-horizon forecasts"
                : "Show multi-horizon forecasts"}
            </Text>
          </Pressable>
        )}
        {forecasts &&
          (forecastsRows.length === 0 ? (
            <Text style={s.muted}>No verified forecasts reported.</Text>
          ) : (
            forecastsRows.map((f, i) => (
              <View key={String(f.instrument ?? i) + i} style={s.detail}>
                <Text style={s.value}>
                  {str(f.instrument)} · {str(f.dominantDirection)} ·{" "}
                  {pct(f.dominantConfidence)}
                </Text>
                <Text style={s.muted}>{str(f.observedAtISO)}</Text>
                {Array.isArray(f.horizons) &&
                  f.horizons.filter(record).map((h: Obj, j: number) => (
                    <View
                      key={String(h.horizonMinutes ?? j) + j}
                      style={s.detail}
                    >
                      <Text style={s.value}>
                        {str(String(h.horizonMinutes ?? "—"))} min
                      </Text>
                      <Text style={s.muted}>
                        Bullish {pct(h.bullishProbability)} · Bearish{" "}
                        {pct(h.bearishProbability)} · Neutral{" "}
                        {pct(h.neutralProbability)}
                      </Text>
                      <Text style={s.muted}>
                        Expected movement {qty(h.expectedMovePips)} pips · Net{" "}
                        {qty(h.expectedNetReturnR)}R · Reversal{" "}
                        {pct(h.reversalProbability)} · Continuation{" "}
                        {pct(h.continuationProbability)}
                      </Text>
                    </View>
                  ))}
              </View>
            ))
          ))}
        {configure && (
          <Modal
            visible
            transparent
            animationType="slide"
            onRequestClose={() => {
              if (!pendingSave.current) setConfigure(false);
            }}
          >
            <View style={s.overlay}>
              <View style={s.sheet} accessibilityViewIsModal>
                <ScrollView contentContainerStyle={s.sheetContent}>
                  <TradingHelp
                    topic="ati"
                    title={"ATI configuration · " + account}
                  />
                  {MODES.map(([code, label]) => (
                    <Pressable
                      key={code}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: draft === code }}
                      disabled={busy}
                      style={s.button}
                      onPress={() => setDraft(code)}
                    >
                      <Text style={s.buttonText}>
                        {draft === code ? "✓ " : ""}
                        {label}
                      </Text>
                    </Pressable>
                  ))}
                  <Text style={s.muted}>
                    This is a {account} preference only; operating-mode and
                    execution safeguards remain unchanged.
                  </Text>
                  {error !== "" && (
                    <Text accessibilityRole="alert" style={s.muted}>
                      {error}
                    </Text>
                  )}
                  <View style={s.row}>
                    <Pressable
                      disabled={busy}
                      style={s.button}
                      onPress={() => setConfigure(false)}
                    >
                      <Text style={s.buttonText}>Cancel</Text>
                    </Pressable>
                    <Pressable
                      disabled={busy}
                      style={s.button}
                      accessibilityRole="button"
                      onPress={() => void save()}
                    >
                      <Text style={s.buttonText}>
                        {busy ? "Saving…" : "Save preference"}
                      </Text>
                    </Pressable>
                  </View>
                </ScrollView>
              </View>
            </View>
          </Modal>
        )}
      </View>
    </>
  );
}
const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
    backgroundColor: "#040a13b8",
  },
  sheet: {
    width: "100%",
    maxWidth: 560,
    maxHeight: "85%",
    backgroundColor: "#111d2d",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#34465e",
  },
  sheetContent: { padding: 16, gap: 12 },
  card: {
    borderWidth: 1,
    borderColor: "#34465e",
    backgroundColor: "#111d2d",
    padding: 14,
    borderRadius: 18,
    gap: 9,
    marginBottom: 12,
  },
  detail: { backgroundColor: "#142338", borderRadius: 10, padding: 10, gap: 6 },
  value: { color: "#f4f7ff", fontSize: 14, fontWeight: "800", flexShrink: 1 },
  muted: { color: "#9aa7c7", fontSize: 12, lineHeight: 18 },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    justifyContent: "space-between",
  },
  button: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#34465e",
    borderRadius: 10,
    padding: 10,
    justifyContent: "center",
  },
  buttonText: { color: "#5eead4", fontSize: 13, fontWeight: "700" },
});
