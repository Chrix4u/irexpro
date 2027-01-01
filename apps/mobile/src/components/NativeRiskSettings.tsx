import { useThemedStyles } from "../lib/use-native-theme";
import { useEffect, useState } from "react";
import {
  AppState, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { BrokerConnectionView } from "@irexpro/types";
import { TradingHelp } from "./TradingHelp";
import { api } from "../lib/api";
import { readDailyLossMode, readLivePolicyLimits } from "./native-risk-settings.logic";

const WEB_TRADE = "https://irexpro.lightworldtech.com/trade";
type Summary<T> = { status: "loading" | "unavailable" } | { status: "ready"; value: T };
type Dialog = "loss" | "live";

export function NativeRiskSettings({ broker }: { broker: BrokerConnectionView | null }) {
  if (!broker || !(broker.brokerId === "pepperstone-ctrader" ||
      (broker.accountType === "DEMO" && broker.brokerId !== "paper-broker"))) return null;
  return <RiskSettings key={broker.id} broker={broker} />;
}

function RiskSettings({ broker }: { broker: BrokerConnectionView }) {
  const styles = useThemedStyles(baseStyles);

  const live = broker.accountType === "LIVE";
  const [dailyLoss, setDailyLoss] = useState<Summary<string>>({ status: "loading" });
  const [policy, setPolicy] = useState<Summary<{ positions: number; lots: number }>>({ status: "loading" });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [browserFailed, setBrowserFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") setRefresh((n) => n + 1);
    });
    return () => listener.remove();
  }, []);

  useEffect(() => {
    let current = true;
    const scope = "?brokerConnectionId=" + encodeURIComponent(broker.id);
    setDailyLoss({ status: "loading" });
    setPolicy({ status: "loading" });
    void api.request<unknown>("/trading/daily-loss/protection-settings" + scope)
      .then(readDailyLossMode)
      .then((value) => {
        if (current) setDailyLoss(value === null ? { status: "unavailable" } : { status: "ready", value });
      }).catch(() => { if (current) setDailyLoss({ status: "unavailable" }); });
    if (live) {
      void api.request<unknown>("/execution/account-live-risk-policy" + scope)
        .then(readLivePolicyLimits)
        .then((value) => {
          if (current) setPolicy(value === null ? { status: "unavailable" } : { status: "ready", value });
        }).catch(() => { if (current) setPolicy({ status: "unavailable" }); });
    }
    return () => { current = false; };
  }, [broker.id, live, refresh]);

  const lossText = dailyLoss.status === "ready" ? dailyLoss.value
    : dailyLoss.status === "loading" ? "Checking saved mode…" : "Saved mode unavailable";
  const policyText = policy.status === "ready"
    ? `Up to ${policy.value.positions} ${policy.value.positions === 1 ? "position" : "positions"} · ${policy.value.lots} ${policy.value.lots === 1 ? "lot" : "lots"} per order`
    : policy.status === "loading" ? "Checking current limits…" : "Current limits unavailable";
  const open = (next: Dialog) => { setBrowserFailed(false); setRefresh((n) => n + 1); setDialog(next); };
  const close = () => setDialog(null);
  const label = dialog === "loss" ? "Daily-loss protection" : "LIVE trading policy";

  return (
    <View style={styles.section} testID="native-risk-settings">
      <TradingHelp topic="risk" title="Risk settings" />
      <RiskRow title="Daily-loss protection" summary={lossText} onPress={() => open("loss")} />
      {live && <RiskRow title="LIVE trading policy" summary={policyText} onPress={() => open("live")} />}
      <Modal animationType="slide" transparent visible={dialog !== null} onRequestClose={close}>
        <SafeAreaView style={styles.overlay} accessibilityViewIsModal>
          <View style={styles.sheet}>
            <ScrollView contentContainerStyle={styles.sheetContent}>
              <View style={styles.row}>
                <View style={styles.copy}><TradingHelp topic={dialog === "loss" ? "protection" : "livePolicy"} title={label}/></View>
                <Button label="Close" onPress={close} />
              </View>
              <Text style={styles.summary}>{dialog === "loss" ? lossText : policyText}</Text>
              <Text style={styles.muted}>{dialog === "loss"
                ? "The saved mode determines how this account handles its daily-loss limit."
                : "Position and lot limits are ceilings, not targets. Other broker and risk checks still apply."}</Text>
              <Text style={styles.muted}>To make changes, open Trade on the web, select this same {broker.accountType} broker account, and use Risk settings. Opening the web page does not change any setting.</Text>
              <Button label="Open web settings" onPress={() => {
                setBrowserFailed(false);
                void Linking.openURL(WEB_TRADE).catch(() => setBrowserFailed(true));
              }} />
              {browserFailed && <Text accessibilityRole="alert" style={styles.muted}>Couldn’t open the browser. Open iRexPro Trade in your browser to continue.</Text>}
            </ScrollView>
          </View>
        </SafeAreaView>
      </Modal>
    </View>
  );
}

function RiskRow({ title, summary, onPress }: { title: string; summary: string; onPress: () => void }) {
  const styles = useThemedStyles(baseStyles);

  return <View style={[styles.row, styles.riskRow]}>
    <View style={styles.copy}>
      <Text style={styles.muted}>{title}</Text>
      <Text style={styles.summary} accessibilityLiveRegion="polite">{summary}</Text>
    </View>
    <Button label="View" accessibilityLabel={`View ${title}`} onPress={onPress} />
  </View>;
}

function Button({ label, accessibilityLabel, onPress }: { label: string; accessibilityLabel?: string; onPress: () => void }) {
  const styles = useThemedStyles(baseStyles);

  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
    style={styles.button} onPress={onPress}>
    <Text style={styles.buttonText}>{label}</Text>
  </Pressable>;
}

const baseStyles = StyleSheet.create({
  section: { backgroundColor: "#111d2d", borderWidth: 1, borderColor: "#34465e", padding: 14, borderRadius: 14, gap: 8 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 },
  riskRow: { paddingTop: 8, borderTopWidth: 1, borderColor: "#34465e" },
  copy: { flexGrow: 1, flexShrink: 1, minWidth: 100, gap: 4 },
  title: { color: "#f4f7ff", fontWeight: "700", fontSize: 16 },
  muted: { color: "#b5c3d6", fontSize: 13, lineHeight: 19 },
  summary: { color: "#f4f7ff", fontWeight: "700", fontSize: 14 },
  button: { minHeight: 44, borderWidth: 1, borderColor: "#587496", borderRadius: 9, alignItems: "center", justifyContent: "center", paddingHorizontal: 12, paddingVertical: 8 },
  buttonText: { color: "#a8d5ff", fontWeight: "700", fontSize: 13 },
  overlay: { flex: 1, justifyContent: "flex-end", backgroundColor: "#040a13b8", padding: 12 },
  sheet: { maxHeight: "88%", width: "100%", maxWidth: 580, alignSelf: "center", borderRadius: 16, backgroundColor: "#111d2d", borderColor: "#34465e", borderWidth: 1 },
  sheetContent: { padding: 16, gap: 12 },
});
