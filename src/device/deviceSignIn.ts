/**
 * BIOMETRIC SIGN-IN, the app's half: turning it on for this phone, signing in with it, and using it in place of
 * an authenticator code. The rules, all in this one file:
 *
 *  - It is OFFERED only when the phone can do it (DeviceKeyStore.isAvailable), the backend accepts it
 *    (`capabilities.deviceKeys`, or simply that it answers) and, to use it, this phone has been registered.
 *    Otherwise nothing about the app changes.
 *  - A failed, cancelled or impossible biometric check is NEVER a success. Every function here that can end that
 *    way says so in its result, and its caller falls back to the password and the authenticator code.
 *  - Before the phone signs a step-up it CHECKS the question: that it names the action and the exact payload
 *    (the amount and the payee) the app is about to send. A question for anything else is not signed.
 *  - Turning it on takes the authenticator CODE (never another phone's signature), and the new key signs its own
 *    registration.
 *
 * What is kept on the phone: which registered phone this is (an id the server gave it) and the name of its key.
 * Neither is a secret; the key itself is in the phone's secure hardware and nowhere else.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import { getAuthClient } from '@/api';
import { toProviderError } from '@/api/errors';
import type { RegisteredDevice, SignInResult, StepUpAction } from '@/api/types';
import { useSession } from '@/state/session';
import { requestStepUpCode } from '@/state/stepUp';

import { biometricName, DeviceKeyError, getDeviceKeyStore, type BiometricKind } from './DeviceKeyStore';
import { isSignInQuestion, isStepUpQuestion } from './messages';

const STORAGE_KEY = 'gc.device-sign-in.v1';
export const DEVICE_NAME_MAX = 40;

/** This phone's registration, as the phone remembers it. */
export interface LocalEnrolment {
  deviceId: string;
  keyId: string;
  /** Whose it is. Biometric step-up is offered only to this person. */
  userId: string;
}

export async function readEnrolment(): Promise<LocalEnrolment | null> {
  try {
    const stored = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY)) ?? 'null') as Partial<LocalEnrolment> | null;
    return stored && typeof stored.deviceId === 'string' && typeof stored.keyId === 'string' && typeof stored.userId === 'string' ? { deviceId: stored.deviceId, keyId: stored.keyId, userId: stored.userId } : null;
  } catch {
    return null;
  }
}
/** Forgets this phone's registration and deletes its key. (The server's copy of the public half is removed separately.) */
export async function forgetEnrolment(): Promise<void> {
  const enrolment = await readEnrolment();
  await AsyncStorage.removeItem(STORAGE_KEY).catch(() => undefined);
  if (enrolment) await getDeviceKeyStore().remove(enrolment.keyId);
}

export interface DeviceSignInStatus {
  /** The phone can do it and the backend accepts it: the choice can be shown. */
  offered: boolean;
  /** This phone is registered (for `userId`). */
  enrolment: LocalEnrolment | null;
  kind: BiometricKind;
  /** "Face ID", "Touch ID", "fingerprint or face unlock". */
  name: string;
}

/** Whether to show anything at all, and what to call it. `backendAccepts`: the session's capability, when there is a session. Never rejects. */
export async function deviceSignInStatus(backendAccepts = true): Promise<DeviceSignInStatus> {
  const store = getDeviceKeyStore();
  const available = getAuthClient().deviceKeys !== null && backendAccepts && (await store.isAvailable().catch(() => false));
  const kind = available ? await store.kind().catch(() => 'biometrics' as const) : 'biometrics';
  return { offered: available, enrolment: available ? await readEnrolment() : null, kind, name: biometricName(kind, Platform.OS) };
}

export type DeviceOutcome =
  /** Done. */
  | { ok: true }
  /** Not done, and nothing is wrong with the phone's registration: use the password and code this time. `problem` says why, for the wording. */
  | { ok: false; problem: 'cancelled' | 'failed' | 'unavailable' | 'refused' | 'no_longer_set_up'; message: string };

const fallback = (problem: Exclude<DeviceOutcome, { ok: true }>['problem'], name: string): DeviceOutcome => ({
  ok: false,
  problem,
  message:
    problem === 'cancelled'
      ? `You cancelled ${name}.`
      : problem === 'no_longer_set_up'
        ? `Signing in with ${name} is no longer set up on this phone. You can turn it on again in Settings.`
        : `${name} did not confirm it was you.`,
});

/** What went wrong with the key or the backend, as an outcome that is never a success. A registration the backend no longer accepts is forgotten. */
async function outcomeOf(error: unknown, name: string): Promise<DeviceOutcome> {
  if (error instanceof DeviceKeyError) {
    if (error.problem === 'invalidated') {
      await forgetEnrolment();
      return fallback('no_longer_set_up', name);
    }
    return fallback(error.problem, name);
  }
  const providerError = toProviderError(error);
  if (providerError.reason === 'device_invalid') {
    // The backend does not know this phone any more (it was removed, or every phone was, by a reset).
    await forgetEnrolment();
    return fallback('no_longer_set_up', name);
  }
  return fallback('refused', name);
}

/**
 * Signs in with this phone: its signature over the backend's question, in place of password and code.
 * `result` is set only when the backend has signed the person in.
 */
export async function signInWithDevice(): Promise<DeviceOutcome & { result?: SignInResult }> {
  const status = await deviceSignInStatus();
  const client = getAuthClient().deviceKeys;
  if (!status.offered || !status.enrolment || !client) return fallback('unavailable', status.name);
  const { deviceId, keyId } = status.enrolment;
  try {
    const question = await client.signInChallenge(deviceId);
    if (!isSignInQuestion(question.message, deviceId)) return fallback('refused', status.name);
    const signature = await getDeviceKeyStore().sign(keyId, question.message, 'Sign in to Global Connect');
    return { ok: true, result: await client.completeSignIn(question.challengeId, signature) };
  } catch (error) {
    return outcomeOf(error, status.name);
  }
}

/** Whether this phone may answer for this action instead of a code, for the person signed in. Never for registering a phone. */
export async function deviceStepUpFor(action: StepUpAction): Promise<{ name: string; enrolment: LocalEnrolment } | null> {
  const session = useSession.getState().session;
  if (!session || action === 'device.enrol') return null;
  const status = await deviceSignInStatus(session.capabilities.deviceKeys === true);
  if (!status.offered || !status.enrolment || status.enrolment.userId !== session.user.id) return null;
  return { name: status.name, enrolment: status.enrolment };
}

/**
 * The phone's signature in place of an authenticator code, for exactly this action and payload. The question is
 * checked before it is signed. Anything but `ok: true` means NO permission was obtained: ask for a code.
 */
export async function stepUpWithDevice(action: StepUpAction, payload: unknown, enrolment: LocalEnrolment, name: string, prompt: string): Promise<DeviceOutcome> {
  const client = getAuthClient().deviceKeys;
  if (!client) return fallback('unavailable', name);
  try {
    const question = await client.stepUpChallenge(action, payload, enrolment.deviceId);
    // Not what the app means to authorise: it is not signed.
    if (!isStepUpQuestion(question.message, enrolment.deviceId, action, payload)) return fallback('refused', name);
    const signature = await getDeviceKeyStore().sign(enrolment.keyId, question.message, prompt);
    await client.authorizeAction(action, payload, question.challengeId, signature);
    return { ok: true };
  } catch (error) {
    return outcomeOf(error, name);
  }
}

/**
 * Turns biometric sign-in on for this phone: a key is made in the phone, the authenticator CODE is asked for
 * (for exactly this registration), and the key signs its own registration. Resolves with the registered phone,
 * or null if the person cancelled or the phone's check did not pass (nothing is then left behind). Rejects with
 * a ProviderError when the backend refuses (too many phones, say), for the caller to show.
 */
export async function turnOnDeviceSignIn(name: string, prompts: { code: string; biometric: string }): Promise<RegisteredDevice | null> {
  const session = useSession.getState().session;
  const client = getAuthClient().deviceKeys;
  const store = getDeviceKeyStore();
  if (!session || !client || !(await store.isAvailable())) throw new DeviceKeyError('unavailable');
  const keyId = `gc-device-key-${Date.now().toString(36)}`;
  const platform: 'ios' | 'android' = Platform.OS === 'android' ? 'android' : 'ios';
  let done = false;
  try {
    const { publicKey } = await store.create(keyId);
    const input = { publicKey, name: name.trim().slice(0, DEVICE_NAME_MAX), platform };
    // The authenticator code, and only that: a phone cannot be registered on another phone's say-so.
    const authorized = await requestStepUpCode({ summary: prompts.code, authorize: (code) => getAuthClient().authorizeAction('device.enrol', input, code) });
    if (!authorized) return null;
    const device = await client.enrol(input, (message) => store.sign(keyId, message, prompts.biometric));
    // An earlier registration of this phone (this person's or somebody else's) is replaced: its key is deleted.
    const earlier = await readEnrolment();
    if (earlier && earlier.keyId !== keyId) await store.remove(earlier.keyId);
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ deviceId: device.id, keyId, userId: session.user.id } satisfies LocalEnrolment));
    done = true;
    return device;
  } catch (error) {
    if (error instanceof DeviceKeyError && error.problem !== 'unavailable') return null;
    throw error;
  } finally {
    if (!done) await store.remove(keyId);
  }
}

/** After a phone was removed on the backend: if it was THIS phone, its key and its registration go too. */
export async function afterDeviceRemoved(deviceId: string): Promise<void> {
  if ((await readEnrolment())?.deviceId === deviceId) await forgetEnrolment();
}
