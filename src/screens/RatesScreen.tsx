import { Big } from 'big.js';
import { useRouter } from 'expo-router';
import { Trash2 } from 'lucide-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, Switch, View } from 'react-native';

import type { RateAlert } from '@/alerts';
import { isMockBackend } from '@/api';
import type { ForwardContract } from '@/api/types';
import { AppText } from '@/components/AppText';
import { ListRow, Pill, ProgressBar, SampleDataPill, SectionHeader } from '@/components/Bits';
import { Card, Divider } from '@/components/Card';
import { Header } from '@/components/Header';
import { QueryState } from '@/components/QueryState';
import { RateFigure } from '@/components/RateFigure';
import { Screen } from '@/components/Screen';
import { SkeletonBlock, SkeletonList } from '@/components/Skeleton';
import { Sparkline } from '@/components/Sparkline';
import { EmptyState, InlineMessage } from '@/components/StateViews';
import { WATCHLIST_PAIRS } from '@/config/app';
import { disclosures } from '@/config/disclosures';
import {
  useAlerts,
  useForwardContracts,
  useRate,
  useRateHistory,
  useRemoveAlert,
  useSetAlertEnabled,
} from '@/hooks/queries';
import { formatDate } from '@/lib/dates';
import { formatIndicativeRate, formatMoney, formatRate } from '@/lib/money';
import { requestConfirmation } from '@/state/confirm';
import { sizes, spacing, useColors, useThemedStyles, type Palette } from '@/theme';
import { useCapabilities } from '@/state/session';

function RateRow({ base, quote }: { base: string; quote: string }) {
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const rate = useRate(base, quote);
  const history = useRateHistory(base, quote);
  const pair = `${base} / ${quote}`;

  // The customer's OWN rates, one for each direction: what they get selling the base currency, what they pay
  // buying it. (The in-app demo has one sample rate for both.) Each opens Convert set up for that trade.
  if (rate.data) {
    // Shown as the server gave them (it rounds indicative rates against the customer): never rounded again here.
    const sell = formatIndicativeRate(rate.data.rate);
    const buy = formatIndicativeRate(rate.data.buyRate ?? rate.data.rate);
    const side = (label: string, value: string, from: string, to: string, testID: string) => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}, your rate ${value} ${quote} per ${base}, indicative`}
        accessibilityHint={`Opens Convert with ${from} to ${to}`}
        onPress={() => router.push({ pathname: '/convert', params: { sell: from, buy: to } })}
        style={({ pressed }) => [styles.side, pressed ? styles.pressed : null]}
        testID={testID}
      >
        <AppText variant="caption" tone="muted">
          {label}
        </AppText>
        <RateFigure value={value} />
      </Pressable>
    );
    return (
      <View style={styles.rateRow}>
        <View style={styles.rateHead}>
          <View style={styles.grow}>
            <AppText variant="bodyStrong">{pair}</AppText>
            <AppText variant="caption" tone="muted">
              Your rate · Indicative
            </AppText>
          </View>
          {history.data ? <Sparkline points={history.data.points} /> : <View style={styles.sparkSpace} />}
        </View>
        <View style={styles.sides}>
          {side(`Sell ${base}`, sell, base, quote, `rate-${base}${quote}`)}
          {side(`Buy ${base}`, buy, quote, base, `rate-buy-${base}${quote}`)}
        </View>
      </View>
    );
  }

  let trailing;
  let spoken: string;
  if (rate.isError) {
    trailing = <Pill label="Unavailable" tone="warning" />;
    spoken = `${base} to ${quote}, rate unavailable`;
  } else if (rate.fetchStatus === 'paused') {
    trailing = <Pill label="Offline" tone="neutral" />;
    spoken = `${base} to ${quote}, offline`;
  } else {
    trailing = <SkeletonBlock width={64} height={18} />;
    spoken = `${base} to ${quote}, loading`;
  }

  return (
    <ListRow
      title={pair}
      onPress={
        rate.isError
          ? () => void rate.refetch()
          : () => router.push({ pathname: '/convert', params: { sell: base, buy: quote } })
      }
      accessibilityLabel={spoken}
      accessibilityHint={rate.isError ? 'Tries to load this rate again' : `Opens Convert with ${base} to ${quote}`}
      trailing={
        <View style={styles.rateTrailing}>
          {history.data ? <Sparkline points={history.data.points} /> : <View style={styles.sparkSpace} />}
          {trailing}
        </View>
      }
      showChevron={!rate.isError}
    />
  );
}

function AlertRow({ alert }: { alert: RateAlert }) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const setEnabled = useSetAlertEnabled();
  const remove = useRemoveAlert();
  const [error, setError] = useState<string | null>(null);
  const pair = `${alert.base} / ${alert.quote}`;
  // Selling the first currency: at the target or higher. Buying it: at the target or lower. Either way, "or better".
  const condition = `${alert.direction === 'above' ? `sell ${alert.base}` : `buy ${alert.base}`} at ${formatRate(alert.targetRate)} or better`;
  const busy = setEnabled.isPending || remove.isPending;

  const toggle = (enabled: boolean) => {
    setError(null);
    setEnabled.mutate({ id: alert.id, enabled }, { onError: (caught) => setError(caught instanceof Error ? caught.message : 'Could not update the alert.') });
  };
  const confirmRemove = async () => {
    const confirmed = await requestConfirmation({
      title: 'Delete this alert?',
      message: `${pair} ${condition}`,
      confirmLabel: 'Delete alert',
      cancelLabel: 'Keep alert',
      tone: 'danger',
    });
    if (!confirmed) return;
    setError(null);
    remove.mutate(alert.id, { onError: (caught) => setError(caught instanceof Error ? caught.message : 'Could not delete the alert.') });
  };

  return (
    <View style={styles.alertRow}>
      <View style={styles.alertMain}>
        <View style={styles.grow}>
          <AppText variant="bodyStrong">{`${pair} ${condition}`}</AppText>
          <AppText variant="caption" tone="muted">
            {alert.triggered ? `Reached ${formatIndicativeRate(alert.triggered.rate)} on ${formatDate(alert.triggered.at)}. Turn on to be told again.` : alert.enabled ? 'On' : 'Paused'}
          </AppText>
        </View>
        <Switch
          accessibilityLabel={`Alert: ${pair} ${condition}`}
          accessibilityHint={alert.enabled ? 'Pauses this alert' : 'Turns this alert on'}
          value={alert.enabled}
          onValueChange={toggle}
          disabled={busy}
          trackColor={{ true: colors.primary, false: colors.disabledBg }}
          testID={`alert-switch-${alert.id}`}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Delete alert: ${pair} ${condition}`}
          onPress={() => void confirmRemove()}
          disabled={busy}
          style={({ pressed }) => [styles.iconButton, pressed ? styles.pressed : null]}
          testID={`alert-delete-${alert.id}`}
        >
          <Trash2 color={colors.danger} size={20} />
        </Pressable>
      </View>
      {error ? <InlineMessage tone="danger">{error}</InlineMessage> : null}
    </View>
  );
}

/** Share of the contract drawn so far, as a number for the bar width only. */
function drawnFraction(forward: ForwardContract): number {
  const total = new Big(forward.buyAmount);
  if (total.lte(0)) return 0;
  return Number(new Big(forward.drawnAmount).div(total).toFixed(4));
}

function ForwardCard({ forward }: { forward: ForwardContract }) {
  const styles = useThemedStyles(makeStyles);
  const drawn = formatMoney(forward.drawnAmount, forward.buyCurrency);
  const remaining = formatMoney(forward.remainingAmount, forward.buyCurrency);
  const total = formatMoney(forward.buyAmount, forward.buyCurrency);
  return (
    <Card style={{ gap: spacing.sm }}>
      <AppText variant="title">{`Buy ${total} at ${formatRate(forward.rate)}`}</AppText>
      <AppText tone="muted">{`Settles ${formatDate(forward.settlementDate)}`}</AppText>
      <ProgressBar fraction={drawnFraction(forward)} accessibilityLabel={`${drawn} drawn down of ${total}`} />
      <View style={styles.forwardAmounts}>
        <AppText variant="label">{`${drawn} drawn down`}</AppText>
        <AppText variant="label" tone="muted">{`${remaining} remaining`}</AppText>
      </View>
    </Card>
  );
}

export function RatesScreen() {
  const router = useRouter();
  const alerts = useAlerts();
  const capabilities = useCapabilities();
  const forwards = useForwardContracts();

  return (
    <Screen
      edges={['top', 'left', 'right']}
      header={<Header title="Rates" leading="none" trailing={isMockBackend() ? <SampleDataPill /> : undefined} />}
      onRefresh={() => {
        void alerts.refetch();
        if (capabilities.forwardContracts) void forwards.refetch();
      }}
      refreshing={forwards.isRefetching}
    >
      <View style={{ gap: spacing.sm }}>
        <Card padded={false}>
          {WATCHLIST_PAIRS.map(([base, quote], index) => (
            <View key={`${base}${quote}`}>
              {index > 0 ? <Divider /> : null}
              <RateRow base={base} quote={quote} />
            </View>
          ))}
        </Card>
        <AppText variant="caption" tone="muted">
          {disclosures.rateSource}
        </AppText>
      </View>

      <View>
        <SectionHeader title="Rate alerts" action={{ label: 'New alert', onPress: () => router.push('/alerts/new') }} />
        <QueryState
          query={alerts}
          skeleton={<SkeletonList rows={2} label="Loading rate alerts" />}
          isEmpty={(data) => data.length === 0}
          empty={
            <EmptyState
              title="No rate alerts"
              body="Set a target rate for a currency pair."
              action={{ label: 'New alert', onPress: () => router.push('/alerts/new') }}
            />
          }
        >
          {(data) => (
            <View style={{ gap: spacing.sm }}>
              <Card padded={false}>
                {data.map((alert, index) => (
                  <View key={alert.id}>
                    {index > 0 ? <Divider /> : null}
                    <AlertRow alert={alert} />
                  </View>
                ))}
              </Card>
              <AppText variant="caption" tone="muted">
                {disclosures.alertDelivery}
              </AppText>
            </View>
          )}
        </QueryState>
      </View>

      {capabilities.forwardContracts ? (
        <View style={{ marginBottom: spacing.lg }}>
          <SectionHeader title="Forward contracts" />
          <QueryState
            query={forwards}
            skeleton={<SkeletonList rows={1} label="Loading forward contracts" />}
            isEmpty={(data) => data.length === 0}
            empty={<EmptyState title="No forward contracts" body="Forwards you book in Convert will appear here." />}
          >
            {(data) => (
              <View style={{ gap: spacing.md }}>
                {data.map((forward) => (
                  <ForwardCard key={forward.id} forward={forward} />
                ))}
              </View>
            )}
          </QueryState>
        </View>
      ) : null}
    </Screen>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  rateTrailing: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  rateRow: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.sm },
  rateHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  sides: { flexDirection: 'row', gap: spacing.md },
  side: { flex: 1, minHeight: sizes.touchTarget, justifyContent: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.md, borderRadius: 10, borderWidth: 1, borderColor: colors.hairline },
  sparkSpace: { width: 72, height: 28 },
  alertRow: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.sm },
  alertMain: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: sizes.touchTarget },
  grow: { flex: 1, minWidth: 0 },
  iconButton: { width: sizes.touchTarget, height: sizes.touchTarget, alignItems: 'center', justifyContent: 'center', borderRadius: sizes.touchTarget / 2 },
  pressed: { opacity: 0.6 },
  forwardAmounts: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.sm },
});
