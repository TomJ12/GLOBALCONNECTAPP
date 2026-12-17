/** A PHONE for tests: a real P-256 key pair, as a phone's secure hardware would hold, and the requests a phone makes. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as signWith } from 'node:crypto';

import { enrolmentMessage } from '../../src/auth/devices';
import type { Harness } from '../helpers';

export interface TestPhone {
  /** Compressed P-256 public key, base64url: what the phone registers. */
  publicKey: string;
  /** What the phone's key signs (after its owner's face or fingerprint, on a real phone). */
  sign: (message: string) => string;
  /** The OTHER valid signature over the same message (s above half the group order), which the server does not accept. */
  signHighS: (message: string) => string;
}

const N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
const sOf = (signature: Buffer) => BigInt(`0x${signature.subarray(32).toString('hex')}`);
const withS = (signature: Buffer, s: bigint) => Buffer.concat([signature.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]);
/** As the app does before it sends a signature (src/device/lowS.ts): of (r, s) and (r, n - s), the one with the smaller s. */
const lowS = (signature: Buffer) => (sOf(signature) > N / 2n ? withS(signature, N - sOf(signature)) : signature);
const highS = (signature: Buffer) => (sOf(signature) > N / 2n ? signature : withS(signature, N - sOf(signature)));

export function testPhone(): TestPhone {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const [x, y] = [Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')];
  const compressed = Buffer.concat([Buffer.from([(y[y.length - 1] as number) % 2 === 0 ? 2 : 3]), x]);
  const raw = (message: string) => signWith('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return { publicKey: compressed.toString('base64url'), sign: (message) => lowS(raw(message)).toString('base64url'), signHighS: (message) => highS(raw(message)).toString('base64url') };
}

type Reply = Awaited<ReturnType<Harness['call']>>;

/** Registers the phone: a fresh authenticator code for exactly this registration, and the phone's proof that it holds the key. */
export async function enrolPhone(h: Harness, token: string, secret: string, phone: TestPhone, name = 'Test phone', platform: 'ios' | 'android' = 'ios'): Promise<Reply> {
  const input = { publicKey: phone.publicKey, name, platform };
  const grant = await h.stepUp(token, secret, 'device.enrol', input);
  return h.call('POST', '/v1/account/devices', { token, body: { ...input, proof: phone.sign(enrolmentMessage(input, grant)) }, headers: { 'x-step-up-token': grant } });
}
export async function enrolled(h: Harness, token: string, secret: string, phone: TestPhone, name = 'Test phone'): Promise<string> {
  const reply = await enrolPhone(h, token, secret, phone, name);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json.id as string;
}

export const signInChallenge = (h: Harness, deviceId: string) => h.call('POST', '/v1/auth/device/challenge', { body: { deviceId } });
export const signInAnswer = (h: Harness, challengeId: string, signature: string) => h.call('POST', '/v1/auth/device/verify', { body: { challengeId, signature } });
/** The whole of a sign-in by phone. */
export async function phoneSignIn(h: Harness, deviceId: string, phone: TestPhone): Promise<Reply> {
  const asked = await signInChallenge(h, deviceId);
  if (asked.status !== 200) return asked;
  return signInAnswer(h, asked.json.challengeId as string, phone.sign(asked.json.message as string));
}

export const stepUpChallenge = (h: Harness, token: string, deviceId: string, action: string, payload: unknown) => h.call('POST', '/v1/step-up/device/challenge', { token, body: { action, payload, deviceId } });
export const stepUpAnswer = (h: Harness, token: string, challengeId: string, signature: string) => h.call('POST', '/v1/step-up/device', { token, body: { challengeId, signature } });
/** The whole of a step-up by phone. */
export async function phoneStepUp(h: Harness, token: string, deviceId: string, phone: TestPhone, action: string, payload: unknown): Promise<Reply> {
  const asked = await stepUpChallenge(h, token, deviceId, action, payload);
  if (asked.status !== 200) return asked;
  return stepUpAnswer(h, token, asked.json.challengeId as string, phone.sign(asked.json.message as string));
}
