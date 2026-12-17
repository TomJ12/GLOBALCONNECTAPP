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
 *    registration. So do removing ANOTHER phone and "sign out everywhere": a phone answers only for itself.
 *  - The phone's key is NOT thrown away because the backend said no once. A refusal can mean a question that ran
 *    out while the prompt was up, or somebody else's wrong answers having locked this phone's biometric path
 *    for a while. The registration is forgotten only when the backend's own list of the person's phones (read
 *    in a signed-in session) no longer has this phone, or when the phone itself says the key is gone.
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
        : problem === 'refused'
          ? `That did not work with ${name} this time.`
          : `${name} did not confirm it was you.`,
});

/**
 * Checks this phone's registration against the backend's list of the person's phones (so: only in a signed-in
 * session). If the list is read and this phone is NOT on it, the registration is forgotten and its key deleted.
 * If the list cannot be read, or the registration is somebody else's, nothing is touched. Returns whether this
 * phone is (still, as far as is known) registered. `known`: the list, if the caller has just read it.
 */
export async function reconcileEnrolment(known?: RegisteredDevice[]): Promise<boolean> {
  const enrolment = await readEnrolment();
  if (!enrolment) return false;
  const session = useSession.getState().session;
  if (!session || session.user.id !== enrolment.userId) return true;
  let items = known;
  if (!items) {
    try {
      items = (await getAuthClient().deviceKeys?.list())?.items;
    } catch {
      return true;
    }
  }
  if (!items) return true;
  if (items.some((device) => device.id === enrolment.deviceId)) return true;
  await forgetEnrolment();
  return false;
}

/** A question is not answered when the prompt took so long that it has (or is about to have) run out: the phone is asked again instead. */
const EXPIRY_MARGIN_MS = 2000;
const ranOut = (askedAt: number, expiresInSeconds: number): boolean => Date.now() - askedAt >= expiresInSeconds * 1000 - EXPIRY_MARGIN_MS;

/**
 * What went wrong with the key or the backend, as an outcome that is never a success. The key is deleted only
 * when the PHONE says it is gone (its biometrics changed). A refusal by the backend deletes nothing by itself:
 * in a signed-in session the backend's list is asked whether this phone is still registered (`reconcileEnrolment`);
 * signed out, the registration is simply kept and the password and code are used this time.
 */
async function outcomeOf(error: unknown, name: string): Promise<DeviceOutcome> {
  if (error instanceof DeviceKeyError) {
    if (error.problem === 'invalidated') {
      await forgetEnrolment();
      return fallback('no_longer_set_up', name);
    }
    return fallback(error.problem, name);
  }
  if (toProviderError(error).reason === 'device_invalid' && useSession.getState().session && !(await reconcileEnrolment())) return fallback('no_longer_set_up', name);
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
    // (Twice at most: a question that ran out while the prompt was up is not sent; the phone is asked again.)
    for (let round = 0; round < 2; round += 1) {
      const askedAt = Date.now();
      const question = await client.signInChallenge(deviceId);
      if (!isSignInQuestion(question.message, deviceId)) return fallback('refused', status.name);
      const signature = await getDeviceKeyStore().sign(keyId, question.message, 'Sign in to Global Connect');
      if (ranOut(askedAt, question.expiresInSeconds)) continue;
      return { ok: true, result: await client.completeSignIn(question.challengeId, signature) };
    }
    return fallback('refused', status.name);
  } catch (error) {
    return outcomeOf(error, status.name);
  }
}

/** What takes the authenticator code whatever phone is asking: a phone cannot vouch for a new phone, or sign everything out. */
const CODE_ONLY: readonly StepUpAction[] = ['device.enrol', 'account.sign_out_everywhere'];

/**
 * Whether this phone may answer for this action instead of a code, for the person signed in. Never for registering
 * a phone or signing out everywhere; and for removing a phone, only when the phone to remove is this one.
 */
export async function deviceStepUpFor(action: StepUpAction, payload?: unknown): Promise<{ name: string; enrolment: LocalEnrolment } | null> {
  const session = useSession.getState().session;
  if (!session || CODE_ONLY.includes(action)) return null;
  const status = await deviceSignInStatus(session.capabilities.deviceKeys === true);
  if (!status.offered || !status.enrolment || status.enrolment.userId !== session.user.id) return null;
  if (action === 'device.remove' && (payload as { deviceId?: unknown } | null | undefined)?.deviceId !== status.enrolment.deviceId) return null;
  return { name: status.name, enrolment: status.enrolment };
}

/**
 * The phone's signature in place of an authenticator code, for exactly this action and payload. The question is
 * checked before it is signed. Anything but `ok: true` means NO permission was obtained: ask for a code.
 *
 * `stillWanted`: whether the request this was started for is still the one on screen. If the person cancelled
 * while the prompt was up, the signature is not sent; and if they cancelled while it was being sent, the
 * permission that came back is thrown away. Either way the answer is not a success.
 */
export async function stepUpWithDevice(action: StepUpAction, payload: unknown, enrolment: LocalEnrolment, name: string, prompt: string, stillWanted: () => boolean = () => true): Promise<DeviceOutcome> {
  const client = getAuthClient().deviceKeys;
  if (!client) return fallback('unavailable', name);
  try {
    for (let round = 0; round < 2; round += 1) {
      const askedAt = Date.now();
      const question = await client.stepUpChallenge(action, payload, enrolment.deviceId);
      // Not what the app means to authorise: it is not signed.
      if (!isStepUpQuestion(question.message, enrolment.deviceId, action, payload)) return fallback('refused', name);
      const signature = await getDeviceKeyStore().sign(enrolment.keyId, question.message, prompt);
      if (!stillWanted()) return fallback('cancelled', name);
      // (A question that ran out while the prompt was up is not sent; the phone is asked again, once.)
      if (ranOut(askedAt, question.expiresInSeconds)) continue;
      await client.authorizeAction(action, payload, question.challengeId, signature);
      if (!stillWanted()) {
        client.discardAuthorization(action, payload);
        return fallback('cancelled', name);
      }
      return { ok: true };
    }
    return fallback('refused', name);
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
