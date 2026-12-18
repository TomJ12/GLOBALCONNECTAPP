import { Big } from 'big.js';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { isDecimalString } from '@/lib/money';
import { motion, useReduceMotion } from '@/lib/motion';
import { useColors } from '@/theme';

import { AppText, type AppTextProps } from './AppText';

export interface RateFigureProps {
  /** The rate as text, already formatted for display. */
  value: string;
  variant?: AppTextProps['variant'];
  testID?: string;
}

/**
 * A rate that FLASHES briefly when a refresh brings a different one: green with an up arrow when it went up, red
 * with a down arrow when it went down (the arrow, so that colour is not the only sign), then back to ordinary
 * text. The first value it is given does not flash, and with reduce-motion nothing flashes at all.
 * The arrow is decoration: whoever labels the row for a screen reader says the rate.
 */
export function RateFigure({ value, variant = 'title', testID }: RateFigureProps) {
  const colors = useColors();
  const still = useReduceMotion();
  const previous = useRef(value);
  const [moved, setMoved] = useState<'up' | 'down' | null>(null);

  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    if (still || before === value || !isDecimalString(before) || !isDecimalString(value)) return;
    const direction = new Big(value).gt(before) ? 'up' : new Big(value).lt(before) ? 'down' : null;
    if (!direction) return;
    setMoved(direction);
    const timer = setTimeout(() => setMoved(null), motion.rateFlash);
    return () => clearTimeout(timer);
  }, [value, still]);

  return (
    <View style={styles.row}>
      <AppText variant={variant} style={[styles.figure, moved ? { color: moved === 'up' ? colors.positive : colors.danger } : null]} testID={testID}>
        {value}
      </AppText>
      {moved ? (
        <AppText variant="caption" style={{ color: moved === 'up' ? colors.positive : colors.danger }} accessibilityElementsHidden importantForAccessibility="no" testID={testID ? `${testID}-moved-${moved}` : undefined}>
          {moved === 'up' ? '▲' : '▼'}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  figure: { fontVariant: ['tabular-nums'] },
});
