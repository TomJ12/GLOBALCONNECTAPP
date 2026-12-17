/**
 * THE APP'S OWN CODE AGAINST THE SERVER, for biometric sign-in: the app's API client (src/api/adapters) and the
 * checks the phone makes before it signs (src/device/messages) talk to the real routes, with a real P-256 key
 * standing in for the phone's secure hardware. What this proves that the two sides' own tests cannot: that they
 * agree on the wire and on the exact text that is signed.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { GlobalConnectApi } from '../../src/api/adapters/globalConnectApi';
import { ProviderError } from '../../src/api/errors';
import { isSignInQuestion, isStepUpQuestion } from '../../src/device/messages';
import { AMIRA, harness, type Harness } from './helpers';
import { testPhone } from './support/phone';

let h: Harness;
const PASSWORD = 'a long passphrase for the app test';
afterEach(async () => h?.close());

/** The app's client, with the server on the other end of its `fetch`. */
function appClient(): GlobalConnectApi {
  const viaServer = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const response = await h.app.inject({ method: init.method as 'GET' | 'POST', url: new URL(url).pathname + new URL(url).search, headers: init.headers, payload: init.body });
    return { ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, headers: { get: (name: string) => response.headers[name.toLowerCase()] ?? null }, text: async () => response.body, json: async () => JSON.parse(response.body) };
  }) as unknown as typeof fetch;
  return new GlobalConnectApi({ baseUrl: 'https://api.test', fetch: viaServer });
}

test('THE APP AND THE SERVER AGREE: the app registers a phone, signs in with it, and pays with its signature in place of a code; the phone’s own check of what it signs matches what the server writes', async () => {
  h = await harness({ deviceKeys: true });
  const { secret } = await h.activate(AMIRA, PASSWORD);
  const app = appClient();
  const phone = testPhone();
  const prompts: string[] = [];
  const sign = async (message: string) => {
    prompts.push(message);
    return phone.sign(message);
  };

  // Password and code, as always; the app is told the feature is on.
  const asked = await app.signIn(AMIRA, PASSWORD);
  const first = await app.completeSignIn(asked.challengeId, h.freshCode(secret), 'totp');
  assert.equal(first.session?.capabilities.deviceKeys, true);
  assert.ok(first.session?.stepUpActions.includes('device.enrol'));

  // Turning it on: no code, no phone.
  const input = { publicKey: phone.publicKey, name: 'Amira’s iPhone', platform: 'ios' as const };
  await assert.rejects(app.deviceKeys.enrol(input, sign), (error: ProviderError) => error.reason === 'step_up_required');
  assert.equal(prompts.length, 0);
  await app.authorizeAction('device.enrol', input, h.freshCode(secret));
  const device = await app.deviceKeys.enrol(input, sign);
  assert.equal(device.name, 'Amira’s iPhone');
  assert.deepEqual(await app.deviceKeys.list(), { items: [device], max: 3 });
  assert.match(prompts[0] as string, /^Global Connect device enrolment v1\n/);

  // Signed out; back in with the phone alone. The phone checks the question is a sign-in for itself before signing.
  await app.signOut();
  await assert.rejects(app.listBalances(), (error: ProviderError) => error.kind === 'unauthorized');
  const question = await app.deviceKeys.signInChallenge(device.id);
  assert.equal(isSignInQuestion(question.message, device.id), true);
  assert.equal(isSignInQuestion(question.message, 'dev_another'), false);
  assert.equal(isStepUpQuestion(question.message, device.id, 'payment.create', {}), false);
  const again = await app.deviceKeys.completeSignIn(question.challengeId, await sign(question.message));
  assert.equal(again.session?.user.email, AMIRA);
  assert.ok((await app.listBalances()).length > 0);
  // The same answer a second time is the one refusal, as the app reads it.
  await assert.rejects(app.deviceKeys.completeSignIn(question.challengeId, phone.sign(question.message)), (error: ProviderError) => error.kind === 'validation' && error.reason === 'device_invalid');

  // A payment, with the phone in place of the code. The app's check accepts the server's question for exactly
  // this payment and refuses it for any other amount or payee.
  const payment = { beneficiaryId: 'sample-beneficiary-harbour', amount: '125.00', currency: 'GBP', reference: 'INV-1', reason: 'Invoice', idempotencyKey: 'payment-app-device-0001' };
  await assert.rejects(app.createPayment(payment), (error: ProviderError) => error.reason === 'step_up_required');
  const forPayment = await app.deviceKeys.stepUpChallenge('payment.create', payment, device.id);
  assert.equal(isStepUpQuestion(forPayment.message, device.id, 'payment.create', payment), true);
  assert.equal(isStepUpQuestion(forPayment.message, device.id, 'payment.create', { ...payment, amount: '9125.00' }), false);
  assert.equal(isStepUpQuestion(forPayment.message, device.id, 'payment.create', { ...payment, beneficiaryId: 'somebody-else' }), false);
  assert.equal(isStepUpQuestion(forPayment.message, device.id, 'payment.approve', payment), false);
  assert.equal(isSignInQuestion(forPayment.message, device.id), false);
  await app.deviceKeys.authorizeAction('payment.create', payment, forPayment.challengeId, await sign(forPayment.message));
  // The permission does not fit a changed payment...
  await assert.rejects(app.createPayment({ ...payment, amount: '9125.00' }), (error: ProviderError) => error.reason === 'step_up_required');
  // ...and pays the one that was signed, once.
  const paid = await app.createPayment(payment);
  assert.equal(paid.amount, '125.00');

  // Removing it: the phone may answer for its own removal; afterwards it gets nothing.
  const forRemoval = await app.deviceKeys.stepUpChallenge('device.remove', { deviceId: device.id }, device.id);
  assert.equal(isStepUpQuestion(forRemoval.message, device.id, 'device.remove', { deviceId: device.id }), true);
  await app.deviceKeys.authorizeAction('device.remove', { deviceId: device.id }, forRemoval.challengeId, await sign(forRemoval.message));
  await app.deviceKeys.remove(device.id);
  // The session was one the phone had opened: it ended with the phone, and the app is told so in the usual way.
  await assert.rejects(app.deviceKeys.list(), (error: ProviderError) => error.kind === 'unauthorized');
  const back = await app.signIn(AMIRA, PASSWORD);
  await app.completeSignIn(back.challengeId, h.freshCode(secret), 'totp');
  assert.deepEqual((await app.deviceKeys.list()).items, []);
  const dead = await app.deviceKeys.signInChallenge(device.id);
  assert.equal(isSignInQuestion(dead.message, device.id), true, 'a removed phone is asked a question like any other');
  await assert.rejects(app.deviceKeys.completeSignIn(dead.challengeId, phone.sign(dead.message)), (error: ProviderError) => error.reason === 'device_invalid');
});

test('THE APP WITH THE FEATURE OFF: the session says so, and the app’s calls find nothing there', async () => {
  h = await harness();
  const { secret } = await h.activate(AMIRA, PASSWORD);
  const app = appClient();
  const asked = await app.signIn(AMIRA, PASSWORD);
  const result = await app.completeSignIn(asked.challengeId, h.freshCode(secret), 'totp');
  assert.equal(result.session?.capabilities.deviceKeys, false);
  assert.ok(!result.session?.stepUpActions.includes('device.enrol'));
  await assert.rejects(app.deviceKeys.list(), (error: ProviderError) => error.kind === 'not_found');
  await assert.rejects(app.deviceKeys.signInChallenge('dev_any'), (error: ProviderError) => error.kind === 'not_found');
});
