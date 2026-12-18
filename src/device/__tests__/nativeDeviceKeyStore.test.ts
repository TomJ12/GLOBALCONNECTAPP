import { generateKeyPairSync, sign as nodeSign, verify } from 'crypto';

import { DeviceKeyError, noDeviceKeyStore } from '@/device/DeviceKeyStore';
import { isLowS } from '@/device/lowS';

/**
 * The real key store, with the two native modules replaced by stand-ins that behave as their documentation says
 * (there is no phone here). What this shows is the WRAPPER: what it asks the hardware for, what it sends on, and
 * how it reads the library's errors. It does not show that the modules themselves work on a phone.
 */
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
/** A signature with s in the UPPER half, as secure hardware may return. */
function highS(message: Uint8Array): Uint8Array {
  const raw = nodeSign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  return new Uint8Array(s > N / 2n ? raw : Buffer.concat([raw.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]));
}
const named = (name: string) => Object.assign(new Error(name), { name });

const secure = {
  isSecureEnvironmentSupported: jest.fn(() => true),
  isUserAuthenticationAvailable: jest.fn(() => true),
  deleteKey: jest.fn(async () => undefined),
  generateKeypair: jest.fn(async () => undefined),
  getPublicBytesForKeyId: jest.fn(async () => new Uint8Array([2, ...Array.from({ length: 32 }, (_, index) => 250 + (index % 6))])),
  sign: jest.fn(async (_keyId: string, message: Uint8Array) => highS(message)),
};
const local = { supportedAuthenticationTypesAsync: jest.fn(async () => [2]) };

/** How many times the key library's own JavaScript was loaded with its native half missing (it must be never). */
let loadedWithoutNative = 0;

function load(platform: string, withModules = true) {
  jest.resetModules();
  loadedWithoutNative = 0;
  jest.doMock('react-native', () => ({ Platform: { OS: platform } }));
  // Expo's own check: the native half is there, or null. It never throws.
  jest.doMock('expo', () => ({ requireOptionalNativeModule: (name: string) => (withModules && /^Expo(SecureEnvironment|LocalAuthentication)$/.test(name) ? {} : null) }));
  if (withModules) {
    jest.doMock('@animo-id/expo-secure-environment', () => secure);
    jest.doMock('expo-local-authentication', () => local);
  } else {
    jest.doMock('@animo-id/expo-secure-environment', () => {
      loadedWithoutNative += 1;
      throw new Error('Cannot find native module ExpoSecureEnvironment');
    });
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded afresh for each platform
  const { createNativeDeviceKeyStore } = require('@/device/nativeDeviceKeyStore') as typeof import('@/device/nativeDeviceKeyStore');
  return createNativeDeviceKeyStore();
}

afterEach(() => {
  jest.dontMock('expo');
  jest.dontMock('react-native');
  jest.dontMock('@animo-id/expo-secure-environment');
  jest.dontMock('expo-local-authentication');
  jest.clearAllMocks();
});

describe('the real key store (native modules stood in for)', () => {
  it('asks the hardware for a key that needs the biometric each time, with no passcode in its place, that dies if the biometrics change, in the TEE at least', async () => {
    const store = load('ios');
    expect(await store.isAvailable()).toBe(true);
    expect(secure.isSecureEnvironmentSupported).toHaveBeenCalledWith({ minimumKeyStorage: 'trustedEnvironment' });
    expect(secure.isUserAuthenticationAvailable).toHaveBeenCalledWith({ methods: ['biometric'] });
    const { publicKey: registered } = await store.create('key-1');
    expect(secure.generateKeypair).toHaveBeenCalledWith('key-1', { userAuthentication: { methods: ['biometric'], invalidateOnBiometricChange: true }, minimumKeyStorage: 'trustedEnvironment', preferStrongBox: true });
    // The public key as the server reads it: 33 bytes, unpadded base64url, in its one spelling.
    expect(Buffer.from(registered, 'base64url')).toHaveLength(33);
    expect(Buffer.from(registered, 'base64url').toString('base64url')).toBe(registered);
    expect(registered).toMatch(/^[A-Za-z0-9_-]{44}$/);
  });

  it('sends the LOW-S form of whatever the hardware returns, as unpadded base64url, and it is still this key’s signature over exactly the message', async () => {
    const store = load('android');
    for (let n = 0; n < 20; n += 1) {
      const message = `Global Connect device check v1\nchallenge: ${n}\npayload: £ and ü`;
      const sent = await store.sign('key-1', message, 'Confirm');
      const bytes = new Uint8Array(Buffer.from(sent, 'base64url'));
      expect(bytes).toHaveLength(64);
      expect(Buffer.from(bytes).toString('base64url')).toBe(sent);
      expect(isLowS(bytes)).toBe(true);
      expect(verify('sha256', Buffer.from(message, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, bytes)).toBe(true);
    }
    expect(secure.sign).toHaveBeenLastCalledWith('key-1', expect.any(Uint8Array), { prompt: { title: 'Confirm' } });
    // (The stand-in hardware really did return the high-S form each time.)
    const returned = (await secure.sign.mock.results[0]?.value) as Uint8Array;
    expect(isLowS(returned)).toBe(false);
  });

  it.each([
    ['UserAuthenticationCanceledError', 'cancelled'],
    ['KeyInvalidatedError', 'invalidated'],
    ['KeyNotFoundError', 'invalidated'],
    ['SecureEnvironmentNotSupportedError', 'unavailable'],
    ['UserAuthenticationFailedError', 'failed'],
    ['UserAuthenticationLockedOutError', 'failed'],
    ['UserAuthenticationUnavailableError', 'unavailable'],
    ['SomethingElse', 'failed'],
  ] as const)('reads %s as "%s": never as a signature', async (name, problem) => {
    const store = load('ios');
    secure.sign.mockRejectedValueOnce(named(name));
    const outcome = await store.sign('key-1', 'm', 'p').then(
      () => 'signed',
      (error: unknown) => error,
    );
    // (A DeviceKeyError of the freshly loaded module: told by its name and what it says went wrong.)
    expect(outcome).not.toBe('signed');
    expect((outcome as Error).constructor.name).toBe(DeviceKeyError.name);
    expect(outcome).toMatchObject({ problem });
  });

  it('names the check for the wording, and is simply not there on the web, in Expo Go, or when the phone says no', async () => {
    expect(await load('ios').kind()).toBe('face');
    local.supportedAuthenticationTypesAsync.mockResolvedValueOnce([1]);
    expect(await load('android').kind()).toBe('fingerprint');
    local.supportedAuthenticationTypesAsync.mockResolvedValueOnce([1, 2]);
    expect(await load('android').kind()).toBe('biometrics');
    local.supportedAuthenticationTypesAsync.mockRejectedValueOnce(new Error('no'));
    expect(await load('ios').kind()).toBe('biometrics');

    for (const absent of [load('web'), load('ios', false)]) {
      expect(await absent.isAvailable()).toBe(false);
      await expect(absent.sign('k', 'm', 'p')).rejects.toMatchObject({ problem: 'unavailable' });
    }
    // In Expo Go the native half is missing. The library's own JavaScript must then never be loaded at all: loading
    // it throws, and Metro shows that as a red "Uncaught Error" screen even though the throw is caught here.
    load('ios', false);
    expect(loadedWithoutNative).toBe(0);
    load('android', false);
    expect(loadedWithoutNative).toBe(0);
    expect(noDeviceKeyStore).toBeDefined();
    secure.isUserAuthenticationAvailable.mockReturnValueOnce(false);
    expect(await load('ios').isAvailable()).toBe(false);
    secure.isSecureEnvironmentSupported.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(await load('ios').isAvailable()).toBe(false);
  });
});
