/**
 * STRESS, AREA 5: THE AUDIT LOG under heavy simultaneous writing.
 *
 * Invariant: the hash chain verifies, with no gap (sequence numbers run 1..N across the archive and the live
 * table, and the signed count is N) and no fork (every entry's previous-hash is the hash of the entry before it),
 * while entries are being moved to the archive, while transactions that carry audit entries are rolled back, and
 * across a restart.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import type { Harness } from './helpers';
import { afterTurns, bodyOf, createGrant, decisionGrant, newKey, NORTHFIELD, reasonOf, sendCreate, sendDecision, signIn, stressHarness, team, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
const folders: string[] = [];
afterEach(async () => {
  await h?.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Every entry, archived and live, in order: checked here independently of the server's own `verify`. Returns how many there are. */
function assertChain(where: string): number {
  const rows = h.stores.db.all<{ seq: number; prev_hash: string; hash: string; place: string }>("SELECT seq, prev_hash, hash, 'archive' AS place FROM audit_archive UNION ALL SELECT seq, prev_hash, hash, 'live' AS place FROM audit_log ORDER BY seq");
  for (const [index, row] of rows.entries()) {
    assert.equal(row.seq, index + 1, `${where}: sequence numbers have no gap and no repeat (entry ${index + 1} has seq ${row.seq})`);
    if (index > 0) assert.equal(row.prev_hash, rows[index - 1]!.hash, `${where}: entry ${row.seq} follows entry ${row.seq - 1} (no fork)`);
  }
  assert.equal(new Set(rows.map((row) => row.hash)).size, rows.length, `${where}: no two entries share a hash`);
  // Archived entries are all older than live ones.
  const firstLive = rows.findIndex((row) => row.place === 'live');
  assert.ok(firstLive === -1 || rows.slice(firstLive).every((row) => row.place === 'live'), `${where}: the archive is a prefix of the log`);
  const verified = h.stores.verifyAudit();
  assert.deepEqual([verified.ok, verified.problem, verified.entries, verified.archived], [true, null, rows.length, rows.filter((row) => row.place === 'archive').length], `${where}: ${JSON.stringify(verified)}`);
  return rows.length;
}
const entry = (index: number, action = 'stress.audit.flood') => ({
  at: h.clock.now,
  actor: { type: 'client' as const, id: `usr_${index % 17}`, label: `person${index % 17}@client.example` },
  target: null,
  action,
  outcome: (index % 3 === 0 ? 'failure' : 'success') as 'success' | 'failure',
  source: `198.51.100.${index % 250}`,
  detail: { n: String(index), text: 'é“quoted”\n\tline'.repeat(index % 5) },
});

test('stress audit: 4,000 entries written at once while the log is archived every 60 entries: one chain, nothing missing, checkpoints hold', async () => {
  s = await stressHarness({}, { audit: { liveLimit: 60 } });
  h = s.h;
  const before = assertChain('start');
  const checkpoint = h.stores.audit.checkpoint(h.clock.now);
  let checked = 0;
  await Promise.all(
    Array.from({ length: 4000 }, (_, index) =>
      afterTurns(index % 23, async () => {
        await h.stores.audit.append(entry(index));
        // The chain is checked WHILE the others are still writing.
        if (index % 500 === 499) checked += assertChain(`after append ${index + 1}`) > 0 ? 1 : 0;
      }),
    ),
  );
  assert.equal(checked, 8);
  assert.equal(assertChain('after the flood'), before + 4000);
  assert.ok(h.stores.audit.counts().archived > 3000, 'most of it was moved to the archive on the way');
  assert.ok(h.stores.audit.counts().live <= 60);
  assert.equal(h.stores.verifyAudit(checkpoint).ok, true, 'the log still contains the checkpoint taken before');
  // Every entry is there, once.
  const numbers = (await h.stores.audit.query({ action: 'stress.audit.flood', limit: 100_000 })).map((item) => Number(item.detail.n));
  assert.equal(numbers.length, 4000);
  assert.equal(new Set(numbers).size, 4000);
});

test('stress audit: transactions that carry audit entries and are rolled back, interleaved with ones that commit: the state and the log agree', async () => {
  s = await stressHarness({}, { audit: { liveLimit: 50 } });
  h = s.h;
  const before = assertChain('start');
  let committed = 0;
  let rolledBack = 0;
  await Promise.all(
    Array.from({ length: 600 }, (_, index) =>
      afterTurns(index % 11, async () => {
        const company = `co_stress_${index % 7}`;
        try {
          await h.stores.margins.mutate(
            company,
            (current) => ({ companyId: company, defaultBps: (current?.defaultBps ?? 0) + 1, forwardBps: null, overrides: [], tiers: [], tierCurrency: 'GBP', updatedAt: h.clock.now, updatedBy: 'stress', approvedBy: null }),
            (saved) => {
              // Two entries per change; every fifth change fails after the first of its entries was written.
              if (index % 5 === 4) return [entry(index, 'stress.audit.change'), null as never];
              return [entry(index, 'stress.audit.change'), { ...entry(index, 'stress.audit.change'), detail: { n: String(index), bps: String(saved?.defaultBps) } }];
            },
          );
          committed += 1;
        } catch {
          rolledBack += 1;
        }
        await h.stores.audit.append(entry(index));
      }),
    ),
  );
  assert.deepEqual([committed, rolledBack], [480, 120]);
  // The stored state counts exactly the committed changes...
  assert.equal((await h.stores.margins.list()).reduce((sum, row) => sum + row.defaultBps, 0), 480);
  // ...the log holds exactly two entries for each of them and none for the ones rolled back...
  const changes = await h.stores.audit.query({ action: 'stress.audit.change', limit: 100_000 });
  assert.equal(changes.length, 960);
  assert.equal(changes.filter((item) => Number(item.detail.n) % 5 === 4).length, 0, 'nothing from a rolled-back transaction is in the log');
  // ...and the chain has no gap where they would have been.
  assert.equal(assertChain('after rollbacks'), before + 960 + 600);
});

test('stress audit: real traffic at once (payments, approvals, refusals, conversions, wrong codes) on a database file, then a restart: one chain throughout', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'gc-stress-audit-'));
  folders.push(folder);
  const databasePath = path.join(folder, 'data.sqlite');
  s = await stressHarness({}, { databasePath, audit: { liveLimit: 80 } });
  h = s.h;
  const { admin, creator, approvers } = await team(h, NORTHFIELD, 2);
  const before = assertChain('start');
  // Prepared first (each permission needs its own authenticator code), then everything fires together.
  const creates: { key: string; body: ReturnType<typeof bodyOf>; grant: string }[] = [];
  for (let index = 0; index < 30; index += 1) {
    const key = newKey('audit');
    const body = bodyOf(NORTHFIELD, { amount: `${index + 1}.50` });
    creates.push({ key, body, grant: await createGrant(h, creator, body, key) });
  }
  const quotes: string[] = [];
  for (let index = 0; index < 30; index += 1) quotes.push((await h.call('POST', '/v1/quotes', { token: admin.token, body: { kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'USD', fixedSide: 'sell', amount: `${index + 2}.25` } })).json.id as string);
  const work: (() => Promise<{ status: number; json: any }>)[] = [
    ...creates.map((item) => () => sendCreate(h, creator, item.body, item.key, item.grant)),
    // Refusals are audited too: no permission, a wrong code, a company that is not theirs.
    ...creates.map((item) => () => sendCreate(h, creator, item.body, item.key, 'not-a-permission')),
    ...quotes.map((id) => () => h.call('POST', '/v1/conversions', { token: admin.token, body: { quoteId: id }, headers: { 'idempotency-key': newKey('audit') } })),
    ...Array.from({ length: 30 }, (_, index) => () => h.call('POST', '/v1/step-up', { token: approvers[index % 2]!.token, body: { action: 'payment.approve', payload: { paymentId: 'hp_none' }, code: '000000' } })),
    ...Array.from({ length: 20 }, () => () => h.call('POST', '/v1/session/company', { token: admin.token, body: { companyId: 'co_castlebrook' } })),
  ];
  const replies = await Promise.all(work.map((run, index) => afterTurns(index % 13, run)));
  const ids = replies.slice(0, 30).map((reply) => reply.json?.id as string);
  assert.equal(ids.filter(Boolean).length, 30, JSON.stringify(replies.slice(0, 30).map(reasonOf)));
  assertChain('after the first wave');
  // Second wave: every payment approved by one person and rejected by another at once.
  // (The wrong codes above locked the approvers' step-up for a minute, as they should: that minute passes.)
  h.clock.advance(2 * h.config.lockoutBaseMs);
  const decisions: { id: string; who: (typeof approvers)[number]; action: 'approve' | 'reject'; grant: string }[] = [];
  for (const id of ids) {
    decisions.push({ id, who: approvers[0]!, action: 'approve', grant: await decisionGrant(h, approvers[0]!, 'approve', id) });
    decisions.push({ id, who: approvers[1]!, action: 'reject', grant: await decisionGrant(h, approvers[1]!, 'reject', id) });
  }
  await Promise.all(decisions.map((item, index) => afterTurns(index % 5, () => sendDecision(h, item.who, item.action, item.id, item.grant))));
  const total = assertChain('after the second wave');
  assert.ok(total - before > 250, `${total - before} entries were written`);
  // Each payment's own story is complete and in order: created, then exactly one of sent / rejected.
  const everything = await h.stores.audit.query({ limit: 100_000 });
  for (const id of ids) {
    const story = everything.filter((item) => item.detail.payment === id && item.outcome === 'success').map((item) => item.action).reverse();
    assert.equal(story[0], 'client.payment.create', id);
    const ended = story.filter((action) => action === 'client.payment.reject' || action === 'client.payment.send');
    assert.equal(ended.length, 1, `${id}: ${story.join(' > ')}`);
  }

  // RESTART on the same file: the log is the same log, and goes on from where it stopped.
  const providers = { a: s.a, b: s.b };
  const clock = h.clock;
  await h.close();
  s = await stressHarness({}, { databasePath, audit: { liveLimit: 80 }, providers, clock });
  h = s.h;
  // (Starting up may itself write entries; none may be lost.)
  assert.ok(assertChain('after the restart') >= total);
  await Promise.all(Array.from({ length: 300 }, (_, index) => afterTurns(index % 7, () => h.stores.audit.append(entry(index)))));
  assert.ok(assertChain('after writing again') >= total + 300);
  // A session from before the restart still works, and a new sign-in is logged.
  assert.equal((await h.call('GET', '/v1/company', { token: admin.token })).status, 200);
  await signIn(h, NORTHFIELD.admin, NORTHFIELD.id, { secret: admin.secret });
  assertChain('at the end');
});
