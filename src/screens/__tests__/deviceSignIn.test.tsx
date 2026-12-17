import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';

import { getAuthClient, getProviderClient } from '@/api';
import { DEMO_CODE } from '@/api/adapters/demoBackend';
import type { DeviceKeysClient } from '@/api/auth';
import { ProviderError } from '@/api/errors';
import { setDeviceKeyStore } from '@/device/DeviceKeyStore';
import { readEnrolment } from '@/device/deviceSignIn';
import { createFakeDeviceKeyStore, type FakeDeviceKeyStore } from '@/device/fakeDeviceKeyStore';
import { payloadHash } from '@/device/messages';
import { confirmAction } from '@/lib/confirmAction';
import { NewPaymentScreen } from '@/screens/NewPaymentScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { SignInScreen } from '@/screens/SignInScreen';
import { useConfirmStore } from '@/state/confirm';
import { useSession } from '@/state/session';
import { requestStepUpCode, useStepUpStore } from '@/state/stepUp';
import { enrolTestPhone, installMockBackend, renderScreen, sleep, startTestSession } from '@/test/utils';

let phone: FakeDeviceKeyStore;
const keys = (): DeviceKeysClient => {
  const client = getAuthClient().deviceKeys;
  if (!client) throw new Error('device keys are off');
  return client;
};

beforeEach(async () => {
  installMockBackend({}, { deviceKeys: true });
  phone = createFakeDeviceKeyStore();
  setDeviceKeyStore(phone);
  useSession.setState({ session: null, signedOutReason: null });
  useStepUpStore.setState({ current: null });
  useConfirmStore.setState({ current: null });
  await AsyncStorage.clear();
});

/** A phone registered by finance@example.com, signed out again. */
async function registeredPhone() {
  await startTestSession('finance@example.com', { stepUp: true });
  const device = await enrolTestPhone('Work phone');
  await useSession.getState().signOut();
  phone.prompts.length = 0;
  return device;
}

async function toReviewAndSend(): Promise<void> {
  await fireEvent.press(await screen.findByText('Harbour Print Ltd'));
  await fireEvent.changeText(screen.getByTestId('payment-amount'), '250');
  await fireEvent.changeText(screen.getByTestId('payment-reference'), 'INV-77');
  await fireEvent.press(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.press(await screen.findByTestId('send-payment'));
  await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
}

describe('sign-in screen on a registered phone', () => {
  it('offers the phone’s check first, with "Use password and code instead" always there', async () => {
    await registeredPhone();
    await renderScreen(<SignInScreen />);
    expect(await screen.findByRole('button', { name: 'Sign in with Face ID' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Use password and code instead' })).toBeOnTheScreen();
    expect(screen.queryByTestId('sign-in-email')).toBeNull();
    // Nothing is asked of the phone until the person asks.
    expect(phone.prompts).toHaveLength(0);

    await fireEvent.press(screen.getByTestId('sign-in-use-password'));
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
    expect(screen.getByTestId('sign-in-password')).toBeOnTheScreen();
    // ...and the way back to the phone's check stays.
    expect(screen.getByTestId('sign-in-device-again')).toBeOnTheScreen();
    expect(useSession.getState().session).toBeNull();
  });

  it('signs in with the phone’s check, with no password and no code typed', async () => {
    await registeredPhone();
    const password = jest.spyOn(getAuthClient(), 'signIn');
    await renderScreen(<SignInScreen />);
    await fireEvent.press(await screen.findByTestId('sign-in-device'));
    await waitFor(() => expect(useSession.getState().session?.user.email).toBe('finance@example.com'));
    expect(phone.prompts).toHaveLength(1);
    expect(password).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', /You cancelled Face ID\./],
    ['failed', /Face ID did not confirm it was you\./],
    ['invalidated', /no longer set up on this phone/],
  ] as const)('a %s check signs NOBODY in: the password form comes up, with why', async (problem, why) => {
    await registeredPhone();
    phone.prompt = problem;
    const complete = jest.spyOn(keys(), 'completeSignIn');
    await renderScreen(<SignInScreen />);
    await fireEvent.press(await screen.findByTestId('sign-in-device'));
    expect(await screen.findByText(why)).toBeOnTheScreen();
    expect(screen.getByText(/Sign in with your password and a code from your authenticator app\./)).toBeOnTheScreen();
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
    expect(useSession.getState().session).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    await expect(getProviderClient().listBalances()).rejects.toMatchObject({ kind: 'unauthorized' });
    // A phone whose key is gone is not offered again; one that was only cancelled is.
    expect(screen.queryByTestId('sign-in-device-again') !== null).toBe(problem !== 'invalidated');
  });

  it('"Use password and code instead" is NEVER disabled: with the phone’s prompt up and not coming back, the password form is one press away', async () => {
    await registeredPhone();
    jest.spyOn(phone, 'sign').mockImplementation(() => new Promise<string>(() => undefined)); // never settles
    await renderScreen(<SignInScreen />);
    await fireEvent.press(await screen.findByTestId('sign-in-device'));
    await waitFor(() => expect(phone.sign).toHaveBeenCalled());
    expect(screen.getByTestId('sign-in-use-password')).toBeEnabled();
    await fireEvent.press(screen.getByTestId('sign-in-use-password'));
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
    expect(screen.getByTestId('sign-in-password')).toBeOnTheScreen();
    expect(useSession.getState().session).toBeNull();
  });

  it('a refusal by the backend keeps the phone’s registration (it is offered again); the password and code work as always', async () => {
    const device = await registeredPhone();
    jest.spyOn(keys(), 'completeSignIn').mockRejectedValueOnce(new ProviderError('validation', { reason: 'device_invalid' }));
    await renderScreen(<SignInScreen />);
    await fireEvent.press(await screen.findByTestId('sign-in-device'));
    expect(await screen.findByText(/That did not work with Face ID this time\./)).toBeOnTheScreen();
    expect(screen.getByTestId('sign-in-device-again')).toBeOnTheScreen();
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });
    expect(phone.keys.size).toBe(1);
    expect(useSession.getState().session).toBeNull();
  });

  it('a refusal by the backend signs nobody in either', async () => {
    await registeredPhone();
    jest.spyOn(keys(), 'completeSignIn').mockRejectedValueOnce(new Error('network'));
    await renderScreen(<SignInScreen />);
    await fireEvent.press(await screen.findByTestId('sign-in-device'));
    expect(await screen.findByTestId('sign-in-email')).toBeOnTheScreen();
    expect(useSession.getState().session).toBeNull();
  });

  it('shows nothing of it on a phone that is not registered, that cannot do it, or when the backend has it off', async () => {
    await renderScreen(<SignInScreen />);
    await sleep(20);
    expect(screen.queryByText(/Face ID/)).toBeNull();
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
  });
  it('...cannot do it', async () => {
    await registeredPhone();
    phone.available = false;
    await renderScreen(<SignInScreen />);
    await sleep(20);
    expect(screen.queryByText(/Face ID/)).toBeNull();
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
  });
  it('...backend off', async () => {
    await registeredPhone();
    installMockBackend();
    await renderScreen(<SignInScreen />);
    await sleep(20);
    expect(screen.queryByText(/Face ID/)).toBeNull();
    expect(screen.getByTestId('sign-in-email')).toBeOnTheScreen();
  });
});

describe('the step-up sheet on a registered phone', () => {
  const signedInOnRegisteredPhone = async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone('Work phone');
    phone.prompts.length = 0;
    return device;
  };

  it('the hold-to-send review leads into the phone’s check, which is for exactly the payment then sent, once', async () => {
    const device = await signedInOnRegisteredPhone();
    const create = jest.spyOn(getProviderClient(), 'createPayment');
    const byCode = jest.spyOn(getAuthClient(), 'authorizeAction');
    await renderScreen(<NewPaymentScreen />);
    await toReviewAndSend();
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const sent = create.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ beneficiaryId: 'sample-beneficiary-harbour', amount: '250.00', currency: 'GBP', reference: 'INV-77' });
    // One prompt, for the hash of exactly what was sent (the amount and the payee), on this phone.
    expect(phone.prompts).toHaveLength(1);
    expect(phone.prompts[0]?.message).toContain('action: payment.create');
    expect(phone.prompts[0]?.message).toContain(`payload: ${payloadHash(sent)}`);
    expect(phone.prompts[0]?.message).toContain(`device: ${device.id}`);
    expect(byCode).not.toHaveBeenCalled();
    expect(screen.queryByTestId('step-up-code')).toBeNull();
  });

  it.each(['cancelled', 'failed', 'invalidated'] as const)('a %s check NEVER proceeds: it becomes the code dialog, and nothing is sent until a right code', async (problem) => {
    await signedInOnRegisteredPhone();
    phone.prompt = problem;
    const create = jest.spyOn(getProviderClient(), 'createPayment');
    await renderScreen(<NewPaymentScreen />);
    await toReviewAndSend();
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.getByTestId('step-up-note')).toHaveTextContent(/Enter a code from your authenticator app instead\./);
    await sleep(20);
    expect(create).not.toHaveBeenCalled();
    expect(useStepUpStore.getState().current).not.toBeNull();

    await fireEvent.changeText(screen.getByTestId('step-up-code'), '111111');
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    expect(await screen.findByText(/That code is not right/)).toBeOnTheScreen();
    expect(create).not.toHaveBeenCalled();

    await fireEvent.changeText(screen.getByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('a failed check followed by Cancel sends nothing', async () => {
    await signedInOnRegisteredPhone();
    phone.prompt = 'failed';
    const create = jest.spyOn(getProviderClient(), 'createPayment');
    await renderScreen(<NewPaymentScreen />);
    await toReviewAndSend();
    await fireEvent.press(await screen.findByTestId('step-up-cancel'));
    await sleep(20);
    expect(create).not.toHaveBeenCalled();
    expect(useStepUpStore.getState().current).toBeNull();
  });

  it('"Use a code instead" is there while the phone is asked, and a check that fails afterwards cannot turn the answer into a yes', async () => {
    await signedInOnRegisteredPhone();
    // The prompt stays up until the test lets it go.
    let finish: (signature: string) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    jest.spyOn(phone, 'sign').mockImplementationOnce(
      () =>
        new Promise<string>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    await renderScreen(<SignInScreen />);
    let answer: Promise<boolean> = Promise.resolve(true);
    await act(async () => {
      answer = confirmAction({ title: 'Send this payment?', message: '£250.00 to Harbour Print Ltd', confirmLabel: 'Send payment', stepUp: { action: 'payment.create', payload: { amount: '250.00' } } });
    });
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    expect(await screen.findByRole('header', { name: 'Confirm with Face ID' })).toBeOnTheScreen();
    expect(screen.getByText('£250.00 to Harbour Print Ltd')).toBeOnTheScreen();
    expect(screen.getByTestId('step-up-use-code')).toBeEnabled();
    expect(screen.getByTestId('step-up-cancel')).toBeEnabled();
    let settled: boolean | null = null;
    void answer.then((value) => {
      settled = value;
    });
    void finish;
    // The code can be chosen while the phone is still being asked...
    await fireEvent.press(screen.getByTestId('step-up-use-code'));
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-note')).toBeNull();
    // ...and the check failing afterwards changes nothing.
    await act(async () => {
      fail(new Error('the sensor broke'));
      await sleep(20);
    });
    expect(screen.getByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-note')).toBeNull();
    expect(settled).toBeNull();
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
    await waitFor(() => expect(settled).toBe(false));
  });

  it('a check that breaks outright (throws) is not a yes either: the code is asked for', async () => {
    await renderScreen(<SignInScreen />);
    let settled: boolean | null = null;
    await act(async () => {
      void requestStepUpCode({ summary: 'Pay', authorize: async () => undefined, device: { name: 'Face ID', run: () => Promise.reject(new Error('broken')) } }).then((value) => {
        settled = value;
      });
    });
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.getByTestId('step-up-note')).toHaveTextContent(/Face ID did not confirm it was you\./);
    await sleep(20);
    expect(settled).toBeNull();
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
    await waitFor(() => expect(settled).toBe(false));
  });

  it('a check that comes back LATE settles only the request it was started for: cancelled, then another request, then the first check succeeds: the second is not answered by it and no permission is kept', async () => {
    await signedInOnRegisteredPhone();
    await renderScreen(<SignInScreen />);
    let finishFirst: (outcome: { ok: true }) => void = () => undefined;
    let firstStillWanted: (() => boolean) | null = null;
    let first: boolean | null = null;
    let second: boolean | null = null;
    await act(async () => {
      void requestStepUpCode({
        summary: 'First payment',
        authorize: async () => undefined,
        device: {
          name: 'Face ID',
          run: (stillWanted) => {
            firstStillWanted = stillWanted;
            return new Promise((resolve) => {
              finishFirst = resolve;
            });
          },
        },
      }).then((value) => {
        first = value;
      });
    });
    expect(await screen.findByRole('header', { name: 'Confirm with Face ID' })).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
    await waitFor(() => expect(first).toBe(false));
    // A different request is now on screen (code only).
    await act(async () => {
      void requestStepUpCode({ summary: 'Second payment', authorize: async () => undefined }).then((value) => {
        second = value;
      });
    });
    expect(await screen.findByText('Second payment')).toBeOnTheScreen();
    // The first check now "succeeds".
    expect((firstStillWanted as (() => boolean) | null)?.()).toBe(false);
    await act(async () => {
      finishFirst({ ok: true });
      await sleep(20);
    });
    expect(second).toBeNull();
    expect(screen.getByText('Second payment')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('step-up-cancel'));
    await waitFor(() => expect(second).toBe(false));
  });

  it('is the plain code dialog, as before, on a phone that is not registered and for somebody else’s registration', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const create = jest.spyOn(getProviderClient(), 'createPayment');
    await renderScreen(<NewPaymentScreen />);
    await toReviewAndSend();
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-note')).toBeNull();
    expect(screen.queryByText(/Face ID/)).toBeNull();
    expect(phone.prompts).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('settings: "Sign in with Face ID"', () => {
  it('is not shown at all where the phone cannot do it or the backend has it off', async () => {
    phone.available = false;
    await startTestSession('finance@example.com', { stepUp: true });
    await renderScreen(<SettingsScreen />);
    await sleep(20);
    expect(screen.queryByTestId('device-sign-in-card')).toBeNull();
    expect(screen.queryByText(/Face ID/)).toBeNull();
  });
  it('...backend off', async () => {
    installMockBackend();
    await startTestSession('finance@example.com', { stepUp: true });
    await renderScreen(<SettingsScreen />);
    await sleep(20);
    expect(screen.queryByTestId('device-sign-in-card')).toBeNull();
    expect(screen.queryByText(/Face ID/)).toBeNull();
  });

  it('is named for the phone’s own kind of check', async () => {
    phone.biometric = 'fingerprint';
    await startTestSession('finance@example.com', { stepUp: true });
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByRole('header', { name: 'Sign in with Touch ID' })).toBeOnTheScreen();
  });

  it('turning it on asks for the authenticator code (never the phone’s check in its place), then the phone’s check, then lists the phone', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByRole('header', { name: 'Sign in with Face ID' })).toBeOnTheScreen();
    const toggle = await screen.findByTestId('device-sign-in-switch');
    await waitFor(() => expect(screen.getByTestId('device-sign-in-switch')).toBeEnabled());
    expect(toggle.props.value).toBe(false);
    await fireEvent.changeText(screen.getByTestId('device-sign-in-name'), 'Work phone');
    await fireEvent(screen.getByTestId('device-sign-in-switch'), 'valueChange', true);

    // The code, with what it is for. No biometric choice here.
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.getByText(/Turn on signing in with Face ID for this phone \("Work phone"\)/)).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-device')).toBeNull();
    expect(phone.prompts).toHaveLength(0);
    await fireEvent.changeText(screen.getByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));

    expect(await screen.findByText('Work phone (this phone)')).toBeOnTheScreen();
    expect(screen.getByTestId('device-sign-in-switch').props.value).toBe(true);
    expect(phone.prompts).toHaveLength(1);
    expect((await keys().list()).items).toHaveLength(1);
    expect(await readEnrolment()).not.toBeNull();
  });

  it('cancelling the code, or a cancelled check, turns nothing on', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await renderScreen(<SettingsScreen />);
    await waitFor(() => expect(screen.getByTestId('device-sign-in-switch')).toBeEnabled());
    await fireEvent(screen.getByTestId('device-sign-in-switch'), 'valueChange', true);
    await fireEvent.press(await screen.findByTestId('step-up-cancel'));
    expect(await screen.findByText('Signing in with Face ID was not turned on.')).toBeOnTheScreen();

    phone.prompt = 'cancelled';
    await fireEvent(screen.getByTestId('device-sign-in-switch'), 'valueChange', true);
    await fireEvent.changeText(await screen.findByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(phone.prompts).toHaveLength(1));
    await sleep(20);
    expect(screen.getByTestId('device-sign-in-switch').props.value).toBe(false);
    expect((await keys().list()).items).toEqual([]);
    expect(await readEnrolment()).toBeNull();
    expect(phone.keys.size).toBe(0);
  });

  it('removing this phone needs a fresh check; then the phone is gone from the list, its key is deleted and it is forgotten', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone('Work phone');
    phone.prompts.length = 0;
    phone.prompt = 'cancelled'; // the phone's own check is offered first; cancelled, so the code
    const remove = jest.spyOn(keys(), 'remove');
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByText('Work phone (this phone)')).toBeOnTheScreen();
    await fireEvent(screen.getByTestId('device-sign-in-switch'), 'valueChange', false);
    expect(await screen.findByText('Remove this phone?')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('confirm-dialog-confirm'));
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(remove).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(device.id));
    await waitFor(() => expect(screen.queryByText('Work phone (this phone)')).toBeNull());
    expect(screen.getByTestId('device-sign-in-switch').props.value).toBe(false);
    expect(await readEnrolment()).toBeNull();
    expect(phone.keys.size).toBe(0);
    expect((await keys().list()).items).toEqual([]);
  });

  it('declining the confirmation, or cancelling the check, removes nothing', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await enrolTestPhone('Work phone');
    phone.prompt = 'failed';
    const remove = jest.spyOn(keys(), 'remove');
    await renderScreen(<SettingsScreen />);
    await fireEvent.press(await screen.findByTestId('device-remove-this'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-cancel'));
    await fireEvent.press(screen.getByTestId('device-remove-this'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    await fireEvent.press(await screen.findByTestId('step-up-cancel'));
    await sleep(20);
    expect(remove).not.toHaveBeenCalled();
    expect((await keys().list()).items).toHaveLength(1);
    expect(await readEnrolment()).not.toBeNull();
  });

  it('removing ANOTHER phone asks for the code straight away (this phone’s check is not offered for it)', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await enrolTestPhone('Old phone');
    await AsyncStorage.clear(); // this phone is now a different, registered one
    const mine = await enrolTestPhone('This phone');
    phone.prompts.length = 0;
    const remove = jest.spyOn(keys(), 'remove');
    await renderScreen(<SettingsScreen />);
    await fireEvent.press(await screen.findByTestId('device-remove-other'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-device')).toBeNull();
    expect(screen.queryByTestId('step-up-note')).toBeNull();
    expect(phone.prompts).toHaveLength(0);
    await fireEvent.changeText(screen.getByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('device-remove-other')).toBeNull());
    expect((await keys().list()).items.map((item) => item.id)).toEqual([mine.id]);
    expect(await readEnrolment()).toMatchObject({ deviceId: mine.id });
  });

  it('a phone the backend’s list no longer has is forgotten when Settings reads the list; one it still has is kept', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone('Work phone');
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByText('Work phone (this phone)')).toBeOnTheScreen();
    expect(await readEnrolment()).not.toBeNull();
    // Removed from elsewhere.
    await getAuthClient().authorizeAction('device.remove', { deviceId: device.id }, DEMO_CODE);
    await keys().remove(device.id);
    await renderScreen(<SettingsScreen />);
    await waitFor(async () => expect(await readEnrolment()).toBeNull());
    expect(phone.keys.size).toBe(0);
  });

  it('when removing this phone ends the session (it was one the phone had opened), the app signs out in the usual way', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await enrolTestPhone('Work phone');
    // Once the phone is removed, the backend says the session is over.
    const remove = jest.spyOn(keys(), 'remove');
    const list = keys().list.bind(keys());
    jest.spyOn(keys(), 'list').mockImplementation(() => (remove.mock.calls.length > 0 ? Promise.reject(new ProviderError('unauthorized')) : list()));
    await renderScreen(<SettingsScreen />);
    await fireEvent.press(await screen.findByTestId('device-remove-this'));
    // (The phone's own check answers for its own removal.)
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(useSession.getState().signedOutReason).toBe('expired');
    expect(await readEnrolment()).toBeNull();
  });

  it('at the limit, says so and does not offer to turn it on here', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const { max } = await keys().list();
    for (let count = 0; count < max; count += 1) await enrolTestPhone(`Phone ${count}`);
    await AsyncStorage.clear(); // as seen from a further phone
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByText(new RegExp(`already on for ${max} phones`))).toBeOnTheScreen();
    expect(screen.getByTestId('device-sign-in-switch')).toBeDisabled();
    expect(screen.queryByTestId('device-sign-in-name')).toBeNull();
    expect(screen.getAllByTestId('device-remove-other')).toHaveLength(max);
  });
});

describe('settings: "Sign out everywhere"', () => {
  it('takes the authenticator code (never the phone’s check, even on a registered phone); then every phone is removed, this phone forgets its registration and the app is signed out', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone('Work phone');
    phone.prompts.length = 0;
    const everywhere = jest.spyOn(getAuthClient(), 'signOutEverywhere' as never);
    await renderScreen(<SettingsScreen />);
    await fireEvent.press(await screen.findByTestId('sign-out-everywhere'));
    expect(await screen.findByText('Sign out everywhere?')).toBeOnTheScreen();
    expect(screen.getByText(/signed out on every device, this one included, and signing in with a phone’s own check is turned off on every phone/)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('confirm-dialog-confirm'));
    expect(await screen.findByText('Enter your authenticator code')).toBeOnTheScreen();
    expect(screen.queryByTestId('step-up-device')).toBeNull();
    expect(phone.prompts).toHaveLength(0);
    expect(everywhere).not.toHaveBeenCalled();
    expect(useSession.getState().session).not.toBeNull();

    await fireEvent.changeText(screen.getByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(everywhere).toHaveBeenCalledTimes(1);
    await waitFor(async () => expect(await readEnrolment()).toBeNull());
    expect(phone.keys.size).toBe(0);
    await expect(getProviderClient().listBalances()).rejects.toMatchObject({ kind: 'unauthorized' });
    // The phone is gone on the backend too.
    await startTestSession('finance@example.com', { stepUp: true });
    expect((await keys().list()).items.map((item) => item.id)).not.toContain(device.id);
    expect((await keys().list()).items).toEqual([]);
  });

  it('cancelled at the confirmation or at the code, or refused by the backend: still signed in, nothing removed', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    await enrolTestPhone('Work phone');
    const everywhere = jest.spyOn(getAuthClient(), 'signOutEverywhere' as never) as unknown as jest.SpyInstance<Promise<void>, []>;
    await renderScreen(<SettingsScreen />);
    await fireEvent.press(await screen.findByTestId('sign-out-everywhere'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-cancel'));
    await fireEvent.press(screen.getByTestId('sign-out-everywhere'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    await fireEvent.press(await screen.findByTestId('step-up-cancel'));
    await sleep(20);
    expect(everywhere).not.toHaveBeenCalled();
    // Refused by the backend.
    everywhere.mockRejectedValueOnce(new ProviderError('rate_limited'));
    await fireEvent.press(screen.getByTestId('sign-out-everywhere'));
    await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
    await fireEvent.changeText(await screen.findByTestId('step-up-code'), DEMO_CODE);
    await fireEvent.press(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(everywhere).toHaveBeenCalledTimes(1));
    await sleep(20);
    expect(useSession.getState().session).not.toBeNull();
    expect(await readEnrolment()).not.toBeNull();
    expect((await keys().list()).items).toHaveLength(1);
  });
});
