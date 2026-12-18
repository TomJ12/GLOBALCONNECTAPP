/**
 * STRESS, AREA 10: STATEMENTS under simultaneous requests from several tenants.
 *
 * Invariant: a statement is of the company the person asked in, and of nothing else, however many are being made
 * at once and whatever the provider would hand over if asked wrongly. Three companies (two of them at the SAME
 * provider, behind the same credentials), their people asking for JSON and CSV at once, at every interleaving of
 * the sweep; the mocks do NOT enforce ownership here, so only the server's own scoping stands between tenants.
 * Every statement must carry its own company's name, its own company's marker transaction and nobody else's,
 * reconcile, and end at its own company's balance; every request the server made of a provider must have carried
 * the scope of the company it was for; and each download must be on record against the right company.
 *
 * Each test runs in both store modes (support/stress.ts): `latency` and `inline`.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import Big from 'big.js';

import type { Statement } from '../../src/api/types';
import { assertReconciles } from '../../src/statements/build';
import { AMIRA, BEN, DANA, forbiddenInClientResponse, type Harness } from './helpers';
import { afterTurns, assertAuditIntact, signIn, stressHarness, type Person, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
afterEach(async () => {
  await h?.close();
});
const MODES = [
  { name: 'latency', storeLatency: true },
  { name: 'inline', storeLatency: false },
] as const;
const SWEEP = [0, 1, 2, 3, 5, 8];
const DAY = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface Tenant {
  id: string;
  name: string;
  marker: string;
  person: Person;
}

async function begin(storeLatency: boolean) {
  s = await stressHarness({}, { storeLatency, enforceOwnership: false });
  h = s.h;
  // A THIRD company, at provider A like Northfield: the same credentials, a different account scope.
  await h.stores.directory.saveCompany({ id: 'co_thirdway', name: 'Thirdway Supplies Ltd', providerKey: 'currencycloud', providerAccountId: 'sample-account-0002', providerContactId: 'sample-contact-0002', approvalsRequired: 0 } as Parameters<typeof h.stores.directory.saveCompany>[0]);
  await h.stores.directory.saveUser({ id: 'usr_tess', email: 'tess@thirdway.example', name: 'Tess', passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
  await h.stores.directory.setMembership({ userId: 'usr_tess', companyId: 'co_thirdway', role: 'admin' });
  // Each company's ledger gets one entry that is unmistakably its own.
  h.clock.advance(60_000);
  s.a.account('sample-contact-0001').receive({ currency: 'GBP', amount: '11.11', sender: 'ONLY-NORTHFIELD', reference: 'MARK-NORTHFIELD' });
  s.a.account('sample-contact-0002').receive({ currency: 'GBP', amount: '22.22', sender: 'ONLY-THIRDWAY', reference: 'MARK-THIRDWAY' });
  s.b.receive('S00001', { currency: 'GBP', amount: '33.33', sender: 'ONLY-CASTLEBROOK', reference: 'MARK-CASTLEBROOK' });
  h.clock.advance(60_000);
  const tenants: Tenant[] = [
    { id: 'co_northfield', name: 'Northfield Trading Ltd', marker: 'MARK-NORTHFIELD', person: await signIn(h, AMIRA, 'co_northfield') },
    { id: 'co_thirdway', name: 'Thirdway Supplies Ltd', marker: 'MARK-THIRDWAY', person: await signIn(h, 'tess@thirdway.example', 'co_thirdway') },
    { id: 'co_castlebrook', name: 'Castlebrook Imports Ltd', marker: 'MARK-CASTLEBROOK', person: await signIn(h, BEN, 'co_castlebrook') },
  ];
  return tenants;
}
const MARKERS = ['MARK-NORTHFIELD', 'MARK-THIRDWAY', 'MARK-CASTLEBROOK'];
const SCOPE: Record<string, string> = { co_northfield: 'sample-contact-0001', co_thirdway: 'sample-contact-0002', co_castlebrook: 'S00001' };

for (const mode of MODES) {
  const on = (name: string) => `stress statements (${mode.name}): ${name}`;

  test(on('three tenants (two behind one provider’s credentials) ask for statements and spreadsheets at once, at every interleaving: each gets its own company’s and nobody else’s'), async () => {
    const tenants = await begin(mode.storeLatency);
    const today = day(h.clock.now);
    const from = day(h.clock.now - 30 * DAY);
    const balanceOf = async (tenant: Tenant) => new Big(((await h.call('GET', '/v1/balances', { token: tenant.person.token })).json.items as { currency: string; amount: string }[]).find((item) => item.currency === 'GBP')?.amount ?? '0').toFixed(2);
    const balances = new Map<string, string>();
    for (const tenant of tenants) balances.set(tenant.id, await balanceOf(tenant));
    assert.equal(new Set(balances.values()).size, 3, 'the three accounts stand at different balances, so a mix-up would show');

    for (const offset of SWEEP) {
      const seenA = s.a.seen.length;
      const seenB = s.b.seen.length;
      const asked: { tenant: Tenant; format: 'json' | 'csv'; reply: Promise<{ status: number; body: string }> }[] = [];
      for (let round = 0; round < 4; round += 1) {
        for (const [index, tenant] of tenants.entries()) {
          const format = (round + index) % 2 === 0 ? 'json' : 'csv';
          const currency = round % 2 === 0 ? 'GBP' : 'all';
          asked.push({
            tenant,
            format,
            reply: afterTurns((offset * (index + 1) + round) % 7, async () => {
              const reply = await h.app.inject({ method: 'GET', url: `/v1/statements?currency=${currency}&from=${from}&to=${today}${format === 'csv' ? '&format=csv' : ''}`, headers: { authorization: `Bearer ${tenant.person.token}` } });
              return { status: reply.statusCode, body: reply.body };
            }),
          });
        }
      }
      for (const { tenant, format, reply } of asked) {
        const { status, body } = await reply;
        const where = `${tenant.id} ${format}, offset ${offset}`;
        assert.equal(status, 200, `${where}: ${body.slice(0, 200)}`);
        assert.equal(forbiddenInClientResponse(body), null, where);
        // ITS OWN marker, and neither of the others'.
        assert.ok(body.includes(tenant.marker), `${where}: its own entry is missing`);
        for (const other of MARKERS.filter((marker) => marker !== tenant.marker)) assert.ok(!body.includes(other), `${where}: it holds ${other}`);
        for (const other of tenants.filter((item) => item.id !== tenant.id)) assert.ok(!body.includes(other.name), `${where}: it names ${other.name}`);
        if (format === 'json') {
          const statements = (JSON.parse(body) as { statements: Statement[] }).statements;
          const gbp = statements.find((statement) => statement.currency === 'GBP') as Statement;
          for (const statement of statements) {
            assert.equal(statement.holder.name, tenant.name, where);
            assert.doesNotThrow(() => assertReconciles(statement), where);
          }
          assert.equal(gbp.closingBalance, balances.get(tenant.id), `${where}: it ends at its own balance`);
        }
      }
      // WHAT THE SERVER ASKED OF THE PROVIDERS: every request carried a scope, and only the scopes of these three.
      const scopesA = new Set(s.a.seen.slice(seenA).map((request) => request.onBehalfOf));
      const scopesB = new Set(s.b.seen.slice(seenB).map((request) => request.accountId));
      assert.deepEqual([...scopesA].sort(), ['sample-contact-0001', 'sample-contact-0002']);
      assert.deepEqual([...scopesB], ['S00001']);
    }
    // ON RECORD against the right company, every one of them.
    const entries = await h.stores.audit.query({ action: 'client.statement.download', limit: 100_000 });
    assert.equal(entries.length, SWEEP.length * 12);
    for (const entry of entries) {
      const tenant = tenants.find((item) => item.person.email === entry.actor.label) as Tenant;
      assert.deepEqual([entry.outcome, entry.target?.id], ['success', tenant.id]);
    }
    assert.ok(Object.keys(SCOPE).length === 3);
    assertAuditIntact(h, 'after statements at once');
  });

  test(on('a person in two companies switches company while her statements are being made: each statement is wholly of one of her companies, never a mixture, and never of a company she is not in'), async () => {
    const tenants = await begin(mode.storeLatency);
    const today = day(h.clock.now);
    const from = day(h.clock.now - 30 * DAY);
    const dana = await signIn(h, DANA, 'co_northfield');
    const names = new Map([['Northfield Trading Ltd', 'MARK-NORTHFIELD'], ['Castlebrook Imports Ltd', 'MARK-CASTLEBROOK']]);
    for (const offset of SWEEP) {
      const replies = await Promise.all([
        ...Array.from({ length: 6 }, (_, index) => afterTurns((offset + index) % 6, () => h.call('GET', `/v1/statements?currency=GBP&from=${from}&to=${today}`, { token: dana.token }))),
        afterTurns(offset, () => h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: offset % 2 === 0 ? 'co_castlebrook' : 'co_northfield' } })),
      ]);
      for (const reply of replies.slice(0, 6)) {
        const where = `offset ${offset}: ${reply.status}`;
        assert.equal(reply.status, 200, where);
        const [statement] = reply.json.statements as Statement[];
        const marker = names.get(statement?.holder.name ?? '');
        assert.ok(marker, `${where}: ${statement?.holder.name} is not one of her companies`);
        // The name on it and the entries in it are the SAME company's.
        const text = JSON.stringify(statement);
        assert.ok(text.includes(marker as string), `${where}: the entries are not ${statement?.holder.name}'s`);
        for (const other of MARKERS.filter((item) => item !== marker)) assert.ok(!text.includes(other), `${where}: a mixture`);
        assert.doesNotThrow(() => assertReconciles(statement as Statement), where);
      }
    }
    // Thirdway is not hers, at any point.
    assert.equal((await h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: 'co_thirdway' } })).status, 404);
    assert.ok(!(await h.stores.audit.query({ action: 'client.statement.download', limit: 100_000 })).some((entry) => entry.target?.id === 'co_thirdway'));
    void tenants;
    assertAuditIntact(h, 'after switching companies under statements');
  });
}
