/**
 * STRESS, AREA 4: THE OPS CONSOLE under simultaneous staff.
 *
 * Invariants: a signed confirmation is carried out once however often it is submitted; of several decisions on
 * one approval request one wins and the action happens at most once; of several margin changes started from the
 * same margin one wins and the rest are told it changed; staff role changes never leave the console without an
 * active ops admin, and a member of staff who has been disabled does nothing more.
 *
 * `latency` / `inline` are the two store modes described in support/stress.ts.
 */
import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';

import { AMIRA, confirmTokenOf, OPS_PASSWORD, type Harness } from './helpers';
import { afterTurns, assertAuditIntact, busyWhile, staff, stressHarness, tick, type Staff, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
/** True while the test that is running uses the console that several tests share (closed once, at the end). */
let keep = false;
afterEach(async () => {
  if (!keep) await h?.close();
  keep = false;
});
const MODES = [
  { name: 'latency', storeLatency: true },
  { name: 'inline', storeLatency: false },
] as const;
const audit = async (action: string) => (await h.stores.audit.query({ action, limit: 100_000 })).filter((entry) => entry.action === action);
const admins = async (): Promise<string[]> => (await h.stores.ops.users.list()).filter((user) => user.role === 'ops_admin' && user.activatedAt !== null && !user.disabledAt).map((user) => user.email);

/** Presses the button and reads the confirmation page. Returns the fields that pressing Confirm would send. */
async function ready(who: Staff, url: string, form: Record<string, string> = {}): Promise<Record<string, string>> {
  const page = await who.browser.post(url, form);
  const token = confirmTokenOf(page.body);
  assert.ok(page.status === 200 && token, `${url}: no confirmation page (${page.status}): ${page.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`);
  return { ...form, _confirm: token, ...(/name="password"/.test(page.body) ? { password: OPS_PASSWORD } : {}) };
}
const confirm = (who: Staff, url: string, fields: Record<string, string>) => who.browser.post(url, fields);
const said = (reply: { status: number; body: string }): string => `${reply.status} ${/class="error"[^>]*>([^<]*)</.exec(reply.body)?.[1] ?? ''}`.trim();

for (const mode of MODES) {
  const on = (name: string) => `stress ops (${mode.name}): ${name}`;
  const begin = async (fourEyes: boolean, people: [string, 'ops_admin' | 'ops'][], overrides: Parameters<typeof stressHarness>[0] = {}): Promise<Staff[]> => {
    s = await stressHarness({ fourEyes, ...overrides }, { storeLatency: mode.storeLatency });
    h = s.h;
    const list: Staff[] = [];
    for (const [name, role] of people) list.push(await staff(h, `${name}@globalconnect.example`, role));
    return list;
  };

  // --- THE FAULTS FIRST ---------------------------------------------------------------------------------------

  /**
   * FAULT O1 (see STRESS-REPORT.md). "The last active ops admin cannot be removed" is checked
   * (`assertStaffRemovalAllowed`) and then acted on in a separate store operation. Two ops admins who remove each
   * other at the same moment each see the other still in place, and both removals go through: nobody is left who
   * can manage staff, companies or (in two-person mode) approve anything. Only where a store operation yields:
   * the `inline` twin of each test held even before the fix.
   */
  for (const how of ['demote', 'disable'] as const) {
    test(
      on(`${mode.storeLatency ? 'FAULT O1: ' : ''}the only two ops admins ${how} each other at the same moment: an active ops admin is always left`),
      async () => {
        const failures: string[] = [];
        for (const offset of mode.storeLatency ? [2, 1, 3] : [2]) {
          // (One proxy in front of the server, so that a request can arrive from another network: see below.)
          const [ada, bo] = (await begin(false, [['ada', 'ops_admin'], ['bo', 'ops_admin']], { trustProxy: 1 })) as [Staff, Staff];
          const moves: [Staff, string, Record<string, string>][] = [];
          for (const [who, whom] of [[ada, bo], [bo, ada]] as const) {
            const url = how === 'demote' ? `/ops/staff/${whom.id}/role` : `/ops/staff/${whom.id}/disable`;
            moves.push([who, url, await ready(who, url, how === 'demote' ? { role: 'ops' } : {})]);
          }
          // Staff passwords are checked one at a time, so the second request runs a fixed step behind the first. Two
          // things, both ordinary, close that gap here: the server is busy (each turn of the event loop takes real
          // time, so the second password check is done by the time the first request moves on), and the first
          // request comes from a network its sender has not signed in from before (one more counter to clear).
          ada.browser.headers = { 'x-forwarded-for': '203.0.113.9' };
          const replies = await busyWhile(60, () => Promise.all(moves.map(([who, url, fields], index) => afterTurns(index * offset, () => confirm(who, url, fields)))));
          const left = await admins();
          if (left.length === 0) failures.push(`offset ${offset}: ${JSON.stringify(replies.map(said))}: no active ops admin is left`);
          await h.close();
          if (failures.length > 0) break;
        }
        assert.deepEqual(failures, []);
      },
    );
  }

  /**
   * FAULT O2 (see STRESS-REPORT.md). A request is checked against the staff session when it ARRIVES. A member of
   * staff who is disabled (and signed out) while their confirmed action is still being worked on (the password
   * check alone takes real time) still has the action carried out, in their name, after they were disabled.
   * Reproduces in both store modes.
   */
  test(on('FAULT O2: a member of staff disabled while their confirmed action is in flight does not get it carried out'), async () => {
    const carried: string[] = [];
    for (const delay of [3]) {
      let lastUpdate = 0;
      s = await stressHarness({ fourEyes: false }, { storeLatency: mode.storeLatency, storeHook: (operation) => void (operation === 'update' && (lastUpdate = tick())) });
      h = s.h;
      const bo = await staff(h, 'bo@globalconnect.example', 'ops_admin');
      const cy = await staff(h, 'cy@globalconnect.example', 'ops_admin');
      await staff(h, 'ada@globalconnect.example', 'ops_admin');
      const url = `/ops/staff/${cy.id}/role`;
      const fields = await ready(bo, url, { role: 'ops' });
      // Bo presses Confirm; `delay` turns later Bo is disabled and signed out (as a colleague or the break-glass command would).
      const pending = confirm(bo, url, fields);
      let disabledAt = 0;
      await afterTurns(delay, async () => {
        await h.stores.ops.users.update(bo.id, (current) => ({ ...current, disabledAt: h.clock.now }));
        await h.opsAuth.revokeAllSessions(bo.id);
        disabledAt = tick();
      });
      const reply = await pending;
      const role = (await h.stores.ops.users.get(cy.id))!.role;
      // Carried out AFTER Bo was disabled: Cy's role was written later than the disabling finished.
      if (role === 'ops' && (!mode.storeLatency || lastUpdate > disabledAt)) carried.push(`disabled ${delay} turns after Confirm: answered ${said(reply)}, and Cy is now ${role}`);
      await h.close();
    }
    assert.deepEqual(carried, []);
  });

  // --- WHAT HELD ----------------------------------------------------------------------------------------------

  // The four tests that follow are races between store operations: they run where store operations yield.
  const raced = mode.storeLatency ? test : () => {};
  // Three of them use the same single-person console and the same five members of staff, set up once.
  let console_: Promise<{ s: Stress; people: Staff[] }> | null = null;
  const sameConsole = async (): Promise<Staff[]> => {
    console_ ??= (async () => {
      const people = await begin(false, [['ada', 'ops_admin'], ['bo', 'ops_admin'], ['cy', 'ops'], ['di', 'ops'], ['flo', 'ops']]);
      return { s, people };
    })();
    const made = await console_;
    s = made.s;
    h = s.h;
    keep = true;
    return made.people;
  };
  if (mode.storeLatency) after(async () => void (await (await console_)?.s.h.close()));

  raced(on('one signed confirmation submitted 12 times at once is carried out once (an email, a new member of staff)'), async () => {
    const [ada] = (await sameConsole()) as [Staff];
    // 1. An activation link for a client: one email, however often Confirm arrives.
    const link = `/ops/users/usr_amira/activation-link`;
    const fields = await ready(ada, link);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, index) => afterTurns(index % 4, () => confirm(ada, link, fields))));
    assert.equal(replies.filter((reply) => reply.status === 303).length, 1, JSON.stringify(replies.map(said)));
    // (This action asks for the password since the review: of twelve password checks at once, some are turned away as
    // too many at once (429) before they reach the confirmation; the rest find it used (409). None is carried out.)
    assert.ok(replies.every((reply) => [303, 409, 429].includes(reply.status)), JSON.stringify(replies.map(said)));
    await h.mail.pump();
    assert.equal(h.outbox.sent.filter((message) => message.to === AMIRA && /\/activate#code=/.test(message.text)).length, 1, 'one activation email');
    assert.equal((await audit('ops.client.activation_link')).filter((entry) => entry.outcome === 'success').length, 1);
    // 2. With the password asked for (a new member of staff): one account, one email.
    const invite = { email: 'newcomer@globalconnect.example', name: 'New Comer', role: 'ops' };
    const withPassword = await ready(ada, '/ops/staff', invite);
    assert.equal(withPassword.password, OPS_PASSWORD);
    const invited = await Promise.all(Array.from({ length: 12 }, (_, index) => afterTurns(index % 4, () => confirm(ada, '/ops/staff', withPassword))));
    assert.equal(invited.filter((reply) => reply.status === 303).length, 1, JSON.stringify(invited.map(said)));
    assert.equal((await h.stores.ops.users.list()).filter((user) => user.email === invite.email).length, 1);
    await h.mail.pump();
    assert.equal(h.outbox.sent.filter((message) => message.to === invite.email).length, 1);
    // A confirmation cannot be used for anything but what it was shown for.
    const other = await ready(ada, '/ops/staff', { ...invite, email: 'second@globalconnect.example' });
    const bent = await confirm(ada, '/ops/staff', { ...other, email: 'third@globalconnect.example' });
    assert.equal(bent.status, 409);
    assert.equal((await h.stores.ops.users.list()).filter((user) => /second|third/.test(user.email)).length, 0);
    assertAuditIntact(h, 'after confirmations at once');
  });

  raced(on('four members of staff change one company’s margin at once from the same starting margin: one wins, the others are told it changed, and the record is a chain'), async () => {
    const people = (await sameConsole()).slice(0, 4);
    const url = '/ops/companies/co_northfield/margin';
    let changes = 0;
    for (const [round, offset] of [0, 1, 2, 3, 5, 8].entries()) {
      const wanted = people.map((_, index) => 30 + round * 10 + index);
      const fields: Record<string, string>[] = [];
      for (const [index, who] of people.entries()) fields.push(await ready(who, url, { defaultPercent: (wanted[index]! / 100).toFixed(2) }));
      const replies = await Promise.all(people.map((who, index) => afterTurns(index * offset, () => confirm(who, url, fields[index]!))));
      const won = replies.map((reply, index) => (reply.status === 303 ? index : -1)).filter((index) => index >= 0);
      const where = `round ${round}: ${JSON.stringify(replies.map(said))}`;
      assert.equal(won.length, 1, where);
      assert.deepEqual([...new Set(replies.filter((reply) => reply.status !== 303).map((reply) => reply.status))], [409], where);
      const stored = await h.stores.margins.get('co_northfield');
      assert.deepEqual([stored?.defaultBps, stored?.updatedBy], [wanted[won[0]!], people[won[0]!]!.email], where);
      changes += 1;
    }
    // On record: one entry per change, each starting from where the one before ended.
    const entries = (await audit('ops.margin.changed')).reverse();
    assert.equal(entries.length, changes);
    for (const [index, entry] of entries.entries()) if (index > 0) assert.equal(entry.detail.from, entries[index - 1]!.detail.to, `change ${index} starts where change ${index - 1} ended`);
    assert.equal((await h.rates.marginOf('co_northfield')).config.defaultBps, (await h.stores.margins.get('co_northfield'))?.defaultBps);
    assertAuditIntact(h, 'after margin changes at once');
  });

  raced(on('four ops admins change a fifth person’s role at once, back and forth: every round one change is accepted and the stored role is the one asked for'), async () => {
    const people = await sameConsole();
    // (Ada and Bo are ops admins; they make Cy and Di ops admins first, so that four people can then act at once.)
    for (const [index, who] of [people[2]!, people[3]!].entries()) assert.equal((await people[index]!.act(`/ops/staff/${who.id}/role`, { role: 'ops_admin' })).status, 303);
    const flo = people[4]!;
    const url = `/ops/staff/${flo.id}/role`;
    for (const offset of [0, 1, 4]) {
      const from = (await h.stores.ops.users.get(flo.id))!.role;
      const to = from === 'ops' ? 'ops_admin' : 'ops';
      const fields: Record<string, string>[] = [];
      for (const who of people.slice(0, 4)) fields.push(await ready(who, url, { role: to }));
      const replies = await Promise.all(people.slice(0, 4).map((who, index) => afterTurns(index * offset, () => confirm(who, url, fields[index]!))));
      assert.ok(replies.some((reply) => reply.status === 303), JSON.stringify(replies.map(said)));
      assert.equal((await h.stores.ops.users.get(flo.id))!.role, to);
    }
    assert.ok((await audit('ops.staff.role')).filter((entry) => entry.outcome === 'success').length >= 5);
    assert.ok((await admins()).length >= 4);
    assertAuditIntact(h, 'after role changes at once');
  });

  raced(on('two-person mode: one confirmation x10 makes one request; four people deciding it at once give one decision, and the change happens at most once'), async () => {
    const [ada, bo, cy, di] = (await begin(true, [['ada', 'ops_admin'], ['bo', 'ops_admin'], ['cy', 'ops_admin'], ['di', 'ops_admin']])) as [Staff, Staff, Staff, Staff];
    const url = '/ops/companies/co_northfield/margin';
    const outcomes = new Map<string, number>();
    for (const [round, offset] of [0, 1, 2, 4, 7, 11].entries()) {
      const percent = `0.${60 + round}`;
      const fields = await ready(ada, url, { defaultPercent: percent });
      const asked = await Promise.all(Array.from({ length: 10 }, (_, index) => afterTurns(index % 3, () => confirm(ada, url, fields))));
      assert.equal(asked.filter((reply) => reply.status === 303).length, 1, JSON.stringify(asked.map(said)));
      const pending = await h.stores.ops.approvals.list({ status: 'pending' });
      assert.equal(pending.length, 1, 'one request');
      const id = pending[0]!.id;
      // Bo and Cy approve, Di rejects, Ada cancels her own request: all at once, in an order that rotates.
      const moves: [Staff, string, Record<string, string>][] = [
        [bo, `/ops/approvals/${id}/approve`, await ready(bo, `/ops/approvals/${id}/approve`)],
        [di, `/ops/approvals/${id}/reject`, await ready(di, `/ops/approvals/${id}/reject`, { reason: 'not now' })],
        [cy, `/ops/approvals/${id}/approve`, await ready(cy, `/ops/approvals/${id}/approve`)],
        [ada, `/ops/approvals/${id}/cancel`, await ready(ada, `/ops/approvals/${id}/cancel`)],
      ];
      const rotated = moves.map((_, index) => moves[(index + round) % moves.length]!);
      const replies = await Promise.all(rotated.map(([who, to, form], index) => afterTurns(index * offset, () => confirm(who, to, form))));
      const where = `round ${round}: ${JSON.stringify(rotated.map(([who, to], index) => `${who.email.split('@')[0]} ${to.split('/').at(-1)}: ${said(replies[index]!)}`))}`;
      const stored = await h.stores.ops.approvals.get(id);
      assert.ok(['approved', 'rejected', 'cancelled'].includes(stored?.status ?? ''), `${where}: stored ${stored?.status}`);
      outcomes.set(stored!.status, (outcomes.get(stored!.status) ?? 0) + 1);
      assert.equal(replies.filter((reply) => reply.status === 303).length, 1, `${where}: exactly one decision was accepted`);
      const winner = rotated[replies.findIndex((reply) => reply.status === 303)]!;
      assert.equal(winner[1].split('/').at(-1), stored!.status === 'approved' ? 'approve' : stored!.status === 'rejected' ? 'reject' : 'cancel', where);
      assert.equal(stored!.decidedBy?.email, winner[0].email, where);
      const margin = await h.stores.margins.get('co_northfield');
      assert.equal(margin?.defaultBps === 60 + round, stored!.status === 'approved', `${where}: the margin is ${margin?.defaultBps}`);
    }
    assert.equal((await audit('ops.margin.changed')).length, outcomes.get('approved') ?? 0, 'one change on record per approved request');
    assert.equal((await audit('ops.approval.approve')).filter((entry) => entry.outcome === 'success').length, outcomes.get('approved') ?? 0);
    assert.ok(outcomes.size >= 2, `more than one ending was reached: ${JSON.stringify([...outcomes])}`);
    assertAuditIntact(h, 'after decisions at once');
  });
}
