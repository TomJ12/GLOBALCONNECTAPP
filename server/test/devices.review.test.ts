/**
 * BIOMETRIC SIGN-IN, the properties an independent review asked for (its probes, made into tests): a phone's use
 * cancels a waiting authenticator reset; questions are never refused and never say whether a phone exists; a key
 * and a signature have one spelling; nothing unauthenticated fills the audit log; the kill switch with phones
 * already registered; what a phone is worth after its owner leaves a company; "sign out everywhere".
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { enrolmentMessage, MAX_LIVE_CHALLENGES } from '../src/auth/devices';
import { isP256PublicKey, sha256, verifyP256 } from '../src/crypto';
import { AMIRA, BEN, PASSWORD, harness as baseHarness, type Harness } from './helpers';
import { enrolPhone, enrolled, phoneSignIn, phoneStepUp, signInAnswer, signInChallenge, stepUpAnswer, stepUpChallenge, testPhone } from './support/phone';

let h: Harness;
afterEach(async () => h?.close());
const harness: typeof baseHarness = (overrides = {}, ...rest) => baseHarness({ deviceKeys: true, ...overrides }, ...rest);
async function signedIn(email: string) {
  const { secret } = await h.activate(email);
  const reply = await h.login(email, secret);
  assert.equal(reply.status, 200);
  return { token: reply.json.token as string, secret, session: reply.json.session };
}
const audit = (action: string) => h.stores.audit.query({ action, limit: 100_000 });
const reasonOf = (reply: { json: any }) => reply.json?.error?.reason ?? reply.json?.error?.kind;
const REFUSED = { status: 400, body: { error: { kind: 'validation', reason: 'device_invalid' } } };
const assertRefused = (reply: { status: number; json: unknown }, what: string) => assert.deepEqual({ status: reply.status, body: reply.json }, REFUSED, what);
const from = (ip: string, url: string, body: unknown) => h.app.inject({ method: 'POST', url, remoteAddress: ip, payload: body as object }).then((reply) => ({ status: reply.statusCode, json: JSON.parse(reply.body) }));
const payment = () => ({ beneficiaryId: 'sample-beneficiary-harbour', amount: '125.00', currency: 'GBP', reference: 'INV-1', reason: 'Invoice' });

test('A PHONE’S USE CANCELS A WAITING AUTHENTICATOR RESET, exactly as password and code do: a sign-in by phone, and a step-up by phone; the reset then never takes effect and the owner is told', async () => {
  h = await harness({ authenticatorResetDelayMs: 24 * 3600_000 });
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const schedule = async (id: string) => {
    await h.authenticatorResets.schedule((await h.stores.directory.getUser('usr_amira'))!, { id, requestedBy: 'ops.admin@globalconnect.example', approvedBy: 'ops.admin2@globalconnect.example' }, '127.0.0.1');
    await h.mail.pump();
    assert.equal((await h.authenticatorResets.waiting()).length, 1);
  };

  // 1. SIGN-IN BY PHONE.
  await schedule('req_reset_1');
  // (The warning she was sent says what cancels it, and that is now true of the phone too.)
  assert.match(h.outbox.sent.filter((message) => message.to === AMIRA).at(-1)?.text ?? '', /sign in now, with your current password and authenticator code or on a phone you have turned biometric sign-in on for \(either cancels the reset\)/);
  // A WRONG signature cancels nothing.
  const asked = (await signInChallenge(h, deviceId)).json;
  assertRefused(await signInAnswer(h, asked.challengeId, testPhone().sign(asked.message)), 'not her phone');
  assert.equal((await h.authenticatorResets.waiting()).length, 1);
  const viaPhone = await phoneSignIn(h, deviceId, phone);
  assert.equal(viaPhone.status, 200);
  assert.equal((await h.authenticatorResets.waiting()).length, 0, 'cancelled by the phone’s sign-in');
  assert.deepEqual((await audit('system.client.reset_authenticator.cancelled')).map((entry) => entry.detail.by), ['signed in with a registered phone']);
  assert.ok(h.outbox.sent.some((message) => message.to === AMIRA && /The reset of the authenticator on your account was cancelled/.test(message.text)));

  // 2. STEP-UP BY PHONE, in a session that is already open.
  await schedule('req_reset_2');
  assert.equal((await phoneStepUp(h, viaPhone.json.token, deviceId, phone, 'payment.create', payment())).status, 200);
  assert.equal((await h.authenticatorResets.waiting()).length, 0, 'cancelled by the phone’s step-up');

  // The delay passes: nothing happens to her credentials or her phone.
  const before = await h.stores.directory.getUser('usr_amira');
  h.clock.advance(h.config.authenticatorResetDelayMs + 60_000);
  await h.authenticatorResets.runDue();
  assert.equal((await h.stores.directory.getUser('usr_amira'))?.totpSecret, before?.totpSecret);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
});

test('ASKING IS NEVER REFUSED AND SAYS NOTHING: past the cap the oldest question makes room, a registered phone and an unregistered id get the same answers, and nobody can stop a phone being asked or push out its step-up questions', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const fake = `dev_${'A'.repeat(24)}`;
  // The owner is about to confirm a payment: her phone has been asked.
  const forPayment = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', payment())).json;

  // A stranger asks, in the phone's name, more often than the cap; and for an id that is nobody's.
  const real: { status: number; json: any }[] = [];
  const unreal: { status: number; json: any }[] = [];
  for (let n = 0; n < MAX_LIVE_CHALLENGES + 5; n += 1) {
    real.push(await from('203.0.113.9', '/v1/auth/device/challenge', { deviceId }));
    unreal.push(await from('203.0.113.9', '/v1/auth/device/challenge', { deviceId: fake }));
  }
  // The same answer every time, for both: nothing to tell them apart, before or after the cap.
  assert.deepEqual(real.map((reply) => reply.status), unreal.map((reply) => reply.status));
  assert.ok(real.every((reply) => reply.status === 200));
  assert.deepEqual(real.map((reply) => Object.keys(reply.json).sort()), unreal.map((reply) => Object.keys(reply.json).sort()));
  // Only so many are kept (the newest), and none for the id that is nobody's.
  assert.equal(await h.stores.auth.deviceChallenges.count({ deviceId }, (item) => item.purpose === 'sign_in'), MAX_LIVE_CHALLENGES);
  assert.equal(await h.stores.auth.deviceChallenges.count({ deviceId: fake }), 0);
  assert.equal(await h.stores.auth.deviceChallenges.get(sha256(real[0]?.json.challengeId)), null, 'the oldest made room');
  assert.ok(await h.stores.auth.deviceChallenges.get(sha256(real.at(-1)?.json.challengeId)));

  // THE OWNER IS NOT STOPPED: her phone signs in, and the step-up question she was already asked still works.
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
  assert.equal((await stepUpAnswer(h, amira.token, forPayment.challengeId, phone.sign(forPayment.message))).status, 200, 'sign-in questions never push out a step-up question');
  // Step-up questions have their own cap, and behave the same way.
  const own: any[] = [];
  for (let n = 0; n < MAX_LIVE_CHALLENGES + 2; n += 1) own.push(await stepUpChallenge(h, amira.token, deviceId, 'payment.create', payment()));
  assert.ok(own.every((reply) => reply.status === 200));
  assert.equal(await h.stores.auth.deviceChallenges.count({ deviceId }, (item) => item.purpose === 'step_up'), MAX_LIVE_CHALLENGES);
  assertRefused(await stepUpAnswer(h, amira.token, own[0].json.challengeId, phone.sign(own[0].json.message)), 'the oldest step-up question made room');
  assert.equal((await stepUpAnswer(h, amira.token, own.at(-1).json.challengeId, phone.sign(own.at(-1).json.message))).status, 200);
  // Many at once: still never more than the cap.
  await Promise.all(Array.from({ length: 30 }, () => signInChallenge(h, deviceId)));
  assert.ok((await h.stores.auth.deviceChallenges.count({ deviceId }, (item) => item.purpose === 'sign_in')) <= MAX_LIVE_CHALLENGES);
  // Questions that have run out are cleared when the phone is next asked.
  h.clock.advance(61_000);
  await signInChallenge(h, deviceId);
  assert.equal(await h.stores.auth.deviceChallenges.count({ deviceId }), 1);
});

test('A KEY AND A SIGNATURE HAVE ONE SPELLING: the same key spelt another way cannot be registered again (by its owner or by anybody), and a signature spelt another way or with the other valid s is not accepted', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  const phone = testPhone();
  await enrolled(h, amira.token, amira.secret, phone, 'canonical');
  // 44 characters spell the 33 bytes; a 45th adds bits that decode to nothing, and the last character has spare bits.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (const spelling of [`${phone.publicKey}A`, `${phone.publicKey}B`, `${phone.publicKey}=`, `${phone.publicKey}==`]) {
    assert.equal(isP256PublicKey(spelling), false, spelling.slice(-3));
    for (const who of [amira, ben]) {
      const reply = await enrolPhone(h, who.token, who.secret, { ...phone, publicKey: spelling }, 'again');
      assert.deepEqual([reply.status, reply.json.error?.fields], [400, ['publicKey']]);
    }
  }
  assert.equal(isP256PublicKey(phone.publicKey.replace(/\+/g, '-')), true);
  assert.equal(isP256PublicKey(Buffer.from(phone.publicKey, 'base64url').toString('base64')), Buffer.from(phone.publicKey, 'base64url').toString('base64') === phone.publicKey, 'ordinary base64 only where it is the same text');
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  assert.equal((await h.stores.devices.listFor('usr_ben')).length, 0);

  const good = phone.sign('hello');
  assert.equal(verifyP256(phone.publicKey, 'hello', good), true);
  assert.equal(verifyP256(phone.publicKey, 'hello', `${good}A`), false, 'a character more');
  assert.equal(verifyP256(phone.publicKey, 'hello', good.replace(/.$/, (last) => alphabet[alphabet.indexOf(last) ^ 1] as string)), false, 'spare bits set in the last character');
  assert.equal(verifyP256(phone.publicKey, 'hello', Buffer.from(good, 'base64url').toString('base64')), false, 'padded base64');
  assert.equal(verifyP256(phone.publicKey, 'hello', phone.signHighS('hello')), false, 'the other valid s');
  assert.equal(verifyP256(phone.publicKey, 'hello', 123 as unknown as string), false);
  assert.equal(isP256PublicKey(undefined as unknown as string), false);
  // Every signature the test phone makes is low-S, as the app's are after it has normalised them: many, to be sure.
  for (let n = 0; n < 40; n += 1) assert.equal(verifyP256(phone.publicKey, `m${n}`, phone.sign(`m${n}`)), true);
});

test('NOTHING UNAUTHENTICATED FILLS THE AUDIT LOG: answers to questions that do not exist, sent by nobody in particular, are refused and not put on record (as wrong codes for sign-in challenges that do not exist are not)', async () => {
  h = await harness();
  const count = async () => (await h.stores.audit.query({ limit: 100_000 })).length;
  const before = await count();
  for (let n = 0; n < 25; n += 1) assertRefused(await from('203.0.113.5', '/v1/auth/device/verify', { challengeId: `x${n}`, signature: 'AAAA' }), 'no such question');
  assert.equal((await count()) - before, 0);
  for (let n = 0; n < 25; n += 1) await from('203.0.113.5', '/v1/auth/login/verify', { challengeId: `x${n}`, code: '000000', method: 'totp' });
  assert.equal((await count()) - before, 0, 'the ordinary sign-in keeps none either');
  // In a session it IS on record: there is somebody to put it against.
  const amira = await signedIn(AMIRA);
  assertRefused(await stepUpAnswer(h, amira.token, 'no-such-question', 'AAAA'), 'no such question, in a session');
  assert.deepEqual((await audit('client.step_up')).filter((entry) => entry.detail.reason === 'no_such_challenge').map((entry) => entry.actor.label), [AMIRA]);
});

test('REGISTERING TAKES THE CODE, at the last step too: a permission that a phone’s signature bought is not accepted for a new phone, however it came to exist; nor is one for "sign out everywhere"', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  // The questions are not even asked...
  for (const [action, payload] of [['device.enrol', { publicKey: testPhone().publicKey, name: 'x', platform: 'ios' }], ['account.sign_out_everywhere', {}]] as const) assertRefused(await stepUpChallenge(h, amira.token, deviceId, action, payload), action);
  // ...so the permission is put where one would be (as a fault elsewhere might), marked as given by the phone.
  const sessionId = (await h.stores.auth.sessions.list({ userId: 'usr_amira' }))[0]?.id as string;
  const newPhone = testPhone();
  const input = { publicKey: newPhone.publicKey, name: 'Second phone', platform: 'ios' as const };
  const forged = 'forged-permission-token-0000000000000002';
  const canonical = (value: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))));
  await h.stores.auth.stepUps.put(sha256(forged), { userId: 'usr_amira', sessionId, companyId: 'co_northfield', action: 'device.enrol', payloadHash: sha256(canonical(input)), expiresAt: h.clock.now + 60_000, deviceId });
  const reply = await h.call('POST', '/v1/account/devices', { token: amira.token, body: { ...input, proof: newPhone.sign(enrolmentMessage(input, forged)) }, headers: { 'x-step-up-token': forged } });
  assert.deepEqual([reply.status, reasonOf(reply)], [403, 'step_up_invalid']);
  assert.ok((await audit('client.device.enrol')).some((entry) => entry.outcome === 'failure' && entry.detail.reason === 'not_a_code'), 'refused BECAUSE a phone gave it');
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  // The same permission given by a CODE registers it (so it was that, and nothing else, that was refused).
  const real = await h.stepUp(amira.token, amira.secret, 'device.enrol', input);
  assert.equal((await h.call('POST', '/v1/account/devices', { token: amira.token, body: { ...input, proof: newPhone.sign(enrolmentMessage(input, real)) }, headers: { 'x-step-up-token': real } })).status, 200);

  // "Sign out everywhere" the same way.
  const forgedOut = 'forged-permission-token-0000000000000003';
  await h.stores.auth.stepUps.put(sha256(forgedOut), { userId: 'usr_amira', sessionId, companyId: 'co_northfield', action: 'account.sign_out_everywhere', payloadHash: sha256('{}'), expiresAt: h.clock.now + 60_000, deviceId });
  const out = await h.call('POST', '/v1/account/sign-out-everywhere', { token: amira.token, body: {}, headers: { 'x-step-up-token': forgedOut } });
  assert.deepEqual([out.status, reasonOf(out)], [403, 'step_up_invalid']);
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200);
});

test('SIGN OUT EVERYWHERE, by the person themselves: a fresh authenticator code ends every session (this one too) and turns biometric sign-in off on every phone, in one go; on record, and they are told', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone, 'Her phone');
  const benPhone = testPhone();
  const benDevice = await enrolled(h, ben.token, ben.secret, benPhone, 'Ben’s');
  const viaPhone = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  const elsewhere = (await h.login(AMIRA, amira.secret)).json.token as string;
  const waiting = (await signInChallenge(h, deviceId)).json;
  assert.ok(amira.session.stepUpActions.includes('account.sign_out_everywhere'), 'the app is told it takes a fresh check');
  const everywhere = (token: string, grant?: string) => h.call('POST', '/v1/account/sign-out-everywhere', { token, body: {}, headers: grant ? { 'x-step-up-token': grant } : {} });

  assert.equal((await h.call('POST', '/v1/account/sign-out-everywhere', { body: {} })).status, 401);
  assert.equal(reasonOf(await everywhere(amira.token)), 'step_up_required');
  assert.equal(reasonOf(await everywhere(amira.token, await h.stepUp(amira.token, amira.secret, 'payment.create', {}))), 'step_up_invalid');
  assert.equal((await h.call('GET', '/v1/balances', { token: elsewhere })).status, 200, 'nothing happened yet');

  assert.equal((await everywhere(amira.token, await h.stepUp(amira.token, amira.secret, 'account.sign_out_everywhere', {}))).status, 200);
  for (const token of [amira.token, viaPhone, elsewhere]) assert.equal((await h.call('GET', '/v1/balances', { token })).status, 401);
  assert.equal(await h.stores.auth.sessions.count({ userId: 'usr_amira' }), 0);
  assert.equal(await h.stores.auth.stepUps.count({ userId: 'usr_amira' }), 0);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 0);
  assertRefused(await signInAnswer(h, waiting.challengeId, phone.sign(waiting.message)), 'a question from before');
  assertRefused(await phoneSignIn(h, deviceId, phone), 'the phone afterwards');
  // Nobody else is touched.
  assert.equal((await h.call('GET', '/v1/balances', { token: ben.token })).status, 200);
  assert.equal((await phoneSignIn(h, benDevice, benPhone)).status, 200);
  // Password and code get her back in.
  assert.equal((await h.login(AMIRA, amira.secret)).status, 200);
  assert.deepEqual((await audit('client.sign_out_everywhere')).map((entry) => [entry.outcome, entry.actor.label, entry.detail.sessionsEnded]), [['success', AMIRA, '3']]);
  assert.deepEqual((await audit('system.client.devices_removed')).map((entry) => entry.detail.why), ['signed out everywhere']);
  assert.ok(h.outbox.sent.some((message) => message.to === AMIRA && /Your account was signed out everywhere from its own settings: every signed-in session was ended, and biometric sign-in was turned off on every phone it was set up on\./.test(message.text)));
});

test('KILL SWITCH WITH PHONES ALREADY REGISTERED: after a restart with DEVICE_KEYS off the routes are gone, a session a phone opened is no session, a permission a phone gave is worth nothing; the phones are kept, cannot be used, and work again only if it is switched back on', async () => {
  const databasePath = join(mkdtempSync(join(tmpdir(), 'gc-devices-off-')), 'db.sqlite');
  h = await harness({}, undefined, { databasePath });
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const viaPhone = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  const bound = { ...payment(), idempotencyKey: 'key-kill-switch-0001' };
  const byPhone = (await phoneStepUp(h, amira.token, deviceId, phone, 'payment.create', bound)).json.token as string;
  const byCode = await h.stepUp(amira.token, amira.secret, 'payment.create', { ...bound, idempotencyKey: 'key-kill-switch-0002' });
  const restart = async (deviceKeys: boolean) => {
    const [clock, providers] = [h.clock, { a: h.providerA, b: h.providerB }];
    await h.close();
    h = await baseHarness({ deviceKeys }, undefined, { databasePath, clock, providers });
  };

  await restart(false);
  const nowhere = await h.call('POST', '/v1/no/such/route', { body: {} });
  const asked = await h.call('POST', '/v1/auth/device/challenge', { body: { deviceId } });
  assert.deepEqual([asked.status, asked.json], [nowhere.status, nowhere.json], 'the route answers as one that never was');
  assert.equal((await h.call('GET', '/v1/account/devices', { token: amira.token })).status, 404);
  // The session the phone opened is over; the one opened with password and code is not.
  assert.equal((await h.call('GET', '/v1/balances', { token: viaPhone })).status, 401, 'a session a phone opened stops being valid');
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200);
  // The permission the phone gave pays nothing; the one a code gave still pays.
  const pay = (key: string, token: string) => h.call('POST', '/v1/payments', { token: amira.token, body: payment(), headers: { 'idempotency-key': key, 'x-step-up-token': token } });
  assert.equal(reasonOf(await pay('key-kill-switch-0001', byPhone)), 'step_up_invalid');
  assert.equal((await pay('key-kill-switch-0002', byCode)).status, 200);
  // The app is told, and no fresh check can be bought for a phone.
  const again = await h.login(AMIRA, amira.secret);
  assert.equal(again.json.session.capabilities.deviceKeys, false);
  assert.ok(!again.json.session.stepUpActions.some((action: string) => action.startsWith('device.')));
  assert.equal((await h.call('POST', '/v1/step-up', { token: again.json.token, body: { action: 'device.remove', payload: { deviceId }, code: h.freshCode(amira.secret) } })).status, 400);
  // KEPT, not usable: the registration is still in the database...
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  // ...what removes every phone still removes it while the switch is off (here: sign out everywhere)...
  const second = await enrolledWhileOn();
  async function enrolledWhileOn() {
    await restart(true);
    const back = await h.login(AMIRA, amira.secret);
    const other = testPhone();
    const id = await enrolled(h, back.json.token, amira.secret, other, 'Second');
    // ...and switched back ON, the first phone works again (so "off" must not be mistaken for "removed").
    assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
    return { id, other };
  }
  await restart(false);
  const last = await h.login(AMIRA, amira.secret);
  assert.equal((await h.call('POST', '/v1/account/sign-out-everywhere', { token: last.json.token, body: {}, headers: { 'x-step-up-token': await h.stepUp(last.json.token, amira.secret, 'account.sign_out_everywhere', {}) } })).status, 200);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 0);
  await restart(true);
  assertRefused(await phoneSignIn(h, deviceId, phone), 'removed while the switch was off');
  assertRefused(await phoneSignIn(h, second.id, second.other), 'removed while the switch was off');
});

test('A PHONE GIVES NO MORE ACCESS THAN PASSWORD AND CODE WOULD: removed from the company, or the company deactivated, a phone’s session loses the company at once, its sign-in gets none, and a question it was asked before is no good', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const viaPhone = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  assert.equal((await h.call('GET', '/v1/balances', { token: viaPhone })).status, 200);
  const question = (await stepUpChallenge(h, viaPhone, deviceId, 'payment.create', payment())).json;
  const given = (await phoneStepUp(h, viaPhone, deviceId, phone, 'payment.create', { ...payment(), idempotencyKey: 'key-left-company-01' })).json.token as string;
  const shapeOf = (reply: { status: number; json: any }) => ({ status: reply.status, companies: reply.json.companies, session: reply.json.session, user: reply.json.user });
  const check = async (what: string) => {
    // The session the phone opened, and the one password and code opened: the same, which is nothing.
    for (const token of [viaPhone, amira.token]) {
      const balances = await h.call('GET', '/v1/balances', { token });
      assert.ok(balances.status === 403 || balances.status === 409 || balances.status === 404, `${what}: ${balances.status}`);
      assert.notEqual(balances.status, 200);
    }
    assert.equal((await h.call('GET', '/v1/balances', { token: viaPhone })).status, (await h.call('GET', '/v1/balances', { token: amira.token })).status, what);
    // The question from before, and the permission from before: no good.
    const answered = await stepUpAnswer(h, viaPhone, question.challengeId, phone.sign(question.message));
    assert.notEqual(answered.status, 200, what);
    const paid = await h.call('POST', '/v1/payments', { token: viaPhone, body: payment(), headers: { 'idempotency-key': 'key-left-company-01', 'x-step-up-token': given } });
    assert.notEqual(paid.status, 200, what);
    // A NEW sign-in by phone gets exactly what a new sign-in by password and code gets: no company.
    const byPhone = await phoneSignIn(h, deviceId, phone);
    const byCode = await h.login(AMIRA, amira.secret);
    assert.deepEqual(shapeOf(byPhone), shapeOf(byCode), what);
    assert.deepEqual([byPhone.status, byPhone.json.companies, byPhone.json.session], [200, [], null], what);
    assert.notEqual((await h.call('GET', '/v1/balances', { token: byPhone.json.token })).status, 200);
    assert.equal((await h.call('POST', '/v1/session/company', { token: byPhone.json.token, body: { companyId: 'co_northfield' } })).status, 404, what);
  };

  // 1. THE COMPANY IS DEACTIVATED.
  await h.stores.directory.updateCompany('co_northfield', (company) => ({ ...company, deactivatedAt: h.clock.now }));
  await check('company deactivated');
  await h.stores.directory.updateCompany('co_northfield', (company) => ({ ...company, deactivatedAt: null }));
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200, 'back, for both');
  // 2. SHE IS REMOVED FROM IT.
  await h.stores.directory.removeMembership('usr_amira', 'co_northfield');
  await check('membership removed');
});
