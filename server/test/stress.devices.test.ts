/**
 * STRESS, AREA 9: BIOMETRIC SIGN-IN WITH A KEY HELD IN THE PHONE under simultaneous requests.
 *
 * Invariants: a question to a phone is answered once, however many answers arrive together; the limit on a
 * person's phones holds however many are registered at once; a phone removed while it is signing in or stepping
 * up is left with nothing it can use; racing wrong signatures get no more checks than the lockout allows, with
 * or without a right one among them; and a password reset that races a sign-in by phone leaves no session.
 *
 * Each test runs in both store modes (support/stress.ts): `latency` and `inline`.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { enrolmentMessage } from '../src/auth/devices';
import { type Harness } from './helpers';
import { enrolled, phoneSignIn, signInAnswer, signInChallenge, stepUpAnswer, stepUpChallenge, testPhone, type TestPhone } from './support/phone';
import { afterTurns, assertAuditIntact, bodyOf, LONG_LIVED, newKey, NORTHFIELD, reasonOf, stressHarness, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
afterEach(async () => {
  await h?.close();
});
const MODES = [
  { name: 'latency', storeLatency: true },
  { name: 'inline', storeLatency: false },
] as const;
const EMAIL = 'cara@client.example';
const USER = 'usr_cara';
const SWEEP = [0, 1, 2, 3, 4, 5, 6, 8, 10, 13];
const refused = (reply: { status: number; json: any }): boolean => reply.status === 400 && reasonOf(reply) === 'device_invalid';

async function begin(storeLatency: boolean, overrides: Parameters<typeof stressHarness>[0] = {}) {
  s = await stressHarness({ deviceKeys: true, ...LONG_LIVED, ...overrides }, { storeLatency });
  h = s.h;
  await h.stores.directory.saveUser({ id: USER, email: EMAIL, name: 'Cara', passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
  await h.stores.directory.setMembership({ userId: USER, companyId: NORTHFIELD.id, role: 'admin' });
  const { secret, recoveryCodes } = await h.activate(EMAIL);
  const token = (await h.login(EMAIL, secret)).json.token as string;
  return { secret, recoveryCodes, token };
}
const sessions = () => h.stores.auth.sessions.count({ userId: USER });
const phones = async () => (await h.stores.devices.listFor(USER)).length;

for (const mode of MODES) {
  const on = (name: string) => `stress devices (${mode.name}): ${name}`;

  test(on('one sign-in question answered 12 times at once, and one step-up question answered 12 times at once: each is answered ONCE'), async () => {
    const { secret, token } = await begin(mode.storeLatency);
    const phone = testPhone();
    const deviceId = await enrolled(h, token, secret, phone);
    const before = await sessions();
    // Sign-in: the right signature, twelve times.
    const asked = (await signInChallenge(h, deviceId)).json;
    const signature = phone.sign(asked.message);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, index) => afterTurns(index % 4, () => signInAnswer(h, asked.challengeId, signature))));
    assert.equal(replies.filter((reply) => reply.status === 200).length, 1, JSON.stringify(replies.map((reply) => [reply.status, reasonOf(reply)])));
    assert.ok(replies.filter((reply) => reply.status !== 200).every(refused));
    assert.equal(await sessions(), before + 1, 'one session');
    // Step-up: one permission, and it pays once.
    const key = newKey('device');
    const body = bodyOf(NORTHFIELD);
    const question = (await stepUpChallenge(h, token, deviceId, 'payment.create', { ...body, idempotencyKey: key })).json;
    const grants = await h.stores.auth.stepUps.count({ userId: USER });
    const answers = await Promise.all(Array.from({ length: 12 }, (_, index) => afterTurns(index % 4, () => stepUpAnswer(h, token, question.challengeId, phone.sign(question.message)))));
    assert.equal(answers.filter((reply) => reply.status === 200).length, 1, JSON.stringify(answers.map((reply) => [reply.status, reasonOf(reply)])));
    assert.ok(answers.filter((reply) => reply.status !== 200).every(refused));
    assert.equal(await h.stores.auth.stepUps.count({ userId: USER }), grants + 1, 'one permission');
    // A wrong answer racing the right one: the question is used by whichever arrives first; never two successes.
    const mixed = (await signInChallenge(h, deviceId)).json;
    const both = await Promise.all([afterTurns(1, () => signInAnswer(h, mixed.challengeId, phone.sign(mixed.message))), signInAnswer(h, mixed.challengeId, testPhone().sign(mixed.message)), afterTurns(2, () => signInAnswer(h, mixed.challengeId, phone.sign(mixed.message)))]);
    assert.ok(both.filter((reply) => reply.status === 200).length <= 1);
    assertAuditIntact(h, 'after questions answered at once');
  });

  test(on('eight phones registered at once against a limit of three: three are registered, five are told the limit, and never more than three exist'), async () => {
    const { secret, token } = await begin(mode.storeLatency);
    const candidates: { phone: TestPhone; input: { publicKey: string; name: string; platform: 'ios' }; grant: string }[] = [];
    for (let index = 0; index < 8; index += 1) {
      const phone = testPhone();
      const input = { publicKey: phone.publicKey, name: `Phone ${index}`, platform: 'ios' as const };
      // (Each registration has its own fresh check: one authenticator code each, taken one after another.)
      candidates.push({ phone, input, grant: await h.stepUp(token, secret, 'device.enrol', input) });
    }
    const replies = await Promise.all(
      candidates.map(({ phone, input, grant }, index) => afterTurns(index % 4, () => h.call('POST', '/v1/account/devices', { token, body: { ...input, proof: phone.sign(enrolmentMessage(input, grant)) }, headers: { 'x-step-up-token': grant } }))),
    );
    assert.equal(replies.filter((reply) => reply.status === 200).length, 3, JSON.stringify(replies.map((reply) => [reply.status, reasonOf(reply)])));
    assert.ok(replies.filter((reply) => reply.status !== 200).every((reply) => reasonOf(reply) === 'too_many_devices'));
    assert.equal(await phones(), 3);
    // One key registered by eight requests at once: once.
    await h.stores.devices.removeAll(USER);
    const one = testPhone();
    const same = { publicKey: one.publicKey, name: 'Same phone', platform: 'ios' as const };
    const grants: string[] = [];
    for (let index = 0; index < 4; index += 1) grants.push(await h.stepUp(token, secret, 'device.enrol', same));
    const again = await Promise.all(grants.map((grant, index) => afterTurns(index, () => h.call('POST', '/v1/account/devices', { token, body: { ...same, proof: one.sign(enrolmentMessage(same, grant)) }, headers: { 'x-step-up-token': grant } }))));
    assert.equal(again.filter((reply) => reply.status === 200).length, 1, JSON.stringify(again.map((reply) => [reply.status, reply.json?.error])));
    assert.equal(await phones(), 1);
    assert.equal((await h.stores.audit.query({ action: 'client.device.enrol', limit: 1000 })).filter((entry) => entry.outcome === 'success').length, 4, 'one record per phone registered (three, then one)');
    assertAuditIntact(h, 'after registrations at once');
  });

  test(on('a phone removed while it is signing in and stepping up, at every point: afterwards it has no permission it can use and cannot sign in again'), async () => {
    const { secret, token } = await begin(mode.storeLatency);
    for (const offset of SWEEP) {
      const phone = testPhone();
      const deviceId = await enrolled(h, token, secret, phone, `Phone ${offset}`);
      const key = newKey('removed');
      const body = bodyOf(NORTHFIELD);
      const signIn = (await signInChallenge(h, deviceId)).json;
      const stepUp = (await stepUpChallenge(h, token, deviceId, 'payment.create', { ...body, idempotencyKey: key })).json;
      const before = await sessions();
      const [signedIn, steppedUp, removed] = await Promise.all([
        signInAnswer(h, signIn.challengeId, phone.sign(signIn.message)),
        stepUpAnswer(h, token, stepUp.challengeId, phone.sign(stepUp.message)),
        afterTurns(offset, () => h.stores.devices.remove(deviceId, USER)),
      ]);
      const where = `removed ${offset} turns in: sign-in ${signedIn.status}, step-up ${steppedUp.status}`;
      assert.ok(removed, where);
      assert.ok(signedIn.status === 200 || refused(signedIn), where);
      assert.ok(steppedUp.status === 200 || refused(steppedUp), where);
      // WHATEVER the order: no session the removed phone opened is left. One it was given a moment before the
      // removal ended with the phone (in the removal's own transaction); one cannot have been made after.
      assert.equal(await sessions(), before, where);
      assert.equal(await h.stores.auth.sessions.count((item) => item.deviceId === deviceId), 0, where);
      if (signedIn.status === 200) assert.equal((await h.call('GET', '/v1/balances', { token: signedIn.json.token })).status, 401, where);
      assert.equal((await h.call('GET', '/v1/balances', { token })).status, 200, 'the owner’s own session is untouched');
      // WHATEVER the order: no permission given by the removed phone is left, so a payment with one is refused.
      assert.equal(await h.stores.auth.stepUps.count((item) => item.deviceId === deviceId), 0, where);
      if (steppedUp.status === 200) {
        const paid = await h.call('POST', '/v1/payments', { token, body, headers: { 'idempotency-key': key, 'x-step-up-token': steppedUp.json.token } });
        assert.equal(reasonOf(paid), 'step_up_invalid', where);
      }
      assert.ok(refused(await phoneSignIn(h, deviceId, phone)), where);
      assert.equal(await h.stores.auth.deviceChallenges.count({ deviceId }), 0, where);
    }
    assertAuditIntact(h, 'after removals racing use');
  });

  test(on('19 wrong signatures and one right one at once: no more wrong ones are checked than the lockout allows, and once it is locked nothing gets in'), async () => {
    const { secret, token } = await begin(mode.storeLatency);
    const phone = testPhone();
    const deviceId = await enrolled(h, token, secret, phone);
    const threshold = h.config.lockoutThreshold;
    const questions: { challengeId: string; message: string }[] = [];
    // (A phone can have 20 questions waiting: 19 are answered wrongly and one rightly, all at once.)
    for (let index = 0; index < 20; index += 1) questions.push((await signInChallenge(h, deviceId)).json);
    const right = questions.pop() as { challengeId: string; message: string };
    const wrong = testPhone();
    const replies = await Promise.all([
      ...questions.map((question, index) => afterTurns(index % 5, () => signInAnswer(h, question.challengeId, wrong.sign(question.message)))),
      afterTurns(2, () => signInAnswer(h, right.challengeId, phone.sign(right.message))),
    ]);
    const checked = (await h.stores.audit.query({ action: 'client.sign_in', limit: 1000 })).filter((entry) => entry.detail.reason === 'bad_signature').length;
    assert.ok(checked <= threshold, `${checked} wrong signatures were checked; the lockout allows ${threshold}: ${JSON.stringify([...new Set(replies.map((reply) => `${reply.status} ${reasonOf(reply)}`))])}`);
    assert.ok(replies.filter((reply) => reply.status === 200).length <= 1);
    // ONE answer to every refusal, the lock included.
    assert.ok(replies.every((reply) => reply.status === 200 || refused(reply)), JSON.stringify([...new Set(replies.map((reply) => `${reply.status} ${reasonOf(reply)}`))]));
    // If the right one did not get in first and clear the count, the PHONE is now locked: for a right signature too.
    const after = await phoneSignIn(h, deviceId, phone);
    if (replies.every((reply) => reply.status !== 200)) assert.ok(refused(after));
    // And with NO right one among them: exactly the threshold are checked, and it is locked.
    await h.stores.auth.attempts.deleteWhere(() => true);
    const more: { challengeId: string; message: string }[] = [];
    for (let index = 0; index < 19; index += 1) more.push((await signInChallenge(h, deviceId)).json);
    const beforeWrong = (await h.stores.audit.query({ action: 'client.sign_in', limit: 1000 })).filter((entry) => entry.detail.reason === 'bad_signature').length;
    await Promise.all(more.map((question, index) => afterTurns(index % 5, () => signInAnswer(h, question.challengeId, wrong.sign(question.message)))));
    const nowWrong = (await h.stores.audit.query({ action: 'client.sign_in', limit: 1000 })).filter((entry) => entry.detail.reason === 'bad_signature').length;
    assert.equal(nowWrong - beforeWrong, threshold, 'exactly as many as the lockout allows were looked at');
    assert.ok(refused(await phoneSignIn(h, deviceId, phone)), 'the phone is locked');
    // Its owner is not: the password and the code were not counted against.
    assert.equal((await h.login(EMAIL, secret)).status, 200);
    assert.equal((await h.stores.auth.attempts.list()).filter((item) => !item.subject.startsWith('device:') && item.failures > 0).length, 0);
    assertAuditIntact(h, 'after wrong signatures at once');
  });

  test(on('a password reset racing a sign-in by phone, at every point: when both have finished there is no session and no phone, whichever came first'), async () => {
    const { secret, token } = await begin(mode.storeLatency);
    let password = 0;
    for (const offset of SWEEP) {
      const phone = testPhone();
      // (Signed in afresh each round: the reset ends every session.)
      const session = offset === SWEEP[0] ? token : ((await h.login(EMAIL, secret, `stress reset password ${password} heron`)).json.token as string);
      const deviceId = await enrolled(h, session, secret, phone, `Phone ${offset}`);
      h.clock.advance(61 * 60_000);
      assert.equal((await h.call('POST', '/v1/auth/password-reset/request', { body: { email: EMAIL } })).status, 200);
      await h.auth.settle();
      const link = /\/reset#code=([A-Z2-7-]+)/.exec([...h.outbox.sent].reverse().find((item) => item.to === EMAIL && /\/reset#code=/.test(item.text))?.text ?? '')?.[1] as string;
      const asked = (await signInChallenge(h, deviceId)).json;
      const code = h.freshCode(secret);
      password += 1;
      const [reset, signedIn] = await Promise.all([
        afterTurns(offset, () => h.call('POST', '/v1/auth/password-reset/complete', { body: { resetCode: link, code, method: 'totp', password: `stress reset password ${password} heron` } })),
        signInAnswer(h, asked.challengeId, phone.sign(asked.message)),
      ]);
      const where = `reset ${offset} turns in: reset ${reset.status} ${reasonOf(reset) ?? ''}, sign-in ${signedIn.status}`;
      assert.equal(reset.status, 200, where);
      assert.ok(signedIn.status === 200 || refused(signedIn), where);
      // THE INVARIANT: the reset ended everything. A session the phone was given a moment before is gone; one
      // cannot have been made after.
      assert.equal(await sessions(), 0, where);
      assert.equal(await phones(), 0, where);
      if (signedIn.status === 200) assert.equal((await h.call('GET', '/v1/balances', { token: signedIn.json.token })).status, 401, where);
      assert.ok(refused(await phoneSignIn(h, deviceId, phone)), where);
    }
    assertAuditIntact(h, 'after resets racing sign-ins');
  });
}
