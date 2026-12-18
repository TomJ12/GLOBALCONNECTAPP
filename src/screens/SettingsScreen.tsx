import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { FileText, LogOut } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { getAuthClient, isMockBackend, resetSampleData } from '@/api';
import { toProviderError } from '@/api/errors';
import { FORCED_ERRORS, FORCED_ERROR_LABELS, type ForcedError } from '@/api/mockControls';
import { AppearanceCard } from '@/components/AppearanceCard';
import { AppText } from '@/components/AppText';
import { DetailRow, IconCircle, ListRow } from '@/components/Bits';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { DeviceSignInCard } from '@/components/DeviceSignInCard';
import { ChipGroup } from '@/components/Controls';
import { Header } from '@/components/Header';
import { Screen } from '@/components/Screen';
import { InlineMessage } from '@/components/StateViews';
import { APP_NAME } from '@/config/app';
import { disclosures } from '@/config/disclosures';
import { forgetEnrolment, readEnrolment } from '@/device/deviceSignIn';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { confirmAction } from '@/lib/confirmAction';
import { useDevSettings } from '@/state/devSettings';
import { useSession } from '@/state/session';
import { showToast } from '@/state/toast';
import { radii, spacing, useColors, useThemedStyles, type Palette } from '@/theme';

const LATENCIES = [0, 350, 1500, 5000];
const FAILURE_RATES = [0, 0.1, 0.5, 1];
const QUOTE_TTLS = [5, 10, 30, 120];

function withCurrent(values: number[], current: number): number[] {
  return values.includes(current) ? values : [...values, current].sort((a, b) => a - b);
}

function DeveloperPanel() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const controls = useDevSettings((state) => state.controls);
  const setControls = useDevSettings((state) => state.setControls);
  const resetControls = useDevSettings((state) => state.resetControls);
  const queryClient = useQueryClient();

  return (
    <View style={styles.devPanel} testID="developer-panel">
      <AppText variant="title" accessibilityRole="header">
        Developer panel
      </AppText>
      <AppText variant="caption" tone="muted">
        Controls for the sample backend. Not for customers: remove or hide this panel before release.
      </AppText>

      <View style={styles.control}>
        <AppText variant="label">Response delay</AppText>
        <ChipGroup
          accessibilityLabel="Response delay"
          value={controls.latencyMs}
          onChange={(latencyMs) => setControls({ latencyMs })}
          options={withCurrent(LATENCIES, controls.latencyMs).map((ms) => ({ value: ms, label: ms === 0 ? 'None' : `${ms} ms` }))}
        />
      </View>

      <View style={styles.control}>
        <AppText variant="label">Random failures</AppText>
        <ChipGroup
          accessibilityLabel="Random failure rate"
          value={controls.failureRate}
          onChange={(failureRate) => setControls({ failureRate })}
          options={withCurrent(FAILURE_RATES, controls.failureRate).map((rate) => ({ value: rate, label: rate === 0 ? 'Off' : `${Math.round(rate * 100)}%` }))}
        />
      </View>

      <View style={styles.control}>
        <AppText variant="label">Force every request to fail with</AppText>
        <ChipGroup<ForcedError>
          accessibilityLabel="Forced error"
          value={controls.forcedError}
          onChange={(forcedError) => setControls({ forcedError })}
          options={FORCED_ERRORS.map((value) => ({ value, label: FORCED_ERROR_LABELS[value] }))}
        />
      </View>

      <View style={styles.control}>
        <AppText variant="label">Quote hold time</AppText>
        <ChipGroup
          accessibilityLabel="Quote hold time"
          value={controls.quoteTtlSeconds}
          onChange={(quoteTtlSeconds) => setControls({ quoteTtlSeconds })}
          options={withCurrent(QUOTE_TTLS, controls.quoteTtlSeconds).map((seconds) => ({ value: seconds, label: `${seconds} s` }))}
        />
      </View>

      <View style={styles.switchRow}>
        <AppText variant="label" style={styles.grow}>
          Simulate being offline
        </AppText>
        <Switch
          accessibilityLabel="Simulate being offline"
          value={controls.offline}
          onValueChange={(offline) => setControls({ offline })}
          trackColor={{ true: colors.primary, false: colors.disabledBg }}
          testID="dev-offline-switch"
        />
      </View>

      <View style={styles.switchRow}>
        <AppText variant="label" style={styles.grow}>
          Fail only requests that change something
        </AppText>
        <Switch
          accessibilityLabel="Fail only requests that change something"
          accessibilityHint="Reads keep working, so outcome checks are not failed by the same switch"
          value={controls.failWritesOnly}
          onValueChange={(failWritesOnly) => setControls({ failWritesOnly })}
          trackColor={{ true: colors.primary, false: colors.disabledBg }}
          testID="dev-writes-only-switch"
        />
      </View>

      <Button
        variant="secondary"
        label="Reset sample data"
        onPress={() => {
          resetSampleData();
          void queryClient.invalidateQueries();
          showToast('Sample data reset');
        }}
      />
      <Button variant="ghost" label="Reset these controls" onPress={resetControls} />
    </View>
  );
}

export function SettingsScreen() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const session = useSession((state) => state.session);
  const signOut = useSession((state) => state.signOut);

  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  const leave = useSingleFlight(async () => {
    await signOut();
    router.replace('/sign-in');
  });

  const [everywhereError, setEverywhereError] = useState<string | null>(null);
  /** Every session, on every device, and biometric sign-in on every phone. It takes the authenticator code (never a phone's check). */
  const leaveEverywhere = useSingleFlight(async () => {
    const everywhere = getAuthClient().signOutEverywhere;
    if (!everywhere || !session) return;
    setEverywhereError(null);
    const confirmed = await confirmAction({
      title: 'Sign out everywhere?',
      message: 'You will be signed out on every device, this one included, and signing in with a phone’s own check is turned off on every phone. Your password and authenticator code are not changed.',
      confirmLabel: 'Sign out everywhere',
      tone: 'danger',
      stepUp: { action: 'account.sign_out_everywhere', payload: {} },
    });
    if (!confirmed) return;
    try {
      await everywhere();
    } catch (caught) {
      // Not done: still signed in, here and elsewhere.
      setEverywhereError(toProviderError(caught).userMessage);
      return;
    }
    // The backend has removed this phone with the rest: its key and its registration go too.
    if ((await readEnrolment())?.userId === session.user.id) await forgetEnrolment();
    await signOut();
    router.replace('/sign-in');
  });

  return (
    <Screen header={<Header title="Profile and settings" leading="close" onLeadingPress={close} />}>
      {session ? (
        <>
          <Card padded={false}>
            <DetailRow label="Signed in as" value={session.user.email || session.user.displayName} />
          </Card>
          <AppearanceCard />
          <View style={styles.section}>
            <AppText variant="title" accessibilityRole="header">
              Documents
            </AppText>
            <Card padded={false}>
              <ListRow
                leading={
                  <IconCircle tone="neutral">
                    <FileText color={colors.link} size={20} />
                  </IconCircle>
                }
                title="Statements"
                subtitle="Download by account and period"
                onPress={() => router.push('/statements')}
                accessibilityLabel="Statements. Download by account and period"
                showChevron
                testID="open-statements"
              />
            </Card>
          </View>
          <DeviceSignInCard />
          {getAuthClient().selfService ? <Button variant="secondary" label="Security: password, recovery codes, sessions" onPress={() => router.push('/security')} testID="open-security" /> : null}
          {getAuthClient().signOutEverywhere ? (
            <>
              {everywhereError ? <InlineMessage tone="danger">{everywhereError}</InlineMessage> : null}
              <Button variant="secondary" label="Sign out everywhere" onPress={leaveEverywhere.run} loading={leaveEverywhere.busy} testID="sign-out-everywhere" />
            </>
          ) : null}
          <Button
            variant="danger"
            label="Sign out"
            icon={<LogOut color={colors.danger} size={20} />}
            onPress={leave.run}
            loading={leave.busy}
            testID="sign-out"
          />
          <AppText variant="caption" tone="muted">
            Signing out leaves nothing in this app that can sign you back in by itself. You will need your password and a new code from your authenticator app or, on a phone you have turned it on for, that phone&apos;s own check.
          </AppText>
        </>
      ) : (
        <AppText tone="muted">You are signed out.</AppText>
      )}

      {isMockBackend() ? <DeveloperPanel /> : null}

      <AppText variant="caption" tone="muted">{`${APP_NAME}. ${disclosures.regulatoryFooter}`}</AppText>
    </Screen>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  devPanel: {
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radii.card,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.textMuted,
    backgroundColor: colors.card,
  },
  control: { gap: spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 44 },
  grow: { flex: 1 },
  section: { gap: spacing.sm },
});
