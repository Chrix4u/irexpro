import appConfig from "../../app.json";
import { useThemePreference } from "../lib/theme-preference";
import { useThemedStyles } from "../lib/use-native-theme";
import { useState } from "react";
import { Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { darkWorkspace as c, workspaceNavigation, type WorkspaceTab } from "../lib/native-workspace";

export function WorkspaceNavigation({ active, wide, open, onClose, onNavigate }: {
  active: WorkspaceTab;
  wide: boolean;
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: WorkspaceTab) => void;
}) {
  const s = useThemedStyles(baseStyles);

  const [linkFailed, setLinkFailed] = useState(false);
  const { preference, choose } = useThemePreference();
  const body = (
    <View style={[s.panel, wide && s.wide]} accessibilityLabel="Workspace navigation">
      <View style={s.header}>
        <View>
          <Text style={s.name}>iRexPro</Text>
          <Text style={s.group}>WORKSPACE</Text>
        </View>
        {!wide && <Pressable accessibilityRole="button" style={s.close} onPress={onClose}>
          <Text style={s.label}>Close menu</Text>
        </Pressable>}
      </View>
      <ScrollView style={s.scroll} contentContainerStyle={s.list}>
        {workspaceNavigation.map(group => (
          <View key={group.label} style={s.section}>
            <Text accessibilityRole="header" style={s.group}>{group.label.toUpperCase()}</Text>
            {group.items.map(item => {
              const selected = !!item.tab && item.tab === active;
              return (
                <Pressable key={item.label} accessibilityRole={item.href ? "link" : "button"}
                  accessibilityLabel={item.href ? item.label + ", opens on web" : item.label}
                  accessibilityState={{ selected }} style={[s.row, selected && s.active]}
                  onPress={() => {
                    setLinkFailed(false);
                    if (item.tab) { onNavigate(item.tab); onClose(); }
                    else if (item.href) void Linking.openURL("https://irexpro.lightworldtech.com" + item.href).catch(() => setLinkFailed(true));
                  }}>
                  <Text style={[s.label, selected && s.selected]}>{item.label}</Text>
                  {item.href && <Text style={s.web}>Web ↗</Text>}
                </Pressable>
              );
            })}
          </View>
        ))}
        <View style={s.section}>
          <Text accessibilityRole="header" style={s.group}>APPEARANCE</Text>
          {(["system", "light", "dark"] as const).map(mode => (
            <Pressable key={mode} accessibilityRole="radio" accessibilityState={{ checked: preference === mode }}
              style={[s.row, preference === mode && s.active]} onPress={() => choose(mode)}>
              <Text style={[s.label, preference === mode && s.selected]}>{mode === "system" ? "Follow device" : mode === "light" ? "Light mode" : "Dark mode"}</Text>
              {preference === mode && <Text style={s.selected}>✓</Text>}
            </Pressable>
          ))}
        </View>
        <Pressable accessibilityRole="button" accessibilityState={{ selected: active === "account" }}
          style={[s.row, active === "account" && s.active]}
          onPress={() => { onNavigate("account"); onClose(); }}>
          <Text style={s.label}>Account & sign out</Text>
        </Pressable>
        <Text style={s.web}>Version {appConfig.expo.version}{Platform.OS === "android" && process.env.EXPO_PUBLIC_ANDROID_UPDATE_CHANNEL === "github-qa" ? ` · QA build ${appConfig.expo.android.versionCode}` : ""}</Text>
        {linkFailed && <Text accessibilityRole="alert" style={s.error}>Could not open the browser.</Text>}
      </ScrollView>
    </View>
  );
  if (wide) return body;
  return (
    <Modal visible={open} animationType="slide" transparent onRequestClose={onClose}>
      <View style={s.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} />
        <SafeAreaView edges={["top", "bottom", "left"]} accessibilityViewIsModal style={s.drawer}>
          {body}
        </SafeAreaView>
      </View>
    </Modal>
  );
}
const baseStyles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "#00000099", flexDirection: "row" },
  drawer: { width: "88%", maxWidth: 365, backgroundColor: c.surface },
  panel: { flex: 1, backgroundColor: c.surface, borderRightWidth: 1, borderColor: c.border },
  wide: { flex: 0, width: 230 },
  scroll: { flex: 1 },
  header: { borderBottomWidth: 1, borderColor: c.border, padding: 16, gap: 6, flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center" },
  name: { color: c.text, fontSize: 22, fontWeight: "800" },
  group: { color: c.muted, fontSize: 11, fontWeight: "700", letterSpacing: 1 },
  list: { padding: 12, paddingBottom: 24, gap: 12 },
  section: { gap: 5 },
  row: { minHeight: 44, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 10, gap: 4, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  active: { backgroundColor: c.accentSurface },
  label: { color: c.text, fontSize: 14, fontWeight: "600", flexShrink: 1 },
  selected: { color: c.accent },
  web: { color: c.muted, fontSize: 11 },
  close: { minHeight: 44, justifyContent: "center", paddingHorizontal: 6 },
  error: { color: c.danger, fontSize: 13 },
});
