/**
 * STRESS, AREA 7: PROVIDER TROUBLE AND RESTARTS.
 *
 * The provider is slow, times out, loses its answer, answers 500 or never answers at all, in the middle of
 * sending payments, while other requests go on; and the server is stopped and started again with sends in flight.
 *
 * Invariants: after reconciliation (the periodic sweep, the start-up sweep, people asking again) every approved
 * payment is at the provider EXACTLY once under its one key; nothing stays without a visible state (while a send
 * is unsettled it is shown as "unknown / being checked", never as failed or waiting); nothing unapproved is sent;
 * the balance moved by exactly what was sent.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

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
  isPaymentCreate,
  newKey,
  providerPayments,
  sendCreate,
  sendDecision,
  stressHarness,
  team,
  tick,
  type Company,
  type Fault,
  type Person,
  type Stress,
} from './support/stress';

let s: Stress;
let h: Harness;
const folders: string[] = [];
afterEach(async () => {
  await h?.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const record = async (id: string) => (await h.stores.payments.get(id))!;
const shown = async (who: Person, id: string) => ((await h.call('GET', '/v1/payments?page=1&perPage=100', { token: who.token })).json.items as any[]).find((item) => item.id === id);
const approve = async (who: Person, id: string) => sendDecision(h, who, 'approve', id, await decisionGrant(h, who, 'approve', id));
const dies = (): never => {
  throw new Error('the process died here');
};
const TROUBLE: NonNullable<Fault['outcome']>[] = ['ok', 'lost_response', 'no_answer', 'timeout_applied', 'timeout_unapplied', 'http_500'];

/** Sweeps (two at once, as an overrunning timer would), with people asking again, until nothing is left unsettled or the rounds run out. */
async function reconcile(company: Company, asking: { who: Person; id: string }[]): Promise<number> {
  let rounds = 0;
  while ((await h.stores.payments.list({ companyId: company.id, status: 'sending' })).length > 0 && rounds < 8) {
    rounds += 1;
    h.clock.advance(31_000);
    const grants: { who: Person; id: string; grant: string }[] = [];
    for (const item of asking.slice(0, 6)) grants.push({ ...item, grant: await decisionGrant(h, item.who, 'approve', item.id) });
    await Promise.all([h.held.sweep(), afterTurns(1, () => h.held.sweep()), ...grants.map((item, index) => afterTurns(index, () => sendDecision(h, item.who, 'approve', item.id, item.grant)))]);
  }
  return rounds;
}

// --- THE FAULTS FIRST -----------------------------------------------------------------------------------------

for (const company of COMPANIES) {
  const on = (name: string) => `stress provider, ${company.label}: ${name}`;

  /**
   * FAULT P1, second half (see STRESS-REPORT.md). A payment whose first send went unanswered stays in `sending`
   * and is sent again later, by payee ID, with no look at the payee. If its bank details are edited at the
   * provider in between (minutes, or as long as the provider is unreachable), the re-send pays the new details.
   */
  test(on('TODO FAULT P1: a payee edited while an approved payment is waiting to be re-sent: the re-send does not pay the edited details unseen'), { todo: 'known fault P1: no payee check at (re-)send' }, async () => {
    s = await stressHarness();
    h = s.h;
    const { creator, approvers } = await team(h, company, 1, { admin: false });
    const provider = faultyOf(s, company);
    const { id } = await createPayment(h, company, creator);
    let first = true;
    provider.plan = (request) => (isPaymentCreate(request) && first ? ((first = false), { outcome: 'no_answer' }) : null);
    assert.equal((await approve(approvers[0]!, id)).json.status, 'unknown');
    // Ten minutes later the payee's account number is different at the provider.
    h.clock.advance(10 * 60_000);
    editPayee(h, company);
    const editedAt = tick();
    await h.held.sweep();
    const stored = await record(id);
    const sentAfterEdit = provider.calls.filter((call) => isPaymentCreate(call) && call.seq > editedAt).length;
    assert.equal(sentAfterEdit, 0, `the provider was asked to pay the edited payee; the payment is now "${stored.status}"${stored.mismatch ? ` (flagged: ${stored.mismatch})` : ', with nothing flagged'}`);
  });

  /**
   * FAULT P2 (see STRESS-REPORT.md). A payment left in `sending` is sent again, under its key, by whoever looks
   * at it once its last attempt is 30 seconds old: the periodic sweep, or a person asking again. Each checks
   * "is a send under way?" (`inFlight`) BEFORE awaiting, and marks it under way only after. Two that arrive
   * together both pass the check, and the provider is asked to make the SAME payment twice at the same moment.
   * It is only one payment because, and only if, the provider treats simultaneous requests with one key as one.
   */
  for (const storeLatency of [true, false]) {
    test(on(`TODO FAULT P2 (${storeLatency ? 'latency' : 'inline'}): a payment whose send went unanswered is not asked for twice at the same moment by the sweep and by people asking again`), { todo: 'known fault P2: the in-flight guard in HeldPayments.send is checked before an await and set after it' }, async () => {
      s = await stressHarness({}, { storeLatency });
      h = s.h;
      const { creator, approvers } = await team(h, company, 1, { admin: false });
      const provider = faultyOf(s, company);
      const overlapped: string[] = [];
      for (const offset of [0, 1, 2, 3]) {
        const { id } = await createPayment(h, company, creator);
        let first = true;
        provider.plan = (request) => (isPaymentCreate(request) ? (first ? ((first = false), { outcome: 'no_answer' }) : { delayTurns: 6 }) : null);
        assert.equal((await approve(approvers[0]!, id)).json.status, 'unknown');
        h.clock.advance(31_000);
        const grant = await decisionGrant(h, approvers[0]!, 'approve', id);
        const from = provider.overlaps.length;
        await Promise.all([h.held.sweep(), afterTurns(offset, () => sendDecision(h, approvers[0]!, 'approve', id, grant)), afterTurns(offset * 2, () => h.held.sweep())]);
        if (provider.overlaps.length > from) overlapped.push(`asked again ${offset} turns after the sweep began: ${provider.overlaps.length - from + 1} simultaneous requests to make ${id}`);
        const stored = await record(id);
        assert.equal(stored.status, 'sent');
        assert.equal(providerPayments(h, company).filter((row) => row.key === stored.sendKey).length, 1);
      }
      assert.deepEqual(overlapped, []);
    });
  }

  /**
   * FAULT P2, what it can cost. The mocks answer a second request under a used key with the first payment. A
   * provider may instead REFUSE the second of two simultaneous requests under one key as a duplicate (not
   * verified against either real provider). The mock here is told to do that to the one of two SIMULTANEOUS
   * requests that reaches it second. If that one belongs to the sender that recorded its attempt first (and no
   * earlier attempt is on record: the server had stopped between the approval and the first send), the refusal
   * is taken as final: the payment is called FAILED, its creator is told so, and the provider has made it.
   */
  test(on('TODO FAULT P2: two simultaneous sends of one payment, one of them refused by the provider as a duplicate: the payment the provider made is not called failed'), { todo: 'known fault P2: a refusal of one of two simultaneous sends is taken as final' }, async () => {
    let crash = true;
    s = await stressHarness({}, { beforeSend: () => void (crash && dies()) });
    h = s.h;
    const { creator, approvers } = await team(h, company, 1, { admin: false });
    const provider = faultyOf(s, company);
    const { id } = await createPayment(h, company, creator);
    assert.equal((await approve(approvers[0]!, id)).status, 500);
    assert.deepEqual([(await record(id)).status, (await record(id)).attempts], ['sending', []]);
    crash = false;
    h.clock.advance(31_000);
    // The second sender's request reaches the provider first and takes a while to be carried out; the first sender's
    // request arrives while it is, and is refused at once as a duplicate.
    let creates = 0;
    provider.plan = (request) => (isPaymentCreate(request) ? ((creates += 1) === 1 ? { outcome: 'refused' } : { delayTurns: 8 }) : null);
    await Promise.all([h.held.sweep(), h.held.sweep()]);
    provider.plan = null;
    const stored = await record(id);
    const made = providerPayments(h, company).length;
    assert.equal(creates, 2, 'two requests were made at once (otherwise this test showed nothing)');
    assert.deepEqual([stored.status, made], ['sent', 1], `the provider made ${made} payment(s); the server calls it "${stored.status}" and shows the creator "${(await shown(creator, id))?.status ?? 'nothing held'}"; attempts ${JSON.stringify(stored.attempts)}`);
  });
}

// --- WHAT HELD ------------------------------------------------------------------------------------------------

for (const company of COMPANIES) {
  const on = (name: string) => `stress provider, ${company.label}: ${name}`;

  test(on('30 payments approved at once while the provider is slow, loses answers, times out and answers 500; reads go on; after reconciliation each is sent exactly once'), async () => {
    s = await stressHarness();
    h = s.h;
    const { admin, creator, approvers } = await team(h, company, 1);
    const provider = faultyOf(s, company);
    const before = await balanceOf(h, admin, company.currency);
    const ids: string[] = [];
    const amounts: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      amounts.push(`${20 + index}.4${index % 10}`);
      ids.push((await createPayment(h, company, creator, { amount: amounts[index]! })).id);
    }
    const untouched = (await createPayment(h, company, creator, { amount: '999.99' })).id;
    const grants: string[] = [];
    for (const id of ids) grants.push(await decisionGrant(h, approvers[0]!, 'approve', id));
    // Each request to make a payment goes wrong in the next way on the list; everything else the provider does is slow.
    let nth = 0;
    provider.plan = (request) => (isPaymentCreate(request) ? { delayTurns: 2 + (nth % 5), outcome: TROUBLE[(nth += 1) % TROUBLE.length] } : { delayTurns: 1 });
    const reads: number[] = [];
    const [approved] = await Promise.all([
      Promise.all(ids.map((id, index) => afterTurns(index % 4, () => sendDecision(h, approvers[0]!, 'approve', id, grants[index]!)))),
      // Other people keep working: balances, the payments list, the approvals list, the company.
      Promise.all(
        Array.from({ length: 60 }, (_, index) =>
          afterTurns(index % 9, async () => {
            const reply = await h.call('GET', ['/v1/balances', '/v1/payments?page=1&perPage=50', '/v1/approvals', '/v1/company'][index % 4]!, { token: (index % 2 ? admin : creator).token });
            reads.push(reply.status);
          }),
        ),
      ),
    ]);
    assert.deepEqual([...new Set(reads)], [200], 'reads went on while payments were in trouble');
    // Every approval was answered, and truthfully: "processing" only for a payment the provider confirmed.
    for (const [index, reply] of approved.entries()) {
      const stored = await record(ids[index]!);
      assert.equal(reply.status, 200, `${index}: ${JSON.stringify(reply.json)}`);
      assert.equal(reply.json.status, stored.status === 'sent' ? 'processing' : 'unknown', `${index}: told ${JSON.stringify(reply.json)}, stored ${stored.status}`);
      assert.ok(stored.status === 'sent' || stored.status === 'sending', `${index}: ${stored.status}`);
      if (stored.status === 'sending') {
        // VISIBLE: neither sent nor failed; the creator is told its outcome is being checked.
        const view = await shown(creator, ids[index]!);
        assert.deepEqual([view.status, view.held.state], ['unknown', 'checking'], `${index}`);
      }
    }
    assert.ok((await h.stores.payments.list({ companyId: company.id, status: 'sending' })).length >= 10, 'a good many were left unsettled');
    // Reconciliation, with the provider still slow but answering.
    provider.plan = () => ({ delayTurns: 2 });
    const rounds = await reconcile(company, ids.map((id) => ({ who: approvers[0]!, id })));
    provider.plan = null;
    const made = providerPayments(h, company);
    for (const [index, id] of ids.entries()) {
      const stored = await record(id);
      assert.equal(stored.status, 'sent', `${index}: after ${rounds} rounds it is ${stored.status} (${JSON.stringify(stored.attempts)})`);
      const mine = made.filter((row) => row.key === stored.sendKey);
      assert.equal(mine.length, 1, `${index}: at the provider ${mine.length} times`);
      assert.ok(new Big(mine[0]!.amount).eq(amounts[index]!));
      assert.equal(stored.providerPaymentId, mine[0]!.id);
    }
    assert.equal(made.length, 30, 'and nothing else is there');
    assert.equal((await record(untouched)).status, 'awaiting_approval');
    const total = amounts.reduce((sum, amount) => sum.plus(amount), new Big(0));
    assert.equal(await balanceOf(h, admin, company.currency), new Big(before).minus(total).toFixed(2), 'the balance moved by exactly the thirty payments');
    assert.equal((await h.stores.audit.query({ action: 'system.payment.send_outcome', limit: 10_000 })).filter((entry) => entry.detail.outcome === 'sent').length, 30);
    assertAuditIntact(h, 'after provider trouble');
  });

  test(on('with no approval rule: 24 payments sent at once through the same trouble, each retried by its sender under the same key until answered: one provider payment per key'), async () => {
    s = await stressHarness();
    h = s.h;
    const { creator } = await team(h, company, 0, { admin: false });
    await h.policy(company.id, 0);
    const provider = faultyOf(s, company);
    const before = await balanceOf(h, creator, company.currency);
    const wanted: { key: string; body: ReturnType<typeof bodyOf> }[] = Array.from({ length: 24 }, (_, index) => ({ key: newKey('direct'), body: bodyOf(company, { amount: `${40 + index}.0${index % 10}` }) }));
    let nth = 0;
    provider.plan = (request) => (isPaymentCreate(request) ? { delayTurns: 1 + (nth % 4), outcome: TROUBLE[(nth += 1) % TROUBLE.length] } : null);
    const answered = new Map<string, string>();
    for (let round = 0; round < 8 && answered.size < wanted.length; round += 1) {
      const open = wanted.filter((item) => !answered.has(item.key));
      // Each unanswered payment is sent again TWICE at once (an impatient app), under its own key.
      const tries: { item: (typeof wanted)[number]; grant: string }[] = [];
      for (const item of open) for (let twice = 0; twice < 2; twice += 1) tries.push({ item, grant: await createGrant(h, creator, item.body, item.key) });
      const replies = await Promise.all(tries.map((attempt, index) => afterTurns(index % 3, () => sendCreate(h, creator, attempt.item.body, attempt.item.key, attempt.grant))));
      for (const [index, reply] of replies.entries()) {
        const key = tries[index]!.item.key;
        if (reply.status !== 200) {
          // Never told "this failed for good" about a payment that may have been made.
          assert.ok(!['validation', 'not_found', 'forbidden'].includes(reply.json?.error?.kind), `${key}: ${JSON.stringify(reply.json)}`);
          continue;
        }
        if (answered.has(key)) assert.equal(reply.json.id, answered.get(key), `${key}: two different payments were answered for one key`);
        answered.set(key, reply.json.id as string);
      }
    }
    provider.plan = null;
    assert.equal(answered.size, wanted.length, 'every payment was answered in the end');
    const made = providerPayments(h, company);
    for (const item of wanted) {
      const mine = made.filter((row) => row.key === item.key);
      assert.equal(mine.length, 1, `${item.key}: at the provider ${mine.length} times`);
      assert.equal(mine[0]!.id, answered.get(item.key));
    }
    assert.equal(made.length, wanted.length);
    const total = wanted.reduce((sum, item) => sum.plus(item.body.amount), new Big(0));
    assert.equal(await balanceOf(h, creator, company.currency), new Big(before).minus(total).toFixed(2));
    assertAuditIntact(h, 'after direct payments in trouble');
  });

  test(on('the provider fails while an approval is checking the payee and the balance: nothing is recorded, and the same approval works afterwards'), async () => {
    s = await stressHarness();
    h = s.h;
    const { creator, approvers } = await team(h, company, 1, { admin: false });
    const provider = faultyOf(s, company);
    for (const outcome of ['http_500', 'no_answer', 'timeout_unapplied'] as const) {
      const { id } = await createPayment(h, company, creator);
      // Every read fails, from the Nth on, for each N that an approval makes.
      for (let from = 1; from <= 6; from += 1) {
        let reads = 0;
        provider.plan = (request) => (request.method === 'GET' && (reads += 1) >= from ? { outcome, delayTurns: 1 } : null);
        const reply = await approve(approvers[0]!, id);
        provider.plan = null;
        const stored = await record(id);
        if (reply.status === 200) {
          // It got past every read the APPROVAL makes. Either it was sent, or the failure hit the sending itself and
          // the payment is "being checked" (and the next sweep sends it, once).
          assert.deepEqual([stored.status, reply.json.status], stored.status === 'sent' ? ['sent', 'processing'] : ['sending', 'unknown'], `${outcome} from read ${from}`);
          h.clock.advance(31_000);
          await h.held.sweep();
          assert.equal((await record(id)).status, 'sent', `${outcome} from read ${from}`);
          break;
        }
        assert.ok(reply.status >= 500 || reply.status === 429, `${outcome} from read ${from}: ${reply.status} ${JSON.stringify(reply.json)}`);
        assert.deepEqual([stored.status, stored.approvals.length, stored.sendKey], ['awaiting_approval', 0, null], `${outcome} from read ${from}: nothing recorded`);
      }
      if ((await record(id)).status !== 'sent') {
        const reply = await approve(approvers[0]!, id);
        assert.deepEqual([reply.status, reply.json.status], [200, 'processing'], outcome);
      }
      const sendKey = (await record(id)).sendKey;
      assert.equal(providerPayments(h, company).filter((row) => row.key === sendKey).length, 1);
    }
  });

  test(on('the server stops with sends in flight (answer never comes; crash before the provider is asked; answer lost) and starts again on the same database: each is sent exactly once'), async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'gc-stress-restart-'));
    folders.push(folder);
    const databasePath = path.join(folder, 'data.sqlite');
    let crashBeforeSend = new Set<string>();
    s = await stressHarness({}, { databasePath, beforeSend: (payment) => void (crashBeforeSend.has(payment.id) && dies()) });
    h = s.h;
    const { admin, creator, approvers } = await team(h, company, 1);
    const provider = faultyOf(s, company);
    const before = await balanceOf(h, admin, company.currency);
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) ids.push((await createPayment(h, company, creator, { amount: `${60 + index}.25` })).id);
    const waiting = (await createPayment(h, company, creator, { amount: '777.77' })).id;
    // Four ways to be caught by the stop, five payments each.
    const fate = (index: number) => (['hang_applied', 'hang_unapplied', 'crash_before_send', 'lost_response'] as const)[index % 4]!;
    crashBeforeSend = new Set(ids.filter((_, index) => fate(index) === 'crash_before_send'));
    const order: string[] = [];
    provider.plan = (request) => {
      if (!isPaymentCreate(request)) return null;
      const next = order.shift();
      return next === 'hang_applied' || next === 'hang_unapplied' || next === 'lost_response' ? { outcome: next, delayTurns: 1 } : null;
    };
    const grants: string[] = [];
    for (const id of ids) grants.push(await decisionGrant(h, approvers[0]!, 'approve', id));
    // One at a time up to the point where each is caught, so that each meets the fate meant for it; the hanging ones are not awaited.
    const inFlight: Promise<unknown>[] = [];
    for (const [index, id] of ids.entries()) {
      if (fate(index) !== 'crash_before_send') order.push(fate(index));
      const request = sendDecision(h, approvers[0]!, 'approve', id, grants[index]!);
      inFlight.push(request.catch(() => null));
      if (fate(index).startsWith('hang')) {
        for (let waited = 0; waited < 200 && (await record(id)).attempts?.length !== 1; waited += 1) await afterTurns(1, () => null);
        // Time for the request to reach the provider and hang there.
        await afterTurns(6, () => null);
      } else await request;
    }
    const left = await Promise.all(ids.map((id) => record(id)));
    assert.deepEqual([...new Set(left.map((item) => item.status))], ['sending'], 'every one of them is marked as being sent, on disk');
    assert.equal(providerPayments(h, company).length, 10, 'the provider made the ones whose request reached it (answer lost, or never read)');

    // THE STOP. Nothing is waited for. A new server on the same database file, talking to the same provider.
    const providers = { a: s.a, b: s.b };
    const clock = h.clock;
    await h.close();
    crashBeforeSend = new Set();
    provider.plan = null;
    s = await stressHarness({}, { databasePath, providers, clock });
    h = s.h;
    assert.equal(h.stores.verifyAudit().ok, true);
    // Before anything is settled, each is VISIBLE as approved and not yet confirmed: not waiting, not failed, not cancelled.
    for (const id of ids.slice(0, 4)) assert.ok(!['cancelled', 'failed', 'awaiting_approval'].includes((await shown(creator, id)).status), id);
    // What the server does at start-up, with people already asking (twice each, at once) about their payments.
    h.clock.advance(1_000);
    const again: { id: string; grant: string }[] = [];
    for (const id of ids.slice(0, 8)) for (let twice = 0; twice < 2; twice += 1) again.push({ id, grant: await decisionGrant(h, approvers[0]!, 'approve', id) });
    await Promise.all([h.held.sweep({ all: true }), ...again.map((item, index) => afterTurns(index % 4, () => sendDecision(h, approvers[0]!, 'approve', item.id, item.grant)))]);
    await reconcile(company, ids.map((id) => ({ who: approvers[0]!, id })));
    const made = providerPayments(h, company);
    for (const [index, id] of ids.entries()) {
      const stored = await record(id);
      assert.equal(stored.status, 'sent', `${fate(index)}: ${stored.status} ${JSON.stringify(stored.attempts)}`);
      assert.equal(made.filter((row) => row.key === stored.sendKey).length, 1, `${fate(index)}: at the provider once`);
    }
    assert.equal(made.length, 20);
    assert.equal((await record(waiting)).status, 'awaiting_approval', 'a payment nobody approved is still waiting');
    assert.equal(await balanceOf(h, admin, company.currency), new Big(before).minus(ids.reduce((sum, _, index) => sum.plus(`${60 + index}.25`), new Big(0))).toFixed(2));
    // And the one that was waiting can still be approved, once.
    const late = await approve(approvers[0]!, waiting);
    assert.deepEqual([late.status, late.json.status], [200, 'processing']);
    assert.equal(providerPayments(h, company).length, 21);
    assertAuditIntact(h, 'after the restart');
    // The requests of the server that stopped are let go at last (they belong to a process that no longer exists).
    for (const release of provider.hung.splice(0)) release();
    await Promise.all(inFlight);
    assert.equal(providerPayments(h, company).length, 21);
  });
}
