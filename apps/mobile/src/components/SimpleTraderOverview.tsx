import { useThemedStyles } from "../lib/use-native-theme";
import { StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { simpleTraderOverview } from "../screens/simple-trader-overview.logic";

import { capitalColumns, projectAccountSnapshot } from "../screens/trade-web-parity.logic";

type Props = Parameters<typeof simpleTraderOverview>[0] & {
  financials: ReturnType<typeof projectAccountSnapshot>;
  refreshing: boolean;
};

function money(value: string | null | undefined, currency: string | undefined) {
  return value == null || !currency ? "Unavailable" : value + " " + currency;
}

/** Native, account-scoped presentation only. Existing controls remain separate. */
export function SimpleTraderOverview(props: Props) {
  const styles = useThemedStyles(baseStyles);

  const result = simpleTraderOverview(props);
  const { allocation } = result;
  const { width, fontScale } = useWindowDimensions();
  const ring = Math.max(120, Math.min(250, width - 100));
  const columns = capitalColumns(width, fontScale);
  const compact = columns === 1;
  const { financials } = props;
  const values = [
    ["Realized net P&L · 24h", money(financials.realised, financials.currency ?? undefined)],
    ["Open net P&L · now", money(financials.open, financials.currency ?? undefined)],
    ["Open positions", financials.count == null ? "Unavailable" : String(financials.count)],
    ["Position feed", financials.rows ? "Current" : props.refreshing ? "Checking" : "Unavailable"],
  ];
  return (
    <View style={styles.card} testID="native-simple-trader-overview">
      <View style={styles.header}>
        <View style={styles.copy}>
          <Text style={styles.kicker}>✧ iRexPro · AI ACCOUNT OVERVIEW</Text>
          <Text accessibilityRole="header" style={styles.title}>
            {props.broker?.displayName || props.broker?.brokerName || "No account selected"}
          </Text>
        </View>
        <Text style={[styles.badge, result.environment === "LIVE" && styles.live]}>
          {result.environment}
        </Text>
      </View>
      <View style={styles.status}>
        <Text style={styles.label}>Broker equity</Text>
        <Text style={styles.equity} accessibilityLabel="Broker equity">{money(allocation?.brokerEquity, allocation?.accountCurrency)}</Text>
        <Text style={styles.caption}>Selected account · broker-reported</Text>
      </View>
      <View style={[styles.ring, { width: ring, minHeight: ring }, result.active && styles.activeRing]}>
        <View style={styles.inner}>
          <Text style={styles.label}>Combined net P&L</Text>
          <Text testID="native-simple-combined-pnl" style={[styles.equity, compact && styles.smallEquity]}>
            {money(financials.combined, financials.currency ?? undefined)}
          </Text>
          <Text style={styles.label}>{financials.combined == null ? "Waiting for verified account values" : "Realized 24h + open now"}</Text>
        </View>
      </View>
      <View style={styles.grid}>
        {values.map(([label, value]) => (
          <View key={label} style={styles.metric}>
            <Text style={styles.label}>{label}</Text>
            <Text style={styles.value}>{value}</Text>
          </View>
        ))}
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
      {allocation?.hasAllocation && (
        <View style={styles.capital}>
          <Text accessibilityRole="header" style={styles.value}>AI capital allocation</Text>
          {Array.from({ length: Math.ceil(3 / columns) }, (_, row) => (
            <View key={row} style={styles.capitalRow}>
              {([
                ["Allocated", allocation.allocatedCapital],
                ["Committed", allocation.committedCapital],
                ["Available", allocation.availableCapital],
              ] as const).slice(row * columns, (row + 1) * columns).map(([label, value]) => (
                <View key={label} style={[styles.metric, styles.capitalMetric]}>
                  <Text style={styles.label}>{label}</Text>
                  <Text style={styles.value}>{money(value, allocation.accountCurrency)}</Text>
                </View>
              ))}
              {row === 1 && columns === 2 && <View style={styles.capitalSpacer} />}
            </View>
          ))}
          <Text style={styles.caption}>Committed capital is margin reserved across AI trades, not a realized loss.</Text>
        </View>
      )}
      <View style={styles.status} testID="native-simple-open-positions">
        <Text accessibilityRole="header" style={styles.value}>Open positions</Text>
        {financials.rows == null ? (
          <Text style={styles.caption}>{props.refreshing ? "Checking open positions…" : "Open positions could not be verified."}</Text>
        ) : financials.rows.length === 0 ? (
          <Text style={styles.caption}>No tracked open positions.</Text>
        ) : financials.rows.map(position => (
          <View key={position.id} style={styles.position}>
            <Text style={styles.value}>{position.direction} {position.instrument}</Text>
            <Text style={styles.caption}>{position.lotSize} lots · {position.status === "OPEN" ? "Open" : "Reconciliation pending"}</Text>
            <Text style={styles.caption}>{position.markIsStale ? "Last known mark · " : ""}{money(position.unrealisedPnl, position.accountCurrency ?? undefined)}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const baseStyles = StyleSheet.create({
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
  equity: { color: "#f4f7ff", fontSize: 24, fontWeight: "800", fontVariant: ["tabular-nums"] },
  smallEquity: { fontSize: 19 },
  status: { backgroundColor: "#111d2d", borderRadius: 14, borderWidth: 1, borderColor: "#34465e", padding: 12, gap: 5 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  capital: { backgroundColor: "#111d2d", borderRadius: 14, borderWidth: 1, borderColor: "#34465e", padding: 12, gap: 10 },
  capitalRow: { flexDirection: "row", gap: 10 },
  capitalMetric: { flex: 1, flexBasis: 0, minWidth: 0, backgroundColor: "#142338", borderWidth: 1, borderColor: "#34465e" },
  capitalSpacer: { flex: 1, flexBasis: 0, paddingHorizontal: 11 },
  position: { borderTopWidth: 1, borderColor: "#34465e", paddingTop: 8, marginTop: 4, gap: 4 },
  metric: { flexGrow: 1, flexBasis: 100, backgroundColor: "#111d2d", borderRadius: 12, padding: 10, gap: 5 },
  label: { color: "#b5c3d6", fontSize: 12 },
  value: { color: "#f4f7ff", fontSize: 15, fontWeight: "700" },
  caption: { color: "#b5c3d6", fontSize: 12, lineHeight: 18 },
});
