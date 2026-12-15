/**
 * STRESS, AREA 6: THE MAIL OUTBOX.
 *
 * Invariant: however many requests queue a message at once, however often the queue is pumped while a slow or
 * failing mail server is still being talked to, and however often a send has to be retried, the mail server
 * ACCEPTS each message at most once, and nothing that can be sent is left unsent.
 * (The one documented exception, a crash between the mail server accepting a message and that being recorded,
 * is not a concurrency matter and is not tested here.)
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import type { Harness } from './helpers';
import { MailQueue } from '../src/mail/queue';
import { mailOf } from '../src/mail/templates';
import type { MailMessage, Mailer } from '../src/mailer';
import type { MailRecord, Table } from '../src/store/types';
import { afterTurns, assertAuditIntact, bodyOf, createGrant, decisionGrant, newKey, NORTHFIELD, sendCreate, sendDecision, stressHarness, team, turn, turns, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** The outbox table with every operation taking a turn of the event loop (as support/stress.ts explains; the harness does not do this for the outbox). */
function yielding<T extends object>(table: T): T {
  return new Proxy(table, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        await turn();
        return (value as (...inner: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
/** A mail server that takes its time and sometimes refuses: it records every message it ACCEPTED. */
class FlakyMailServer implements Mailer {
  accepted: MailMessage[] = [];
  attempts = 0;
  inFlight = new Map<string, number>();
  overlapping: string[] = [];
  constructor(private readonly behave: (attempt: number, message: MailMessage) => { turns: number; fail?: boolean }) {}
  async send(message: MailMessage): Promise<void> {
    this.attempts += 1;
    const id = message.messageId ?? '';
    // The same message being handed over twice at the same moment is the thing that must never happen.
    if ((this.inFlight.get(id) ?? 0) > 0) this.overlapping.push(id);
    this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
    const { turns: wait, fail } = this.behave(this.attempts, message);
    try {
      await turns(wait);
      if (fail) throw Object.assign(new Error('connection lost'), { code: 'ECONNECTION' });
      this.accepted.push(message);
    } finally {
      this.inFlight.set(id, (this.inFlight.get(id) ?? 1) - 1);
    }
  }
}
function queueOn(server: Mailer): MailQueue {
  return new MailQueue({ table: yielding(h.stores.mail) as Table<MailRecord>, audit: h.stores.audit, transport: server, now: () => h.clock.now, links: [h.config.appUrl, h.config.opsUrl], domain: 'stress.invalid', perRecipientPerHour: 100_000, globalPerHour: 100_000, delivery: 'background' });
}
const notice = (index: number) => mailOf({ to: `person${index}@client.example`, template: 'security.notice', data: { name: `Person ${index}`, audience: 'client', kind: 'password_changed', at: h.clock.now }, key: `stress:${index}`, category: 'security' });
const countsById = (messages: MailMessage[]): number[] => [...messages.reduce((map, message) => map.set(message.messageId ?? '', (map.get(message.messageId ?? '') ?? 0) + 1), new Map<string, number>()).values()];

test('stress mail: 150 messages each queued 4 times at once, the queue pumped 200 times while a slow, failing mail server works: each is accepted exactly once', async () => {
  s = await stressHarness();
  h = s.h;
  // Every third attempt fails; every attempt takes between 0 and 6 turns.
  const server = new FlakyMailServer((attempt) => ({ turns: attempt % 7, fail: attempt % 3 === 0 }));
  const queue = queueOn(server);
  const deliveries = await Promise.all([
    ...Array.from({ length: 600 }, (_, index) => afterTurns(index % 17, () => queue.enqueue(notice(index % 150)))),
    ...Array.from({ length: 200 }, (_, index) => afterTurns(index % 29, () => queue.pump().then(() => null))),
  ]);
  assert.equal(deliveries.filter((item) => item && !item.duplicate).length, 150, 'each key was queued by exactly one of its four requests');
  // Failed attempts wait for their retry time: the clock moves on and the queue is pumped (three times at once) until nothing is left.
  for (let round = 0; round < 12; round += 1) {
    await Promise.all([queue.pump(), afterTurns(2, () => queue.pump()), afterTurns(5, () => queue.pump())]);
    if ((await h.stores.mail.count({ status: 'queued' })) + (await h.stores.mail.count({ status: 'sending' })) === 0) break;
    h.clock.advance(61 * 60_000);
  }
  assert.deepEqual(server.overlapping, [], 'no message was handed to the mail server twice at the same moment');
  assert.deepEqual([...new Set(countsById(server.accepted))], [1], 'no message was accepted twice');
  assert.equal(server.accepted.length, 150, 'and every message was accepted');
  assert.ok(server.attempts > 150, 'some attempts failed and were retried');
  const rows = await h.stores.mail.list();
  assert.deepEqual([rows.filter((row) => row.status === 'sent').length, rows.filter((row) => row.status !== 'sent').length], [150, 0]);
  assert.ok(rows.every((row) => row.body === null), 'bodies are erased once sent');
  assertAuditIntact(h, 'after the mail flood');
});

test('stress mail: a mail server that never succeeds, pumped by many at once across every retry: each message is tried exactly six times, then failed and on record once', async () => {
  s = await stressHarness();
  h = s.h;
  const server = new FlakyMailServer((attempt) => ({ turns: attempt % 4, fail: true }));
  const queue = queueOn(server);
  await Promise.all(Array.from({ length: 40 }, (_, index) => queue.enqueue(notice(index))));
  for (let round = 0; round < 10; round += 1) {
    await Promise.all(Array.from({ length: 8 }, (_, index) => afterTurns(index, () => queue.pump())));
    h.clock.advance(3 * 60 * 60_000 + 1);
  }
  const rows = await h.stores.mail.list();
  assert.deepEqual([...new Set(rows.map((row) => `${row.status}:${row.attempts}`))], ['failed:6']);
  assert.equal(server.attempts, 240);
  assert.equal(server.accepted.length, 0);
  assert.equal((await h.stores.audit.query({ action: 'system.mail.failed', limit: 1000 })).length, 40, 'each failure is on record once');
  assert.deepEqual(server.overlapping, []);
});

test('stress mail: through the server: 12 payments created at once and approved at once, notifications scanned alongside: each person gets each email once', async () => {
  s = await stressHarness();
  h = s.h;
  const sent: MailMessage[] = [];
  // The console outbox keeps only the last 200 messages: every message it is given is kept here, and it is made slow.
  const original = h.outbox.send.bind(h.outbox);
  h.outbox.send = async (message) => {
    sent.push(message);
    await turns(sent.length % 3);
    return original(message);
  };
  const { creator, approvers, admin } = await team(h, NORTHFIELD, 2);
  const start = sent.length;
  const wanted: { key: string; body: ReturnType<typeof bodyOf>; grant: string }[] = [];
  for (let index = 0; index < 12; index += 1) {
    const key = newKey('mail');
    const body = bodyOf(NORTHFIELD, { amount: `${300 + index}.11` });
    wanted.push({ key, body, grant: await createGrant(h, creator, body, key) });
  }
  const created = await Promise.all([
    ...wanted.map((item, index) => afterTurns(index % 4, () => sendCreate(h, creator, item.body, item.key, item.grant))),
    // ...while the periodic scan also runs, several times over.
    ...Array.from({ length: 10 }, (_, index) => afterTurns(index * 2, async () => ({ status: 0, json: await h.paymentNotes.scan() as any }))),
  ]);
  const ids = created.slice(0, 12).map((reply) => reply.json.id as string);
  assert.equal(ids.filter(Boolean).length, 12);
  await Promise.all([h.paymentNotes.scan(), h.paymentNotes.scan(NORTHFIELD.id), h.mail.pump()]);
  const about = (messages: MailMessage[], amount: string) => messages.filter((message) => message.text.includes(amount));
  // Everyone who can approve (the two approvers and the admin) is told of each payment once; the creator is not.
  for (let index = 0; index < 12; index += 1) {
    const mails = about(sent.slice(start), `${300 + index}.11`).filter((message) => /waiting for your approval/.test(message.subject + message.text));
    assert.deepEqual(mails.map((message) => message.to).sort(), [approvers[0]!.email, approvers[1]!.email, admin.email].sort(), `payment ${index}: ${JSON.stringify(mails.map((message) => message.to))}`);
  }
  // Approved by both approvers at once (one is needed): the creator is told once per payment that it went.
  const mark = sent.length;
  const decisions: { id: string; who: (typeof approvers)[number]; grant: string }[] = [];
  for (const id of ids) for (const who of approvers) decisions.push({ id, who, grant: await decisionGrant(h, who, 'approve', id) });
  await Promise.all(decisions.map((item, index) => afterTurns(index % 5, () => sendDecision(h, item.who, 'approve', item.id, item.grant))));
  await Promise.all([h.paymentNotes.scan(), h.paymentNotes.scan(), h.mail.pump()]);
  for (let index = 0; index < 12; index += 1) {
    const mails = about(sent.slice(mark), `${300 + index}.11`);
    const where = `payment ${index} after approval: ${JSON.stringify(mails.map((message) => [message.to, message.text.split('\n').find((line) => /payment of/.test(line))]))}`;
    // Only the creator is written to. "It was sent" arrives exactly once; "it was approved and is being sent" (a
    // different notification, made when a scan sees the payment between approval and the provider's answer) at most once.
    assert.deepEqual([...new Set(mails.map((message) => message.to))], [creator.email], where);
    assert.equal(mails.filter((message) => /has been sent for processing/.test(message.text)).length, 1, where);
    assert.ok(mails.filter((message) => !/has been sent for processing/.test(message.text)).length <= 1, where);
    assert.equal(new Set(mails.map((message) => message.text)).size, mails.length, where);
  }
  assert.deepEqual([...new Set(countsById(sent))], [1], 'no message id was sent twice');
  assert.equal((await h.stores.mail.list()).filter((row) => row.status !== 'sent').length, 0, 'nothing is left in the outbox');
});
