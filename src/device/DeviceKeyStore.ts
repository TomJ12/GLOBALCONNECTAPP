/**
 * THE PHONE'S KEY, behind one small interface. Everything native about biometric sign-in is on the other side of
 * it: a key pair made in the phone's secure hardware, whose private half never leaves it and signs only after
 * the owner's face or fingerprint. The app's logic (what is asked for, what is signed, what happens when the
 * check fails) is written against this interface and tested with a stand-in; the real one
 * (nativeDeviceKeyStore.ts) exists only in a development or store build, on a phone. In Expo Go and on the web
 * there is none: `isAvailable` says no, and the feature is simply not offered.
 */
export type BiometricKind = 'face' | 'fingerprint' | 'biometrics';

/**
 * Why a key could not be used. None of these is ever a success: whoever asked falls back to the password and
 * the authenticator code.
 *   cancelled    the person dismissed the prompt
 *   failed       the face or fingerprint was not recognised, or biometrics are locked for now
 *   invalidated  the key is gone for good (the phone's biometrics were changed, or its screen lock removed)
 *   unavailable  this phone cannot do it (no secure hardware, nothing enrolled, not this kind of build)
 */
export type DeviceKeyProblem = 'cancelled' | 'failed' | 'invalidated' | 'unavailable';
export class DeviceKeyError extends Error {
  constructor(readonly problem: DeviceKeyProblem) {
    super(`device key: ${problem}`);
  }
}

export interface DeviceKeyStore {
  /** Whether this phone can make and use such a key right now. Never rejects. */
  isAvailable(): Promise<boolean>;
  /** What the phone checks, for the wording: a face, a fingerprint, or "biometrics" when it is either or not known. */
  kind(): Promise<BiometricKind>;
  /** Makes a new key pair under this id (replacing one already there) and returns the PUBLIC half: P-256, compressed, base64url. */
  create(keyId: string): Promise<{ publicKey: string }>;
  /** Asks for the face or fingerprint and signs the message's UTF-8 bytes (ECDSA, SHA-256): raw r and s, base64url. Rejects with a DeviceKeyError. */
  sign(keyId: string, message: string, prompt: string): Promise<string>;
  /** Deletes the key. Never rejects (a key that is not there is already gone). */
  remove(keyId: string): Promise<void>;
}

/** No key store: Expo Go, the web, a phone without the hardware. */
export const noDeviceKeyStore: DeviceKeyStore = {
  isAvailable: async () => false,
  kind: async () => 'biometrics',
  create: async () => {
    throw new DeviceKeyError('unavailable');
  },
  sign: async () => {
    throw new DeviceKeyError('unavailable');
  },
  remove: async () => undefined,
};

let installed: DeviceKeyStore | null = null;

/** The phone's key store. The native one is loaded the first time it is asked for, and only on a phone. */
export function getDeviceKeyStore(): DeviceKeyStore {
  if (!installed) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: the native module is touched only when it is first needed
    const { createNativeDeviceKeyStore } = require('./nativeDeviceKeyStore') as typeof import('./nativeDeviceKeyStore');
    installed = createNativeDeviceKeyStore();
  }
  return installed;
}

/** Tests (and the stand-in for demonstrations): install a key store, or pass null to go back to the phone's own. */
export function setDeviceKeyStore(store: DeviceKeyStore | null): void {
  installed = store;
}

/** "Face ID", "Touch ID", "fingerprint or face unlock": what the phone calls it. */
export function biometricName(kind: BiometricKind, platform: string): string {
  if (platform === 'ios') return kind === 'face' ? 'Face ID' : kind === 'fingerprint' ? 'Touch ID' : 'Face ID or Touch ID';
  return kind === 'face' ? 'face unlock' : kind === 'fingerprint' ? 'your fingerprint' : 'fingerprint or face unlock';
}
