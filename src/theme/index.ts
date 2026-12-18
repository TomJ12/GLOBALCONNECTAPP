/**
 * Brand tokens. The single source of truth for colour, type, spacing and radii.
 * Values come from the Global Connect website and the approved app design.
 *
 * COLOUR HAS TWO VALUES: light and dark. Every colour the app paints comes from a `Palette` (this file is the
 * only place a colour is written; a test fails on a colour literal anywhere else in `src/`). Components read the
 * palette in force with `useColors()` and build their styles from it with `useThemedStyles()`, so a change of
 * appearance repaints at once, with no restart. Which palette is in force: the person's choice in Settings
 * ("Match this phone", "Light", "Dark"; state/appearance.ts), and for "Match this phone" the phone's own setting.
 *
 * Tokens come in pairs that are used together (a text token on a ground token). `TEXT_PAIRS` below lists every
 * pair the app uses for text; a test checks each one's contrast in both palettes (4.5:1; 3:1 for large text).
 *
 * THE SIGN-IN SCREENS AND THE NAVY RESULT SCREENS LOOK THE SAME IN BOTH MODES: their tokens (`navy…`,
 * `textOnDark…`, `resultColors`) have one value.
 */
const fixed = {
  /** The primary button is the brand blue in both modes, with white text. */
  primary: '#2563EB',
  primaryPressed: '#1D4ED8',
  onPrimary: '#FFFFFF',
  /** Sign-in, activation and recovery: navy in both modes. */
  navy: '#0F172A',
  navyRaised: '#1E293B',
  navyBorder: '#334155',
  textOnDark: '#FFFFFF',
  textOnDarkMuted: '#CBD5E1',
  /** A QR code is black on white whatever the mode: scanners need it. */
  qrGround: '#FFFFFF',
  qrInk: '#000000',
} as const;

export const lightColors = {
  ...fixed,
  text: '#0F172A',
  /** Minimum-contrast text colour on light surfaces. Do not go lighter for text. */
  textMuted: '#475569',
  /** Links, the active tab, icons that mean "this one", focus rings, progress. (Not the button: that is `primary`.) */
  link: '#2563EB',
  active: '#1D4ED8',
  background: '#F1F5F9',
  card: '#FFFFFF',
  /** A card's edge: none on light (the card is white on grey), a line on dark. */
  cardBorder: '#FFFFFF',
  tabBar: '#FFFFFF',
  /** The hold-to-send button and the toast: the strongest surface there is. White text goes on it. */
  strong: '#0F172A',
  /** A surface one step up from a card: icon circles, the close button. */
  raised: '#F1F5F9',
  hairline: '#E2E8F0',
  field: '#FFFFFF',
  fieldBorder: '#E2E8F0',
  tint: '#DBEAFE',
  tintPressed: '#BFDBFE',
  tintText: '#1E40AF',
  positive: '#166534',
  positiveBg: '#DCFCE7',
  warningBg: '#FFF7ED',
  warningBorder: '#FDBA74',
  warningAccent: '#9A3412',
  danger: '#B91C1C',
  dangerBg: '#FEE2E2',
  skeleton: '#E2E8F0',
  overlay: 'rgba(15, 23, 42, 0.5)',
  disabledBg: '#CBD5E1',
  disabledText: '#334155',
} as const;

export type Palette = { readonly [Key in keyof typeof lightColors]: string };

/** From the approved dark designs (ground, card, raised, line, ink, muted, link, green, amber); red, fields and the rest chosen to match. */
export const darkColors: Palette = {
  ...fixed,
  text: '#F1F5F9',
  textMuted: '#9FB0C8',
  link: '#93C5FD',
  active: '#93C5FD',
  background: '#0B1220',
  card: '#141E33',
  cardBorder: '#263550',
  tabBar: '#0B1220',
  strong: '#263550',
  raised: '#1B2842',
  hairline: '#263550',
  field: '#0F1A2E',
  fieldBorder: '#3A4D70',
  tint: '#1B2842',
  tintPressed: '#263550',
  tintText: '#93C5FD',
  positive: '#4ADE80',
  positiveBg: '#0F3A26',
  warningBg: '#3B2A0A',
  warningBorder: '#7C5A12',
  warningAccent: '#FBBF24',
  danger: '#FDA4AF',
  dangerBg: '#3B1820',
  skeleton: '#1B2842',
  overlay: 'rgba(2, 6, 14, 0.7)',
  disabledBg: '#263550',
  disabledText: '#9FB0C8',
};

export type ColorScheme = 'light' | 'dark';
export const palettes: Record<ColorScheme, Palette> = { light: lightColors, dark: darkColors };

/**
 * Every pair of tokens the app uses as TEXT (or a meaningful icon) ON A SURFACE: [text, surface, large?].
 * `large`: only ever used at 24px or more (3:1 is then enough). The contrast test reads this list; add a pair
 * here when a component starts using one.
 */
export const TEXT_PAIRS: readonly (readonly [keyof Palette, keyof Palette, 'large'?])[] = [
  ['text', 'background'],
  ['text', 'card'],
  ['text', 'raised'],
  ['text', 'field'],
  ['text', 'tint'],
  ['text', 'warningBg'],
  ['textMuted', 'background'],
  ['textMuted', 'card'],
  ['textMuted', 'raised'],
  ['textMuted', 'field'],
  ['textMuted', 'warningBg'],
  ['link', 'background'],
  ['link', 'card'],
  ['link', 'raised'],
  ['active', 'card'],
  ['active', 'background'],
  ['tintText', 'tint'],
  ['tintText', 'tintPressed'],
  ['tintText', 'card'],
  ['positive', 'positiveBg'],
  ['positive', 'card'],
  ['positive', 'background'],
  ['warningAccent', 'warningBg'],
  ['warningAccent', 'card'],
  ['danger', 'dangerBg'],
  ['danger', 'card'],
  ['danger', 'background'],
  ['disabledText', 'disabledBg'],
  ['disabledText', 'background'],
  ['textOnDark', 'strong'],
  ['textMuted', 'hairline'],
  ['text', 'tabBar'],
  ['textMuted', 'tabBar'],
  ['active', 'tabBar'],
  ['onPrimary', 'primary'],
  ['onPrimary', 'primaryPressed'],
  ['textOnDark', 'navy'],
  ['textOnDarkMuted', 'navy'],
  ['textOnDark', 'navyRaised'],
  ['textOnDarkMuted', 'navyRaised'],
  ['qrInk', 'qrGround'],
];

/**
 * THE RESULT SCREENS (an exchange completed, what became of a payment) are navy, in both modes. Values from the
 * approved designs.
 */
export const resultColors = {
  ground: '#0F172A',
  card: '#16233A',
  line: '#2A3A52',
  ink: '#F8FAFC',
  muted: '#A8B5C8',
  /** The close button and the rate pill. */
  raised: '#1E2C44',
  badge: '#2563EB',
  badgeWaiting: '#B45309',
  /** The mark drawn on a badge. */
  badgeMark: '#FFFFFF',
  waitingAccent: '#FCD34D',
  link: '#93C5FD',
  route: '#60A5FA',
  button: '#FFFFFF',
  buttonText: '#0F172A',
  buttonPressed: '#E2E8F0',
  /** "This did not go through": red, on navy. */
  warningLine: '#F87171',
  warningGround: '#3B1820',
  warningText: '#FECACA',
} as const;

/** Text-on-surface pairs of the result screens, for the same contrast test. */
export const RESULT_TEXT_PAIRS: readonly (readonly [keyof typeof resultColors, keyof typeof resultColors, 'large'?])[] = [
  ['ink', 'ground'],
  ['ink', 'card'],
  ['ink', 'raised'],
  ['muted', 'ground'],
  ['muted', 'card'],
  ['link', 'ground'],
  ['link', 'card'],
  ['route', 'card'],
  ['waitingAccent', 'ground'],
  ['waitingAccent', 'card'],
  ['buttonText', 'button'],
  ['buttonText', 'buttonPressed'],
  ['badgeMark', 'badge'],
  ['badgeMark', 'badgeWaiting'],
  ['warningText', 'warningGround'],
];

export const fonts = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
} as const;

export const fontSizes = {
  caption: 13,
  body: 15,
  bodyLarge: 17,
  title: 20,
  heading: 24,
  amount: 34,
  amountLarge: 40,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 28,
} as const;

export const radii = {
  sm: 10,
  md: 14,
  card: 20,
  pill: 999,
} as const;

export const sizes = {
  /** Primary buttons are full-width pills of this height. */
  buttonHeight: 54,
  /** Minimum touch target. */
  touchTarget: 44,
  /** Content column is capped at this width on wide (web/tablet) screens. */
  maxContentWidth: 520,
} as const;

export { useColors, useColorScheme, useThemedStyles } from './useTheme';
