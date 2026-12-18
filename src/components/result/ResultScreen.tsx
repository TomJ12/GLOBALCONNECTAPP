import { X } from 'lucide-react-native';
import { useEffect, type ReactNode } from 'react';
import { Pressable, StatusBar, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { AnimatedBalance } from '@/components/AnimatedBalance';
import { AppText } from '@/components/AppText';
import { Screen } from '@/components/Screen';
import { tapLight } from '@/lib/haptics';
import { formatMoney } from '@/lib/money';
import { motion, useReduceMotion } from '@/lib/motion';
import type { PaymentVisualKind } from '@/lib/paymentVisual';
import { fonts, resultColors, sizes, spacing } from '@/theme';

import { ResultBadge } from './ResultBadge';

/** Content that rises into place a moment after the badge. `late`: the second group (details), a little after the first (title, amount). */
export function Rise({ children, late = false, style }: { children: ReactNode; late?: boolean; style?: StyleProp<ViewStyle> }) {
  const still = useReduceMotion();
  const shown = useSharedValue(still ? 1 : 0);
  useEffect(() => {
    shown.set(still ? 1 : withDelay(late ? motion.riseDelayLate : motion.riseDelay, withTiming(1, { duration: motion.rise, easing: Easing.out(Easing.quad) })));
  }, [still, late, shown]);
  const animated = useAnimatedStyle(() => ({ opacity: shown.get(), transform: [{ translateY: 10 * (1 - shown.get()) }] }));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}

/** A navy card of label and value rows. */
export function ResultCard({ children }: { children: ReactNode }) {
  return <View style={styles.card}>{children}</View>;
}

export function ResultRow({ label, value, first = false, testID }: { label: string; value: string; first?: boolean; testID?: string }) {
  return (
    <View style={[styles.row, first ? null : styles.rowBorder]} accessible accessibilityLabel={`${label}: ${value}`} testID={testID}>
      <AppText style={styles.rowLabel}>{label}</AppText>
      <AppText style={styles.rowValue}>{value}</AppText>
    </View>
  );
}

/** A row whose value is a balance: it rolls to its new value when the refreshed balance arrives (components/AnimatedBalance.tsx). */
export function ResultBalanceRow({ label, amount, currency, first = false, testID }: { label: string; amount: string; currency: string; first?: boolean; testID?: string }) {
  return (
    <View style={[styles.row, first ? null : styles.rowBorder]} accessible accessibilityLabel={`${label}: ${formatMoney(amount, currency)}`}>
      <AppText style={styles.rowLabel}>{label}</AppText>
      <AnimatedBalance amount={amount} currency={currency} variant="bodyStrong" style={styles.balanceValue} testID={testID} />
    </View>
  );
}

/** A paragraph under the cards, in the muted colour. */
export function ResultNote({ children, strong = false, testID }: { children: string; strong?: boolean; testID?: string }) {
  return (
    <AppText style={[styles.note, strong ? styles.noteStrong : null]} testID={testID}>
      {children}
    </AppText>
  );
}

/** Something that needs to be seen on a result (the details differ from what was confirmed, say). */
export function ResultWarning({ children }: { children: string }) {
  return (
    <View style={styles.warning} accessibilityRole="alert">
      <AppText style={styles.warningText}>{children}</AppText>
    </View>
  );
}

export function ResultButton({ label, onPress, variant = 'primary', testID }: { label: string; onPress: () => void; variant?: 'primary' | 'link'; testID?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        variant === 'primary' ? styles.primary : styles.link,
        variant === 'primary' && pressed ? { backgroundColor: resultColors.buttonPressed } : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <AppText style={variant === 'primary' ? styles.primaryLabel : styles.linkLabel} maxFontSizeMultiplier={1.4} numberOfLines={2}>
        {label}
      </AppText>
    </Pressable>
  );
}

export interface ResultScreenProps {
  kind: PaymentVisualKind;
  title: string;
  titleTestID?: string;
  /** The hero figure. */
  amount: string;
  amountTestID?: string;
  /** One line under the amount: "to Hartmann Logistik GmbH", "from £5,000.00". */
  caption?: string;
  /** A small pill under the caption (the rate of an exchange). */
  pill?: string;
  onClose: () => void;
  /** Cards, the route panel and notes, below the hero. */
  children?: ReactNode;
  /** The buttons at the foot. */
  footer: ReactNode;
  testID?: string;
}

/**
 * A RESULT, on navy: what became of an exchange or a payment. The badge first, then the title and the amount,
 * then the details; the whole entrance takes about half a second and, with reduce-motion, no time at all. One
 * light tap accompanies it. The picture is chosen by `kind` (lib/paymentVisual.ts) and by nothing else.
 */
export function ResultScreen({ kind, title, titleTestID, amount, amountTestID, caption, pill, onClose, children, footer, testID }: ResultScreenProps) {
  useEffect(() => {
    tapLight();
  }, []);
  return (
    <Screen
      tone="navy"
      testID={testID}
      header={
        <View style={styles.top}>
          <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} hitSlop={8} style={({ pressed }) => [styles.close, pressed ? styles.pressed : null]} testID="result-close">
            <X color={resultColors.muted} size={20} />
          </Pressable>
        </View>
      }
      footer={footer}
    >
      {/* Light clock and battery on the navy ground, for as long as this screen is up. */}
      <StatusBar barStyle="light-content" />
      <View style={styles.hero}>
        <ResultBadge kind={kind} />
        <Rise style={styles.heroText}>
          <AppText style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite" testID={titleTestID}>
            {title}
          </AppText>
          <AppText style={styles.amount} adjustsFontSizeToFit numberOfLines={1} maxFontSizeMultiplier={1.2} testID={amountTestID}>
            {amount}
          </AppText>
        </Rise>
        {caption || pill ? (
          <Rise late style={styles.heroText}>
            {caption ? <AppText style={styles.caption}>{caption}</AppText> : null}
            {pill ? (
              <View style={styles.pill}>
                <AppText style={styles.pillText}>{pill}</AppText>
              </View>
            ) : null}
          </Rise>
        ) : null}
      </View>
      {children ? (
        <Rise late style={styles.body}>
          {children}
        </Rise>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  top: { flexDirection: 'row', justifyContent: 'flex-end', paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  close: { width: sizes.touchTarget, height: sizes.touchTarget, borderRadius: sizes.touchTarget / 2, backgroundColor: resultColors.raised, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.75 },
  hero: { alignItems: 'center', gap: spacing.sm, paddingTop: spacing.xs },
  heroText: { alignItems: 'center', alignSelf: 'stretch', gap: spacing.sm },
  title: { marginTop: spacing.md, fontFamily: fonts.semibold, fontSize: 20, lineHeight: 26, letterSpacing: -0.2, color: resultColors.ink, textAlign: 'center' },
  amount: { fontFamily: fonts.bold, fontSize: 44, lineHeight: 50, letterSpacing: -1.3, color: resultColors.ink, textAlign: 'center', fontVariant: ['tabular-nums'] },
  caption: { fontFamily: fonts.regular, fontSize: 15, lineHeight: 21, color: resultColors.muted, textAlign: 'center' },
  pill: { marginTop: spacing.sm, paddingVertical: spacing.sm, paddingHorizontal: 14, borderRadius: 16, backgroundColor: resultColors.raised },
  pillText: { fontFamily: fonts.medium, fontSize: 13, lineHeight: 18, color: resultColors.ink, fontVariant: ['tabular-nums'] },
  body: { gap: spacing.md, marginTop: spacing.xs },
  card: { borderRadius: 16, backgroundColor: resultColors.card, borderWidth: 1, borderColor: resultColors.line },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.lg, paddingVertical: 14, paddingHorizontal: spacing.lg },
  rowBorder: { borderTopWidth: 1, borderTopColor: resultColors.line },
  rowLabel: { fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, color: resultColors.muted },
  rowValue: { flex: 1, fontFamily: fonts.semibold, fontSize: 14, lineHeight: 20, color: resultColors.ink, textAlign: 'right', fontVariant: ['tabular-nums'] },
  balanceValue: { fontSize: 14, lineHeight: 20, color: resultColors.ink },
  note: { marginHorizontal: spacing.xs, fontFamily: fonts.regular, fontSize: 13, lineHeight: 19, color: resultColors.muted },
  noteStrong: { fontSize: 15, lineHeight: 22, color: resultColors.ink },
  warning: { borderRadius: 16, borderWidth: 1, borderColor: resultColors.warningLine, backgroundColor: resultColors.warningGround, padding: spacing.lg },
  warningText: { fontFamily: fonts.medium, fontSize: 14, lineHeight: 20, color: resultColors.warningText },
  primary: { minHeight: 52, borderRadius: 14, backgroundColor: resultColors.button, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xl, paddingVertical: spacing.sm },
  primaryLabel: { fontFamily: fonts.semibold, fontSize: 16, lineHeight: 22, color: resultColors.buttonText, textAlign: 'center' },
  link: { minHeight: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xl },
  linkLabel: { fontFamily: fonts.semibold, fontSize: 15, lineHeight: 21, color: resultColors.link, textAlign: 'center' },
});
