import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { simpleTraderOverview } from "../screens/simple-trader-overview.logic";

type Props = Parameters<typeof simpleTraderOverview>[0];

function money(value: string | null | undefined, currency: string | undefined) {
  return value == null || !currency ? "Unavailable" : currency + " " + value;
}

/** Native, account-scoped presentation only. Existing controls remain separate. */
export function SimpleTraderOverview(props: Props) {
  const result = simpleTraderOverview(props);
  const { allocation } = result;
  const { width, fontScale } = useWindowDimensions();
  const ring = Math.max(120, Math.min(250, width - 100));
  const compact = width < 360 || fontScale > 1.3;
  return (
    <View style={styles.card} testID="native-simple-trader-overview">
      <View style={styles.header}>
        <View style={styles.copy}>
          <Text style={styles.kicker}>iRexPro · AI ACCOUNT</Text>
          <Text accessibilityRole="header" style={styles.title}>
            {props.broker?.displayName || props.broker?.brokerName || "No account selected"}
          </Text>
        </View>
        <Text style={[styles.badge, result.environment === "LIVE" && styles.live]}>
          {result.environment}
        </Text>
      </View>
      <View style={[styles.ring, { width: ring, minHeight: ring }, result.active && styles.activeRing]}>
        <View style={styles.inner}>
          <Text style={styles.label}>Broker equity</Text>
          <Text style={[styles.equity, compact && styles.smallEquity]}>
            {money(allocation?.brokerEquity, allocation?.accountCurrency)}
          </Text>
          <Text style={styles.label}>Selected account · last reported</Text>
        </View>
      </View>
      <Text style={styles.caption}>Decorative ring · not a progress or confidence meter</Text>
      <View style={styles.status} accessibilityLiveRegion="polite">
        <Text style={styles.label}>Session status</Text>
        <Text style={styles.value}>{result.status}</Text>
        <Text style={styles.caption}>
          {result.runtime ? "Selected session runtime reported" : "Runtime not verified"}
          {result.runtime?.research_uat ? " · Research PAPER replay" : ""}
        </Text>
        <Text style={styles.caption}>An active session is not proof of entry eligibility or an executed trade.</Text>
      </View>
      <View style={[styles.grid, compact && styles.stack]}>
        {[
          ["Allocated", allocation?.allocatedCapital],
          ["Committed", allocation?.committedCapital],
          ["Available", allocation?.availableCapital],
        ].map(([label, value]) => (
          <View key={label} style={styles.metric}>
            <Text style={styles.label}>{label}</Text>
            <Text style={styles.value}>{money(value, allocation?.accountCurrency)}</Text>
          </View>
        ))}
      </View>
      <Text style={styles.caption}>Capital commitment is reserved margin, not realized loss. Session P&amp;L is not yet available in this view.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: "#102338", borderColor: "#36516c", borderWidth: 1, borderRadius: 24, padding: 16, gap: 14, marginBottom: 14 },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  copy: { flexGrow: 1, flexShrink: 1, minWidth: 140, gap: 5 },
  kicker: { color: "#92e9d9", fontSize: 11, fontWeight: "700", letterSpacing: 1 },
  title: { color: "#f4f7ff", fontSize: 20, fontWeight: "700" },
  badge: { color: "#a8d5ff", borderColor: "#658cb3", borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 6, fontSize: 12, fontWeight: "700" },
  live: { color: "#ffd499", borderColor: "#ba884d" },
  ring: { alignSelf: "center", borderRadius: 140, borderWidth: 7, borderColor: "#6686a8", padding: 9, justifyContent: "center", backgroundColor: "#101e31" },
  activeRing: { borderColor: "#73e4c4" },
  inner: { flexGrow: 1, borderWidth: 1, borderColor: "#416477", borderRadius: 120, padding: 14, justifyContent: "center", alignItems: "center", gap: 7 },
  equity: { color: "#f4f7ff", fontSize: 24, fontWeight: "800", textAlign: "center", fontVariant: ["tabular-nums"] },
  smallEquity: { fontSize: 19 },
  status: { backgroundColor: "#111d2d", borderRadius: 14, borderWidth: 1, borderColor: "#34465e", padding: 12, gap: 5 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  stack: { flexDirection: "column" },
  metric: { flexGrow: 1, flexBasis: 100, backgroundColor: "#111d2d", borderRadius: 12, padding: 10, gap: 5 },
  label: { color: "#b5c3d6", fontSize: 12 },
  value: { color: "#f4f7ff", fontSize: 15, fontWeight: "700" },
  caption: { color: "#b5c3d6", fontSize: 12, lineHeight: 18 },
});
