/**
 * A STAND-IN for the phone's key store: for tests, and for demonstrating the flows against the in-app demo
 * backend. It is NOT cryptography. A "key" is a random string and a "signature" is a hash of that string and the
 * message, which the demo backend (and nothing else) accepts: the real thing is a P-256 key in the phone's
 * secure hardware, checked by the Global Connect server. What it does model faithfully is everything the app's
 * logic depends on: a prompt that can be accepted, cancelled or failed, a key that can be invalidated, a phone
 * that cannot do it at all.
 */
import { sha256Hex } from '@/lib/sha256';

import { DeviceKeyError, type BiometricKind, type DeviceKeyProblem, type DeviceKeyStore } from './DeviceKeyStore';

/** What the demo backend accepts as this key's signature over this message. */
export const fakeSignature = (publicKey: string, message: string): string => sha256Hex(`fake-device-signature\n${publicKey}\n${message}`);

export interface FakeDeviceKeyStore extends DeviceKeyStore {
  /** What the next prompts do: accepted (the default), or one of the problems. Stays until changed. */
  prompt: 'accept' | DeviceKeyProblem;
  available: boolean;
  biometric: BiometricKind;
  /** Every prompt shown, in order: the words the person saw and the message that was to be signed. */
  prompts: { title: string; message: string }[];
  keys: Map<string, string>;
}

export function createFakeDeviceKeyStore(options: { available?: boolean; kind?: BiometricKind } = {}): FakeDeviceKeyStore {
  let made = 0;
  const store: FakeDeviceKeyStore = {
    prompt: 'accept',
    available: options.available ?? true,
    biometric: options.kind ?? 'face',
    prompts: [],
    keys: new Map(),
    isAvailable: async () => store.available,
    kind: async () => store.biometric,
    async create(keyId) {
      if (!store.available) throw new DeviceKeyError('unavailable');
      made += 1;
      const publicKey = `fakekey${made}x${sha256Hex(`${keyId}:${made}:${Date.now()}`).slice(0, 32)}`;
      store.keys.set(keyId, publicKey);
      return { publicKey };
    },
    async sign(keyId, message, prompt) {
      store.prompts.push({ title: prompt, message });
      if (!store.available) throw new DeviceKeyError('unavailable');
      if (store.prompt !== 'accept') {
        if (store.prompt === 'invalidated') store.keys.delete(keyId);
        throw new DeviceKeyError(store.prompt);
      }
      const publicKey = store.keys.get(keyId);
      if (!publicKey) throw new DeviceKeyError('invalidated');
      return fakeSignature(publicKey, message);
    },
    async remove(keyId) {
      store.keys.delete(keyId);
    },
  };
  return store;
}
