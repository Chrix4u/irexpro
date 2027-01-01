import { useNativeTheme, useThemedStyles } from "../lib/use-native-theme";
import { themeColor } from "../lib/native-theme";
import { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { BrokerConnectionView } from '@irexpro/types';
import type { ClosedTradeReportView } from '@irexpro/types/execution';
import { api } from '../lib/api';
import { execution } from '../lib/execution';
import { darkWorkspace as palette } from '../lib/native-workspace';
import { closeReasons, emptyReportFilters, reportQuery, type ReportFilters } from './reports-screen.logic';

const brokerLabel = (b: BrokerConnectionView) => (b.displayName?.trim() || b.brokerName) + ' · ' + b.accountType;
const label = (value: string) => value.toLowerCase().replaceAll('_', ' ');
const money = (value: string | null, currency: string | null) => value != null && currency ? value + ' ' + currency : 'Unavailable';

export default function ReportsScreen() {
  const styles = useThemedStyles(baseStyles);
  const theme = useNativeTheme();

  const [brokers, setBrokers] = useState<BrokerConnectionView[] | null>(null);
  const [webError, setWebError] = useState(false);
  const [brokerError, setBrokerError] = useState(false);
  const [brokerId, setBrokerId] = useState('');
  const [chooser, setChooser] = useState<'broker' | 'reason' | null>(null);
  const [draft, setDraft] = useState<ReportFilters>(emptyReportFilters);
  const [filters, setFilters] = useState<ReportFilters>(emptyReportFilters);
  const [invalid, setInvalid] = useState(false);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [brokerRefresh, setBrokerRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; report?: ClosedTradeReportView } | null>(null);
  const broker = brokers?.find(item => item.id === brokerId);
  const key = JSON.stringify([broker?.id, filters, page, refresh]);
  const current = result?.key === key ? result : null;
  const report = current?.report;

  useEffect(() => {
    let active = true;
    setBrokerError(false);
    void api.listBrokerConnections().then(next => {
      if (!active) return;
      setBrokers(next);
      setBrokerId(id => next.some(item => item.id === id) ? id : next[0]?.id ?? '');
    }).catch(() => { if (active) setBrokerError(true); });
    return () => { active = false; };
  }, [brokerRefresh]);

  useEffect(() => {
    if (!broker) return;
    const query = reportQuery(broker.id, page, filters);
    if (!query) return;
    let active = true;
    void execution.getClosedTradeReport(query).then(next => {
      if (!next?.summary || !Array.isArray(next.trades) || !Number.isSafeInteger(next.totalPages)) throw Error('Invalid report');
      if (active) setResult({ key, report: next });
    }).catch(() => { if (active) setResult({ key }); });
    return () => { active = false; };
  }, [broker, filters, key, page]);

  const apply = () => {
    if (!reportQuery(brokerId, 1, draft)) { setInvalid(true); return; }
    setInvalid(false);
    setPage(1);
    setFilters(draft);
    setRefresh(n => n + 1);
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text accessibilityRole="header" style={styles.title}>Reports</Text>
      <Text style={styles.muted}>Closed trade history · broker-scoped and read-only</Text>
      <Button title="Open full Reports on web" onPress={() => {
        setWebError(false);
        void Linking.openURL("https://irexpro.lightworldtech.com/trade/history").catch(() => setWebError(true));
      }} />
      {webError && <Text accessibilityRole="alert" style={styles.alert}>Couldn’t open the browser.</Text>}
      {brokerError ? <Panel><Text style={styles.copy}>Couldn’t load broker accounts.</Text>
        <Button title="Retry accounts" onPress={() => setBrokerRefresh(n => n + 1)} /></Panel>
        : brokers === null ? <ActivityIndicator color={themeColor("#67e8d5", "text", theme)} />
        : brokers.length === 0 ? <Panel><Text style={styles.copy}>Connect a broker to view its trades.</Text></Panel>
        : <Panel>
          <Text style={styles.header}>Filters</Text>
          <Button title={broker ? brokerLabel(broker) : 'Select broker account'} accessibilityLabel="Select broker account" onPress={() => setChooser('broker')} />
          <View style={styles.row}>
            <Field field="From (UTC)" value={draft.from} onChangeText={from => setDraft(d => ({ ...d, from }))} placeholder="YYYY-MM-DD" />
            <Field field="To (UTC)" value={draft.to} onChangeText={to => setDraft(d => ({ ...d, to }))} placeholder="YYYY-MM-DD" />
          </View>
          <Field field="Instrument" value={draft.instrument} onChangeText={instrument => setDraft(d => ({ ...d, instrument }))} placeholder="e.g. EURUSD" />
          <Text style={styles.muted}>Direction</Text>
          <View style={styles.row}>{(['', 'BUY', 'SELL'] as const).map(direction =>
            <Button key={direction} title={direction || 'All directions'} selected={draft.direction === direction} onPress={() => setDraft(d => ({ ...d, direction }))} />)}</View>
          <Text style={styles.muted}>Gross P&amp;L outcome</Text>
          <View style={styles.row}>{(['ALL', 'WIN', 'LOSS', 'FLAT'] as const).map(outcome =>
            <Button key={outcome} title={outcome} selected={draft.outcome === outcome} onPress={() => setDraft(d => ({ ...d, outcome }))} />)}</View>
          <Button title={draft.closeReason ? 'Close reason: ' + label(draft.closeReason) : 'All close reasons'} onPress={() => setChooser('reason')} />
          {invalid && <Text accessibilityRole="alert" style={styles.alert}>Check the instrument and use a valid UTC date range in YYYY-MM-DD.</Text>}
          <View style={styles.row}>
            <Button title="Apply filters" selected onPress={apply} />
            <Button title="Reset filters" onPress={() => { setDraft(emptyReportFilters); setFilters(emptyReportFilters); setInvalid(false); setPage(1); }} />
          </View>
        </Panel>}

      {broker && !current && <View accessibilityLiveRegion="polite"><ActivityIndicator color={themeColor("#67e8d5", "text", theme)} /><Text style={styles.muted}>Loading trade history…</Text></View>}
      {broker && current && !report && <Panel><Text accessibilityRole="alert" style={styles.copy}>Trade history couldn’t be verified.</Text>
        <Button title="Retry report" onPress={() => setRefresh(n => n + 1)} /></Panel>}
      {report && <>
        <Panel>
          <Text accessibilityRole="header" style={styles.header}>Trade summary</Text>
          <Text style={styles.copy}>{report.summary.totalTrades} closed · {report.summary.wins} wins · {report.summary.losses} losses</Text>
          {report.summary.unresolvedPnlCount === 0 && !report.summary.accountCurrency &&
            report.summary.currencyBreakdown?.map(currency => <Text key={currency.accountCurrency} style={styles.copy}>
              {currency.accountCurrency} net: {money(currency.netRealisedPnl, currency.accountCurrency)}
            </Text>)}
          {report.summary.unresolvedPnlCount > 0 ? <Text style={styles.alert}>{report.summary.unresolvedPnlCount} trades awaiting verified P&amp;L</Text>
            : <Text style={styles.copy}>Net realized P&amp;L: {report.total === 0 ? 'No trades' : money(report.summary.netRealisedPnl, report.summary.accountCurrency)}</Text>}
        </Panel>
        {report.trades.length === 0 && <Panel><Text style={styles.copy}>No closed trades match these filters.</Text></Panel>}
        {report.trades.map(trade => <Panel key={trade.id}>
          <Text style={styles.header}>{trade.instrument} · {trade.direction}</Text>
          <Text style={styles.copy}>{trade.lotSize} lots · {label(trade.status)}</Text>
          <Text style={styles.copy}>Realized P&amp;L: {money(trade.realisedPnl, trade.accountCurrency)}</Text>
          <Text style={styles.muted}>{trade.closeReason ? label(trade.closeReason) + ' · ' : ''}{trade.closedAt ? new Date(trade.closedAt).toLocaleString() : 'Close time unavailable'}</Text>
        </Panel>)}
        {report.totalPages > 1 && <View style={styles.row}>
          <Button title="Previous page" disabled={page <= 1} onPress={() => setPage(p => p - 1)} />
          <Text style={styles.copy}>Page {page} of {report.totalPages}</Text>
          <Button title="Next page" disabled={page >= report.totalPages} onPress={() => setPage(p => p + 1)} />
        </View>}
      </>}
      <Modal visible={chooser !== null} animationType="slide" onRequestClose={() => setChooser(null)}>
        <SafeAreaView style={styles.screen} accessibilityViewIsModal>
          <ScrollView contentContainerStyle={styles.content}>
            <Text accessibilityRole="header" style={styles.title}>{chooser === 'broker' ? 'Select broker account' : 'Close reason'}</Text>
            {chooser === 'broker' ? brokers?.map(item => <Button key={item.id} title={brokerLabel(item)} selected={item.id === brokerId}
              onPress={() => { setBrokerId(item.id); setPage(1); setChooser(null); }} />)
              : [undefined, ...closeReasons].map(reason => <Button key={reason ?? 'all'} title={reason ? label(reason) : 'All close reasons'}
                selected={draft.closeReason === reason} onPress={() => { setDraft(d => ({ ...d, closeReason: reason })); setChooser(null); }} />)}
            <Button title="Close" onPress={() => setChooser(null)} />
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </ScrollView>
  );
}

function Panel({ children }: { children: React.ReactNode }) {
  const styles = useThemedStyles(baseStyles);
 return <View style={styles.panel}>{children}</View>; }
function Button({ title, onPress, selected, disabled, accessibilityLabel }: {
  title: string; onPress: () => void; selected?: boolean; disabled?: boolean; accessibilityLabel?: string;
}) {
  const styles = useThemedStyles(baseStyles);

  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ selected, disabled }}
    disabled={disabled} onPress={onPress} style={[styles.button, selected && styles.selected, disabled && styles.disabled]}>
    <Text style={styles.copy}>{title}</Text>
  </Pressable>;
}
function Field({ field, ...props }: { field: string; value: string; placeholder: string; onChangeText: (text: string) => void }) {
  const styles = useThemedStyles(baseStyles);
  const theme = useNativeTheme();

  return <View style={styles.field}><Text style={styles.muted}>{field}</Text>
    <TextInput {...props} accessibilityLabel={field} placeholderTextColor={themeColor("#9aabc2", "text", theme)} autoCorrect={false} autoCapitalize="characters" maxLength={30} style={styles.input} /></View>;
}

const baseStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.page }, content: { padding: 16, gap: 12, paddingBottom: 24 },
  title: { color: palette.text, fontSize: 25, fontWeight: '800' },
  header: { color: palette.text, fontSize: 17, fontWeight: '700' },
  panel: { gap: 10, padding: 14, borderWidth: 1, borderColor: palette.border, backgroundColor: palette.surface, borderRadius: 14 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  field: { gap: 5, flexGrow: 1, minWidth: 122 },
  input: { color: palette.text, backgroundColor: palette.page, borderWidth: 1, borderColor: '#526781', borderRadius: 8, padding: 10, minHeight: 46 },
  copy: { color: palette.text, fontSize: 14 }, muted: { color: palette.muted, fontSize: 13 },
  alert: { color: palette.warning, fontSize: 14 }, button: { padding: 10, minHeight: 44, justifyContent: 'center', borderWidth: 1, borderColor: '#526781', borderRadius: 9, backgroundColor: palette.raised },
  selected: { backgroundColor: palette.accentSurface, borderColor: '#67e8d5' }, disabled: { opacity: 0.5 },
});
