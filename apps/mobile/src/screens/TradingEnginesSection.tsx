/**
 * Trading Engines section (mobile, §10) — three independent engine switches
 * with effective-status summaries AND full configuration parity (P1-3):
 * harvest windows (including 3 minutes), monetary/risk-adjusted/adaptive
 * targets, lot sizing, APG, recovery duration/capacity and concurrent
 * limits — the same field set as the web editor, with the same
 * optimistic-concurrency and settings-preservation contract.
 */
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from "react-native";
import { api } from "../lib/api";
import type {
  MobileEngineConfigInput,
  MobileEngineListPayload,
  MobileEngineStatusPayload,
} from "./trading-engines.logic";
import {
  CONCURRENT_LIMIT_OPTIONS,
  RECOVERY_CAPACITY_OPTIONS,
  RECOVERY_DURATION_OPTIONS,
  buildEngineConfigPayload,
  configInputFromPayload,
  engineAccountTypeFor,
  engineRowsFromPayloads,
  engineToggleA11yLabel,
  harvestWindowOptions,
  summarizeEngineConfig,
  summarizeEngineRow,
  switchDisabled,
  type MobileEngineCode,
  type MobileEngineRow,
} from "./trading-engines.logic";

interface ActiveConnectionLike {
  accountType?: string;
}

interface StoredConfigRow extends MobileEngineRow {
  config: Record<string, unknown> | null;
  revision: number;
}

export function TradingEnginesSection({
  activeConnection,
}: {
  activeConnection: ActiveConnectionLike | null | undefined;
}) {
  const [rows, setRows] = useState<StoredConfigRow[]>([]);
  const [busyEngine, setBusyEngine] = useState<MobileEngineCode | null>(null);
  const [editingEngine, setEditingEngine] = useState<MobileEngineCode | null>(null);
  const [draft, setDraft] = useState<MobileEngineConfigInput | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const accountType = engineAccountTypeFor(activeConnection);

  const load = useCallback(async () => {
    try {
      const [list, status] = (await Promise.all([
        api.request<unknown>("/trading/engines"),
        api.request<unknown>(`/trading/engines/status?accountType=${accountType}`),
      ])) as [MobileEngineListPayload, MobileEngineStatusPayload];
      const byCode = new Map((list?.engines ?? []).map((e) => [e.code, e]));
      setRows(
        engineRowsFromPayloads(list, status, accountType).map((row) => {
          const engine = byCode.get(row.code);
          return {
            ...row,
            config: (engine?.configs?.[accountType]?.config ?? null) as Record<string, unknown> | null,
            revision: engine?.configs?.[accountType]?.revision ?? 0,
          };
        }),
      );
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error && err.message ? err.message : "Trading engines unavailable");
    }
  }, [accountType]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = useCallback(
    async (row: StoredConfigRow, next: boolean) => {
      setBusyEngine(row.code);
      setSaveError(null);
      try {
        // Toggle-only write: config is ABSENT so the stored settings are
        // PRESERVED server-side; expectedRevision gives conflict detection.
        await api.request("/trading/engines", {
          method: "PUT",
          body: JSON.stringify({
            accountType,
            engine: row.code,
            enabled: next,
            expectedRevision: row.revision,
          }),
        });
        await load();
      } catch (err) {
        const message = err instanceof Error && err.message ? err.message : "Toggle failed";
        if (/409|conflict|concurrent/i.test(message)) {
          setSaveError("Settings changed elsewhere — refreshed to the latest values.");
          await load();
        } else {
          setSaveError(message);
        }
      } finally {
        setBusyEngine(null);
      }
    },
    [accountType, load],
  );

  const openEditor = useCallback((row: StoredConfigRow) => {
    setEditingEngine(row.code);
    setDraft(configInputFromPayload(row.code, row.config));
    setSaveError(null);
  }, []);

  const saveConfig = useCallback(
    async (row: StoredConfigRow, enabled: boolean) => {
      if (!draft) return;
      setBusyEngine(row.code);
      setSaveError(null);
      try {
        await api.request("/trading/engines", {
          method: "PUT",
          body: JSON.stringify({
            accountType,
            engine: row.code,
            enabled,
            expectedRevision: row.revision,
            config: buildEngineConfigPayload(draft),
          }),
        });
        setEditingEngine(null);
        setDraft(null);
        await load();
      } catch (err) {
        const message = err instanceof Error && err.message ? err.message : "Save failed";
        if (/409|conflict|concurrent/i.test(message)) {
          setSaveError("Settings changed elsewhere — refreshed to the latest values.");
          await load();
        } else {
          setSaveError(message);
        }
      } finally {
        setBusyEngine(null);
      }
    },
    [accountType, draft, load],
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
        entries while it keeps managing open positions.
      </Text>
      {loadError ? <Text style={{ fontSize: 12, color: "#b91c1c" }}>{loadError}</Text> : null}
      {saveError ? <Text style={{ fontSize: 12, color: "#b45309" }}>{saveError}</Text> : null}
      {rows.map((row) => (
        <View key={row.code} style={{ gap: 6 }}>
          <View
            accessible
            accessibilityLabel={`${row.displayName}: ${summarizeEngineRow(row)}`}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: "600" }}>{row.displayName}</Text>
              <Text style={{ fontSize: 12, opacity: 0.75 }}>{summarizeEngineRow(row)}</Text>
              {row.config ? (
                <Text style={{ fontSize: 11, opacity: 0.6 }}>
                  {summarizeEngineConfig(row.code, configInputFromPayload(row.code, row.config))}
                </Text>
              ) : null}
            </View>
            <Switch
              accessibilityLabel={engineToggleA11yLabel(row)}
              value={row.enabled}
              disabled={switchDisabled(busyEngine, row)}
              onValueChange={(next) => void toggle(row, next)}
            />
          </View>

          {editingEngine === row.code && draft ? (
            <View style={{ gap: 8, padding: 10, backgroundColor: "#f4f4f5", borderRadius: 8 }}>
              {harvestWindowOptions(row.code).length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={{ fontSize: 12, fontWeight: "600" }}>Harvest window</Text>
                  <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                    {harvestWindowOptions(row.code).map((sec) => (
                      <Pressable
                        key={sec}
                        onPress={() => setDraft({ ...draft, harvestWindowSeconds: sec })}
                        style={{
                          paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6,
                          backgroundColor: draft.harvestWindowSeconds === sec ? "#0f172a" : "#e4e4e7",
                        }}
                      >
                        <Text style={{ fontSize: 12, color: draft.harvestWindowSeconds === sec ? "#fff" : "#18181b" }}>
                          {sec >= 60 ? `${sec / 60} min` : `${sec} sec`}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 12, fontWeight: "600" }}>Net profit target</Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  {(["FIXED_MONETARY", "RISK_ADJUSTED", "ADAPTIVE"] as const).map((mode) => (
                    <Pressable
                      key={mode}
                      onPress={() => setDraft({ ...draft, profitTargetMode: mode })}
                      style={{
                        paddingVertical: 4, paddingHorizontal: 8, borderRadius: 6,
                        backgroundColor: draft.profitTargetMode === mode ? "#0f172a" : "#e4e4e7",
                      }}
                    >
                      <Text style={{ fontSize: 11, color: draft.profitTargetMode === mode ? "#fff" : "#18181b" }}>
                        {mode === "FIXED_MONETARY" ? "Monetary" : mode === "RISK_ADJUSTED" ? "Risk-based" : "Adaptive"}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                {draft.profitTargetMode === "FIXED_MONETARY" ? (
                  <TextInput
                    accessibilityLabel="Fixed net target"
                    keyboardType="decimal-pad"
                    value={draft.fixedNetTarget}
                    onChangeText={(v) => setDraft({ ...draft, fixedNetTarget: v })}
                    style={{ backgroundColor: "#fff", borderRadius: 6, padding: 6, fontSize: 12 }}
                  />
                ) : null}
                {draft.profitTargetMode === "RISK_ADJUSTED" ? (
                  <Text style={{ fontSize: 11, opacity: 0.7 }}>
                    Risk fraction: {draft.riskFraction.toFixed(1)}× stop distance
                  </Text>
                ) : null}
                {draft.profitTargetMode === "ADAPTIVE" ? (
                  <Text style={{ fontSize: 11, opacity: 0.7 }}>
                    Giveback multiple: {draft.adaptiveGivebackMultiple.toFixed(1)}×
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 12, fontWeight: "600" }}>Lot sizing</Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  {(["RISK_BASED", "FIXED_LOTS"] as const).map((pref) => (
                    <Pressable
                      key={pref}
                      onPress={() => setDraft({ ...draft, lotSizingPreference: pref })}
                      style={{
                        paddingVertical: 4, paddingHorizontal: 8, borderRadius: 6,
                        backgroundColor: draft.lotSizingPreference === pref ? "#0f172a" : "#e4e4e7",
                      }}
                    >
                      <Text style={{ fontSize: 11, color: draft.lotSizingPreference === pref ? "#fff" : "#18181b" }}>
                        {pref === "RISK_BASED" ? "Risk-based" : "Fixed lots"}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 12, fontWeight: "600" }}>Strategy-aware APG</Text>
                <Switch
                  accessibilityLabel="Strategy-aware APG"
                  value={draft.apgEnabled}
                  onValueChange={(v) => setDraft({ ...draft, apgEnabled: v })}
                />
              </View>

              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={{ fontSize: 12, fontWeight: "600" }}>Smart Recovery</Text>
                  <Switch
                    accessibilityLabel="Smart Recovery"
                    value={draft.recoveryEnabled}
                    onValueChange={(v) => setDraft({ ...draft, recoveryEnabled: v })}
                  />
                </View>
                {draft.recoveryEnabled ? (
                  <Text style={{ fontSize: 11, opacity: 0.7 }}>
                    Duration cap {draft.maxRecoverySeconds / 60} min · capacity {draft.maxConcurrentRecovery}
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 12, fontWeight: "600" }}>Engine concurrent-position limit</Text>
                <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                  {CONCURRENT_LIMIT_OPTIONS.map((n) => (
                    <Pressable
                      key={n}
                      onPress={() => setDraft({ ...draft, maxConcurrentPositions: n })}
                      style={{
                        paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6,
                        backgroundColor: draft.maxConcurrentPositions === n ? "#0f172a" : "#e4e4e7",
                      }}
                    >
                      <Text style={{ fontSize: 12, color: draft.maxConcurrentPositions === n ? "#fff" : "#18181b" }}>
                        {n}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>

              <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                <Pressable
                  onPress={() => { setEditingEngine(null); setDraft(null); }}
                  style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6, backgroundColor: "#e4e4e7" }}
                >
                  <Text style={{ fontSize: 12 }}>Cancel</Text>
                </Pressable>
                <Pressable
                  onPress={() => void saveConfig(row, row.enabled)}
                  disabled={busyEngine === row.code}
                  style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6, backgroundColor: "#0f172a" }}
                >
                  <Text style={{ fontSize: 12, color: "#fff" }}>
                    {busyEngine === row.code ? "Saving…" : "Save"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <Pressable
              onPress={() => openEditor(row)}
              accessibilityLabel={`Configure ${row.displayName}`}
              style={{ alignSelf: "flex-start", paddingVertical: 2 }}
            >
              <Text style={{ fontSize: 12, color: "#2563eb" }}>Configure…</Text>
            </Pressable>
          )}
        </View>
      ))}
    </View>
  );
}
