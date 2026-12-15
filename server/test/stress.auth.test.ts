/**
 * STRESS, AREA 3: SIGN-IN AND SINGLE-USE CREDENTIALS under simultaneous requests.
 *
 * Invariants: racing wrong guesses get no more checks than the lockout threshold allows; a recovery code, an
 * authenticator code, a step-up permission, a password-reset link and an invitation each work exactly once.
 *
 * Each test runs in both store modes (support/stress.ts): `latency` (every store operation takes a turn of the
 * event loop, as a database over a connection would; the mode the existing race tests use) and `inline` (the
 * shipped in-process SQLite, where a request only yields at real I/O such as password hashing or a provider call).
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { PASSWORD, type Harness } from './helpers';
import { afterTurns, assertAuditIntact, bodyOf, createGrant, createPayment, decisionGrant, newKey, NORTHFIELD, person, providerPayments, reasonOf, sendCreate, sendDecision, signIn, stressHarness, type Stress } from './support/stress';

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
async function begin(storeLatency: boolean) {
  s = await stressHarness({}, { storeLatency });
  h = s.h;
  await h.stores.directory.saveUser({ id: 'usr_cara', email: EMAIL, name: 'Cara', passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
  await h.stores.directory.setMembership({ userId: 'usr_cara', companyId: NORTHFIELD.id, role: 'admin' });
  return h.activate(EMAIL);
}
const login = (password = PASSWORD) => h.call('POST', '/v1/auth/login', { body: { email: EMAIL, password } });
const verify = (challengeId: string, code: string, method: 'totp' | 'recovery' = 'totp') => h.call('POST', '/v1/auth/login/verify', { body: { challengeId, code, method } });
async function challenges(count: number): Promise<string[]> {
  const list: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const reply = await login();
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    list.push(reply.json.challengeId as string);
  }
  return list;
}
/** A six-digit code that is not the one for now, the step before or the step after. */
function wrongCode(secret: string, salt: number): string {
  const live = new Set([-1, 0, 1].map((offset) => h.code(secret, offset)));
  for (let value = salt * 7919 + 13; ; value += 1) {
    const code = String(value % 1_000_000).padStart(6, '0');
    if (!live.has(code)) return code;
  }
}
const locked = (reply: { status: number; json: any }): boolean => reply.status === 429 && reasonOf(reply) === 'locked';
/** The link in the newest password-reset email to the address. */
async function resetLink(): Promise<string> {
  assert.equal((await h.call('POST', '/v1/auth/password-reset/request', { body: { email: EMAIL } })).status, 200);
  await h.auth.settle();
  const link = /\/reset#code=([A-Z2-7-]+)/.exec([...h.outbox.sent].reverse().find((item) => item.to === EMAIL && /\/reset#code=/.test(item.text))?.text ?? '')?.[1] as string;
  assert.ok(link);
  return link;
}
/** `count` completions of one reset link at once: the first with an authenticator code, the others each with its own recovery code; each with its own new password. */
const completeAtOnce = (link: string, totp: string, recoveryCodes: string[], passwords: string[]) =>
  Promise.all(
    passwords.map((password, index) => afterTurns(index % 3, () => h.call('POST', '/v1/auth/password-reset/complete', { body: index === 0 ? { resetCode: link, code: totp, method: 'totp', password } : { resetCode: link, code: recoveryCodes[index]!, method: 'recovery', password } }))),
  );

for (const mode of MODES) {
  const on = (name: string) => `stress auth (${mode.name}): ${name}`;

  // --- THE FAULT AND THE NOTE FIRST ---------------------------------------------------------------------------

  /**
   * FAULT A1 (see STRESS-REPORT.md). A correct authenticator code that was already used is "not a guess", and
   * `Lockout.forgive` puts both counters back to what they were when that request began. Wrong guesses that were
   * counted in between are wiped with them, and so is a lock they started. Whoever holds a just-used code (it
   * stays recognisable for up to 90 seconds) and the password can send it alongside their guesses and is never
   * locked. Reproduces only where a store operation yields (`latency`); the `inline` twin holds and is not a `todo`.
   */
  test(
    on(`${mode.storeLatency ? 'TODO FAULT A1: ' : ''}wrong codes sent alongside an already-used code are still counted and still lock`),
    mode.storeLatency ? { todo: 'known fault A1: Lockout.forgive restores a stale snapshot, wiping failures (and a lock) counted meanwhile' } : {},
    async () => {
      const { secret } = await begin(mode.storeLatency);
      const threshold = h.config.lockoutThreshold;
      // The owner signs in: this step's code is now used.
      const [mine] = await challenges(1);
      const used = h.freshCode(secret);
      assert.equal((await verify(mine!, used)).status, 200);
      let checked = 0;
      let everLocked = false;
      for (let round = 0; round < 6; round += 1) {
        // Fresh challenges each round (the password is known to the guesser); the used code first, four guesses behind it.
        const ids = await challenges(5);
        const replies = await Promise.all(ids.map((id, index) => afterTurns(index === 0 ? 0 : 1, () => verify(id, index === 0 ? used : wrongCode(secret, round * 10 + index)))));
        assert.equal(replies.filter((reply) => reply.status === 200).length, 0);
        checked += replies.filter((reply) => reasonOf(reply) === 'invalid_code').length;
        everLocked ||= replies.some(locked);
      }
      assert.ok(checked <= threshold, `${checked} wrong codes were checked; the lockout allows ${threshold}`);
      assert.ok(everLocked, 'the account was locked at some point');
      const [after] = await challenges(1);
      assert.ok(locked(await verify(after!, wrongCode(secret, 999))), 'and is still locked afterwards');
    },
  );

  /**
   * NOTE R1, not counted as a fault (see STRESS-REPORT.md). Every attempt is counted BEFORE its code is checked.
   * Ten VALID second factors arriving together for one reset link therefore start a lock at the fifth; the five
   * turned away as "locked" are counted as wrong codes against the link, which withdraws it; the five let through
   * have by then spent their recovery codes, and find the link gone. Nobody's password is reset. Only where a store
   * operation yields (`latency`), and only with ten or more at once; the `inline` twin holds and is not a `todo`.
   */
  test(
    on(`${mode.storeLatency ? 'TODO NOTE R1: ' : ''}one password-reset link completed 10 times at once with 10 valid second factors still resets the password, once`),
    mode.storeLatency ? { todo: 'known note R1: valid attempts are counted before they are checked; ten at once lock the account and withdraw the link' } : {},
    async () => {
      const { secret, recoveryCodes } = await begin(mode.storeLatency);
      const link = await resetLink();
      const replies = await completeAtOnce(link, h.freshCode(secret), recoveryCodes, Array.from({ length: 10 }, (_, index) => `ten at once password ${index} heron`));
      const left = (await h.stores.directory.getUser('usr_cara'))?.recoveryCodeHashes.length;
      assert.equal(replies.filter((reply) => reply.status === 200).length, 1, `${JSON.stringify(replies.map((reply) => [reply.status, reasonOf(reply)]))}; recovery codes left: ${left} of ${recoveryCodes.length}`);
    },
  );

  // --- WHAT HELD ----------------------------------------------------------------------------------------------

  test(on('60 wrong passwords at once get exactly the allowed number of checks, and the right password is then locked out too'), async () => {
    await begin(mode.storeLatency);
    const threshold = h.config.lockoutThreshold;
    const replies = await Promise.all(Array.from({ length: 60 }, (_, index) => afterTurns(index % 4, () => login(`wrong password ${index}`))));
    const checked = replies.filter((reply) => reasonOf(reply) === 'invalid_credentials');
    assert.equal(checked.length, threshold, `checked ${checked.length}, allowed ${threshold}`);
    assert.equal(replies.filter(locked).length, 60 - threshold);
    assert.ok(locked(await login()), 'the right password is refused while the lock runs');
    assertAuditIntact(h, 'after racing passwords');
  });

  test(on('60 wrong authenticator codes at once, spread over 12 sign-in challenges, get exactly the allowed number of checks'), async () => {
    const { secret } = await begin(mode.storeLatency);
    const threshold = h.config.lockoutThreshold;
    const ids = await challenges(12);
    const replies = await Promise.all(Array.from({ length: 60 }, (_, index) => afterTurns(index % 5, () => verify(ids[index % ids.length]!, wrongCode(secret, index)))));
    const checked = replies.filter((reply) => reasonOf(reply) === 'invalid_code');
    assert.equal(checked.length, threshold, `checked ${checked.length}, allowed ${threshold}: ${JSON.stringify([...new Set(replies.map(reasonOf))])}`);
    assert.equal(replies.filter((reply) => reply.status === 200).length, 0);
    // The right code does not get in while the lock runs.
    const [fresh] = await challenges(1);
    assert.ok(locked(await verify(fresh!, h.freshCode(secret))));
  });

  test(on('one authenticator code presented on 12 challenges at once signs in once; the others are told "used" (or, past the threshold, "locked"), and the owner is not left locked'), async () => {
    const { secret } = await begin(mode.storeLatency);
    for (let round = 0; round < 2; round += 1) {
      const ids = await challenges(12);
      const code = h.freshCode(secret);
      const replies = await Promise.all(ids.map((id, index) => afterTurns(index % 4, () => verify(id, code))));
      assert.equal(replies.filter((reply) => reply.status === 200).length, 1, JSON.stringify(replies.map(reasonOf)));
      // (Each is counted before it is checked, so beyond the threshold some of the twelve are turned away as locked for the moment.)
      for (const reply of replies.filter((item) => item.status !== 200)) assert.ok(['code_reused', 'locked'].includes(reasonOf(reply) ?? ''), JSON.stringify(reply.json));
      // The lock that the pile-up started does not outlast its first, shortest, term.
      h.clock.advance(h.config.lockoutBaseMs);
    }
    const [next] = await challenges(1);
    assert.equal((await verify(next!, h.freshCode(secret))).status, 200, 'a used code is not a guess: the owner is not locked');
    assert.equal(await h.stores.auth.sessions.count({ userId: 'usr_cara' }), 3);
  });

  test(on('one recovery code presented on 12 challenges at once signs in once and is then spent'), async () => {
    const { recoveryCodes } = await begin(mode.storeLatency);
    const ids = await challenges(13);
    const replies = await Promise.all(ids.slice(0, 12).map((id, index) => afterTurns(index % 4, () => verify(id, recoveryCodes[0]!, 'recovery'))));
    assert.equal(replies.filter((reply) => reply.status === 200).length, 1, JSON.stringify(replies.map(reasonOf)));
    assert.equal(await h.stores.auth.sessions.count({ userId: 'usr_cara' }), 1);
    assert.equal((await h.stores.directory.getUser('usr_cara'))?.recoveryCodeHashes.length, recoveryCodes.length - 1);
    assert.notEqual((await verify(ids[12]!, recoveryCodes[0]!, 'recovery')).status, 200);
  });

  test(on('one step-up permission presented 15 times at once approves once; one for a direct payment sends one payment'), async () => {
    await begin(mode.storeLatency);
    const cara = await signIn(h, EMAIL, NORTHFIELD.id, { secret: (await h.stores.directory.getUser('usr_cara'))!.totpSecret as string });
    const abel = await person(h, 'Abel', NORTHFIELD.id, 'approver');
    // An approval.
    const { id } = await createPayment(h, NORTHFIELD, cara);
    const grant = await decisionGrant(h, abel, 'approve', id);
    const approvals = await Promise.all(Array.from({ length: 15 }, (_, index) => afterTurns(index % 4, () => sendDecision(h, abel, 'approve', id, grant))));
    assert.equal(approvals.filter((reply) => reply.status === 200).length, 1, JSON.stringify(approvals.map(reasonOf)));
    assert.deepEqual([...new Set(approvals.filter((reply) => reply.status !== 200).map(reasonOf))], ['step_up_invalid']);
    assert.equal(providerPayments(h, NORTHFIELD).length, 1);
    // One permission, fifteen DIFFERENT payments wanting it (only one of them is the payment it was given for).
    await h.policy(NORTHFIELD.id, 0);
    const key = newKey();
    const body = bodyOf(NORTHFIELD);
    const permission = await createGrant(h, cara, body, key);
    const sends = await Promise.all(Array.from({ length: 15 }, (_, index) => afterTurns(index % 4, () => (index === 7 ? sendCreate(h, cara, body, key, permission) : sendCreate(h, cara, { ...body, amount: `${index + 1}.00` }, newKey(), permission)))));
    assert.ok(sends.filter((reply) => reply.status === 200).length <= 1, JSON.stringify(sends.map(reasonOf)));
    assert.deepEqual([...new Set(sends.filter((reply) => reply.status !== 200).map(reasonOf))], ['step_up_invalid']);
    // Whether or not the right request got there first, nothing but the payment it was given for was ever made.
    const made = providerPayments(h, NORTHFIELD).filter((row) => !row.key.startsWith('gc-'));
    assert.ok(made.length <= 1 && made.every((row) => row.key === key), JSON.stringify(made));
    // The same permission x15 for the SAME payment: one payment.
    const again = await createGrant(h, cara, body, key);
    const repeats = await Promise.all(Array.from({ length: 15 }, (_, index) => afterTurns(index % 4, () => sendCreate(h, cara, body, key, again))));
    assert.equal(repeats.filter((reply) => reply.status === 200).length, 1);
    assert.equal(providerPayments(h, NORTHFIELD).filter((row) => row.key === key).length, 1);
  });

  test(on('one password-reset link completed 4 times at once, each with its own second factor and new password: one takes effect, and it is the one that was told so'), async () => {
    const { secret, recoveryCodes } = await begin(mode.storeLatency);
    const link = await resetLink();
    // (Four, not more: an attempt is counted before it is checked, and a fifth simultaneous one would start a lock. See NOTE R1.)
    const passwords = Array.from({ length: 4 }, (_, index) => `a brand new password ${index} zebra`);
    const replies = await completeAtOnce(link, h.freshCode(secret), recoveryCodes, passwords);
    const won = replies.map((reply, index) => (reply.status === 200 ? index : -1)).filter((index) => index >= 0);
    assert.equal(won.length, 1, JSON.stringify(replies.map((reply) => [reply.status, reasonOf(reply)])));
    // Exactly the winner's password signs in; the old one and every loser's do not.
    await h.stores.auth.attempts.deleteWhere(() => true);
    for (const [index, password] of passwords.entries()) {
      const attempt = await login(password);
      assert.equal(attempt.status === 200, index === won[0], `password ${index}: ${attempt.status}`);
      await h.stores.auth.attempts.deleteWhere(() => true);
    }
    assert.notEqual((await login(PASSWORD)).status, 200);
    assert.equal((await h.stores.audit.query({ action: 'client.password_reset', limit: 100 })).filter((entry) => entry.action === 'client.password_reset' && entry.outcome === 'success').length, 1);
    // The link is dead.
    assert.equal(reasonOf(await h.call('POST', '/v1/auth/password-reset/start', { body: { resetCode: link } })), 'reset_invalid');
  });

  test(on('one invitation: 4 passwords set at once, then every confirmation at once: one account, whose password and authenticator belong together'), async () => {
    s = await stressHarness({}, { storeLatency: mode.storeLatency });
    h = s.h;
    await h.stores.directory.saveUser({ id: 'usr_ines', email: 'ines@client.example', name: 'Ines', passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
    await h.stores.directory.setMembership({ userId: 'usr_ines', companyId: NORTHFIELD.id, role: 'admin' });
    const activationCode = await h.invite('ines@client.example');
    const passwords = Array.from({ length: 4 }, (_, index) => `invited password ${index} walrus`);
    const enrolled = await Promise.all(passwords.map((password, index) => afterTurns(index % 3, () => h.call('POST', '/v1/activation/password', { body: { activationCode, password } }))));
    const secrets = enrolled.map((reply) => (reply.status === 200 ? (reply.json.secret as string) : null));
    assert.ok(secrets.some(Boolean));
    // Every enrolment that was answered confirms at once, with the code of the key it was shown.
    const confirms = await Promise.all([...secrets.entries()].map(([index, secret], order) => afterTurns(order % 4, async () => ({ index, reply: secret ? await h.call('POST', '/v1/activation/confirm', { body: { activationCode, code: h.code(secret) } }) : null }))));
    const winners = confirms.filter((item) => item.reply?.status === 200);
    assert.equal(winners.length, 1, JSON.stringify(confirms.map((item) => [item.index, item.reply?.status, item.reply && reasonOf(item.reply)])));
    const winner = winners[0]!.index;
    const user = await h.stores.directory.getUser('usr_ines');
    assert.equal(user?.totpSecret, secrets[winner], 'the authenticator key is the one shown to the winner');
    // ...and the password that goes with it is the winner's, and only that one.
    for (const [index, password] of passwords.entries()) {
      const attempt = await h.call('POST', '/v1/auth/login', { body: { email: 'ines@client.example', password } });
      assert.equal(attempt.status === 200, index === winner, `password ${index}: ${attempt.status}`);
      await h.stores.auth.attempts.deleteWhere(() => true);
    }
    assert.equal(winners[0]!.reply!.json.recoveryCodes.length, 10);
    assert.equal((await h.call('POST', '/v1/activation/start', { body: { activationCode } })).status, 400, 'the invitation is spent');
    assert.equal((await h.stores.audit.query({ action: 'client.activation', limit: 100 })).filter((entry) => entry.action === 'client.activation' && entry.outcome === 'success').length, 1);

    // A second invitation, one password, and the SAME right code sent 12 times at once: one activation.
    await h.stores.directory.saveUser({ id: 'usr_jude', email: 'jude@client.example', name: 'Jude', passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
    await h.stores.directory.setMembership({ userId: 'usr_jude', companyId: NORTHFIELD.id, role: 'admin' });
    const second = await h.invite('jude@client.example');
    const enrol = await h.call('POST', '/v1/activation/password', { body: { activationCode: second, password: PASSWORD } });
    const twelve = await Promise.all(Array.from({ length: 12 }, (_, index) => afterTurns(index % 4, () => h.call('POST', '/v1/activation/confirm', { body: { activationCode: second, code: h.code(enrol.json.secret) } }))));
    assert.equal(twelve.filter((reply) => reply.status === 200).length, 1, JSON.stringify(twelve.map(reasonOf)));
    assert.equal((await h.stores.directory.getUser('usr_jude'))?.recoveryCodeHashes.length, 10);
    assertAuditIntact(h, 'after activations at once');
  });
}
