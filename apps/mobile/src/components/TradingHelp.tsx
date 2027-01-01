import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  tradingHelpTopics,
  type TradingHelpTopic,
} from "@irexpro/types/trading-help";
import { useThemedStyles } from "../lib/use-native-theme";

export function TradingHelp({
  topic,
  title,
  compact = false,
}: {
  topic: TradingHelpTopic;
  title?: string;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const s = useThemedStyles(styles);
  const [label, description] = tradingHelpTopics[topic];
  return (
    <View style={s.wrap}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={compact ? s.small : s.heading}>
          {title ?? label}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Explain " + label}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={s.trigger}
        >
          <Text style={s.symbol}>ⓘ</Text>
        </Pressable>
      </View>
      {expanded && <Text style={s.note}>{description}</Text>}
    </View>
  );
}
const styles = StyleSheet.create({
  wrap: { gap: 4, flexShrink: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 5 },
  heading: { fontSize: 18, fontWeight: "800", color: "#f4f7ff", flexShrink: 1 },
  small: { fontSize: 12, fontWeight: "800", color: "#9aa7c7", flexShrink: 1 },
  trigger: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
  },
  symbol: { color: "#5eead4", fontSize: 23, fontWeight: "700" },
  note: {
    backgroundColor: "#142338",
    color: "#cbd5e1",
    padding: 12,
    borderRadius: 12,
    fontSize: 13,
    lineHeight: 20,
  },
});
