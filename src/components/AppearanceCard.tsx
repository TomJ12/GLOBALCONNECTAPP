import { Check, Moon, Smartphone, Sun } from 'lucide-react-native';
import { Pressable, StyleSheet, View } from 'react-native';

import { useAppearance, type AppearanceChoice } from '@/state/appearance';
import { sizes, spacing, useColors, useThemedStyles, type Palette } from '@/theme';

import { AppText } from './AppText';
import { Card } from './Card';

const CHOICES: { value: AppearanceChoice; title: string; detail: string; Icon: typeof Sun }[] = [
  { value: 'system', title: 'Match this phone', detail: 'Follows your phone’s light or dark setting', Icon: Smartphone },
  { value: 'light', title: 'Light', detail: 'Always light', Icon: Sun },
  { value: 'dark', title: 'Dark', detail: 'Always dark', Icon: Moon },
];

/**
 * Appearance: "Match this phone", "Light" or "Dark". One of three, applied the moment it is chosen and
 * remembered on this device. Which one is chosen is said by the tick and by the radio state, not by colour alone.
 */
export function AppearanceCard() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const choice = useAppearance((state) => state.choice);
  const setChoice = useAppearance((state) => state.setChoice);
  return (
    <View style={styles.section}>
      <AppText variant="title" accessibilityRole="header">
        Appearance
      </AppText>
      <Card padded={false}>
        <View accessibilityRole="radiogroup" accessibilityLabel="Appearance">
          {CHOICES.map(({ value, title, detail, Icon }, index) => {
            const selected = choice === value;
            return (
              <Pressable
                key={value}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                accessibilityLabel={`${title}. ${detail}`}
                onPress={() => setChoice(value)}
                style={({ pressed }) => [styles.row, index > 0 ? styles.divided : null, pressed ? styles.pressed : null]}
                testID={`appearance-${value}`}
              >
                <View style={styles.icon}>
                  <Icon color={selected ? colors.link : colors.textMuted} size={20} />
                </View>
                <View style={styles.text}>
                  <AppText variant="label">{title}</AppText>
                  <AppText variant="caption" tone="muted">
                    {detail}
                  </AppText>
                </View>
                <View style={[styles.radio, selected ? styles.radioOn : null]}>{selected ? <Check color={colors.onPrimary} size={14} strokeWidth={3} /> : null}</View>
              </Pressable>
            );
          })}
        </View>
      </Card>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    section: { gap: spacing.sm },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: 14, paddingHorizontal: spacing.lg, minHeight: sizes.touchTarget },
    divided: { borderTopWidth: 1, borderTopColor: colors.hairline },
    pressed: { backgroundColor: colors.raised },
    icon: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' },
    text: { flex: 1, gap: 2 },
    radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: colors.fieldBorder, alignItems: 'center', justifyContent: 'center' },
    radioOn: { borderColor: colors.primary, backgroundColor: colors.primary },
  });
