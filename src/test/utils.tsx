import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, render } from '@testing-library/react-native';
import type { ReactElement } from 'react';

import { setProviderBackendForTests } from '@/api';
import type { CurrencycloudClient } from '@/api/adapters/currencycloud/client';
import { createDemoBackend, DEMO_CODE, type DemoBackend } from '@/api/adapters/demoBackend';
import type { MockControls } from '@/api/mockControls';
import type { ProviderClient } from '@/api/provider';
import type { RegisteredDevice, Session } from '@/api/types';
import { ConfirmDialogHost, StepUpDialogHost, ToastHost } from '@/components/Overlays';
import { outcomeCheckTiming } from '@/config/app';
import { setDeviceKeyStore } from '@/device/DeviceKeyStore';
import { turnOnDeviceSignIn } from '@/device/deviceSignIn';
import { createQueryClient } from '@/lib/queryClient';
import { useDevSettings } from '@/state/devSettings';
import { useSession } from '@/state/session';
import { useStepUpStore } from '@/state/stepUp';

export const FAST_CONTROLS: MockControls = {
  latencyMs: 0,
  failureRate: 0,
  forcedError: 'none',
  quoteTtlSeconds: 30,
  offline: false,
  failWritesOnly: false,
  lateApplyMs: 3000,
};

const REAL_TIMING = { ...outcomeCheckTiming };

/** Shorten the processing window so tests of unknown outcomes run in milliseconds. Restored after each test. */
export function setOutcomeTiming(windowMs: number, intervalMs: number): void {
  outcomeCheckTiming.windowMs = windowMs;
  outcomeCheckTiming.intervalMs = intervalMs;
}

/** The phone's own light or dark setting changes (as its owner would change it in the phone's settings). */
export async function setPhoneScheme(scheme: 'light' | 'dark'): Promise<void> {
  const phone = globalThis as { __phoneScheme?: 'light' | 'dark'; __phoneSchemeListeners?: Set<(preferences: { colorScheme: 'light' | 'dark' }) => void> };
  await act(async () => {
    phone.__phoneScheme = scheme;
    phone.__phoneSchemeListeners?.forEach((listener) => listener({ colorScheme: scheme }));
  });
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function setControls(patch: Partial<MockControls>): void {
  useDevSettings.getState().setControls(patch);
}

let installed: DemoBackend | null = null;

/** A fresh in-app demo backend, driven by the dev-settings store, installed as the app's backend. */
export function installMockBackend(controls: Partial<MockControls> = {}, options: { deviceKeys?: boolean } = {}): DemoBackend {
  useDevSettings.setState({ controls: { ...FAST_CONTROLS, ...controls } });
  const mock = createDemoBackend({
    getControls: () => useDevSettings.getState().controls,
    planName: 'Business Standard',
    deviceKeys: options.deviceKeys === true,
  });
  setProviderBackendForTests({ client: mock.client, auth: mock.auth, resetSampleData: mock.reset });
  installed = mock;
  return mock;
}

/** Open the provider session only (no app session), for tests that talk to the client directly. */
export async function signIn(client: ProviderClient, email = 'tester@example.com'): Promise<void> {
  await (client as CurrencycloudClient).authenticate(email, 'test-api-key');
}

/**
 * Sign in on the installed backend and start the app session.
 * By default the session needs no authenticator code for any action, so tests of
 * other behaviour are not interrupted; pass `stepUp: true` for the real list.
 */
export async function startTestSession(email = 'finance@example.com', options: { stepUp?: boolean } = {}): Promise<Session> {
  if (!installed) throw new Error('Call installMockBackend() first');
  const full = await installed.signInDirectly(email);
  const session = options.stepUp ? full : { ...full, stepUpActions: [] };
  useSession.getState().startSession(session);
  return session;
}

/**
 * Turns biometric sign-in on for "this phone" with the stand-in key store, as the settings card does: the
 * authenticator code is typed (here: given straight to the waiting request), then the new key signs.
 */
export async function enrolTestPhone(name = 'Test phone'): Promise<RegisteredDevice> {
  const pending = turnOnDeviceSignIn(name, { code: 'Turn it on', biometric: 'Turn it on' });
  for (let tries = 0; tries < 200 && useStepUpStore.getState().current === null; tries += 1) await sleep(1);
  const request = useStepUpStore.getState().current;
  if (!request) throw new Error('The code was never asked for');
  await request.authorize(DEMO_CODE);
  useStepUpStore.getState().settle(true);
  const device = await pending;
  if (!device) throw new Error('The phone was not registered');
  return device;
}

const createdClients: QueryClient[] = [];

// Cached queries hold timers; clear them so Jest can exit.
afterEach(() => {
  for (const client of createdClients.splice(0)) client.clear();
  Object.assign(outcomeCheckTiming, REAL_TIMING);
  jest.restoreAllMocks();
  // Each test starts on a phone with no stand-in key store: the phone's own (which does not exist under Node).
  setDeviceKeyStore(null);
});

export async function renderScreen(ui: ReactElement): Promise<{ queryClient: QueryClient }> {
  const queryClient = createQueryClient({ forTests: true });
  createdClients.push(queryClient);
  await render(
    <QueryClientProvider client={queryClient}>
      {ui}
      <ConfirmDialogHost />
      <StepUpDialogHost />
      <ToastHost />
    </QueryClientProvider>,
  );
  return { queryClient };
}

interface TestAddressBar {
  location?: { hash?: string; pathname?: string; search?: string };
  history?: { replaceState?: (data: unknown, unused: string, url?: string) => void };
}
/**
 * Puts a link in the "address bar" as a browser would have it (the code after "#"), for one test. Returns the
 * spy that records what the page did to the address, and a function that puts things back.
 */
export function openedFromLink(pathname: string, hash: string, search = ''): { replaceState: jest.Mock; restore: () => void } {
  const address = globalThis as TestAddressBar;
  const before = { location: address.location, history: address.history };
  const replaceState = jest.fn((_data: unknown, _unused: string, url?: string) => {
    address.location = { hash: '', pathname: url?.split('?')[0] ?? pathname, search: url?.includes('?') ? `?${url.split('?')[1]}` : '' };
  });
  address.location = { hash, pathname, search };
  address.history = { replaceState };
  return {
    replaceState,
    restore: () => {
      address.location = before.location;
      address.history = before.history;
    },
  };
}
