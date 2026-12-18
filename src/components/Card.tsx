import type { ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { radii, spacing, useThemedStyles, type Palette } from '@/theme';

export function Card({ children, style, padded = true }: { children: ReactNode; style?: StyleProp<ViewStyle>; padded?: boolean }) {
  const styles = useThemedStyles(makeStyles);
  return <View style={[styles.card, padded ? styles.padded : null, style]}>{children}</View>;
}

/** Hairline between rows inside a card. */
export function Divider() {
  const styles = useThemedStyles(makeStyles);
  return <View style={styles.divider} />;
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: radii.card, overflow: 'hidden', borderWidth: 1, borderColor: colors.cardBorder },
  padded: { padding: spacing.lg },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.hairline, alignSelf: 'stretch' },
});
