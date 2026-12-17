import AsyncStorage from '@react-native-async-storage/async-storage';

import { getAuthClient, getProviderClient } from '@/api';
import { DEMO_CODE } from '@/api/adapters/demoBackend';
import type { DeviceKeysClient } from '@/api/auth';
import { ProviderError } from '@/api/errors';
import { biometricName, getDeviceKeyStore, noDeviceKeyStore, setDeviceKeyStore } from '@/device/DeviceKeyStore';
import { deviceSignInStatus, deviceStepUpFor, readEnrolment, reconcileEnrolment, signInWithDevice, stepUpWithDevice, turnOnDeviceSignIn } from '@/device/deviceSignIn';
import { createFakeDeviceKeyStore, fakeSignature, type FakeDeviceKeyStore } from '@/device/fakeDeviceKeyStore';
import { enrolmentMessage, isSignInQuestion, isStepUpQuestion, payloadHash } from '@/device/messages';
import { useSession } from '@/state/session';
import { useStepUpStore } from '@/state/stepUp';
import { enrolTestPhone, installMockBackend, sleep, startTestSession } from '@/test/utils';

let phone: FakeDeviceKeyStore;
const keys = (): DeviceKeysClient => {
  const client = getAuthClient().deviceKeys;
  if (!client) throw new Error('device keys are off');
  return client;
};
const PAYMENT = { beneficiaryId: 'sample-beneficiary-harbour', amount: '250.00', currency: 'GBP', reference: 'INV-77', idempotencyKey: 'payment-1' };

beforeEach(async () => {
  installMockBackend({}, { deviceKeys: true });
  phone = createFakeDeviceKeyStore();
  setDeviceKeyStore(phone);
  useSession.setState({ session: null, signedOutReason: null });
  useStepUpStore.setState({ current: null });
  await AsyncStorage.clear();
});

describe('whether biometric sign-in is offered at all', () => {
  it('is not offered where the native module is missing (Expo Go, the web, this test runner): the real store is the empty one', async () => {
    setDeviceKeyStore(null);
    expect(getDeviceKeyStore()).toBe(noDeviceKeyStore);
    expect(await getDeviceKeyStore().isAvailable()).toBe(false);
    await expect(getDeviceKeyStore().sign('k', 'm', 'p')).rejects.toMatchObject({ problem: 'unavailable' });
    expect((await deviceSignInStatus()).offered).toBe(false);
    expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'unavailable' });
  });

  it('is not offered when the phone has no biometrics enrolled, when the backend has it switched off, or when the session says so', async () => {
    phone.available = false;
    expect((await deviceSignInStatus()).offered).toBe(false);
    phone.available = true;
    expect((await deviceSignInStatus()).offered).toBe(true);
    expect((await deviceSignInStatus(false)).offered).toBe(false);

    installMockBackend(); // the kill switch: the backend has no such thing
    expect(getAuthClient().deviceKeys).toBeNull();
    expect((await deviceSignInStatus()).offered).toBe(false);
    const session = await startTestSession('finance@example.com', { stepUp: true });
    expect(session.capabilities.deviceKeys).toBe(false);
    expect(session.stepUpActions).not.toContain('device.enrol');
    expect(await deviceStepUpFor('payment.create')).toBeNull();
    await expect(turnOnDeviceSignIn('Phone', { code: 'c', biometric: 'b' })).rejects.toMatchObject({ problem: 'unavailable' });
  });

  it('is called what the phone calls it', () => {
    expect(biometricName('face', 'ios')).toBe('Face ID');
    expect(biometricName('fingerprint', 'ios')).toBe('Touch ID');
    expect(biometricName('biometrics', 'ios')).toBe('Face ID or Touch ID');
    expect(biometricName('biometrics', 'android')).toBe('fingerprint or face unlock');
    expect(biometricName('fingerprint', 'android')).toBe('your fingerprint');
    expect(biometricName('face', 'android')).toBe('face unlock');
  });
});

describe('turning it on', () => {
  it('takes the authenticator CODE and the new key’s own signature over the registration; the phone then remembers which phone it is, and no secret', async () => {
    const session = await startTestSession('finance@example.com', { stepUp: true });
    expect(session.stepUpActions).toEqual(expect.arrayContaining(['device.enrol', 'device.remove']));
    const authorize = jest.spyOn(getAuthClient(), 'authorizeAction');
    const device = await enrolTestPhone('  Work phone  ');
    expect(device).toMatchObject({ name: 'Work phone', platform: 'ios', lastUsedAt: null });
    // The code was for exactly this registration: this key, this name.
    const [publicKey] = [...phone.keys.values()];
    expect(authorize).toHaveBeenCalledWith('device.enrol', { publicKey, name: 'Work phone', platform: 'ios' }, DEMO_CODE);
    // One biometric prompt: the new key signing its own registration.
    expect(phone.prompts).toHaveLength(1);
    expect(phone.prompts[0]?.message).toContain('Global Connect device enrolment v1');
    expect(phone.prompts[0]?.message).toContain(`key: ${publicKey}`);
    expect(await readEnrolment()).toEqual({ deviceId: device.id, keyId: [...phone.keys.keys()][0], userId: session.user.id });
    const stored = JSON.stringify(await Promise.all((await AsyncStorage.getAllKeys()).map((key) => AsyncStorage.getItem(key))));
    expect(stored).not.toMatch(/token|password|secret|signature|fakekey/i);
    expect((await keys().list()).items).toEqual([device]);
  });

  it('does nothing when the code is cancelled, or the phone’s check is cancelled or fails: no phone registered, no key left behind', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const cancelled = turnOnDeviceSignIn('Phone', { code: 'c', biometric: 'b' });
    while (useStepUpStore.getState().current === null) await sleep(1);
    useStepUpStore.getState().settle(false);
    expect(await cancelled).toBeNull();
    expect(phone.prompts).toHaveLength(0);

    for (const problem of ['cancelled', 'failed'] as const) {
      phone.prompt = problem;
      await expect(enrolTestPhone()).rejects.toThrow('The phone was not registered');
    }
    expect(phone.keys.size).toBe(0);
    expect(await readEnrolment()).toBeNull();
    expect((await keys().list()).items).toEqual([]);
  });

  it('is refused without the code, with a proof made by another key, and past the limit', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const input = { publicKey: (await phone.create('k1')).publicKey, name: 'Phone', platform: 'ios' as const };
    // No code first.
    await expect(keys().enrol(input, (message) => phone.sign('k1', message, 'p'))).rejects.toMatchObject({ reason: 'step_up_required' });
    // A code for a DIFFERENT registration does not carry over.
    await getAuthClient().authorizeAction('device.enrol', { ...input, name: 'Another' }, DEMO_CODE);
    await expect(keys().enrol(input, (message) => phone.sign('k1', message, 'p'))).rejects.toMatchObject({ reason: 'step_up_required' });
    // The right code, but the proof is by a key that is not the one being registered.
    await phone.create('k2');
    await getAuthClient().authorizeAction('device.enrol', input, DEMO_CODE);
    await expect(keys().enrol(input, (message) => phone.sign('k2', message, 'p'))).rejects.toBeInstanceOf(ProviderError);
    // ...and that used the code up.
    await expect(keys().enrol(input, (message) => phone.sign('k1', message, 'p'))).rejects.toMatchObject({ reason: 'step_up_required' });
    expect((await keys().list()).items).toEqual([]);

    const { max } = await keys().list();
    for (let count = 0; count < max; count += 1) await enrolTestPhone(`Phone ${count}`);
    await expect(enrolTestPhone('One too many')).rejects.toMatchObject({ reason: 'too_many_devices' });
    expect((await keys().list()).items).toHaveLength(max);
    // The key made for the refused registration is not left in the phone (k1, k2 and the last one registered are).
    expect(phone.keys.size).toBe(3);
  });

  it('removing a phone is refused without a fresh check for exactly that phone', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone();
    await expect(keys().remove(device.id)).rejects.toMatchObject({ reason: 'step_up_required' });
    await getAuthClient().authorizeAction('device.remove', { deviceId: 'dev_another' }, DEMO_CODE);
    await expect(keys().remove(device.id)).rejects.toMatchObject({ reason: 'step_up_required' });
    expect((await keys().list()).items).toHaveLength(1);
  });

  it('a phone cannot vouch for a new phone: the step-up for registering is never offered to, or answered for, a phone', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone();
    expect(await deviceStepUpFor('device.enrol')).toBeNull();
    expect(await deviceStepUpFor('payment.create')).not.toBeNull();
    await expect(keys().stepUpChallenge('device.enrol', { publicKey: 'x', name: 'n', platform: 'ios' }, device.id)).rejects.toMatchObject({ reason: 'device_invalid' });
  });
});

describe('signing in with the phone', () => {
  const enrolAndSignOut = async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone();
    await useSession.getState().signOut();
    phone.prompts.length = 0;
    return device;
  };

  it('signs in with the phone’s signature over a sign-in question for THIS phone, and the phone stays registered after sign-out', async () => {
    const device = await enrolAndSignOut();
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });
    const outcome = await signInWithDevice();
    expect(outcome).toMatchObject({ ok: true, result: { session: { user: { email: 'finance@example.com' } } } });
    expect(phone.prompts).toHaveLength(1);
    expect(phone.prompts[0]?.title).toBe('Sign in to Global Connect');
    expect(isSignInQuestion(phone.prompts[0]?.message ?? '', device.id)).toBe(true);
    await expect(getProviderClient().listBalances()).resolves.toBeDefined();
  });

  it.each(['cancelled', 'failed', 'unavailable'] as const)('a %s biometric check is NOT a sign-in: nobody is signed in and the phone stays registered', async (problem) => {
    await enrolAndSignOut();
    const complete = jest.spyOn(keys(), 'completeSignIn');
    phone.prompt = problem;
    const outcome = await signInWithDevice();
    expect(outcome).toMatchObject({ ok: false, problem });
    expect(outcome).not.toHaveProperty('result');
    expect(complete).not.toHaveBeenCalled();
    await expect(getProviderClient().listBalances()).rejects.toMatchObject({ kind: 'unauthorized' });
    expect(await readEnrolment()).not.toBeNull();
  });

  it('a key the phone has destroyed (its biometrics changed) is not a sign-in, and the phone forgets its registration', async () => {
    await enrolAndSignOut();
    phone.prompt = 'invalidated';
    expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'no_longer_set_up' });
    expect(await readEnrolment()).toBeNull();
    expect((await deviceSignInStatus()).enrolment).toBeNull();
  });

  it('a question works once and for a short time; a wrong signature, another phone’s question and a removed phone all get the one refusal', async () => {
    const device = await enrolAndSignOut();
    const [keyId] = [...phone.keys.keys()];
    const sign = (message: string) => phone.sign(keyId ?? '', message, 'p');
    const refusal = { kind: 'validation', reason: 'device_invalid' };

    // Once only.
    const first = await keys().signInChallenge(device.id);
    const signature = await sign(first.message);
    await expect(keys().completeSignIn(first.challengeId, signature)).resolves.toBeDefined();
    await expect(keys().completeSignIn(first.challengeId, signature)).rejects.toMatchObject(refusal);
    // A wrong signature, which also uses the question up.
    const second = await keys().signInChallenge(device.id);
    await expect(keys().completeSignIn(second.challengeId, fakeSignature('some-other-key', second.message))).rejects.toMatchObject(refusal);
    await expect(keys().completeSignIn(second.challengeId, await sign(second.message))).rejects.toMatchObject(refusal);
    // Expired.
    const third = await keys().signInChallenge(device.id);
    const late = await sign(third.message);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + third.expiresInSeconds * 1000 + 1);
    await expect(keys().completeSignIn(third.challengeId, late)).rejects.toMatchObject(refusal);
    jest.spyOn(Date, 'now').mockRestore();
    // A phone nobody registered gets a question like any other, which nothing answers.
    const decoy = await keys().signInChallenge('dev_nobody');
    expect(decoy.message).toContain('device: dev_nobody');
    await expect(keys().completeSignIn(decoy.challengeId, await sign(decoy.message))).rejects.toMatchObject(refusal);
    // A step-up question does not sign anybody in.
    await startTestSession('finance@example.com', { stepUp: true });
    const stepUp = await keys().stepUpChallenge('payment.create', PAYMENT, device.id);
    await expect(keys().completeSignIn(stepUp.challengeId, await sign(stepUp.message))).rejects.toMatchObject(refusal);
    // Removed: the question it was already asked dies with it.
    const fourth = await keys().signInChallenge(device.id);
    await getAuthClient().authorizeAction('device.remove', { deviceId: device.id }, DEMO_CODE);
    await keys().remove(device.id);
    await expect(keys().completeSignIn(fourth.challengeId, await sign(fourth.message))).rejects.toMatchObject(refusal);
  });

  it('a refusal by the backend at sign-in does NOT throw the key away: the registration is kept, and forgotten only once the backend’s own list (read after signing in) no longer has this phone', async () => {
    const device = await enrolAndSignOut();
    await startTestSession('finance@example.com', { stepUp: true });
    await getAuthClient().authorizeAction('device.remove', { deviceId: device.id }, DEMO_CODE);
    await keys().remove(device.id); // as if removed from elsewhere: this phone was not told
    await useSession.getState().signOut();
    // Signed out, the app cannot know WHY it was refused (removed? a question that ran out? this phone locked for a while?).
    expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'refused' });
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });
    expect(phone.keys.size).toBe(1);
    // Signed in (with password and code), the backend's list is the authority: the phone is not on it.
    await startTestSession('finance@example.com', { stepUp: true });
    expect(await reconcileEnrolment()).toBe(false);
    expect(await readEnrolment()).toBeNull();
    expect(phone.keys.size).toBe(0);
  });

  it('a refusal while the phone IS still registered (its biometric path locked for a while, say) forgets nothing, signed out or signed in', async () => {
    const device = await enrolAndSignOut();
    const refusal = new ProviderError('validation', { reason: 'device_invalid' });
    jest.spyOn(keys(), 'completeSignIn').mockRejectedValueOnce(refusal);
    expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'refused' });
    expect(await readEnrolment()).not.toBeNull();
    // Signed in: a refused step-up asks the list, finds the phone there, and keeps it.
    await startTestSession('finance@example.com', { stepUp: true });
    const offer = await deviceStepUpFor('payment.create', PAYMENT);
    jest.spyOn(keys(), 'authorizeAction').mockRejectedValueOnce(refusal);
    expect(await stepUpWithDevice('payment.create', PAYMENT, offer!.enrolment, offer!.name, 'Send?')).toMatchObject({ ok: false, problem: 'refused' });
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });
    expect(await reconcileEnrolment()).toBe(true);
    // The list cannot be read: nothing is concluded from that.
    jest.spyOn(keys(), 'list').mockRejectedValueOnce(new Error('offline'));
    expect(await reconcileEnrolment()).toBe(true);
    expect(await readEnrolment()).not.toBeNull();
    // Somebody else signed in on this phone: their list says nothing about the owner's registration.
    await useSession.getState().signOut();
    await startTestSession('approver@example.com', { stepUp: true });
    expect(await reconcileEnrolment()).toBe(true);
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });
    expect(phone.keys.size).toBe(1);
  });

  it('a refused step-up for a phone that is gone from the list is "no longer set up", and only then is the key deleted', async () => {
    await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone();
    const offer = await deviceStepUpFor('payment.create', PAYMENT);
    // Removed behind the app's back.
    await getAuthClient().authorizeAction('device.remove', { deviceId: device.id }, DEMO_CODE);
    await keys().remove(device.id);
    expect(await stepUpWithDevice('payment.create', PAYMENT, offer!.enrolment, offer!.name, 'Send?')).toMatchObject({ ok: false, problem: 'no_longer_set_up' });
    expect(await readEnrolment()).toBeNull();
    expect(phone.keys.size).toBe(0);
  });

  it('a question that ran out while the prompt was up is not sent: the phone is simply asked again (once)', async () => {
    const device = await enrolAndSignOut();
    const complete = jest.spyOn(keys(), 'completeSignIn');
    const realSign = phone.sign.bind(phone);
    // The first prompt takes longer than the question lasts.
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let slow = 1;
    jest.spyOn(phone, 'sign').mockImplementation(async (...args) => {
      if (slow > 0) {
        slow -= 1;
        now += 61_000;
      }
      return realSign(...args);
    });
    const outcome = await signInWithDevice();
    expect(outcome).toMatchObject({ ok: true });
    expect(phone.prompts).toHaveLength(2);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toBe(/challenge: (\S+)/.exec(phone.prompts[1]?.message ?? '')?.[1]);
    expect(await readEnrolment()).toMatchObject({ deviceId: device.id });

    // Slow every time: asked twice, nothing sent, not signed in, and the registration is kept.
    await useSession.getState().signOut();
    complete.mockClear();
    slow = 5;
    expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'refused' });
    expect(complete).not.toHaveBeenCalled();
    expect(await readEnrolment()).not.toBeNull();
  });

  it('does not sign a "sign-in question" that is really something else', async () => {
    const device = await enrolAndSignOut();
    for (const message of [`Global Connect device check v1\npurpose: step_up\nchallenge: c\ndevice: ${device.id}`, 'Global Connect device check v1\npurpose: sign_in\nchallenge: c\ndevice: dev_other', `Pay 1000\npurpose: sign_in\ndevice: ${device.id}`]) {
      jest.spyOn(keys(), 'signInChallenge').mockResolvedValueOnce({ challengeId: 'c', message, expiresInSeconds: 60 });
      expect(await signInWithDevice()).toMatchObject({ ok: false, problem: 'refused' });
    }
    expect(phone.prompts).toHaveLength(0);
  });
});

describe('the phone in place of a code', () => {
  const enrolled = async () => {
    const session = await startTestSession('finance@example.com', { stepUp: true });
    const device = await enrolTestPhone();
    phone.prompts.length = 0;
    const offer = await deviceStepUpFor('payment.create');
    if (!offer) throw new Error('not offered');
    return { session, device, offer };
  };

  it('signs a question that names this action and the hash of this exact payload, and only then is permission given', async () => {
    const { device, offer } = await enrolled();
    const authorize = jest.spyOn(keys(), 'authorizeAction');
    expect(await stepUpWithDevice('payment.create', PAYMENT, offer.enrolment, offer.name, 'Send this payment?')).toEqual({ ok: true });
    expect(phone.prompts).toEqual([{ title: 'Send this payment?', message: expect.stringContaining(`payload: ${payloadHash(PAYMENT)}`) }]);
    expect(phone.prompts[0]?.message).toContain('action: payment.create');
    expect(phone.prompts[0]?.message).toContain(`device: ${device.id}`);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('does NOT sign a question for another amount, another payee, another action or another phone', async () => {
    const { device, offer } = await enrolled();
    const authorize = jest.spyOn(keys(), 'authorizeAction');
    const real = keys().stepUpChallenge.bind(keys());
    const swaps: [string, () => ReturnType<DeviceKeysClient['stepUpChallenge']>][] = [
      ['another amount', () => real('payment.create', { ...PAYMENT, amount: '9250.00' }, device.id)],
      ['another payee', () => real('payment.create', { ...PAYMENT, beneficiaryId: 'somebody-else' }, device.id)],
      ['another action', () => real('conversion.book', PAYMENT, device.id)],
      ['a sign-in', () => keys().signInChallenge(device.id)],
    ];
    for (const [, swap] of swaps) {
      jest.spyOn(keys(), 'stepUpChallenge').mockImplementationOnce(swap);
      expect(await stepUpWithDevice('payment.create', PAYMENT, offer.enrolment, offer.name, 'Send?')).toMatchObject({ ok: false, problem: 'refused' });
    }
    expect(phone.prompts).toHaveLength(0);
    expect(authorize).not.toHaveBeenCalled();
    expect(isStepUpQuestion((await real('payment.create', PAYMENT, device.id)).message, 'dev_other', 'payment.create', PAYMENT)).toBe(false);
  });

  it('the backend refuses a signature offered for a different payload or action than the question was for', async () => {
    const { device } = await enrolled();
    const [keyId] = [...phone.keys.keys()];
    const question = await keys().stepUpChallenge('payment.create', PAYMENT, device.id);
    const signature = await phone.sign(keyId ?? '', question.message, 'p');
    await expect(keys().authorizeAction('payment.create', { ...PAYMENT, amount: '9250.00' }, question.challengeId, signature)).rejects.toMatchObject({ reason: 'device_invalid' });
    // ...and the question is used up by that.
    await expect(keys().authorizeAction('payment.create', PAYMENT, question.challengeId, signature)).rejects.toMatchObject({ reason: 'device_invalid' });
  });

  it.each(['cancelled', 'failed', 'unavailable', 'invalidated'] as const)('a %s check gives NO permission', async (problem) => {
    const { offer } = await enrolled();
    const authorize = jest.spyOn(keys(), 'authorizeAction');
    phone.prompt = problem;
    const outcome = await stepUpWithDevice('payment.create', PAYMENT, offer.enrolment, offer.name, 'Send?');
    expect(outcome.ok).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('a phone answers only for itself: removing ANOTHER phone, registering one and signing out everywhere are never offered to it, and the backend refuses to ask it', async () => {
    const { device } = await enrolled();
    expect(await deviceStepUpFor('device.remove', { deviceId: device.id })).not.toBeNull();
    expect(await deviceStepUpFor('device.remove', { deviceId: 'dev_another' })).toBeNull();
    expect(await deviceStepUpFor('device.remove')).toBeNull();
    expect(await deviceStepUpFor('account.sign_out_everywhere', {})).toBeNull();
    expect(await deviceStepUpFor('device.enrol', {})).toBeNull();
    for (const [action, payload] of [['device.remove', { deviceId: 'dev_another' }], ['account.sign_out_everywhere', {}], ['device.enrol', {}]] as const) {
      await expect(keys().stepUpChallenge(action, payload, device.id)).rejects.toMatchObject({ reason: 'device_invalid' });
    }
    await expect(keys().stepUpChallenge('device.remove', { deviceId: device.id }, device.id)).resolves.toBeDefined();
  });

  it('a result that is no longer wanted is not a success: cancelled while the prompt was up, nothing is sent; cancelled while it was being sent, the permission is thrown away', async () => {
    const { device, offer } = await enrolled();
    const authorize = jest.spyOn(keys(), 'authorizeAction');
    const discard = jest.spyOn(keys(), 'discardAuthorization');
    // Cancelled during the prompt.
    expect(await stepUpWithDevice('payment.create', PAYMENT, offer.enrolment, offer.name, 'Send?', () => false)).toMatchObject({ ok: false, problem: 'cancelled' });
    expect(phone.prompts).toHaveLength(1);
    expect(authorize).not.toHaveBeenCalled();
    // Cancelled while the answer was on its way: the permission the backend gave is not kept.
    let wanted = true;
    authorize.mockImplementationOnce(async (...args) => {
      await Promise.resolve();
      wanted = false;
      authorize.mockRestore();
      return keys().authorizeAction(...args);
    });
    const removal = { deviceId: device.id };
    expect(await stepUpWithDevice('device.remove', removal, offer.enrolment, offer.name, 'Remove?', () => wanted)).toMatchObject({ ok: false, problem: 'cancelled' });
    expect(discard).toHaveBeenCalledWith('device.remove', removal);
    await expect(keys().remove(device.id)).rejects.toMatchObject({ reason: 'step_up_required' });
    expect((await keys().list()).items).toHaveLength(1);
  });

  it('sign out everywhere (in the demo as on the server) takes the code, removes every phone and ends the session', async () => {
    const { device } = await enrolled();
    const everywhere = getAuthClient().signOutEverywhere;
    await expect(everywhere?.()).rejects.toMatchObject({ reason: 'step_up_required' });
    await getAuthClient().authorizeAction('account.sign_out_everywhere', {}, DEMO_CODE);
    await everywhere?.();
    await expect(getProviderClient().listBalances()).rejects.toMatchObject({ kind: 'unauthorized' });
    const question = await keys().signInChallenge(device.id);
    await expect(keys().completeSignIn(question.challengeId, await phone.sign([...phone.keys.keys()][0] ?? '', question.message, 'p'))).rejects.toMatchObject({ reason: 'device_invalid' });
  });

  it('is offered only to the person who registered this phone', async () => {
    await enrolled();
    await useSession.getState().signOut();
    await startTestSession('approver@example.com', { stepUp: true });
    expect(await readEnrolment()).not.toBeNull();
    expect(await deviceStepUpFor('payment.create')).toBeNull();
  });

  it('the registration text binds the key, the name, the platform and the one-time permission', () => {
    const input = { publicKey: 'K', name: 'N', platform: 'ios' };
    expect(enrolmentMessage(input, 'permission-1')).not.toBe(enrolmentMessage(input, 'permission-2'));
    expect(enrolmentMessage(input, 'permission-1')).not.toContain('permission-1');
    expect(enrolmentMessage({ ...input, name: 'M' }, 'permission-1')).not.toBe(enrolmentMessage(input, 'permission-1'));
  });
});
