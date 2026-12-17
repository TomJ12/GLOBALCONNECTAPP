/**
 * BIOMETRIC SIGN-IN WITH A KEY HELD IN THE PHONE (auth/devices.ts): the kill switch, registration, sign-in and
 * step-up by signature, every refusal, the lockout, removal and what removes every phone.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { challengeMessage, enrolmentMessage } from '../src/auth/devices';
import { loadConfig } from '../src/config';
import { deviceRef, sha256, verifyP256 } from '../src/crypto';
import { AMIRA, BEN, DANA, PASSWORD, harness as baseHarness, type Harness } from './helpers';
import { enrolPhone, enrolled, phoneSignIn, phoneStepUp, signInAnswer, signInChallenge, stepUpAnswer, stepUpChallenge, testPhone } from './support/phone';

let h: Harness;
afterEach(async () => h?.close());
/** The feature is OFF unless a deployment turns it on; these tests turn it on. */
const harness: typeof baseHarness = (overrides = {}, ...rest) => baseHarness({ deviceKeys: true, ...overrides }, ...rest);

const PAYEE = 'sample-beneficiary-harbour';
const payment = (overrides: Record<string, unknown> = {}) => ({ beneficiaryId: PAYEE, amount: '125.00', currency: 'GBP', reference: 'INV-1', reason: 'Invoice', ...overrides });
async function signedIn(email: string) {
  const { secret, recoveryCodes } = await h.activate(email);
  const reply = await h.login(email, secret);
  assert.equal(reply.status, 200);
  return { token: reply.json.token as string, secret, recoveryCodes, session: reply.json.session };
}
const audit = (action: string) => h.stores.audit.query({ action, limit: 10_000 });
const reasonOf = (reply: { json: any }) => reply.json?.error?.reason ?? reply.json?.error?.kind;
/** THE one answer to anything that is not a good signature over a live question from a registered phone. */
const REFUSED = { status: 400, body: { error: { kind: 'validation', reason: 'device_invalid' } } };
const assertRefused = (reply: { status: number; json: unknown }, what: string) => assert.deepEqual({ status: reply.status, body: reply.json }, REFUSED, what);
const sessionsOf = (userId: string) => h.stores.auth.sessions.count({ userId });

test('KILL SWITCH: with DEVICE_KEYS off (the default) the routes do not exist, the app is told so, and the setting cannot be mistyped', async () => {
  assert.equal(loadConfig({ APP_ENV: 'development' }).deviceKeys, false);
  assert.equal(loadConfig({ APP_ENV: 'development', DEVICE_KEYS: 'off' }).deviceKeys, false);
  assert.equal(loadConfig({ APP_ENV: 'development', DEVICE_KEYS: 'on' }).deviceKeys, true);
  for (const value of ['1', 'true', 'On', 'on ', 'yes']) assert.throws(() => loadConfig({ APP_ENV: 'development', DEVICE_KEYS: value }), /DEVICE_KEYS must be "on" or "off"/, value);
  assert.deepEqual([loadConfig({ APP_ENV: 'development' }).deviceKeysMax, loadConfig({ APP_ENV: 'development' }).deviceChallengeTtlMs], [3, 60_000]);

  h = await baseHarness();
  const amira = await signedIn(AMIRA);
  assert.equal(amira.session.capabilities.deviceKeys, false);
  assert.ok(!amira.session.stepUpActions.some((action: string) => action.startsWith('device.')));
  // Exactly the answer an address this server never had gets.
  const never = await h.call('POST', '/v1/no/such/route', { token: amira.token, body: {} });
  const neverGet = await h.call('GET', '/v1/no/such/route', { token: amira.token });
  for (const [method, url] of [
    ['POST', '/v1/auth/device/challenge'],
    ['POST', '/v1/auth/device/verify'],
    ['POST', '/v1/step-up/device/challenge'],
    ['POST', '/v1/step-up/device'],
    ['GET', '/v1/account/devices'],
    ['POST', '/v1/account/devices'],
    ['POST', '/v1/account/devices/dev_abcdefgh12345678/remove'],
  ] as const) {
    const reply = await h.call(method, url, { token: amira.token, ...(method === 'POST' ? { body: { deviceId: 'dev_abcdefgh12345678', challengeId: 'x', signature: 'y' } } : {}) });
    const expected = method === 'GET' ? neverGet : never;
    assert.deepEqual([reply.status, reply.json], [expected.status, expected.json], url);
    assert.equal(reply.status, 404, url);
  }
  // No fresh check can be bought for registering a phone either.
  const refused = await h.call('POST', '/v1/step-up', { token: amira.token, body: { action: 'device.enrol', payload: {}, code: h.freshCode(amira.secret) } });
  assert.deepEqual([refused.status, refused.json.error.fields], [400, ['action']]);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 0);

  // ON: the app is told, and the two actions always take a fresh check.
  await h.close();
  h = await harness();
  const on = await signedIn(AMIRA);
  assert.equal(on.session.capabilities.deviceKeys, true);
  assert.ok(['device.enrol', 'device.remove'].every((action) => on.session.stepUpActions.includes(action)));
  assert.deepEqual((await h.call('GET', '/v1/account/devices', { token: on.token })).json, { items: [], max: 3 });
});

test('REGISTERING a phone needs a live session AND a fresh authenticator code for exactly that registration, and the phone’s proof that it holds the key; it is on record and its owner is told', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const input = { publicKey: phone.publicKey, name: 'Amira’s iPhone', platform: 'ios' as const };
  const post = (body: unknown, headers: Record<string, string> = {}, token: string | undefined = amira.token) => h.call('POST', '/v1/account/devices', { token, body, headers });

  // No session; no fresh check; a check for something else.
  assert.equal((await h.call('POST', '/v1/account/devices', { body: { ...input, proof: 'x' } })).status, 401);
  assert.deepEqual([(await post({ ...input, proof: 'x' })).status, reasonOf(await post({ ...input, proof: 'x' }))], [403, 'step_up_required']);
  const other = await h.stepUp(amira.token, amira.secret, 'device.enrol', { ...input, name: 'Another name' });
  assert.equal(reasonOf(await post({ ...input, proof: phone.sign(enrolmentMessage(input, other)) }, { 'x-step-up-token': other })), 'step_up_invalid');
  const forPayment = await h.stepUp(amira.token, amira.secret, 'payment.create', input);
  assert.equal(reasonOf(await post({ ...input, proof: phone.sign(enrolmentMessage(input, forPayment)) }, { 'x-step-up-token': forPayment })), 'step_up_invalid');
  // The proof: signed by another key, or over another registration, or missing.
  for (const proofOf of [(grant: string) => testPhone().sign(enrolmentMessage(input, grant)), (grant: string) => phone.sign(enrolmentMessage({ ...input, name: 'Other' }, grant)), () => 'AAAA', () => Buffer.alloc(64).toString('base64url')]) {
    const grant = await h.stepUp(amira.token, amira.secret, 'device.enrol', input);
    const reply = await post({ ...input, proof: proofOf(grant) }, { 'x-step-up-token': grant });
    assert.deepEqual([reply.status, reply.json.error.fields], [400, ['proof']]);
  }
  // A proof that is right for ANOTHER permission is not right for this one.
  const first = await h.stepUp(amira.token, amira.secret, 'device.enrol', input);
  const second = await h.stepUp(amira.token, amira.secret, 'device.enrol', input);
  assert.deepEqual((await post({ ...input, proof: phone.sign(enrolmentMessage(input, first)) }, { 'x-step-up-token': second })).json.error.fields, ['proof']);
  // Not a key; a name that is empty, too long or has a line break; a platform that is neither.
  for (const [bad, field] of [
    [{ publicKey: 'AAAA' }, 'publicKey'],
    [{ publicKey: Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0xff)]).toString('base64url') }, 'publicKey'],
    [{ name: 'x'.repeat(41) }, 'name'],
    [{ name: 'two\nlines' }, 'name'],
    [{ name: '   ' }, 'name'],
    [{ platform: 'windows' }, 'platform'],
  ] as const) {
    const wanted = { ...input, ...bad };
    const grant = await h.call('POST', '/v1/step-up', { token: amira.token, body: { action: 'device.enrol', payload: wanted, code: h.freshCode(amira.secret) } });
    const reply = await post({ ...wanted, proof: phone.sign(enrolmentMessage(wanted as typeof input, grant.json.token)) }, { 'x-step-up-token': grant.json.token });
    assert.deepEqual([reply.status, reply.json.error.fields], [400, [field]], JSON.stringify(bad));
  }
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 0, 'nothing was registered by any of that');
  assert.ok((await audit('client.device.enrol')).filter((entry) => entry.outcome === 'failure').length >= 9);

  // The real thing.
  const reply = await enrolPhone(h, amira.token, amira.secret, phone, input.name);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.deepEqual(Object.keys(reply.json).sort(), ['addedAt', 'id', 'lastUsedAt', 'name', 'platform']);
  assert.match(reply.json.id, /^dev_[A-Za-z0-9_-]{24}$/);
  const list = await h.call('GET', '/v1/account/devices', { token: amira.token });
  assert.deepEqual(list.json.items.map((item: any) => [item.id, item.name, item.platform, item.lastUsedAt]), [[reply.json.id, 'Amira’s iPhone', 'ios', null]]);
  assert.ok(!JSON.stringify(list.json).includes(phone.publicKey), 'the key itself is not sent back');
  // ON RECORD, in the transaction that registered it.
  assert.deepEqual((await audit('client.device.enrol')).filter((entry) => entry.outcome === 'success').map((entry) => [entry.actor.label, entry.detail.device, entry.detail.name, entry.detail.platform]), [[AMIRA, deviceRef(reply.json.id), 'Amira’s iPhone', 'ios']]);
  // ITS OWNER IS TOLD, by email and in the app: the name they gave it, nothing that identifies the phone or its key.
  const mail = h.outbox.sent.filter((message) => message.to === AMIRA).at(-1);
  assert.match(mail?.text ?? '', /Biometric sign-in was turned on for a new phone: Amira’s iPhone\.\nIf this was not you, sign in with your password, remove the phone under Settings, and tell Global Connect at once\./);
  assert.ok(![reply.json.id, phone.publicKey].some((secret) => `${mail?.text}${mail?.html}`.includes(secret)));
  assert.ok((await h.notifier.list('usr_amira')).items.some((item) => item.category === 'security' && /turned on for a new phone: Amira’s iPhone/.test(item.body)));
  // The same key again (for her, or for anybody): refused.
  assert.deepEqual((await enrolPhone(h, amira.token, amira.secret, phone, 'Again')).json.error.fields, ['publicKey']);
  const ben = await signedIn(BEN);
  assert.deepEqual((await enrolPhone(h, ben.token, ben.secret, phone, 'Ben’s')).json.error.fields, ['publicKey']);
  // A fresh check by a PHONE cannot register another phone: registering takes the authenticator code.
  assertRefused(await stepUpChallenge(h, amira.token, reply.json.id, 'device.enrol', { publicKey: testPhone().publicKey, name: 'x', platform: 'ios' }), 'a phone cannot vouch for a new phone');
  // THE LIMIT (3 by default): the fourth is refused, and says why.
  await enrolled(h, amira.token, amira.secret, testPhone(), 'Second');
  await enrolled(h, amira.token, amira.secret, testPhone(), 'Third');
  const fourth = await enrolPhone(h, amira.token, amira.secret, testPhone(), 'Fourth');
  assert.deepEqual([fourth.status, reasonOf(fourth)], [400, 'too_many_devices']);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 3);
});

test('SIGNING IN with a registered phone: the phone’s signature over a single-use question, in place of password and code, makes an ordinary session', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone, 'Amira’s iPhone');
  await h.call('POST', '/v1/auth/logout', { token: amira.token });
  assert.equal(await sessionsOf('usr_amira'), 0);

  const asked = await signInChallenge(h, deviceId);
  assert.deepEqual(Object.keys(asked.json).sort(), ['challengeId', 'expiresInSeconds', 'message']);
  assert.equal(asked.json.expiresInSeconds, 60);
  // What is signed says what it is for, and names nobody.
  assert.equal(asked.json.message, challengeMessage(asked.json.challengeId, { deviceId, purpose: 'sign_in' }));
  assert.match(asked.json.message, /^Global Connect device check v1\npurpose: sign_in\nchallenge: [\w-]+\ndevice: dev_[\w-]+\nsession: -\ncompany: -\naction: -\npayload: -$/);
  assert.ok(!/usr_amira|amira@/.test(asked.json.message));
  const reply = await signInAnswer(h, asked.json.challengeId, phone.sign(asked.json.message));
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  // The same answer a password-and-code sign-in gets, and a session that works like any other.
  assert.deepEqual(Object.keys(reply.json).sort(), ['companies', 'session', 'token', 'user']);
  assert.equal(reply.json.user.email, AMIRA);
  assert.equal(reply.json.session.company.id, 'co_northfield');
  assert.equal((await h.call('GET', '/v1/balances', { token: reply.json.token })).status, 200);
  assert.equal(await sessionsOf('usr_amira'), 1);
  assert.deepEqual((await audit('client.sign_in')).filter((entry) => entry.detail.method === 'device').map((entry) => [entry.outcome, entry.actor.label, entry.detail.device]), [['success', AMIRA, deviceRef(deviceId)]]);
  assert.equal(typeof (await h.stores.devices.get(deviceId))?.lastUsedAt, 'number');
  // The session it made is an ordinary one: an authenticator code still steps up in it.
  assert.ok(await h.stepUp(reply.json.token, amira.secret, 'payment.create', payment()));
});

test('EVERY REFUSAL of a sign-in by phone is the same answer, at the real lock thresholds: a wrong or malformed signature, a question that was used, ran out, was never asked or was for something else, a phone that is locked, a phone that was removed, an account that cannot sign in', async () => {
  h = await harness();
  assert.equal(h.config.lockoutThreshold, 5, 'the thresholds a deployment has');
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  const [phone, benPhone] = [testPhone(), testPhone()];
  const deviceId = await enrolled(h, amira.token, amira.secret, phone, 'Amira’s iPhone');
  const benDevice = await enrolled(h, ben.token, ben.secret, benPhone, 'Ben’s phone');
  const before = await sessionsOf('usr_amira');
  const ask = async (id = deviceId) => (await signInChallenge(h, id)).json as { challengeId: string; message: string };
  // Wrong signatures are counted on the phone (five start its lock). A good sign-in clears the count, as a real
  // owner's does, so that each refusal below is seen for what it is and not for the lock; the lock has its own turn.
  let wrong = 0;
  let good = 0;
  const counted = async () => {
    if (wrong === 4) {
      assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
      good += 1;
      wrong = 0;
    }
    wrong += 1;
  };

  // A signature that is not this phone's, is over other words, or is not a signature at all.
  await counted();
  let asked = await ask();
  assertRefused(await signInAnswer(h, asked.challengeId, benPhone.sign(asked.message)), 'another phone’s key');
  await counted();
  asked = await ask();
  assertRefused(await signInAnswer(h, asked.challengeId, phone.sign(`${asked.message} `)), 'other words');
  for (const garbage of ['AAAA', 'not base64 !!', Buffer.alloc(64).toString('base64url'), Buffer.alloc(63, 7).toString('base64url'), 'A'.repeat(200)]) {
    await counted();
    asked = await ask();
    assertRefused(await signInAnswer(h, asked.challengeId, garbage), `malformed: ${garbage.slice(0, 12)}`);
  }
  // THE OTHER VALID SIGNATURE over the same words (s above half the group order), and the right one re-spelt:
  // a signature has one accepted form.
  await counted();
  asked = await ask();
  assert.equal(verifyP256(phone.publicKey, asked.message, phone.signHighS(asked.message)), false);
  assertRefused(await signInAnswer(h, asked.challengeId, phone.signHighS(asked.message)), 'high-S');
  await counted();
  asked = await ask();
  const proper = phone.sign(asked.message);
  const respelt = proper.replace(/.$/, (last) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.indexOf(last) ^ 1] as string);
  assert.deepEqual(Buffer.from(respelt, 'base64url'), Buffer.from(proper, 'base64url'), 'the same 64 bytes, spelt with spare bits set');
  assert.notEqual(respelt, proper);
  assertRefused(await signInAnswer(h, asked.challengeId, respelt), 'a signature spelt another way');
  // A WRONG answer uses the question up: the right answer afterwards is refused too.
  await counted();
  asked = await ask();
  assertRefused(await signInAnswer(h, asked.challengeId, 'AAAA'), 'wrong first');
  assertRefused(await signInAnswer(h, asked.challengeId, phone.sign(asked.message)), 'the question was used up by the wrong answer');
  // REPLAY: the right answer works once.
  asked = await ask();
  const signature = phone.sign(asked.message);
  assert.equal((await signInAnswer(h, asked.challengeId, signature)).status, 200);
  good += 1;
  wrong = 0;
  assertRefused(await signInAnswer(h, asked.challengeId, signature), 'replayed');
  // RUN OUT (60 seconds).
  asked = await ask();
  h.clock.advance(60_001);
  assertRefused(await signInAnswer(h, asked.challengeId, phone.sign(asked.message)), 'expired');
  // NEVER ASKED.
  assertRefused(await signInAnswer(h, 'never-asked-challenge-id', phone.sign('anything')), 'never asked');
  // ANOTHER PHONE'S question (another person's), answered by this phone.
  const forBen = await ask(benDevice);
  assertRefused(await signInAnswer(h, forBen.challengeId, phone.sign(forBen.message)), 'a question for another phone');
  // A STEP-UP question answered at sign-in, and a sign-in question answered as a step-up.
  const stepUp = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', payment())).json;
  assertRefused(await signInAnswer(h, stepUp.challengeId, phone.sign(stepUp.message)), 'a step-up question at sign-in');
  asked = await ask();
  assertRefused(await stepUpAnswer(h, amira.token, asked.challengeId, phone.sign(asked.message)), 'a sign-in question as a step-up');
  // A phone that is NOT REGISTERED gets a question that looks like any other, and no answer to it works.
  const unknown = await signInChallenge(h, 'dev_neverRegistered0000000000');
  assert.deepEqual([unknown.status, Object.keys(unknown.json).sort(), unknown.json.expiresInSeconds], [200, ['challengeId', 'expiresInSeconds', 'message'], 60]);
  assert.match(unknown.json.message, /^Global Connect device check v1\npurpose: sign_in\nchallenge: [\w-]+\ndevice: dev_neverRegistered0000000000\nsession: -\ncompany: -\naction: -\npayload: -$/);
  assertRefused(await signInAnswer(h, unknown.json.challengeId, phone.sign(unknown.json.message)), 'unregistered phone');

  // THE PHONE'S OWN LOCK: the fifth wrong signature starts it, and while it runs the RIGHT signature gets the
  // same answer as everything above (not "locked", which would say that the phone exists and is being guessed at).
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
  good += 1;
  for (let n = 0; n < 5; n += 1) {
    asked = await ask();
    assertRefused(await signInAnswer(h, asked.challengeId, benPhone.sign(asked.message)), `wrong signature ${n}`);
  }
  assertRefused(await phoneSignIn(h, deviceId, phone), 'the right signature while the phone is locked');
  h.clock.advance(h.config.lockoutBaseMs + 1000);
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200, 'and again once the lock has run out');
  good += 1;

  // A phone REMOVED after it was asked.
  asked = await ask();
  assert.ok(await h.stores.devices.remove(deviceId, 'usr_amira'));
  assertRefused(await signInAnswer(h, asked.challengeId, phone.sign(asked.message)), 'removed after the question');
  const again = await signInChallenge(h, deviceId);
  assertRefused(await signInAnswer(h, again.json.challengeId, phone.sign(again.json.message)), 'removed');
  // An account that is DISABLED: its phone's question is made up, and its answer refused.
  const forDisabled = await ask(benDevice);
  await h.stores.directory.updateUser('usr_ben', (user) => ({ ...user, disabledAt: h.clock.now }));
  assertRefused(await signInAnswer(h, forDisabled.challengeId, benPhone.sign(forDisabled.message)), 'disabled after the question');
  const later = await signInChallenge(h, benDevice);
  assert.equal(later.status, 200);
  assert.equal(await h.stores.auth.deviceChallenges.get(sha256(later.json.challengeId)), null, 'nothing is kept for an account that cannot sign in');
  assertRefused(await signInAnswer(h, later.json.challengeId, benPhone.sign(later.json.message)), 'disabled');

  // Nobody was signed in by any of it but the good answers counted above (whose sessions went with the phone).
  assert.ok(good >= 4);
  assert.equal(await sessionsOf('usr_amira'), before, 'the sessions the phone opened ended when it was removed; no other was made');
  // Every failure of a real question is on record, with why (never shown to the caller).
  const reasons = new Set((await audit('client.sign_in')).filter((entry) => entry.outcome === 'failure' && entry.detail.method === 'device').map((entry) => entry.detail.reason));
  for (const reason of ['bad_signature', 'expired', 'not_for_this', 'account_unusable', 'device_locked']) assert.ok(reasons.has(reason), reason);
  assert.equal(verifyP256(phone.publicKey, 'm', phone.sign('m')), true);
  assert.equal(verifyP256(phone.publicKey, 'm', phone.sign('n')), false);
});

test('WRONG SIGNATURES ARE COUNTED ON THE PHONE, NOT ON ITS OWNER: they lock that phone’s biometric path and nothing else, so nobody who knows a phone’s id can lock its owner’s password and code', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const [phone, second] = [testPhone(), testPhone()];
  const deviceId = await enrolled(h, amira.token, amira.secret, phone, 'First');
  const secondId = await enrolled(h, amira.token, amira.secret, second, 'Second');
  const from = (ip: string, url: string, body: unknown) => h.app.inject({ method: 'POST', url, remoteAddress: ip, payload: body as object }).then((reply) => ({ status: reply.statusCode, json: JSON.parse(reply.body) }));
  const wrongFrom = async (ip: string) => {
    const asked = await from(ip, '/v1/auth/device/challenge', { deviceId });
    return from(ip, '/v1/auth/device/verify', { challengeId: asked.json.challengeId, signature: Buffer.alloc(64, 1).toString('base64url') });
  };
  const mailsBefore = h.outbox.sent.length;

  // Somebody who knows only the phone's id sends wrong signatures: sixty of them, from twenty networks.
  for (let n = 0; n < 60; n += 1) assertRefused(await wrongFrom(`198.51.${100 + (n % 20)}.${1 + Math.floor(n / 20)}`), `wrong signature ${n}`);
  // THAT PHONE's biometric path is locked (from the networks that guessed, and from any new one): the right
  // signature gets the one answer...
  assert.ok((await audit('client.device.lockout')).length >= 1);
  assert.ok((await audit('client.device.lockout')).every((entry) => entry.detail.device === deviceRef(deviceId) && !JSON.stringify(entry).includes(deviceId)));
  const asked = await from('192.0.2.78', '/v1/auth/device/challenge', { deviceId });
  assertRefused(await from('192.0.2.78', '/v1/auth/device/verify', { challengeId: asked.json.challengeId, signature: phone.sign(asked.json.message) }), 'the right signature from a new network, while the phone is locked');
  // ...her other phone is not locked...
  assert.equal((await phoneSignIn(h, secondId, second)).status, 200);
  // ...and THE OWNER'S PASSWORD AND CODE ARE NOT LOCKED: from a network she has never used, and from her own.
  const elsewhere = await from('192.0.2.77', '/v1/auth/login', { email: AMIRA, password: PASSWORD });
  assert.equal((await from('192.0.2.77', '/v1/auth/login/verify', { challengeId: elsewhere.json.challengeId, code: h.freshCode(amira.secret), method: 'totp' })).status, 200, 'password and code from a new network');
  assert.equal((await h.login(AMIRA, amira.secret)).status, 200, 'password and code from her own network');
  assert.ok(await h.stepUp(amira.token, amira.secret, 'payment.create', payment()), 'a code still steps up');
  // Nothing was counted against her: no account lock, no "your account is locked" email.
  assert.equal((await audit('client.lockout')).length, 0);
  assert.equal(await h.auth.isLocked((await h.stores.directory.getUser('usr_amira'))!), false);
  assert.ok(!h.outbox.sent.slice(mailsBefore).some((message) => /locked/i.test(message.text)));
  assert.equal((await h.stores.auth.attempts.list()).filter((item) => !item.subject.startsWith('device:')).length, 0, 'every count is the phone’s');
  // Staff unlocking her clears her phones' counts too.
  await h.auth.unlock((await h.stores.directory.getUser('usr_amira'))!);
  assert.equal((await h.stores.auth.attempts.list()).length, 0);

  // From ONE network: the fifth wrong signature starts the lock; the right one is then refused, with the one answer.
  const wrong = async () => {
    const question = (await signInChallenge(h, deviceId)).json;
    return signInAnswer(h, question.challengeId, testPhone().sign(question.message));
  };
  for (let n = 0; n < 5; n += 1) assertRefused(await wrong(), `wrong signature ${n}`);
  assertRefused(await phoneSignIn(h, deviceId, phone), 'locked');
  assert.equal((await h.login(AMIRA, amira.secret)).status, 200, 'and her password and code work meanwhile');
  h.clock.advance(h.config.lockoutBaseMs + 1000);
  // A right signature CLEARS the count: four wrong, one right, four wrong, and no lock.
  for (let n = 0; n < 4; n += 1) await wrong();
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200);
  for (let n = 0; n < 4; n += 1) assertRefused(await wrong(), `after a good one ${n}`);
  const viaPhone = await phoneSignIn(h, deviceId, phone);
  assert.equal(viaPhone.status, 200);
  // STEP-UP signatures are counted on the same phone: five wrong ones lock the phone, and the CODE still steps up.
  const session = viaPhone.json.token as string;
  for (let n = 0; n < 5; n += 1) {
    const question = (await stepUpChallenge(h, session, deviceId, 'payment.create', payment())).json;
    assertRefused(await stepUpAnswer(h, session, question.challengeId, testPhone().sign(question.message)), `wrong step-up signature ${n}`);
  }
  assertRefused(await phoneStepUp(h, session, deviceId, phone, 'payment.create', payment()), 'the phone is locked for step-up');
  assertRefused(await phoneSignIn(h, deviceId, phone), 'and for sign-in: it is one phone');
  assert.equal((await h.call('POST', '/v1/step-up', { token: session, body: { action: 'payment.create', payload: payment(), code: h.freshCode(amira.secret) } })).status, 200, 'the code is not locked with it');
  assert.equal((await audit('client.lockout')).length, 0);
});

test('A LOCK ON THE PASSWORD DOES NOT STOP A REGISTERED PHONE (a different pair of factors), and the phone’s sign-in does not lift it', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  let last = await h.call('POST', '/v1/auth/login', { body: { email: AMIRA, password: 'wrong wrong wrong' } });
  for (let n = 0; n < 5; n += 1) last = await h.call('POST', '/v1/auth/login', { body: { email: AMIRA, password: 'wrong wrong wrong' } });
  assert.deepEqual([last.status, reasonOf(last)], [429, 'locked']);
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200, 'the phone, and the biometric that unlocks its key, still sign in');
  const still = await h.call('POST', '/v1/auth/login', { body: { email: AMIRA, password: PASSWORD } });
  assert.deepEqual([still.status, reasonOf(still)], [429, 'locked'], 'the password stays locked for its time');
});

test('A STEP-UP BY PHONE buys the same single-use permission a code buys, for exactly the payment that was signed (amount and payee), in exactly the session it was asked in', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const key = 'key-device-000001';
  const body = payment();
  const bound = { ...body, idempotencyKey: key };

  const asked = await stepUpChallenge(h, amira.token, deviceId, 'payment.create', bound);
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  // WHAT IS SIGNED names the action and the hash of the exact payload: the amount and the payee are under the signature.
  const session = (await h.stores.auth.sessions.list({ userId: 'usr_amira' }))[0];
  const stored = await h.stores.auth.deviceChallenges.get(sha256(asked.json.challengeId));
  assert.match(asked.json.message, /\npurpose: step_up\n[^]*\ncompany: co_northfield\naction: payment\.create\npayload: [0-9a-f]{64}$/);
  assert.equal(asked.json.message, challengeMessage(asked.json.challengeId, { deviceId, purpose: 'step_up', sessionId: session?.id, companyId: 'co_northfield', action: 'payment.create', payloadHash: stored?.payloadHash }));
  assert.ok(!asked.json.message.includes(session?.id as string), 'the session is named by a hash, not by its id');
  const granted = await stepUpAnswer(h, amira.token, asked.json.challengeId, phone.sign(asked.json.message));
  assert.equal(granted.status, 200, JSON.stringify(granted.json));
  assert.deepEqual(Object.keys(granted.json).sort(), ['expiresInSeconds', 'token']);
  assert.equal(granted.json.expiresInSeconds, 120);
  // The permission is the SAME record a code makes (plus which phone gave it).
  const byCode = await h.stepUp(amira.token, amira.secret, 'payment.create', bound);
  const [fromPhone, fromCode] = [await h.stores.auth.stepUps.get(sha256(granted.json.token)), await h.stores.auth.stepUps.get(sha256(byCode))];
  assert.deepEqual({ ...fromPhone, expiresAt: 0, deviceId: undefined }, { ...fromCode, expiresAt: 0, deviceId: undefined });
  assert.equal(fromPhone?.deviceId, deviceId);
  assert.deepEqual((await audit('client.step_up')).filter((entry) => entry.detail.method === 'device').map((entry) => [entry.outcome, entry.detail.for, entry.detail.device]), [['success', 'payment.create', deviceRef(deviceId)]]);

  // DYNAMIC LINKING: it does not pay a different amount, or a different payee.
  const pay = (sent: Record<string, unknown>, token: string, idempotencyKey = key) => h.call('POST', '/v1/payments', { token: amira.token, body: sent, headers: { 'idempotency-key': idempotencyKey, 'x-step-up-token': token } });
  assert.equal(reasonOf(await pay(payment({ amount: '9125.00' }), granted.json.token)), 'step_up_invalid');
  // (Presenting it spent it. A new one, for the payee test.)
  const second = await phoneStepUp(h, amira.token, deviceId, phone, 'payment.create', bound);
  assert.equal(reasonOf(await pay(payment({ beneficiaryId: 'sample-beneficiary-meridian' }), second.json.token)), 'step_up_invalid');
  // ...and for exactly what was signed, it pays, once.
  const third = await phoneStepUp(h, amira.token, deviceId, phone, 'payment.create', bound);
  assert.equal((await pay(body, third.json.token)).status, 200);
  assert.equal(reasonOf(await pay(body, third.json.token, 'key-device-000002')), 'step_up_invalid');

  // THE BINDING. In another session of the same person; by another person; replayed; as another action.
  const other = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  let question = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', bound)).json;
  assertRefused(await stepUpAnswer(h, other, question.challengeId, phone.sign(question.message)), 'answered in another session');
  const ben = await signedIn(BEN);
  question = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', bound)).json;
  assertRefused(await stepUpAnswer(h, ben.token, question.challengeId, phone.sign(question.message)), 'answered by another person');
  assertRefused(await stepUpChallenge(h, ben.token, deviceId, 'payment.create', bound), 'a question for somebody else’s phone');
  question = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', bound)).json;
  const signature = phone.sign(question.message);
  assert.equal((await stepUpAnswer(h, amira.token, question.challengeId, signature)).status, 200);
  assertRefused(await stepUpAnswer(h, amira.token, question.challengeId, signature), 'replayed');
  question = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', bound)).json;
  h.clock.advance(60_001);
  assertRefused(await stepUpAnswer(h, amira.token, question.challengeId, phone.sign(question.message)), 'expired');
  // A company the session is not in: Dana acts for two companies; a question asked in one is no good in the other.
  const dana = await signedIn(DANA);
  const danaPhone = testPhone();
  await h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: 'co_northfield' } });
  const danaDevice = await enrolled(h, dana.token, dana.secret, danaPhone, 'Dana’s phone');
  question = (await stepUpChallenge(h, dana.token, danaDevice, 'payment.create', bound)).json;
  await h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: 'co_castlebrook' } });
  assertRefused(await stepUpAnswer(h, dana.token, question.challengeId, danaPhone.sign(question.message)), 'asked for another company');
  // A role that may not do the action cannot ask for it (as with a code).
  assert.equal((await h.call('POST', '/v1/step-up/device/challenge', { body: { action: 'payment.create', payload: bound, deviceId } })).status, 401);
});

test('REMOVING a phone needs a fresh check for exactly that removal (a CODE, or that same phone’s own signature: one phone cannot switch another off); the phone then gets nothing, the sessions it opened end with it, and neither a question it was asked nor a permission it was given survives; the owner is told', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  const [phone, keep] = [testPhone(), testPhone()];
  const deviceId = await enrolled(h, amira.token, amira.secret, phone, 'Old phone');
  const kept = await enrolled(h, amira.token, amira.secret, keep, 'New phone');
  const remove = (id: string, token: string, grant?: string) => h.call('POST', `/v1/account/devices/${id}/remove`, { token, headers: grant ? { 'x-step-up-token': grant } : {} });

  assert.equal(reasonOf(await remove(deviceId, amira.token)), 'step_up_required');
  assert.equal(reasonOf(await remove(deviceId, amira.token, await h.stepUp(amira.token, amira.secret, 'device.remove', { deviceId: kept }))), 'step_up_invalid');
  // Somebody else's phone: not found, whatever they hold.
  assert.equal((await remove(deviceId, ben.token, await h.stepUp(ben.token, ben.secret, 'device.remove', { deviceId }))).status, 404);
  assert.equal((await remove('not-a-device-id', amira.token)).status, 404);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 2);

  // Asked before it is removed: a sign-in question, a step-up question, and a permission already given.
  const signIn = (await signInChallenge(h, deviceId)).json;
  const stepUp = (await stepUpChallenge(h, amira.token, deviceId, 'payment.create', payment())).json;
  const given = (await phoneStepUp(h, amira.token, deviceId, phone, 'payment.create', { ...payment(), idempotencyKey: 'key-removed-00001' })).json.token as string;
  // THE SESSIONS THE PHONE OPENED, and a permission given in one of them by CODE.
  const thief = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  const thiefToo = (await phoneSignIn(h, deviceId, phone)).json.token as string;
  const byCodeInThatSession = await h.stepUp(thief, amira.secret, 'payment.create', { ...payment(), idempotencyKey: 'key-removed-00002' });
  const viaKept = (await phoneSignIn(h, kept, keep)).json.token as string;
  assert.equal((await h.call('GET', '/v1/balances', { token: thief })).status, 200);
  // The owner's list of sessions says which came from which phone (by the name she gave it; never an id).
  const listed = (await h.call('GET', '/v1/account/sessions', { token: amira.token })).json.items as { current: boolean; phone: string | null }[];
  assert.deepEqual(listed.map((item) => item.phone).sort(), ['New phone', 'Old phone', 'Old phone', null].sort());
  assert.equal(listed.find((item) => item.current)?.phone, null);
  assert.ok(![deviceId, kept].some((id) => JSON.stringify(listed).includes(id)));

  // ONE PHONE CANNOT SWITCH ANOTHER OFF: the other phone is not even asked the question...
  assertRefused(await stepUpChallenge(h, amira.token, kept, 'device.remove', { deviceId }), 'another phone asked to vouch for the removal');
  // ...and a permission that a phone's signature bought (however it came to exist) removes that phone only.
  const forged = 'forged-permission-token-0000000000000001';
  const sessionId = (await h.stores.auth.sessions.list({ userId: 'usr_amira' })).find((item) => item.deviceId === undefined)?.id as string;
  await h.stores.auth.stepUps.put(sha256(forged), { userId: 'usr_amira', sessionId, companyId: 'co_northfield', action: 'device.remove', payloadHash: sha256(JSON.stringify({ deviceId })), expiresAt: h.clock.now + 60_000, deviceId: kept });
  const notByAnotherPhone = await remove(deviceId, amira.token, forged);
  assert.deepEqual([notByAnotherPhone.status, reasonOf(notByAnotherPhone)], [403, 'step_up_invalid']);
  assert.ok((await audit('client.device.remove')).some((entry) => entry.outcome === 'failure' && entry.detail.reason === 'not_a_code'));
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 2);
  // With the CODE.
  assert.equal((await remove(deviceId, amira.token, await h.stepUp(amira.token, amira.secret, 'device.remove', { deviceId }))).status, 200);

  // THE SESSIONS THAT PHONE OPENED ARE OVER (removed in the same transaction), with what was given in them...
  assert.equal((await h.call('GET', '/v1/balances', { token: thief })).status, 401, 'whoever holds the removed phone is signed out');
  assert.equal((await h.call('GET', '/v1/balances', { token: thiefToo })).status, 401);
  assert.equal(await h.stores.auth.stepUps.get(sha256(byCodeInThatSession)), null);
  // ...and nobody else's: her own session, and the one her other phone opened.
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200);
  assert.equal((await h.call('GET', '/v1/balances', { token: viaKept })).status, 200);

  assert.deepEqual((await h.call('GET', '/v1/account/devices', { token: amira.token })).json.items.map((item: any) => item.name), ['New phone']);
  assertRefused(await signInAnswer(h, signIn.challengeId, phone.sign(signIn.message)), 'a sign-in question from before');
  assertRefused(await stepUpAnswer(h, amira.token, stepUp.challengeId, phone.sign(stepUp.message)), 'a step-up question from before');
  assertRefused(await phoneSignIn(h, deviceId, phone), 'signing in afresh');
  const paid = await h.call('POST', '/v1/payments', { token: amira.token, body: payment(), headers: { 'idempotency-key': 'key-removed-00001', 'x-step-up-token': given } });
  assert.equal(reasonOf(paid), 'step_up_invalid', 'a permission the removed phone gave is gone with it');
  assert.equal((await phoneSignIn(h, kept, keep)).status, 200, 'her other phone is untouched');
  // On record, and she is told (the name, nothing that identifies the phone).
  assert.deepEqual((await audit('client.device.remove')).filter((entry) => entry.outcome === 'success').map((entry) => [entry.actor.label, entry.detail.device, entry.detail.name]), [[AMIRA, deviceRef(deviceId), 'Old phone']]);
  const mail = h.outbox.sent.filter((message) => message.to === AMIRA).at(-1);
  assert.match(mail?.text ?? '', /Biometric sign-in was turned off for a phone: Old phone\./);
  assert.ok(!`${mail?.text}${mail?.html}`.includes(deviceId));

  // A PHONE MAY SWITCH ITSELF OFF with its own signature: it is then signed out where it had signed in.
  const own = await phoneStepUp(h, viaKept, kept, keep, 'device.remove', { deviceId: kept });
  assert.equal(own.status, 200);
  assert.equal((await remove(kept, viaKept, own.json.token)).status, 200);
  assert.equal((await h.call('GET', '/v1/balances', { token: viaKept })).status, 401);
  assert.equal((await h.call('GET', '/v1/account/devices', { token: amira.token })).json.items.length, 0);
});

test('A PHONE REMOVED WHILE IT IS ANSWERING gets nothing: that it is still registered is checked in the transaction that writes the session or the permission', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  const sessions = await sessionsOf('usr_amira');
  // The signature has been checked and found good; the phone is removed before the session is written.
  const devices = h.stores.devices;
  const [signIn, stepUp] = [devices.signIn.bind(devices), devices.stepUp.bind(devices)];
  let removedBy = 0;
  const removeFirst = async () => {
    removedBy += 1;
    await h.stores.directory.getUser('usr_amira');
  };
  // 1. The check is INSIDE the write: with the phone gone, the store itself refuses to write the session.
  assert.ok(await devices.remove(deviceId, 'usr_amira'));
  assert.equal(await signIn(deviceId, 'usr_amira', h.clock.now, 'a'.repeat(64), { id: 'x', userId: 'usr_amira', companyId: null, createdAt: h.clock.now, lastSeenAt: h.clock.now }), false);
  assert.equal(await h.stores.auth.sessions.get('a'.repeat(64)), null);
  // 2. Through the server: removed between the signature check and the write.
  const again = await enrolled(h, amira.token, amira.secret, phone, 'Again');
  devices.signIn = (async (...args: Parameters<typeof signIn>) => {
    await removeFirst();
    await devices.remove(again, 'usr_amira');
    return signIn(...args);
  }) as typeof signIn;
  devices.stepUp = (async (...args: Parameters<typeof stepUp>) => {
    await removeFirst();
    await devices.remove(again, 'usr_amira');
    return stepUp(...args);
  }) as typeof stepUp;
  const question = (await stepUpChallenge(h, amira.token, again, 'payment.create', payment())).json;
  assertRefused(await phoneSignIn(h, again, phone), 'removed before the session was written');
  assert.equal(await sessionsOf('usr_amira'), sessions, 'no session');
  // (Enrolled once more for the step-up half.)
  devices.signIn = signIn;
  const third = await enrolled(h, amira.token, amira.secret, phone, 'Third time');
  devices.stepUp = (async (...args: Parameters<typeof stepUp>) => {
    await devices.remove(third, 'usr_amira');
    return stepUp(...args);
  }) as typeof stepUp;
  const asked = (await stepUpChallenge(h, amira.token, third, 'payment.create', payment())).json;
  const grants = await h.stores.auth.stepUps.count({ userId: 'usr_amira' });
  assertRefused(await stepUpAnswer(h, amira.token, asked.challengeId, phone.sign(asked.message)), 'removed before the permission was written');
  assert.equal(await h.stores.auth.stepUps.count({ userId: 'usr_amira' }), grants, 'no permission');
  devices.stepUp = stepUp;
  void question;
  assert.ok((await audit('client.sign_in')).some((entry) => entry.outcome === 'failure' && entry.detail.reason === 'device_removed'));
  assert.ok((await audit('client.step_up')).some((entry) => entry.outcome === 'failure' && entry.detail.reason === 'device_removed'));
  assert.ok(removedBy >= 1);
  // Not a wrong signature: it does not count toward a lock.
  assert.equal((await h.stores.auth.attempts.list()).filter((item) => item.failures > 0).length, 0);
  // A SESSION THAT HAS ENDED cannot be given a permission either (the session is checked in the same transaction).
  const fourth = await enrolled(h, amira.token, amira.secret, testPhone(), 'Fourth');
  assert.equal(await stepUp(fourth, 'usr_amira', h.clock.now, 'no-such-session', 'b'.repeat(64), { userId: 'usr_amira', sessionId: 'gone', companyId: null, action: 'payment.create', payloadHash: 'x', expiresAt: h.clock.now + 1000, deviceId: fourth }), false);
  assert.equal(await h.stores.auth.stepUps.get('b'.repeat(64)), null);
});

test('EVERY PHONE IS REMOVED when the password is reset, when the authenticator is reset, and whenever the account’s credentials are cleared; the owner is told', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phones = [testPhone(), testPhone()];
  const ids = [await enrolled(h, amira.token, amira.secret, phones[0]!, 'One'), await enrolled(h, amira.token, amira.secret, phones[1]!, 'Two')];
  const all = async () => (await h.stores.devices.listFor('usr_amira')).length;

  // 1. PASSWORD RESET (the emailed link and a code).
  await h.call('POST', '/v1/auth/password-reset/request', { body: { email: AMIRA } });
  await h.auth.settle();
  const link = /\/reset#code=([A-Z2-7-]+)/.exec([...h.outbox.sent].reverse().find((item) => item.to === AMIRA && /\/reset#code=/.test(item.text))?.text ?? '')?.[1] as string;
  const waiting = (await signInChallenge(h, ids[0]!)).json;
  assert.equal((await h.call('POST', '/v1/auth/password-reset/complete', { body: { resetCode: link, code: h.freshCode(amira.secret), method: 'totp', password: 'a brand new long password 1' } })).status, 200);
  assert.equal(await all(), 0);
  assertRefused(await signInAnswer(h, waiting.challengeId, phones[0]!.sign(waiting.message)), 'a question from before the reset');
  assertRefused(await phoneSignIn(h, ids[1]!, phones[1]!), 'after the reset');
  assert.equal(await h.stores.auth.deviceChallenges.count({ userId: 'usr_amira' }), 0);
  assert.deepEqual((await audit('system.client.devices_removed')).map((entry) => [entry.detail.why, entry.detail.devices, entry.target?.label]), [['password reset', '2', AMIRA]]);
  assert.match(h.outbox.sent.filter((message) => message.to === AMIRA && /Biometric sign-in was turned off on every phone/.test(message.text)).at(-1)?.text ?? '', /turned off on every phone it was set up on \(password reset\)\. To use it again, sign in with your password and a code from your authenticator app and turn it on in Settings\./);

  // 2. AUTHENTICATOR RESET (by staff, after its delay).
  const back = await h.login(AMIRA, amira.secret, 'a brand new long password 1');
  assert.equal(back.status, 200);
  const third = await enrolled(h, back.json.token, amira.secret, testPhone(), 'Three');
  assert.equal(await all(), 1);
  const user = await h.stores.directory.getUser('usr_amira');
  await h.authenticatorResets.schedule(user!, { id: 'req_reset_1', requestedBy: 'ops.admin@globalconnect.example', approvedBy: 'ops.admin2@globalconnect.example' }, '127.0.0.1');
  await h.mail.pump();
  h.clock.advance(h.config.authenticatorResetDelayMs + 60_000);
  await h.authenticatorResets.runDue();
  assert.equal((await h.stores.directory.getUser('usr_amira'))?.totpSecret, null, 'the reset took effect');
  assert.equal(await all(), 0);
  assert.equal(await h.stores.devices.get(third), null);
  assert.deepEqual((await audit('system.client.devices_removed')).map((entry) => entry.detail.why), ['credentials reset', 'password reset']);

  // 3. Nothing to remove: nothing is said.
  const mails = h.outbox.sent.length;
  assert.equal((await h.auth.removeDevices((await h.stores.directory.getUser('usr_amira'))!, 'again'))?.removed.length, 0);
  assert.equal(h.outbox.sent.length, mails);
  assert.equal((await audit('system.client.devices_removed')).length, 2);
});

test('WHAT REMOVES EVERY PHONE IS ONE TRANSACTION WITH ITS CAUSE: if the phones cannot be removed the password is not reset, the credentials are not cleared and the person is not changed; nothing can fall between', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const phone = testPhone();
  const deviceId = await enrolled(h, amira.token, amira.secret, phone);
  await h.call('POST', '/v1/auth/password-reset/request', { body: { email: AMIRA } });
  await h.auth.settle();
  const link = /\/reset#code=([A-Z2-7-]+)/.exec([...h.outbox.sent].reverse().find((item) => item.to === AMIRA && /\/reset#code=/.test(item.text))?.text ?? '')?.[1] as string;
  // The database fails at the moment the phones are being deleted (as a crash between the two steps would).
  const db = h.stores.db;
  const run = db.run.bind(db);
  let broken = 0;
  const breakPhones = () => {
    db.run = ((sql: string, ...params: unknown[]) => {
      if (/^DELETE FROM device_keys/.test(sql)) {
        broken += 1;
        throw new Error('the disk failed while the phones were being removed');
      }
      return (run as (sql: string, ...params: unknown[]) => unknown)(sql, ...params);
    }) as typeof db.run;
  };
  const before = await h.stores.directory.getUser('usr_amira');

  // 1. PASSWORD RESET.
  breakPhones();
  const reset = await h.call('POST', '/v1/auth/password-reset/complete', { body: { resetCode: link, code: h.freshCode(amira.secret), method: 'totp', password: 'a brand new long password 2' } });
  db.run = run;
  assert.equal(reset.status, 500);
  assert.equal(broken, 1);
  assert.equal((await h.stores.directory.getUser('usr_amira'))?.passwordHash, before?.passwordHash, 'the password was NOT changed');
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200, 'no session was ended');
  // 2. PASSWORD CHANGE.
  breakPhones();
  const change = await h.call('POST', '/v1/account/password', { token: amira.token, body: { currentPassword: PASSWORD, code: h.freshCode(amira.secret), newPassword: 'a brand new long password 3' } });
  db.run = run;
  assert.equal(change.status, 500);
  assert.equal((await h.stores.directory.getUser('usr_amira'))?.passwordHash, before?.passwordHash);
  // 3. CREDENTIALS CLEARED (an authenticator reset taking effect).
  breakPhones();
  await assert.rejects(h.auth.clearCredentials('usr_amira'), /the disk failed/);
  db.run = run;
  const after = await h.stores.directory.getUser('usr_amira');
  assert.deepEqual([after?.totpSecret, after?.activatedAt, after?.passwordHash], [before?.totpSecret, before?.activatedAt, before?.passwordHash], 'the credentials were NOT cleared');
  // 4. A CHANGE THAT IS REFUSED removes nothing (the store's own rule).
  assert.equal(await h.stores.devices.removeAll('usr_amira', undefined, { change: () => null, sessions: 'all' }), null);
  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 1);
  assert.equal((await phoneSignIn(h, deviceId, phone)).status, 200, 'and the phone still works: nothing happened');
  assert.equal(broken, 3);
});

test('A PASSWORD CHANGE removes every phone, like a reset: whoever knew the old password may have turned one on. Other sessions end; the one the change was made in stays, and stops being a phone’s; the owner is told', async () => {
  h = await harness();
  const amira = await signedIn(AMIRA);
  const [intruder, own] = [testPhone(), testPhone()];
  const intruderId = await enrolled(h, amira.token, amira.secret, intruder, 'Intruder’s phone');
  const ownId = await enrolled(h, amira.token, amira.secret, own, 'Her phone');
  const intruderSession = (await phoneSignIn(h, intruderId, intruder)).json.token as string;
  // She changes the password in a session HER phone opened.
  const here = (await phoneSignIn(h, ownId, own)).json.token as string;
  const waiting = (await signInChallenge(h, intruderId)).json;
  const reply = await h.call('POST', '/v1/account/password', { token: here, body: { currentPassword: PASSWORD, code: h.freshCode(amira.secret), newPassword: 'a brand new long password 9' } });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));

  assert.equal((await h.stores.devices.listFor('usr_amira')).length, 0, 'every phone is gone');
  assertRefused(await signInAnswer(h, waiting.challengeId, intruder.sign(waiting.message)), 'a question from before the change');
  assertRefused(await phoneSignIn(h, intruderId, intruder), 'the intruder’s phone after the change');
  assertRefused(await phoneSignIn(h, ownId, own), 'her own phone too: it is turned on again with the code');
  assert.equal((await h.call('GET', '/v1/balances', { token: intruderSession })).status, 401);
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 401, 'every OTHER session ended');
  // The session she is in stays, as an ordinary one (the password and a code were just proved in it).
  assert.equal((await h.call('GET', '/v1/balances', { token: here })).status, 200);
  assert.deepEqual((await h.stores.auth.sessions.list({ userId: 'usr_amira' })).map((item) => item.deviceId), [undefined]);
  // On record and told: the password notice says so, and the phones' own notice says why.
  assert.deepEqual((await audit('system.client.devices_removed')).map((entry) => [entry.detail.why, entry.detail.devices]), [['password changed', '2']]);
  assert.deepEqual((await audit('client.password_change')).filter((entry) => entry.outcome === 'success').map((entry) => [entry.detail.otherSessionsEnded, entry.detail.phonesRemoved]), [['2', '2']]);
  const texts = h.outbox.sent.filter((message) => message.to === AMIRA).map((message) => message.text);
  assert.ok(texts.some((text) => /The password of your account was changed\. Every other signed-in session was signed out, and biometric sign-in was turned off on every phone it was set up on\./.test(text)));
  assert.ok(texts.some((text) => /turned off on every phone it was set up on \(password changed\)/.test(text)));
  // A wrong current password changes nothing.
  const third = await enrolled(h, here, amira.secret, testPhone(), 'Third');
  assert.equal((await h.call('POST', '/v1/account/password', { token: here, body: { currentPassword: 'not the password', code: h.freshCode(amira.secret), newPassword: 'a brand new long password 10' } })).status, 400);
  assert.ok(await h.stores.devices.get(third));
});
