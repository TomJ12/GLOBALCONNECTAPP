import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View, type StyleProp, type TextStyle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import type { CurrencyCode, DecimalString } from '@/api/types';
import { changeLabel, countUpText } from '@/lib/countUp';
import { formatMoney } from '@/lib/money';
import { motion, useReduceMotion } from '@/lib/motion';
import { fonts, spacing, useColors, useThemedStyles, type Palette } from '@/theme';

import { AppText, type AppTextProps } from './AppText';

export interface AnimatedBalanceProps {
  /** The TRUE balance. Whatever is on screen mid-roll, this is what the roll ends on and what is read out. */
  amount: DecimalString;
  currency: CurrencyCode;
  withSymbol?: boolean;
  variant?: AppTextProps['variant'];
  /** Show the "+€5,742.10" chip beside a balance that changed. */
  showChange?: boolean;
  style?: StyleProp<TextStyle>;
  testID?: string;
}

/**
 * A balance that ROLLS from the value it showed to the value it has now, in under a second, fast at first and
 * settling at the end, with a small chip saying by how much it changed (green with a plus for one that grew),
 * which fades after a few seconds.
 *
 * It rolls only when the amount CHANGES while it is on screen (after an exchange, on a refresh): the first value
 * it is given is simply shown. The figures in between are worked out in decimal arithmetic and the last frame is
 * not computed at all: it is `formatMoney(amount)`, exactly. Its accessible value is always that true figure,
 * never a number in mid-roll. With reduce-motion the new value is shown at once (the chip still says the change).
 */
export function AnimatedBalance({ amount, currency, withSymbol = true, variant = 'title', showChange = true, style, testID }: AnimatedBalanceProps) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const still = useReduceMotion();
  const final = formatMoney(amount, currency, { withSymbol });
  const [shown, setShown] = useState(final);
  const [change, setChange] = useState<{ text: string; grew: boolean } | null>(null);
  /** The amount and currency the display has arrived at (or is rolling towards). */
  const settled = useRef({ amount, currency });
  const chip = useSharedValue(0);

  useEffect(() => {
    const before = settled.current;
    settled.current = { amount, currency };
    // Nothing to roll from: another currency, the same amount, or reduce-motion.
    const difference = before.currency === currency ? changeLabel(before.amount, amount, currency) : null;
    if (!difference) {
      setShown(final);
      return;
    }
    setChange(difference);
    chip.set(1);
    chip.set(withDelay(motion.chipShown, withTiming(0, { duration: motion.chipFade })));
    const hide = setTimeout(() => setChange(null), motion.chipShown + motion.chipFade);
    if (still) {
      setShown(final);
      return () => clearTimeout(hide);
    }
    const started = Date.now();
    let frame: ReturnType<typeof setTimeout> | null = null;
    const step = () => {
      const t = (Date.now() - started) / motion.countUp;
      if (t >= 1) {
        // The end is the true value as the app formats it: not the last computed frame.
        setShown(final);
        frame = null;
        return;
      }
      setShown(countUpText(before.amount, amount, currency, t, { withSymbol }));
      frame = setTimeout(step, 16);
    };
    step();
    return () => {
      if (frame) clearTimeout(frame);
      clearTimeout(hide);
      // Interrupted (a newer value arrived, or the screen went away): never left on a figure in mid-roll.
      setShown(formatMoney(settled.current.amount, settled.current.currency, { withSymbol }));
    };
    // `final` follows from amount, currency and withSymbol.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, currency, withSymbol, still]);

  const chipStyle = useAnimatedStyle(() => ({ opacity: chip.get() }));
  return (
    <View style={styles.row}>
      {showChange && change ? (
        <Animated.View style={[styles.chip, change.grew ? styles.chipUp : styles.chipDown, chipStyle]} accessible accessibilityLabel={`Changed by ${change.text}`} testID={testID ? `${testID}-change` : undefined}>
          <AppText style={[styles.chipText, { color: change.grew ? colors.positive : colors.disabledText }]} maxFontSizeMultiplier={1.3}>
            {change.text}
          </AppText>
        </Animated.View>
      ) : null}
      {/* What is READ is the true balance; what is SEEN may be on its way there. */}
      <AppText variant={variant} style={[styles.figure, style]} accessibilityLabel={formatMoney(amount, currency)} testID={testID}>
        {shown}
      </AppText>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: spacing.sm, flexShrink: 1 },
  figure: { fontVariant: ['tabular-nums'] },
  chip: { paddingVertical: 4, paddingHorizontal: spacing.sm, borderRadius: 12 },
  chipUp: { backgroundColor: colors.positiveBg },
  chipDown: { backgroundColor: colors.background },
  chipText: { fontFamily: fonts.semibold, fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
});
