/**
 * STRESS, AREA 1: PAYMENTS under simultaneous requests.
 *
 * Invariants, whatever the interleaving:
 *   - a payment reaches the provider at most once (one provider payment per held payment, under its one key);
 *   - a closed payment (rejected, cancelled, expired, payee changed) never reaches the provider;
 *   - what people were told agrees with what is stored;
 *   - the balance moved by exactly the payments the provider made;
 *   - the audit log still verifies.
 *
 * Every race is swept (the competing request starts 0, 1, 2, ... turns of the event loop into the other), on both
 * providers. See support/stress.ts for how requests are made to interleave.
 */
import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';

import Big from 'big.js';

import type { Harness } from './helpers';
import {
  afterTurns,
  assertAuditIntact,
  balanceOf,
  bodyOf,
  COMPANIES,
  createGrant,
  createPayment,
  decisionGrant,
  editPayee,
  faultyOf,
  HOUR,
  isPaymentCreate,
  newKey,
  providerPayments,
  reasonOf,
  sendCreate,
  sendDecision,
  stressHarness,
  team,
  tick,
  type Company,
  type Decision,
  type Person,
  type Stress,
} from './support/stress';

let s: Stress;
let h: Harness;
/**
 * ONE SERVER PER COMPANY for this whole file (setting people up is most of what a test costs): each test works on
 * payments of its own and counts from where the server stood when it began. What a test changes about the server
 * itself (the approval rule, the provider's behaviour, a store hook) is put back before the next one.
 */
interface Shared {
  s: Stress;
  people: Awaited<ReturnType<typeof team>>;
}
const shared = new Map<string, Promise<Shared>>();
let storeHook: ((operation: string) => void) | null = null;
let base = { provider: 0, held: 0, sends: 0, outcomes: 0 };
const countAudit = async (action: string) => (await s.h.stores.audit.query({ action, limit: 100_000 })).filter((entry) => entry.action === action).length;
const sentOutcomes = async () => (await s.h.stores.audit.query({ action: 'system.payment.send_outcome', limit: 100_000 })).filter((entry) => entry.detail.outcome === 'sent').length;
async function start(company: Company, approvers: number, options: { storeHook?: (operation: string) => void } = {}) {
  if (!shared.has(company.id)) {
    shared.set(
      company.id,
      (async () => {
        const made = await stressHarness({}, { storeHook: (operation) => storeHook?.(operation) });
        return { s: made, people: await team(made.h, company, 3) };
      })(),
    );
  }
  const mine = await (shared.get(company.id) as Promise<Shared>);
  s = mine.s;
  h = s.h;
  storeHook = options.storeHook ?? null;
  await h.policy(company.id, 1);
  base = { provider: providerPayments(h, company).length, held: (await h.stores.payments.list({ companyId: company.id })).length, sends: await countAudit('client.payment.send'), outcomes: await sentOutcomes() };
  return { admin: mine.people.admin, creator: mine.people.creator, approvers: mine.people.approvers.slice(0, Math.max(approvers, 1)) };
}
/** How many payments the provider has made for the company since this test began. */
const madeSince = (company: Company): number => providerPayments(h, company).length - base.provider;
afterEach(async () => {
  storeHook = null;
  for (const item of shared.values()) {
    const { s: each } = await item;
    each.a.plan = null;
    each.b.plan = null;
  }
});
after(async () => {
  for (const item of shared.values()) await (await item).s.h.close();
});
const record = async (id: string) => (await h.stores.payments.get(id))!;
/** How far into the other request the competing one starts. Wide enough to cover every await of an approval. */
const SWEEP = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 18, 22, 27, 35];

/** What must hold for one held payment once everything about it has come to rest. */
async function assertSettledConsistently(company: Company, id: string, where: string): Promise<void> {
  const stored = await record(id);
  const made = providerPayments(h, company).filter((row) => row.key === stored.sendKey);
  if (stored.status === 'sent') {
    assert.equal(made.length, 1, `${where}: a sent payment is at the provider exactly once`);
    assert.ok(new Big(made[0]!.amount).eq(stored.amount), `${where}: for the amount that was approved`);
  } else if (stored.status === 'sending') {
    assert.ok(made.length <= 1, `${where}: at most once while it is being sent`);
  } else {
    // (A payment stopped at the SEND because its payee had changed (P1) was approved and has the key it would have
    // been sent under; every other payment that was not sent has none. Nothing is at the provider either way.)
    if (stored.status !== 'payee_changed') assert.equal(stored.sendKey, null, `${where}: a payment that is ${stored.status} was never given a send key`);
    assert.equal(made.length, 0, `${where}: and is not at the provider`);
  }
  // Under ANY key of ours, the provider has never made a payment without a held payment that was approved.
  assert.ok(providerPayments(h, company).filter((row) => row.key.startsWith('gc-')).length <= (await h.stores.payments.list({ companyId: company.id })).filter((item) => item.sendKey).length, `${where}: no provider payment without a held payment that was approved`);
}

// --- THE FAULT FIRST ------------------------------------------------------------------------------------------

for (const company of COMPANIES) {
  const on = (name: string) => `stress payments, ${company.label}: ${name}`;

  /**
   * FAULT P1 (see STRESS-REPORT.md). The approval reads the payee at the provider, then reads the balance, then
   * commits, then asks the provider to pay by payee ID. A payee edited at the provider between that first read and
   * the send is paid at its NEW bank details, on the strength of an approval that saw the old ones. FIXED: the
   * payee is read and compared again at every send, and a payment whose payee has changed is stopped for good.
   */
  test(on('FAULT P1: payee edited after the approval’s check and before the send: the payment must not be sent to the edited details'), async () => {
    const { creator, approvers } = await start(company, 1);
    const provider = faultyOf(s, company);
    const sentAfterEdit: string[] = [];
    for (const offset of SWEEP) {
      const { id } = await createPayment(h, company, creator);
      const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
      let editedAt = 0;
      let restore = (): void => {};
      const from = provider.calls.length;
      const [reply] = await Promise.all([
        sendDecision(h, approvers[0]!, 'approve', id, grant),
        afterTurns(offset, () => {
          restore = editPayee(h, company);
          editedAt = tick();
        }),
      ]);
      const sends = provider.calls.slice(from).filter((call) => isPaymentCreate(call));
      if (sends.some((call) => call.seq > editedAt)) sentAfterEdit.push(`edit ${offset} turns in: approve answered ${reply.status} ${JSON.stringify(reply.json)}, stored ${(await record(id)).status}`);
      restore();
    }
    assert.deepEqual(sentAfterEdit, [], 'payments the provider was asked to make AFTER their payee had been edited, approved against the details from before');
  });

  test(on('payee edited before the approval’s check of it: blocked for good, never sent, at every point up to the check'), async () => {
    const { creator, approvers } = await start(company, 1);
    const provider = faultyOf(s, company);
    let blocked = 0;
    for (const offset of SWEEP) {
      const { id } = await createPayment(h, company, creator);
      const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
      let restore = (): void => {};
      const from = provider.calls.length;
      const [reply] = await Promise.all([
        sendDecision(h, approvers[0]!, 'approve', id, grant),
        afterTurns(offset, () => {
          restore = editPayee(h, company);
        }),
      ]);
      const stored = await record(id);
      const sends = provider.calls.slice(from).filter((call) => isPaymentCreate(call));
      const where = `payee edited ${offset} turns into the approval: ${reply.status} ${JSON.stringify(reply.json)}, stored ${stored.status}`;
      if (stored.status === 'payee_changed') {
        blocked += 1;
        assert.equal(reasonOf(reply), 'payee_changed', where);
        assert.equal(sends.length, 0, where);
        // (Stopped by the approval's own check, or, since the P1 fix, by the check made again at the send, when the
        // payment already has the key it would have been sent under. Either way the provider was never asked.)
      } else assert.equal(stored.status, 'sent', where);
      restore();
      await assertSettledConsistently(company, id, where);
    }
    assert.ok(blocked > 0, 'the edit was seen by some approvals');
    assertAuditIntact(h, 'after payee edits');
  });
}

// --- WHAT HELD ------------------------------------------------------------------------------------------------

for (const company of COMPANIES) {
  const on = (name: string) => `stress payments, ${company.label}: ${name}`;

  test(on('one payment submitted 24 times at once under one key is one held payment, and one provider payment once approved'), async () => {
    const { admin, creator, approvers } = await start(company, 1);
    const before = await balanceOf(h, admin, company.currency);
    const ids = new Set<string>();
    for (let round = 0; round < 3; round += 1) {
      const key = newKey();
      const body = bodyOf(company);
      const grants: string[] = [];
      for (let index = 0; index < 24; index += 1) grants.push(await createGrant(h, creator, body, key));
      const replies = await Promise.all(grants.map((grant, index) => afterTurns(index % 7, () => sendCreate(h, creator, body, key, grant))));
      assert.deepEqual([...new Set(replies.map((reply) => reply.status))], [200], JSON.stringify(replies.find((reply) => reply.status !== 200)?.json));
      assert.equal(new Set(replies.map((reply) => reply.json.id)).size, 1, 'every answer is the same payment');
      const id = replies[0]!.json.id as string;
      ids.add(id);
      assert.equal(madeSince(company), round, 'nothing is sent until it is approved');
      // Exactly one of them made it; the others were answered from it.
      const made = (await h.stores.audit.query({ action: 'client.payment.create', limit: 100_000 })).filter((entry) => entry.detail.payment === id && entry.outcome === 'success');
      assert.equal(made.filter((entry) => entry.detail.replay !== 'yes').length, 1);
      // One person's approval, asked for five times at once.
      const approvals: string[] = [];
      for (let index = 0; index < 5; index += 1) approvals.push(await decisionGrant(h, approvers[0]!, 'approve', id));
      const results = await Promise.all(approvals.map((grant, index) => afterTurns(index * 3, () => sendDecision(h, approvers[0]!, 'approve', id, grant))));
      assert.ok(results.every((reply) => reply.status === 200 || reply.status === 403), JSON.stringify(results.map((reply) => reply.json)));
      assert.equal(madeSince(company), round + 1);
      await assertSettledConsistently(company, id, `round ${round}`);
      assert.equal((await record(id)).status, 'sent');
    }
    assert.equal(ids.size, 3);
    assert.equal((await h.stores.payments.list({ companyId: company.id })).length - base.held, 3);
    assert.equal(await balanceOf(h, admin, company.currency), new Big(before).minus(new Big(company.amount).times(3)).toFixed(2));
    assertAuditIntact(h, 'after the same key at once');
  });

  test(on('with no approval rule, one payment submitted 20 times at once under one key is debited once, however slow the provider'), async () => {
    const { admin, creator } = await start(company, 0);
    await h.policy(company.id, 0);
    const provider = faultyOf(s, company);
    const before = await balanceOf(h, admin, company.currency);
    let expected = new Big(before);
    for (const delayTurns of [0, 3, 25]) {
      const key = newKey();
      const body = bodyOf(company);
      const grants: string[] = [];
      for (let index = 0; index < 20; index += 1) grants.push(await createGrant(h, creator, body, key));
      provider.plan = (request) => (isPaymentCreate(request) ? { delayTurns } : null);
      const replies = await Promise.all(grants.map((grant, index) => afterTurns(index % 5, () => sendCreate(h, creator, body, key, grant))));
      provider.plan = null;
      const ok = replies.filter((reply) => reply.status === 200);
      // While the first send is unanswered a repeat may be told to ask again (never that it failed for good, and never a second payment).
      assert.ok(ok.length >= 1, JSON.stringify(replies.map((reply) => reply.json)));
      assert.equal(new Set(ok.map((reply) => reply.json.id)).size, 1);
      assert.equal(providerPayments(h, company).filter((row) => row.key === key).length, 1, `delay ${delayTurns}: the provider made it once`);
      expected = expected.minus(company.amount);
      assert.equal(await balanceOf(h, admin, company.currency), expected.toFixed(2));
      // The same request afterwards is answered with that payment.
      const again = await sendCreate(h, creator, body, key, await createGrant(h, creator, body, key));
      assert.deepEqual([again.status, again.json.id], [200, ok[0]!.json.id]);
      assert.equal(providerPayments(h, company).filter((row) => row.key === key).length, 1);
    }
    await h.policy(company.id, 1);
    assertAuditIntact(h, 'after direct sends at once');
  });

  test(on('30 different payments at once: 30 held payments; approved at once by different people, 30 provider payments and an exact balance'), async () => {
    const { admin, creator, approvers } = await start(company, 2);
    const before = await balanceOf(h, admin, company.currency);
    const amounts = Array.from({ length: 30 }, (_, index) => new Big('10.07').plus(new Big('0.01').times(index)).toFixed(2));
    const wanted: { key: string; body: ReturnType<typeof bodyOf>; grant: string }[] = [];
    for (const amount of amounts) {
      const key = newKey();
      const body = bodyOf(company, { amount });
      wanted.push({ key, body, grant: await createGrant(h, creator, body, key) });
    }
    const replies = await Promise.all(wanted.map((item, index) => afterTurns(index % 4, () => sendCreate(h, creator, item.body, item.key, item.grant))));
    assert.deepEqual([...new Set(replies.map((reply) => reply.status))], [200]);
    const ids = replies.map((reply) => reply.json.id as string);
    assert.equal(new Set(ids).size, 30);
    assert.equal(madeSince(company), 0);
    assert.equal(await balanceOf(h, admin, company.currency), before, 'holding sets no money aside');

    // Every payment is approved by three people at the same moment (one approval is needed): 90 requests at once.
    const people = [admin, ...approvers];
    const decisions: { id: string; who: Person; grant: string }[] = [];
    for (const id of ids) for (const who of people) decisions.push({ id, who, grant: await decisionGrant(h, who, 'approve', id) });
    const results = await Promise.all(decisions.map((item, index) => afterTurns(index % 6, () => sendDecision(h, item.who, 'approve', item.id, item.grant))));
    for (const id of ids) {
      const mine = results.filter((_, index) => decisions[index]!.id === id);
      assert.equal(mine.filter((reply) => reply.status === 200).length, 1, `one approval of ${id} was taken: ${JSON.stringify(mine.map((reply) => reply.json))}`);
      assert.deepEqual([...new Set(mine.filter((reply) => reply.status !== 200).map(reasonOf))], ['not_awaiting_approval']);
      const stored = await record(id);
      assert.deepEqual([stored.status, stored.approvals.length], ['sent', 1]);
      await assertSettledConsistently(company, id, id);
    }
    const sendKeys = new Set((await Promise.all(ids.map((id) => record(id)))).map((item) => item.sendKey));
    const made = providerPayments(h, company).filter((row) => sendKeys.has(row.key));
    assert.equal(madeSince(company), 30);
    assert.equal(made.length, 30);
    assert.equal(new Set(made.map((row) => row.key)).size, 30);
    const total = amounts.reduce((sum, amount) => sum.plus(amount), new Big(0));
    assert.equal(made.reduce((sum, row) => sum.plus(row.amount), new Big(0)).toFixed(2), total.toFixed(2));
    assert.equal(await balanceOf(h, admin, company.currency), new Big(before).minus(total).toFixed(2), 'the balance moved by exactly the thirty payments');
    assert.equal((await countAudit('client.payment.send')) - base.sends, 30);
    assert.equal((await sentOutcomes()) - base.outcomes, 30);
    assertAuditIntact(h, 'after thirty payments');
  });

  test(on('approve, reject and cancel fired at one held payment at the same instant, swept: one outcome, and it is the one everybody was told'), async () => {
    const { admin, creator, approvers } = await start(company, 3);
    const outcomes = new Map<string, number>();
    for (const required of [1, 2] as const) {
      await h.policy(company.id, required);
      for (const offset of SWEEP) {
        const { id } = await createPayment(h, company, creator);
        // Three approvers approve, the admin rejects, the creator cancels: each `offset` turns after the one before, in an order that rotates.
        const plan: [Person, Decision][] = [[approvers[0]!, 'approve'], [admin, 'reject'], [approvers[1]!, 'approve'], [creator, 'cancel'], [approvers[2]!, 'approve']];
        const rotated = plan.map((_, index) => plan[(index + offset) % plan.length]!);
        const granted: { who: Person; action: Decision; grant: string }[] = [];
        for (const [who, action] of rotated) granted.push({ who, action, grant: await decisionGrant(h, who, action, id) });
        const replies = await Promise.all(granted.map((item, index) => afterTurns(index * offset, () => sendDecision(h, item.who, item.action, id, item.grant))));
        const told = granted.map((item, index) => ({ action: item.action, status: replies[index]!.status, json: replies[index]!.json }));
        const where = `required ${required}, offset ${offset}: ${JSON.stringify(told)}`;
        assert.ok(told.every((item) => [200, 400, 403].includes(item.status)), where);
        const stored = await record(id);
        outcomes.set(`${required}:${stored.status}`, (outcomes.get(`${required}:${stored.status}`) ?? 0) + 1);
        const closers = told.filter((item) => item.action !== 'approve' && item.status === 200);
        const sent = told.filter((item) => item.action === 'approve' && item.status === 200 && item.json.status !== 'awaiting_approval');
        // It came to rest: sent, rejected or cancelled. Never left waiting (somebody always closes it), never half-way.
        assert.ok(['sent', 'rejected', 'cancelled'].includes(stored.status), `${where}: stored ${stored.status}`);
        if (stored.status === 'sent') {
          assert.equal(closers.length, 0, `${where}: nobody was told they stopped a payment that was sent`);
          assert.equal(sent.length, 1, `${where}: exactly one approval was told it sent the payment`);
          assert.equal(stored.approvals.length, required, where);
          assert.equal(new Set(stored.approvals.map((item) => item.userId)).size, required, where);
        } else {
          assert.equal(sent.length, 0, `${where}: nobody was told a ${stored.status} payment was sent`);
          assert.deepEqual(closers.map((item) => item.action), [stored.status === 'rejected' ? 'reject' : 'cancel'], `${where}: exactly one request closed it, and it is the one that says so`);
        }
        await assertSettledConsistently(company, id, where);
      }
    }
    await h.policy(company.id, 1);
    // The sweep really did produce both kinds of ending (otherwise it raced nothing).
    assert.ok([...outcomes.keys()].some((key) => key.endsWith(':sent')) && [...outcomes.keys()].some((key) => !key.endsWith(':sent')), JSON.stringify([...outcomes]));
    const sentCount = (await h.stores.payments.list({ companyId: company.id, status: 'sent' })).length;
    assert.equal(providerPayments(h, company).filter((row) => row.key.startsWith('gc-')).length, sentCount, 'over the whole life of this server: one provider payment per held payment that was sent');
    assertAuditIntact(h, 'after approve/reject/cancel at once');
  });

  test(on('approval racing the 48-hour expiry, swept: the clock passes the expiry at every point of the approval; an expired payment is never sent'), async () => {
    // The clock is moved past the expiry at the Nth store operation after the approval request starts, for every N.
    let trigger: { at: number; count: number; to: number } | null = null;
    const { creator, approvers } = await start(company, 1, {
      storeHook: () => {
        if (!trigger) return;
        trigger.count += 1;
        if (trigger.count === trigger.at && h.clock.now < trigger.to) h.clock.now = trigger.to;
      },
    });
    const seen = new Map<string, number>();
    for (let at = 1; at <= 32; at += 1) {
      const { id } = await createPayment(h, company, creator);
      const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
      const expiresAt = (await record(id)).expiresAt;
      // One second before the expiry when the request arrives...
      h.clock.now = expiresAt - 1_000;
      trigger = { at, count: 0, to: expiresAt + 1 };
      const reply = await sendDecision(h, approvers[0]!, 'approve', id, grant);
      const operations = trigger.count;
      trigger = null;
      h.clock.now = Math.max(h.clock.now, expiresAt + 1);
      const stored = await record(id);
      const where = `clock moved at store operation ${at} of ${operations}: ${reply.status} ${JSON.stringify(reply.json)}, stored ${stored.status}`;
      seen.set(stored.status === 'sent' ? 'sent' : 'expired', (seen.get(stored.status === 'sent' ? 'sent' : 'expired') ?? 0) + 1);
      if (stored.status === 'sent' || stored.status === 'sending') {
        // Sent: then the approval that sent it was made before the expiry, and says so.
        assert.equal(reply.status, 200, where);
        assert.ok(stored.approvals.every((item) => item.at < expiresAt), `${where}: approved at ${stored.approvals[0]?.at}, expiry ${expiresAt}`);
        assert.equal(providerPayments(h, company).filter((row) => row.key === stored.sendKey).length, 1, where);
      } else {
        assert.equal(reasonOf(reply), 'payment_expired', where);
        assert.equal(stored.approvals.length, 0, `${where}: no approval is on record for a payment that expired`);
        // Whoever looks next finds it expired, not waiting.
        await h.held.expireDue(company.id);
        assert.equal((await record(id)).status, 'expired', where);
        assert.equal((await record(id)).sendKey, null, where);
      }
      await assertSettledConsistently(company, id, where);
      h.clock.advance(60_000);
    }
    assert.ok((seen.get('sent') ?? 0) > 0 && (seen.get('expired') ?? 0) > 0, `both endings were reached: ${JSON.stringify([...seen])}`);
    assert.equal(madeSince(company), seen.get('sent') ?? 0);
    assertAuditIntact(h, 'after approval against expiry');
  });

  test(on('approval racing the expiry sweep and the creator’s cancellation, swept: sent, expired or cancelled, never two of them'), async () => {
    const { creator, approvers } = await start(company, 1);
    // Every provider call takes a turn of the event loop, as a network call would.
    faultyOf(s, company).plan = () => ({ delayTurns: 1 });
    const seen = new Map<string, number>();
    for (const offset of SWEEP) {
      for (const rival of ['cancel', 'sweep'] as const) {
        const { id } = await createPayment(h, company, creator);
        const approve = await decisionGrant(h, approvers[0]!, 'approve', id);
        const cancel = rival === 'cancel' ? await decisionGrant(h, creator, 'cancel', id) : '';
        const expiresAt = (await record(id)).expiresAt;
        if (rival === 'sweep') h.clock.now = expiresAt - 1;
        // Alternately the approval leads and the rival follows `offset` turns later, and the other way round.
        const rivalFirst = SWEEP.indexOf(offset) % 2 === 1;
        const [approved, other] = await Promise.all([
          afterTurns(rivalFirst ? offset : 0, () => sendDecision(h, approvers[0]!, 'approve', id, approve)),
          afterTurns(rivalFirst ? 0 : offset, async () => {
            if (rival === 'cancel') return sendDecision(h, creator, 'cancel', id, cancel);
            // The periodic sweep runs just as the payment's time is up.
            h.clock.now = expiresAt;
            return { status: 0, json: await h.held.sweep() };
          }),
        ]);
        const stored = await record(id);
        const where = `${rival} ${offset} turns ${rivalFirst ? 'before' : 'into'} the approval: approve ${approved.status} ${JSON.stringify(approved.json)}, ${rival} ${JSON.stringify(other.json)}, stored ${stored.status}`;
        seen.set(stored.status, (seen.get(stored.status) ?? 0) + 1);
        assert.ok(['sent', 'cancelled', 'expired'].includes(stored.status), where);
        if (stored.status === 'sent') {
          assert.equal(approved.status, 200, where);
          if (rival === 'cancel') assert.equal(reasonOf(other), 'not_awaiting_approval', where);
          assert.ok(stored.approvals[0]!.at < expiresAt, where);
        } else {
          assert.notEqual(approved.status, 200, where);
          assert.equal(stored.approvals.length, 0, where);
          if (rival === 'cancel') assert.equal(other.status, 200, where);
        }
        await assertSettledConsistently(company, id, where);
        if (rival === 'sweep') h.clock.advance(60_000);
      }
    }
    assert.ok((seen.get('sent') ?? 0) > 0 && (seen.get('cancelled') ?? 0) > 0 && (seen.get('expired') ?? 0) > 0, `every ending was reached: ${JSON.stringify([...seen])}`);
    assert.equal(madeSince(company), seen.get('sent') ?? 0);
    assertAuditIntact(h, 'after approval against cancel and sweep');
  });

  test(on('approval racing a change of the company’s approvals-required rule from 1 to 2, swept: one approval sends only if it was committed under the old rule'), async () => {
    const { creator, approvers } = await start(company, 2);
    const seen = new Map<string, number>();
    for (const offset of SWEEP) {
      await h.policy(company.id, 1);
      const { id } = await createPayment(h, company, creator);
      const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
      const [reply] = await Promise.all([sendDecision(h, approvers[0]!, 'approve', id, grant), afterTurns(offset, () => h.policy(company.id, 2))]);
      const stored = await record(id);
      const where = `rule changed ${offset} turns into the approval: ${reply.status} ${JSON.stringify(reply.json)}, stored ${stored.status} with ${stored.approvals.length} approval(s)`;
      assert.equal(reply.status, 200, where);
      seen.set(stored.status, (seen.get(stored.status) ?? 0) + 1);
      if (stored.status === 'awaiting_approval') {
        // The stricter rule bit: one approval recorded, one more needed, nothing sent, and the approver was told so.
        assert.deepEqual(reply.json, { status: 'awaiting_approval', approvalsRemaining: 1 }, where);
        assert.equal(stored.sendKey, null, where);
        // The second person's approval then sends it, once.
        const second = await sendDecision(h, approvers[1]!, 'approve', id, await decisionGrant(h, approvers[1]!, 'approve', id));
        assert.deepEqual([second.status, second.json], [200, { status: 'processing', approvalsRemaining: 0 }], where);
        assert.equal((await record(id)).approvals.length, 2, where);
      } else {
        assert.equal(stored.status, 'sent', where);
        assert.equal(stored.approvals.length, 1, where);
        assert.deepEqual(reply.json, { status: 'processing', approvalsRemaining: 0 }, where);
      }
      await assertSettledConsistently(company, id, where);
      assert.equal((await record(id)).status, 'sent', where);
    }
    await h.policy(company.id, 1);
    assert.ok((seen.get('sent') ?? 0) > 0 && (seen.get('awaiting_approval') ?? 0) > 0, `both orders were reached: ${JSON.stringify([...seen])}`);
    assert.equal(madeSince(company), SWEEP.length);
    assertAuditIntact(h, 'after approval against a rule change');
  });

  test(on('a rule change from 1 to 2 that is committed before the approval’s own transaction always holds the payment for a second approval'), async () => {
    // Deterministic: the rule is changed at the very moment the approval is about to open its transaction
    // (the payment store's `update`), after all of its checks at the provider.
    let arm: (() => void) | null = null;
    const { creator, approvers } = await start(company, 2, { storeHook: (operation) => void (operation === 'update' && arm?.()) });
    // The directory as the payment store itself reads it (inside its transactions), not the one that takes a turn.
    const directory = (h.stores.payments as unknown as { directory: { updateCompany: Harness['stores']['directory']['updateCompany'] } }).directory;
    const waiting: string[] = [];
    for (let round = 0; round < 5; round += 1) {
      await h.policy(company.id, 1);
      const { id } = await createPayment(h, company, creator);
      const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
      let changed = false;
      arm = () => {
        arm = null;
        changed = true;
        void directory.updateCompany(company.id, (current) => ({ ...current, approvalsRequired: 2 }));
      };
      const reply = await sendDecision(h, approvers[0]!, 'approve', id, grant);
      assert.equal(changed, true);
      assert.deepEqual([reply.status, reply.json], [200, { status: 'awaiting_approval', approvalsRemaining: 1 }]);
      assert.deepEqual([(await record(id)).status, (await record(id)).approvals.length], ['awaiting_approval', 1]);
      waiting.push(id);
    }
    assert.equal(madeSince(company), 0);
    // (Left tidy for the tests that share this server: the creator cancels them.)
    for (const id of waiting) assert.equal((await sendDecision(h, creator, 'cancel', id, await decisionGrant(h, creator, 'cancel', id))).status, 200);
    await h.policy(company.id, 1);
  });
}

test('stress payments: the expiry is exact to the millisecond on both sides of 48 hours, for an approval, a rejection and a cancellation at once', async () => {
  const company = COMPANIES[0]!;
  const { admin, creator, approvers } = await start(company, 1);
  for (const [millis, alive] of [[-1, true], [0, false], [1, false]] as const) {
    for (const action of ['approve', 'reject', 'cancel'] as const) {
      const { id } = await createPayment(h, company, creator);
      const who = action === 'approve' ? approvers[0]! : action === 'reject' ? admin : creator;
      const grants = [await decisionGrant(h, who, action, id), await decisionGrant(h, who, action, id), await decisionGrant(h, who, action, id)];
      h.clock.now = (await record(id)).createdAt + 48 * HOUR + millis;
      const replies = await Promise.all(grants.map((grant, index) => afterTurns(index * 2, () => sendDecision(h, who, action, id, grant))));
      const stored = await record(id);
      const where = `${action} at 48h${millis >= 0 ? '+' : ''}${millis}ms: ${JSON.stringify(replies.map((reply) => [reply.status, reply.json]))}, stored ${stored.status}`;
      if (alive) {
        assert.equal(stored.status, action === 'approve' ? 'sent' : action === 'reject' ? 'rejected' : 'cancelled', where);
        assert.ok(replies.filter((reply) => reply.status === 200).length >= 1, where);
      } else {
        assert.deepEqual([...new Set(replies.map(reasonOf))], ['payment_expired'], where);
        assert.equal(stored.status, 'expired', where);
      }
      await assertSettledConsistently(company, id, where);
      h.clock.advance(60_000);
    }
  }
  assert.equal(madeSince(company), 1);
});
