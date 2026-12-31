/**
 * Trading Engines section (mobile, §10) — three independent engine switches
 * with effective-status summaries. Preference writes only; the full
 * configuration surface lives on the web app.
 */
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Switch, Text, View } from "react-native";
import { api } from "../lib/api";
import type {
  MobileEngineListPayload,
  MobileEngineStatusPayload,
} from "./trading-engines.logic";
import {
  engineAccountTypeFor,
  engineRowsFromPayloads,
  engineToggleA11yLabel,
  summarizeEngineRow,
  switchDisabled,
  type MobileEngineCode,
  type MobileEngineRow,
} from "./trading-engines.logic";

interface ActiveConnectionLike {
  accountType?: string;
}

export function TradingEnginesSection({
  activeConnection,
}: {
  activeConnection: ActiveConnectionLike | null | undefined;
}) {
  const [rows, setRows] = useState<MobileEngineRow[]>([]);
  const [busyEngine, setBusyEngine] = useState<MobileEngineCode | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const accountType = engineAccountTypeFor(activeConnection);

  const load = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([
        api.request<unknown>("/trading/engines"),
        api.request<unknown>(`/trading/engines/status?accountType=${accountType}`),
      ]) as [MobileEngineListPayload, MobileEngineStatusPayload];
      setRows(engineRowsFromPayloads(list, status, accountType));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error && err.message ? err.message : "Trading engines unavailable");
    }
  }, [accountType]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = useCallback(
    async (row: MobileEngineRow, next: boolean) => {
      setBusyEngine(row.code);
      try {
        await api.request("/trading/engines", {
          method: "PUT",
          body: JSON.stringify({ accountType, engine: row.code, enabled: next }),
        });
        await load();
      } catch (err) {
        setLoadError(err instanceof Error && err.message ? err.message : "Toggle failed");
      } finally {
        setBusyEngine(null);
      }
    },
    [accountType, load],
  );

  if (rows.length === 0 && !loadError) {
    return (
      <View style={{ padding: 12 }}>
        <ActivityIndicator />
      </View>
    );
  }

  return (
    <View style={{ padding: 12, gap: 10 }}>
      <Text style={{ fontWeight: "600", fontSize: 15 }}>
        Trading Engines ({accountType})
      </Text>
      <Text style={{ fontSize: 12, opacity: 0.75 }}>
        Enable any combination — engines run concurrently. Disabling an engine stops its new
        entries while it keeps managing open positions. Full configuration is on the web app.
      </Text>
      {loadError ? <Text style={{ fontSize: 12, color: "#b91c1c" }}>{loadError}</Text> : null}
      {rows.map((row) => (
        <View
          key={row.code}
          accessible
          accessibilityLabel={`${row.displayName}: ${summarizeEngineRow(row)}`}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}
        >
          <View style={{ flex: 1 }}>
            <Text style={{ fontWeight: "600" }}>{row.displayName}</Text>
            <Text style={{ fontSize: 12, opacity: 0.75 }}>{summarizeEngineRow(row)}</Text>
          </View>
          <Switch
            accessibilityLabel={engineToggleA11yLabel(row)}
            value={row.enabled}
            disabled={switchDisabled(busyEngine, row)}
            onValueChange={(next) => void toggle(row, next)}
          />
        </View>
      ))}
    </View>
  );
}
