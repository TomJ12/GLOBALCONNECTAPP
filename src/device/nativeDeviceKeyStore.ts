/**
 * THE REAL KEY STORE, on a phone, in a development or store build.
 *
 * `@animo-id/expo-secure-environment` makes a P-256 key pair INSIDE the phone's secure hardware (the Secure
 * Enclave on iOS; StrongBox or the Trusted Execution Environment on Android) and signs there. The private key
 * cannot be read or exported by this app or by anything else; each signature needs the owner's enrolled face or
 * fingerprint at that moment (no passcode fallback); and the key is destroyed by the phone if its biometrics are
 * changed. `expo-local-authentication` is asked one thing only: whether the phone has a face or a fingerprint
 * reader, for the wording.
 *
 * The key module does not exist in Expo Go or on the web. Its JavaScript throws as it loads when the native half is
 * missing, and in a development bundle Metro reports that as an uncaught error (a red screen) BEFORE a try/catch
 * around the `require` can see it. So the native half is looked for first, with Expo's own check that returns null
 * instead of throwing, and the library is only loaded when it is there. Where it is missing this is
 * `noDeviceKeyStore`, and nothing else in the app changes.
 */
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

import { base64Url, utf8Bytes } from '@/lib/sha256';

import { lowS } from './lowS';
import { DeviceKeyError, noDeviceKeyStore, type BiometricKind, type DeviceKeyProblem, type DeviceKeyStore } from './DeviceKeyStore';

type SecureEnvironment = typeof import('@animo-id/expo-secure-environment');
type LocalAuthentication = typeof import('expo-local-authentication');

function load<T>(get: () => T): T | null {
  try {
    return get();
  } catch {
    return null;
  }
}

/** Whether this build holds the native half of a module, asked in the one way that cannot throw or raise a red screen. */
function hasNative(name: string): boolean {
  return load(() => requireOptionalNativeModule(name)) != null;
}

/** The library's own error classes, by name (an error from native code may not be an instance of the class this bundle holds). */
function problemOf(error: unknown): DeviceKeyProblem {
  const name = error instanceof Error ? error.name : '';
  if (/Canceled/.test(name)) return 'cancelled';
  if (/Invalidated|KeyNotFound/.test(name)) return 'invalidated';
  if (/NotSupported|Unavailable/.test(name)) return 'unavailable';
  return 'failed';
}

export function createNativeDeviceKeyStore(): DeviceKeyStore {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return noDeviceKeyStore;
  if (!hasNative('ExpoSecureEnvironment')) return noDeviceKeyStore;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: absent in Expo Go
  const secure = load(() => require('@animo-id/expo-secure-environment') as SecureEnvironment);
  if (!secure) return noDeviceKeyStore;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate: only when its native half is there
  const local = hasNative('ExpoLocalAuthentication') ? load(() => require('expo-local-authentication') as LocalAuthentication) : null;
  /** Biometrics only (never the passcode), and gone if the phone's biometrics change. In hardware: the TEE at least. */
  const keyOptions = { userAuthentication: { methods: ['biometric'] as ['biometric'], invalidateOnBiometricChange: true }, minimumKeyStorage: 'trustedEnvironment' as const, preferStrongBox: true };
  return {
    async isAvailable() {
      try {
        return secure.isSecureEnvironmentSupported({ minimumKeyStorage: 'trustedEnvironment' }) && secure.isUserAuthenticationAvailable({ methods: ['biometric'] });
      } catch {
        return false;
      }
    },
    async kind(): Promise<BiometricKind> {
      try {
        const types = (await local?.supportedAuthenticationTypesAsync()) ?? [];
        const face = types.includes(2 /* FACIAL_RECOGNITION */);
        const finger = types.includes(1 /* FINGERPRINT */);
        return face && !finger ? 'face' : finger && !face ? 'fingerprint' : 'biometrics';
      } catch {
        return 'biometrics';
      }
    },
    async create(keyId) {
      try {
        await secure.deleteKey(keyId).catch(() => undefined);
        await secure.generateKeypair(keyId, keyOptions);
        return { publicKey: base64Url(await secure.getPublicBytesForKeyId(keyId)) };
      } catch (error) {
        throw new DeviceKeyError(problemOf(error));
      }
    },
    async sign(keyId, message, prompt) {
      try {
        // (The hardware returns either of the two valid signatures; the server takes the low-S one: lowS.ts.)
        return base64Url(lowS(await secure.sign(keyId, utf8Bytes(message), { prompt: { title: prompt } })));
      } catch (error) {
        throw new DeviceKeyError(problemOf(error));
      }
    },
    async remove(keyId) {
      await secure.deleteKey(keyId).catch(() => undefined);
    },
  };
}
