import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { fonts, fontSizes, radii, sizes, spacing, useColors, useThemedStyles, type Palette } from '@/theme';

import { AppText } from './AppText';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'onDark';

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  /** Shows a spinner and blocks presses. */
  loading?: boolean;
  icon?: ReactNode;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

const backgroundOf = (colors: Palette): Record<ButtonVariant, { rest: string; pressed: string }> => ({
  primary: { rest: colors.primary, pressed: colors.primaryPressed },
  secondary: { rest: colors.tint, pressed: colors.tintPressed },
  danger: { rest: colors.card, pressed: colors.dangerBg },
  ghost: { rest: 'transparent', pressed: colors.hairline },
  onDark: { rest: colors.navyRaised, pressed: colors.navyBorder },
});

const foregroundOf = (colors: Palette): Record<ButtonVariant, string> => ({
  primary: colors.onPrimary,
  secondary: colors.tintText,
  danger: colors.danger,
  ghost: colors.active,
  onDark: colors.textOnDark,
});

/** Full-width pill button, 54 high. One primary button per screen. */
export function Button({
  label,
  onPress,
  variant = 'primary',
  disabled = false,
  loading = false,
  icon,
  accessibilityLabel,
  accessibilityHint,
  testID,
  style,
}: ButtonProps) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const blocked = disabled || loading;
  const foreground = disabled ? colors.disabledText : foregroundOf(colors)[variant];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: blocked, busy: loading }}
      disabled={blocked}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.base,
        // A button gives a little under the finger.
        pressed && !blocked ? styles.pressed : null,
        { backgroundColor: disabled ? colors.disabledBg : pressed ? backgroundOf(colors)[variant].pressed : backgroundOf(colors)[variant].rest },
        variant === 'danger' && !disabled ? styles.dangerBorder : null,
        variant === 'onDark' && !disabled ? styles.onDarkBorder : null,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={foreground} />
      ) : (
        <View style={styles.content}>
          {icon}
          <AppText style={[styles.label, { color: foreground }]} maxFontSizeMultiplier={1.4} numberOfLines={2}>
            {label}
          </AppText>
        </View>
      )}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  base: {
    minHeight: sizes.buttonHeight,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
    alignSelf: 'stretch',
  },
  pressed: { transform: [{ scale: 0.97 }] },
  content: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  label: { fontFamily: fonts.semibold, fontSize: fontSizes.bodyLarge, lineHeight: 22, textAlign: 'center', flexShrink: 1 },
  dangerBorder: { borderWidth: 1.5, borderColor: colors.danger },
  onDarkBorder: { borderWidth: 1, borderColor: colors.navyBorder },
});
