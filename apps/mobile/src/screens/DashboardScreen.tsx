import { useNativeTheme, useThemedStyles } from "../lib/use-native-theme";
import { themeColor } from "../lib/native-theme";
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import type { OnboardingStatus } from '@irexpro/types';
import { api } from '../lib/api';
import { readinessPresentation } from './dashboard-screen.logic';
import {
  ActionButton,
  Banner,
  Card,
  SectionHeader,
  StatusPill,
  palette,
} from '../components/ui';

export default function DashboardScreen({
  onOpenContactVerification,
  onOpenProfile,
  onOpenEligibility,
  onOpenBroker,
}: {
  onOpenContactVerification: () => void;
  onOpenProfile: () => void;
  onOpenEligibility: () => void;
  onOpenBroker: () => void;
}) {
  const styles = useThemedStyles(baseStyles);
  const theme = useNativeTheme();

  const { width } = useWindowDimensions();
  const compact = width < 390;
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null);
  const [brokerTransportConnected, setBrokerTransportConnected] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestSequence = useRef(0);
  const load = useCallback(async () => {
    const request = ++requestSequence.current;
    setLoading(true);
    const [onboardingResult, brokerResult] = await Promise.allSettled([
      api.getOnboardingStatus(),
      api.listBrokerConnections(),
    ]);

    if (request !== requestSequence.current) return;
    if (onboardingResult.status === 'fulfilled') {
      setOnboarding(onboardingResult.value);
      setError(null);
    } else {
      setOnboarding(null);
      setError(
        onboardingResult.reason instanceof Error
          ? onboardingResult.reason.message
          : 'Failed to load onboarding status',
      );
    }

    if (brokerResult.status === 'fulfilled') {
      setBrokerTransportConnected(
        brokerResult.value.some((connection) => connection.status === 'CONNECTED'),
      );
    } else {
      setBrokerTransportConnected(null);
    }

    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void load();
    return () => { requestSequence.current += 1; };
  }, [load]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void load();
  }, [load]);

  const effectiveBrokerConnected = brokerTransportConnected === true;
  const readiness = readinessPresentation(
    onboarding?.canStartTrading, onboarding?.brokerConnected, brokerTransportConnected, loading,
  );

  const brokerReadinessMismatch =
    !loading && onboarding !== null &&
    brokerTransportConnected !== null &&
    onboarding.brokerConnected !== brokerTransportConnected;

  const nextAction = useMemo(() => {
    if (!onboarding) return null;
    if (onboarding.nextStep === 'PROFILE') {
      return { label: 'Complete trader profile', action: onOpenProfile };
    }
    if (onboarding.nextStep === 'ELIGIBILITY') {
      return { label: 'Complete eligibility', action: onOpenEligibility };
    }
    if (onboarding.nextStep === 'BROKER_CONNECTION') {
      return {
        label: effectiveBrokerConnected
          ? 'Review broker readiness'
          : brokerTransportConnected === null ? 'Review broker connection' : 'Connect broker',
        action: onOpenBroker,
      };
    }
    return null;
  }, [brokerTransportConnected, effectiveBrokerConnected, onOpenBroker, onOpenEligibility, onOpenProfile, onboarding]);

  const completedSteps = onboarding
    ? [
        onboarding.profileCompleted,
        onboarding.eligibilityCompleted,
        effectiveBrokerConnected,
      ].filter(Boolean).length
    : 0;

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.container}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={themeColor(palette.accent, "text", theme)}
          colors={([palette.accent]).map(color => themeColor(color, "text", theme))}
          progressBackgroundColor={themeColor(palette.card, "background", theme)}
        />
      }
    >
      <View style={styles.hero}>
        <View style={styles.heroGlow} />
        <Text style={styles.eyebrow}>IREXPRO · MOBILE</Text>
        <Text accessibilityRole="header" style={styles.title}>Dashboard</Text>
        <Text style={styles.subtitle}>
          Your account and broker setup.
        </Text>

        <View style={styles.heroStats}>
          <View style={styles.heroStat}>
            <Text style={styles.heroStatValue}>{loading || !onboarding || brokerTransportConnected === null ? '—' : `${completedSteps}/3`}</Text>
            <Text style={styles.heroStatLabel}>Setup steps</Text>
          </View>
          <View style={styles.heroDivider} />
          <View style={styles.heroStat}>
            <Text
              style={[
                styles.heroStatValue,
                readiness.label === 'READY'
                  ? styles.heroStatReady
                  : styles.heroStatPending,
              ]}
            >
              {readiness.label.replaceAll('_', ' ')}
            </Text>
            <Text style={styles.heroStatLabel}>Trading gate</Text>
          </View>
        </View>
      </View>

      {error ? <Banner variant="error">{error}</Banner> : null}

      {!loading && brokerTransportConnected === null ? (
        <Banner variant="info">Broker status unavailable. Refresh to check again.</Banner>
      ) : null}

      {brokerReadinessMismatch ? (
        <Banner variant="info">
          {brokerTransportConnected
            ? 'Broker status and account readiness differ. Review the broker connection.'
            : 'The broker list does not confirm the reported connection. Refresh to review.'}
        </Banner>
      ) : null}

      <Card style={styles.readinessCard}>
        <View
          style={[
            styles.readinessHeader,
            compact && styles.readinessHeaderCompact,
          ]}
        >
          <View style={styles.readinessHeaderCopy}>
            <Text accessibilityRole="header" style={styles.readinessTitle}>AI trading readiness</Text>
            <Text style={styles.readinessDescription}>
              Server-verified account status.
            </Text>
          </View>
          <View
            style={[
              styles.readinessStatusSlot,
              compact && styles.readinessStatusSlotCompact,
            ]}
          >
            <StatusPill
              status={readiness.label}
              tone={readiness.tone}
            />
          </View>
        </View>

        {loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator color={themeColor(palette.accent, "text", theme)} />
            <Text style={styles.muted}>Checking readiness…</Text>
          </View>
        ) : onboarding ? (
          <>
            <ReadinessRow
              index="01"
              label="Trader profile"
              complete={onboarding.profileCompleted}
              compact={compact}
            />
            <ReadinessRow
              index="02"
              label="Eligibility & disclosures"
              complete={onboarding.eligibilityCompleted}
              compact={compact}
            />
            <ReadinessRow
              index="03"
              label="Broker connection"
              complete={brokerTransportConnected}
              compact={compact}
            />
            <ReadinessRow
              index="04"
              label="Trading readiness"
              complete={readiness.label === 'UNVERIFIED' || readiness.label === 'REVIEW_REQUIRED' ? null : readiness.label === 'READY'}
              compact={compact}
              last
            />

            {nextAction ? (
              <ActionButton
                label={nextAction.label}
                onPress={nextAction.action}
              />
            ) : readiness.label === 'READY' ? (
              <View style={styles.readyPanel}>
                <Text style={styles.readyPanelTitle}>Setup gates complete</Text>
                <Text style={styles.readyCopy}>
                  Use the AI tab to manage server-approved AI Trading and view
                  live runtime status.
                </Text>
              </View>
            ) : (
              <ActionButton label="Refresh readiness" onPress={onRefresh} />
            )}
          </>
        ) : (
          <ActionButton label="Refresh readiness" onPress={onRefresh} />
        )}
      </Card>

      <SectionHeader
        title="Account setup"
        description="Contact verification, profile, eligibility and broker connection."
      />

      <View style={styles.actionGrid}>
        <QuickAction
          kicker="VERIFY"
          title="Contact verification"
          description="Verify your email or phone number."
          onPress={onOpenContactVerification}
        />
        <QuickAction
          kicker="IDENTITY"
          title="Trader profile"
          description="Personal details and account identity."
          onPress={onOpenProfile}
        />
        <QuickAction
          kicker="COMPLIANCE"
          title="Eligibility"
          description="Adult-age, KYC and disclosures."
          onPress={onOpenEligibility}
        />
        <QuickAction
          kicker="EXECUTION"
          title="Broker"
          description="Connect, verify or reconnect an account."
          onPress={onOpenBroker}
        />
      </View>

      <View style={styles.bottomSpacer} />
    </ScrollView>
  );
}

function ReadinessRow({
  index,
  label,
  complete,
  compact = false,
  last = false,
}: {
  index: string;
  label: string;
  complete: boolean | null;
  compact?: boolean;
  last?: boolean;
}) {
  const styles = useThemedStyles(baseStyles);

  return (
    <View
      style={[
        styles.statusRow,
        compact && styles.statusRowCompact,
        last && styles.statusRowLast,
      ]}
    >
      <View style={styles.statusLabelGroup}>
        <View style={[styles.stepDot, complete && styles.stepDotComplete]}>
          <Text style={[styles.stepDotText, complete && styles.stepDotTextComplete]}>
            {complete ? '✓' : index}
          </Text>
        </View>
        <Text style={styles.statusText}>{label}</Text>
      </View>
      <StatusPill
        status={complete === null ? 'UNVERIFIED' : complete ? 'COMPLETE' : 'PENDING'}
        tone={complete === null ? 'neutral' : complete ? 'positive' : 'warning'}
      />
    </View>
  );
}

function QuickAction({
  kicker,
  title,
  description,
  onPress,
}: {
  kicker: string;
  title: string;
  description: string;
  onPress: () => void;
}) {
  const styles = useThemedStyles(baseStyles);

  return (
    <View style={styles.quickCard}>
      <Text style={styles.quickKicker}>{kicker}</Text>
      <Text style={styles.quickTitle}>{title}</Text>
      <Text style={styles.quickDescription}>{description}</Text>
      <ActionButton label={`Open ${title.toLowerCase()}`} secondary onPress={onPress} />
    </View>
  );
}

const baseStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg },
  container: {
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 26,
  },
  hero: {
    overflow: 'hidden',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#1f6f69',
    backgroundColor: '#0d1d27',
    padding: 16,
    marginBottom: 12,
  },
  heroGlow: {
    position: 'absolute',
    width: 150,
    height: 150,
    borderRadius: 75,
    backgroundColor: '#123e42',
    opacity: 0.7,
    top: -65,
    right: -45,
  },
  eyebrow: {
    color: '#5eead4',
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 1.4,
  },
  title: {
    fontSize: 23,
    fontWeight: '900',
    color: palette.text,
    marginTop: 8,
    maxWidth: 300,
  },
  subtitle: {
    color: palette.bodySoft,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 7,
    maxWidth: 330,
  },
  heroStats: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 14,
    backgroundColor: 'rgba(4, 15, 22, 0.55)',
    marginTop: 18,
    padding: 12,
  },
  heroStat: { flex: 1, gap: 3 },
  heroStatValue: { color: palette.text, fontSize: 17, fontWeight: '900' },
  heroStatReady: { color: '#5eead4' },
  heroStatPending: { color: '#fde68a' },
  heroStatLabel: { color: palette.helper, fontSize: 10, fontWeight: '700' },
  heroDivider: { width: 1, backgroundColor: '#22404a', marginHorizontal: 14 },
  readinessCard: { marginTop: 2 },
  readinessHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 4,
  },
  readinessHeaderCompact: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 10,
  },
  readinessHeaderCopy: {
    flex: 1,
    minWidth: 0,
  },
  readinessTitle: {
    color: palette.text,
    fontSize: 17,
    fontWeight: '800',
    lineHeight: 22,
  },
  readinessDescription: {
    color: palette.muted,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 5,
  },
  readinessStatusSlot: {
    minHeight: 28,
    minWidth: 102,
    alignItems: 'flex-end',
    justifyContent: 'flex-start',
    flexShrink: 0,
  },
  readinessStatusSlotCompact: {
    alignItems: 'flex-start',
    minWidth: 0,
  },
  loadingRow: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
    marginTop: 16,
  },
  muted: { color: palette.muted, fontSize: 13 },
  statusRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: palette.cardBorder,
  },
  statusRowCompact: {
    alignItems: 'flex-start',
    flexWrap: 'wrap',
    rowGap: 8,
  },
  statusRowLast: { borderBottomWidth: 0 },
  statusLabelGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  stepDot: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.inputBorder,
    backgroundColor: palette.input,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepDotComplete: {
    borderColor: palette.success.border,
    backgroundColor: palette.success.background,
  },
  stepDotText: { color: palette.muted, fontSize: 9, fontWeight: '900' },
  stepDotTextComplete: { color: '#5eead4', fontSize: 13 },
  statusText: {
    color: palette.body,
    fontSize: 13,
    fontWeight: '700',
    flexShrink: 1,
    minWidth: 0,
    lineHeight: 18,
  },
  readyPanel: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: palette.success.border,
    backgroundColor: palette.success.background,
    padding: 12,
    marginTop: 12,
  },
  readyPanelTitle: { color: '#5eead4', fontSize: 12, fontWeight: '900' },
  readyCopy: {
    color: palette.success.text,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 3,
  },
  actionGrid: { gap: 10, marginTop: 12 },
  quickCard: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.cardBorder,
    backgroundColor: palette.card,
    padding: 15,
  },
  quickKicker: {
    color: palette.accent,
    fontSize: 9,
    fontWeight: '900',
    letterSpacing: 1,
  },
  quickTitle: { color: palette.text, fontSize: 16, fontWeight: '800', marginTop: 5 },
  quickDescription: {
    color: palette.muted,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 3,
  },
  bottomSpacer: { height: 12 },
});
