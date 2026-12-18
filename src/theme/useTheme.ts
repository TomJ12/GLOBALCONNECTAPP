import { useMemo, useSyncExternalStore } from 'react';
import { Appearance } from 'react-native';

import { useAppearance } from '@/state/appearance';

import { palettes, type ColorScheme, type Palette } from './index';

/** The phone's own setting, followed as it changes. */
const subscribe = (changed: () => void) => {
  const subscription = Appearance.addChangeListener(changed);
  return () => subscription.remove();
};
const phoneScheme = () => Appearance.getColorScheme();
function usePhoneScheme() {
  return useSyncExternalStore(subscribe, phoneScheme, phoneScheme);
}

/** Light or dark, as things stand: the person's choice, or for "Match this phone" the phone's own setting (light if it has none). */
export function useColorScheme(): ColorScheme {
  const choice = useAppearance((state) => state.choice);
  const phone = usePhoneScheme();
  return choice === 'system' ? (phone === 'dark' ? 'dark' : 'light') : choice;
}

/** The palette in force. A component that reads it repaints when the appearance changes. */
export function useColors(): Palette {
  return palettes[useColorScheme()];
}

/** Styles built from the palette in force: `const styles = useThemedStyles(makeStyles)` with `makeStyles` defined once, outside the component. */
export function useThemedStyles<Styles>(make: (colors: Palette) => Styles): Styles {
  const colors = useColors();
  return useMemo(() => make(colors), [make, colors]);
}
