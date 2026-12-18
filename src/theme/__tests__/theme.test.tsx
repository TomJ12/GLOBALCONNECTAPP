import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import type { ReactElement } from 'react';

import { AppText } from '@/components/AppText';
import { ActivateScreen } from '@/screens/ActivateScreen';
import { ActivityScreen } from '@/screens/ActivityScreen';
import { AddPayeeScreen } from '@/screens/AddPayeeScreen';
import { CancelResetScreen } from '@/screens/CancelResetScreen';
import { ConvertScreen } from '@/screens/ConvertScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { NewAlertScreen } from '@/screens/NewAlertScreen';
import { NewPaymentScreen } from '@/screens/NewPaymentScreen';
import { NotificationsScreen } from '@/screens/NotificationsScreen';
import { PaymentReviewScreen } from '@/screens/PaymentReviewScreen';
import { PaymentsScreen } from '@/screens/PaymentsScreen';
import { RatesScreen } from '@/screens/RatesScreen';
import { ReceiveScreen } from '@/screens/ReceiveScreen';
import { ResetPasswordScreen } from '@/screens/ResetPasswordScreen';
import { SecurityScreen } from '@/screens/SecurityScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { SignInScreen } from '@/screens/SignInScreen';
import { StatementsScreen } from '@/screens/StatementsScreen';
import { APPEARANCE_STORAGE_KEY, useAppearance } from '@/state/appearance';
import { useConfirmStore } from '@/state/confirm';
import { useSession } from '@/state/session';
import { requestStepUpCode, useStepUpStore } from '@/state/stepUp';
import { installMockBackend, renderScreen, setPhoneScheme, sleep, startTestSession } from '@/test/utils';
import { darkColors, lightColors, palettes, RESULT_TEXT_PAIRS, resultColors, TEXT_PAIRS, useColors, useColorScheme, type ColorScheme, type Palette } from '@/theme';

const expoRouter = jest.requireMock<{ __setParams: (params: Record<string, string>) => void }>('expo-router');
const SRC = path.resolve(__dirname, '..', '..');

// --- Contrast (WCAG 2.x relative luminance) ---------------------------------------------------------------------
function luminance(hex: string): number {
  const match = /^#([0-9A-Fa-f]{6})$/.exec(hex);
  if (!match) throw new Error(`not a six-digit colour: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((at) => parseInt((match[1] as string).slice(at, at + 2), 16) / 255).map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe('contrast of every text-on-surface pair the app uses', () => {
  it('knows black on white is 21:1 and the brand blue on white about 5.2:1 (the sum itself is right)', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrast('#2563EB', '#FFFFFF')).toBeCloseTo(5.17, 1);
    expect(contrast('#777777', '#FFFFFF')).toBeLessThan(4.5);
  });

  it.each(['light', 'dark'] as const)('%s: at least 4.5:1 (3:1 where the text is only ever large)', (scheme) => {
    const palette = palettes[scheme];
    const failing = TEXT_PAIRS.map(([text, surface, large]) => ({ pair: `${text} on ${surface}`, ratio: contrast(palette[text], palette[surface]), needed: large ? 3 : 4.5 })).filter((item) => item.ratio < item.needed);
    expect(failing).toEqual([]);
    expect(TEXT_PAIRS.length).toBeGreaterThan(30);
  });

  it('the navy result screens (the same in both modes) pass too', () => {
    const failing = RESULT_TEXT_PAIRS.map(([text, surface, large]) => ({ pair: `${text} on ${surface}`, ratio: contrast(resultColors[text], resultColors[surface]), needed: large ? 3 : 4.5 })).filter((item) => item.ratio < item.needed);
    expect(failing).toEqual([]);
  });

  it('the two palettes have the same tokens, the dark one is the approved one, and the primary button is the same blue with white text in both', () => {
    expect(Object.keys(darkColors).sort()).toEqual(Object.keys(lightColors).sort());
    expect(darkColors).toMatchObject({ background: '#0B1220', card: '#141E33', raised: '#1B2842', hairline: '#263550', text: '#F1F5F9', textMuted: '#9FB0C8', link: '#93C5FD', active: '#93C5FD', positive: '#4ADE80', positiveBg: '#0F3A26', warningAccent: '#FBBF24', warningBg: '#3B2A0A', warningBorder: '#7C5A12' });
    for (const palette of [lightColors, darkColors]) expect(palette).toMatchObject({ primary: '#2563EB', onPrimary: '#FFFFFF', navy: '#0F172A' });
    // Light is what it was.
    expect(lightColors).toMatchObject({ text: '#0F172A', textMuted: '#475569', background: '#F1F5F9', card: '#FFFFFF', hairline: '#E2E8F0', tint: '#DBEAFE', tintText: '#1E40AF', positive: '#166534', danger: '#B91C1C' });
  });
});

// --- No colour is written outside the theme ---------------------------------------------------------------------
describe('one theme source', () => {
  /**
   * Files that may write a colour, and why:
   *  - theme/index.ts            the palettes themselves.
   *  - statements/template.ts    the statement DOCUMENT (a printed page: black on white paper whatever the app's
   *                              appearance, and legible in greyscale). It is not app chrome.
   */
  const ALLOWED = ['theme/index.ts', 'statements/template.ts'];
  const filesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []));
  const LITERAL = /#[0-9A-Fa-f]{8}\b|#[0-9A-Fa-f]{6}\b|#[0-9A-Fa-f]{3,4}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/;

  it('finds a colour literal when there is one (the guard itself works)', () => {
    for (const line of ["color: '#fff'", 'fill="#2563EB"', "backgroundColor: 'rgba(0, 0, 0, 0.5)'", "borderColor: '#2563EB80'", 'hsl(210 40% 96%)']) expect(line).toMatch(LITERAL);
    for (const line of ["router.replace('/activate#code=ABCDE')", "fill=\"none\"", "backgroundColor: 'transparent'", 'item #12 of 30', 'colors.card']) expect(line).not.toMatch(LITERAL);
  });

  it('no hex, rgb or hsl colour literal anywhere in src/ outside the theme (tests and the statement document apart)', () => {
    const offenders: string[] = [];
    for (const file of filesUnder(SRC)) {
      const relative = path.relative(SRC, file).split(path.sep).join('/');
      if (ALLOWED.includes(relative) || relative.includes('__tests__/') || relative.startsWith('test/')) continue;
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          if (LITERAL.test(line)) offenders.push(`${relative}:${index + 1}: ${line.trim().slice(0, 80)}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it('nothing imports a fixed palette to paint with: components ask for the one in force', () => {
    const offenders = filesUnder(SRC)
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .filter((relative) => !relative.startsWith('theme/') && !relative.includes('__tests__/') && !relative.startsWith('test/'))
      .filter((relative) => /\b(lightColors|darkColors|palettes)\b/.test(fs.readFileSync(path.join(SRC, relative), 'utf8')));
    expect(offenders).toEqual([]);
  });
});

// --- Appearance -------------------------------------------------------------------------------------------------
function Probe() {
  const colors = useColors();
  const scheme = useColorScheme();
  return <AppText testID="probe">{`${scheme} ${colors.background}`}</AppText>;
}

describe('appearance: Match this phone / Light / Dark', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    installMockBackend();
    useSession.setState({ session: null, signedOutReason: null });
  });

  it('follows the phone by default, and a change of the phone’s setting at once', async () => {
    await render(<Probe />);
    expect(screen.getByTestId('probe')).toHaveTextContent(`light ${lightColors.background}`);
    await setPhoneScheme('dark');
    expect(screen.getByTestId('probe')).toHaveTextContent(`dark ${darkColors.background}`);
    await setPhoneScheme('light');
    expect(screen.getByTestId('probe')).toHaveTextContent(`light ${lightColors.background}`);
    // Nothing is stored while it is the default.
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it('"Light" and "Dark" hold whatever the phone says; "Match this phone" follows it again', async () => {
    await render(<Probe />);
    await act(async () => useAppearance.getState().setChoice('dark'));
    expect(screen.getByTestId('probe')).toHaveTextContent(/^dark /);
    await setPhoneScheme('light');
    expect(screen.getByTestId('probe')).toHaveTextContent(/^dark /);
    await act(async () => useAppearance.getState().setChoice('light'));
    await setPhoneScheme('dark');
    expect(screen.getByTestId('probe')).toHaveTextContent(/^light /);
    await act(async () => useAppearance.getState().setChoice('system'));
    expect(screen.getByTestId('probe')).toHaveTextContent(/^dark /);
  });

  it('the choice is made in Settings, applies at once (no restart), is remembered on the device in plain storage, and is read back when the app next starts', async () => {
    await startTestSession('finance@example.com');
    await renderScreen(
      <>
        <SettingsScreen />
        <Probe />
      </>,
    );
    expect(await screen.findByRole('header', { name: 'Appearance' })).toBeOnTheScreen();
    const checked = () => (['system', 'light', 'dark'] as const).filter((value) => screen.getByTestId(`appearance-${value}`).props.accessibilityState?.checked === true);
    expect(checked()).toEqual(['system']);
    expect(screen.getByRole('radio', { name: /Match this phone\. Follows your phone’s light or dark setting/ })).toBeOnTheScreen();

    await fireEvent.press(screen.getByTestId('appearance-dark'));
    expect(checked()).toEqual(['dark']);
    expect(screen.getByTestId('probe')).toHaveTextContent(`dark ${darkColors.background}`);
    await waitFor(async () => expect(await AsyncStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe('dark'));
    // Only that: the word, under its own key.
    expect(await AsyncStorage.getAllKeys()).toEqual([APPEARANCE_STORAGE_KEY]);

    // The app is started again: the store knows nothing until it has read the device.
    await act(async () => {
      useAppearance.setState({ choice: 'system', loaded: false });
      await useAppearance.getState().load();
    });
    expect(useAppearance.getState()).toMatchObject({ choice: 'dark', loaded: true });
    expect(screen.getByTestId('probe')).toHaveTextContent(/^dark /);
    // It outlives signing out (it is the device's, not the account's).
    await act(async () => useSession.getState().signOut());
    expect(await AsyncStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe('dark');

    // Back to "Match this phone": the key is removed, not left saying "system".
    await act(async () => useAppearance.getState().setChoice('system'));
    await waitFor(async () => expect(await AsyncStorage.getAllKeys()).toEqual([]));
    // Something that is not a choice in storage is ignored.
    await AsyncStorage.setItem(APPEARANCE_STORAGE_KEY, 'sepia');
    await act(async () => {
      useAppearance.setState({ choice: 'system', loaded: false });
      await useAppearance.getState().load();
    });
    expect(useAppearance.getState().choice).toBe('system');
  });
});

// --- Every screen, in both --------------------------------------------------------------------------------------
/** Colours that only ONE palette has: seeing one of the other's on a themed screen means something was painted from the wrong place. */
const only = (mine: Palette, other: Palette): string[] => {
  const shared = new Set<string>([...Object.values(other), ...Object.values(resultColors)]);
  return [...new Set(Object.values(mine))].filter((value) => !shared.has(value));
};
const ONLY = { light: only(lightColors, darkColors), dark: only(darkColors, lightColors) } as const;
/** Everything the screen was painted with (every prop of every element, React's own objects left out), as text to look for colours in. */
const painted = (): string => {
  const seen = new WeakSet<object>();
  return JSON.stringify(screen.toJSON(), (_key, value: unknown) => {
    if (typeof value === 'function') return undefined;
    if (typeof value === 'object' && value !== null) {
      if (('$$typeof' in value && !('children' in value)) || seen.has(value)) return undefined;
      seen.add(value);
    }
    return value;
  });
};

interface Case {
  name: string;
  element: ReactElement;
  signedIn?: boolean;
  /** Navy in both modes. */
  fixed?: boolean;
  params?: Record<string, string>;
  ready: () => Promise<unknown>;
}
const CASES: Case[] = [
  { name: 'Home', element: <HomeScreen />, signedIn: true, ready: () => screen.findByText('Accounts') },
  { name: 'Payments', element: <PaymentsScreen />, signedIn: true, ready: () => screen.findByText('Harbour Print Ltd', {}, { timeout: 3000 }).catch(() => screen.findAllByRole('button')) },
  { name: 'New payment', element: <NewPaymentScreen />, signedIn: true, ready: () => screen.findByText('Harbour Print Ltd') },
  { name: 'Payment review', element: <PaymentReviewScreen />, signedIn: true, params: { id: 'PENDING' }, ready: () => screen.findByTestId('review-amount') },
  { name: 'Convert', element: <ConvertScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Rates', element: <RatesScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Receive', element: <ReceiveScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Activity', element: <ActivityScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Add payee', element: <AddPayeeScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'New alert', element: <NewAlertScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Notifications', element: <NotificationsScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Security', element: <SecurityScreen />, signedIn: true, ready: () => screen.findAllByRole('button') },
  { name: 'Settings', element: <SettingsScreen />, signedIn: true, ready: () => screen.findByTestId('appearance-dark') },
  { name: 'Statements', element: <StatementsScreen />, signedIn: true, ready: () => screen.findByText('Closing balance') },
  { name: 'Sign in', element: <SignInScreen />, fixed: true, ready: () => screen.findByTestId('sign-in-continue') },
  { name: 'Activate', element: <ActivateScreen />, fixed: true, ready: () => screen.findAllByRole('button') },
  { name: 'Reset password', element: <ResetPasswordScreen />, fixed: true, ready: () => screen.findByText('Reset your password') },
  { name: 'Cancel reset', element: <CancelResetScreen />, fixed: true, ready: () => screen.findAllByRole('button') },
];

describe.each(['light', 'dark'] as const)('every screen renders in %s', (scheme: ColorScheme) => {
  const palette = palettes[scheme];
  const other = scheme === 'light' ? 'dark' : 'light';

  beforeEach(async () => {
    await AsyncStorage.clear();
    useSession.setState({ session: null, signedOutReason: null });
    useStepUpStore.setState({ current: null });
    useConfirmStore.setState({ current: null });
    useAppearance.setState({ choice: scheme, loaded: true });
    expoRouter.__setParams({});
  });

  it.each(CASES.map((item) => [item.name, item] as const))('%s', async (_name, item) => {
    const mock = installMockBackend();
    if (item.signedIn) await startTestSession('finance@example.com');
    if (item.params?.id === 'PENDING') expoRouter.__setParams({ id: (await mock.client.listPendingApprovals())[0]?.payment.id ?? '' });
    else if (item.params) expoRouter.__setParams(item.params);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await renderScreen(item.element);
    await item.ready();
    await sleep(30);
    const tree = painted();
    // It rendered without an error, and it painted something.
    // (A late state update outside act() is the test runner's remark about timing, not an error of the screen.)
    expect(errors.mock.calls.map((call) => String(call[0]).slice(0, 200)).filter((message) => !/not wrapped in act|act\(async/.test(message))).toEqual([]);
    expect(tree.length).toBeGreaterThan(500);
    if (item.fixed) {
      // Navy, the same in both modes.
      expect(tree).toContain(palette.navy);
      expect(tree).not.toContain(darkColors.background);
      expect(tree).not.toContain(darkColors.card);
    } else {
      // On the ground of THIS palette, and nothing that only the other palette has.
      expect(tree).toContain(palette.background);
      expect(tree).toContain(palette.text);
      expect(ONLY[other].filter((value) => tree.includes(value))).toEqual([]);
    }
  });

  it('the dialogs: confirm, the step-up sheet (code, and the phone’s check), and the toast', async () => {
    installMockBackend();
    await startTestSession('finance@example.com');
    await renderScreen(<HomeScreen />);
    await screen.findByText('Accounts');
    await act(async () => {
      void requestStepUpCode({ summary: 'Pay £250.00 to Harbour Print Ltd', authorize: async () => undefined });
    });
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    let tree = painted();
    expect(tree).toContain(palette.card);
    expect(ONLY[other].filter((value) => tree.includes(value))).toEqual([]);
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
    await act(async () => {
      void requestStepUpCode({ summary: 'Pay', authorize: async () => undefined, device: { name: 'Face ID', run: () => new Promise(() => undefined) } });
    });
    expect(await screen.findByRole('header', { name: 'Confirm with Face ID' })).toBeOnTheScreen();
    tree = painted();
    expect(ONLY[other].filter((value) => tree.includes(value))).toEqual([]);
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
  });

  it('what only one palette has is a real list (the check above can fail)', () => {
    expect(ONLY.light.length).toBeGreaterThan(8);
    expect(ONLY.dark.length).toBeGreaterThan(8);
    expect(ONLY.dark).toEqual(expect.arrayContaining([darkColors.background, darkColors.card, darkColors.textMuted]));
    expect(ONLY.light).toEqual(expect.arrayContaining([lightColors.textMuted, lightColors.tint]));
  });
});

describe('repainting', () => {
  it('a screen that is already on screen repaints when the appearance changes', async () => {
    await AsyncStorage.clear();
    installMockBackend();
    await startTestSession('finance@example.com');
    await renderScreen(<HomeScreen />);
    await screen.findByText('Accounts');
    expect(painted()).toContain(lightColors.background);
    await act(async () => useAppearance.getState().setChoice('dark'));
    const tree = painted();
    expect(tree).toContain(darkColors.background);
    expect(ONLY.light.filter((value) => tree.includes(value))).toEqual([]);
  });
});
