/**
 * STRESS, AREA 8: TENANT ISOLATION UNDER LOAD.
 *
 * Four companies, two at each provider (so that two tenants share one provider platform, its credentials and the
 * server's caches), work at the same moment: reading everything, creating payments, and trying each other's ids.
 * The provider mocks run with `enforceOwnership: false`: given an id, they act on it wherever it lives, so only
 * the server's own checks stand between companies. Every provider call takes a turn or more of the event loop.
 *
 * Invariant: no answer to one company contains anything that belongs to another (a payee, a payment, a key, a
 * reference, a quote, a conversion, the company's name, its balances, its rate), and nothing one company tries on
 * another's id has any effect.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import type { Harness } from './helpers';
import { afterTurns, assertAuditIntact, createGrant, decisionGrant, newKey, providerPayments, reasonOf, sendCreate, sendDecision, signIn, stressHarness, type PaymentBody, type Person, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
afterEach(async () => {
  await h?.close();
});

interface Tenant {
  tag: string;
  companyId: string;
  companyName: string;
  who: Person;
  payee: string;
  /** Things only this company may ever be shown. */
  markers: string[];
  heldId: string;
  heldKey: string;
  quoteId: string;
  conversionKey: string;
  balances: string;
  rate: string;
}
const PAYEE = (tag: string) => ({ name: `Payee Of ${tag} Unlimited`, entityType: 'company', currency: 'EUR', bankCountry: 'FR', iban: 'FR1420041010050500013M02606', bic: 'SMPLFRPP' });
const balancesOf = (json: any): string => JSON.stringify((json.items as any[]).map((row) => [row.currency, row.amount]));

async function tenant(tag: string, companyId: string, email: string, sellAmount: string, marginBps: number): Promise<Tenant> {
  const who = await signIn(h, email, companyId);
  const companyName = (await h.stores.directory.getCompany(companyId))!.name;
  await h.stores.margins.put(companyId, { companyId, defaultBps: marginBps, forwardBps: null, overrides: [], tiers: [], tierCurrency: 'GBP', updatedAt: h.clock.now, updatedBy: 'stress', approvedBy: null });
  // A payee of its own.
  const payeeBody = PAYEE(tag);
  const payee = await h.call('POST', '/v1/beneficiaries', { token: who.token, body: payeeBody, headers: { 'x-step-up-token': await h.stepUp(who.token, who.secret, 'beneficiary.create', payeeBody) } });
  assert.equal(payee.status, 200, JSON.stringify(payee.json));
  // A held payment of its own.
  const heldKey = newKey(`iso-${tag.toLowerCase()}`);
  const body: PaymentBody = { beneficiaryId: payee.json.id as string, amount: sellAmount, currency: 'EUR', reference: `REF-${tag}-0001`, reason: `Reason of ${tag}` };
  const held = await sendCreate(h, who, body, heldKey, await createGrant(h, who, body, heldKey));
  assert.equal(held.status, 200, JSON.stringify(held.json));
  // A conversion of its own (which also makes its balances its own).
  const first = await h.call('POST', '/v1/quotes', { token: who.token, body: { kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'USD', fixedSide: 'sell', amount: sellAmount } });
  const conversionKey = newKey(`iso-conv-${tag.toLowerCase()}`);
  const conversion = await h.call('POST', '/v1/conversions', { token: who.token, body: { quoteId: first.json.id }, headers: { 'idempotency-key': conversionKey } });
  assert.equal(conversion.status, 200, JSON.stringify(conversion.json));
  const balances = balancesOf((await h.call('GET', '/v1/balances', { token: who.token })).json);
  const rate = JSON.stringify((await h.call('GET', '/v1/rates/GBP/USD', { token: who.token })).json.rate);
  return {
    tag,
    companyId,
    companyName,
    who,
    payee: payee.json.id as string,
    markers: [companyName, payeeBody.name, payee.json.id as string, held.json.id as string, heldKey, body.reference, body.reason, conversion.json.id as string, conversionKey, who.email, who.name],
    heldId: held.json.id as string,
    heldKey,
    quoteId: '',
    conversionKey,
    balances,
    rate,
  };
}

test('stress isolation: four companies (two per provider) reading, writing and trying each other’s ids at once: no answer ever holds another company’s data, and nothing crosses', async () => {
  s = await stressHarness({}, { enforceOwnership: false });
  h = s.h;
  // Two more companies, each on the SAME provider platform as one of the sample companies, on another account there.
  await h.stores.directory.saveCompany({ id: 'co_harbourside', name: 'Harbourside Exports Ltd', providerKey: 'currencycloud', providerAccountId: 'sample-account-0002', providerContactId: 'sample-contact-0002' });
  await h.stores.directory.saveCompany({ id: 'co_quayline', name: 'Quayline Provisions Ltd', providerKey: 'equals', providerAccountId: 'S00002', providerContactId: 'sample-person-0002' });
  for (const [id, email, name, companyId] of [['usr_hana', 'hana@harbourside.example', 'Hana Iwu', 'co_harbourside'], ['usr_quin', 'quin@quayline.example', 'Quin Adair', 'co_quayline']] as const) {
    await h.stores.directory.saveUser({ id, email, name, passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
    await h.stores.directory.setMembership({ userId: id, companyId, role: 'admin' });
  }
  const tenants = [
    await tenant('NORTH', 'co_northfield', 'amira@northfield.example', '111.11', 30),
    await tenant('HARBOUR', 'co_harbourside', 'hana@harbourside.example', '222.22', 90),
    await tenant('CASTLE', 'co_castlebrook', 'ben@castlebrook.example', '333.33', 40),
    await tenant('QUAY', 'co_quayline', 'quin@quayline.example', '444.44', 120),
  ];
  // The setup really did make them different.
  assert.equal(new Set(tenants.map((item) => item.balances)).size, 4, 'four different sets of balances');
  assert.equal(new Set([tenants[0]!.rate, tenants[1]!.rate]).size, 2, 'two companies at one provider have different rates');
  const others = (mine: Tenant): string[] => tenants.filter((item) => item !== mine).flatMap((item) => item.markers);
  const leaks: string[] = [];
  const look = (mine: Tenant, what: string, reply: { status: number; json: unknown }): void => {
    const text = JSON.stringify(reply.json ?? null);
    for (const marker of others(mine)) if (text.includes(marker)) leaks.push(`${mine.tag} ${what} (${reply.status}) holds “${marker}”`);
  };
  // Someone who belongs to two companies (one at each provider) keeps switching between them all the while.
  const dana = await signIn(h, 'dana@adviser.example', 'co_northfield');
  const danaMay = [tenants[0]!, tenants[2]!];

  // Everything is prepared first (permissions need codes), then it all fires together, with a slow provider.
  const READS = ['/v1/company', '/v1/balances', '/v1/transactions?page=1&perPage=50', '/v1/beneficiaries', '/v1/payments?page=1&perPage=50', '/v1/approvals', '/v1/notifications', '/v1/alerts', '/v1/rates/GBP/USD', '/v1/forwards'];
  const work: (() => Promise<void>)[] = [];
  const crossed: string[] = [];
  for (const mine of tenants) {
    for (let round = 0; round < 6; round += 1) {
      for (const url of READS) {
        work.push(async () => {
          const reply = await h.call('GET', url, { token: mine.who.token });
          assert.equal(reply.status, 200, `${mine.tag} ${url}: ${JSON.stringify(reply.json)}`);
          look(mine, url, reply);
          const json = reply.json as any;
          // ...and it is this company's own data, the same every time (nothing in this storm moves money).
          if (url === '/v1/company') assert.equal(json.companyName, mine.companyName);
          if (url === '/v1/balances') assert.equal(balancesOf(json), mine.balances, `${mine.tag} balances`);
          if (url === '/v1/rates/GBP/USD') assert.equal(JSON.stringify(json.rate), mine.rate, `${mine.tag} rate`);
          if (url === '/v1/beneficiaries') assert.ok((json.items as any[]).some((row) => row.id === mine.payee), `${mine.tag} sees its own payee`);
          if (url === '/v1/payments?page=1&perPage=50') assert.ok((json.items as any[]).some((row) => row.id === mine.heldId), `${mine.tag} sees its own held payment`);
        });
      }
    }
    // Its own key finds its own payment and conversion.
    work.push(async () => {
      const own = await h.call('GET', `/v1/payments/by-key/${mine.heldKey}`, { token: mine.who.token });
      assert.equal((own.json as any)?.id, mine.heldId);
      look(mine, 'own key', own);
      const conversion = await h.call('GET', `/v1/conversions/by-key/${mine.conversionKey}`, { token: mine.who.token });
      assert.ok((conversion.json as any)?.id);
      look(mine, 'own conversion key', conversion);
    });
    // New payments of its own, created during the storm.
    for (let extra = 0; extra < 3; extra += 1) {
      const key = newKey(`iso-${mine.tag.toLowerCase()}`);
      const body: PaymentBody = { beneficiaryId: mine.payee, amount: `${10 + extra}.00`, currency: 'EUR', reference: `REF-${mine.tag}-X${extra}`, reason: `Reason of ${mine.tag}` };
      const grant = await createGrant(h, mine.who, body, key);
      work.push(async () => {
        const reply = await sendCreate(h, mine.who, body, key, grant);
        assert.equal(reply.status, 200, JSON.stringify(reply.json));
        look(mine, 'create', reply);
      });
    }
    // EVERYTHING OF EVERYBODY ELSE'S, tried with this company's own valid session and permissions.
    for (const theirs of tenants.filter((item) => item !== mine)) {
      const approve = await decisionGrant(h, mine.who, 'approve', theirs.heldId);
      const reject = await decisionGrant(h, mine.who, 'reject', theirs.heldId);
      const cancel = await decisionGrant(h, mine.who, 'cancel', theirs.heldId);
      const stolenKey = newKey(`iso-steal-${mine.tag.toLowerCase()}`);
      const stolen: PaymentBody = { beneficiaryId: theirs.payee, amount: '5.00', currency: 'EUR', reference: `STEAL-${mine.tag}`, reason: 'none' };
      const stolenGrant = await createGrant(h, mine.who, stolen, stolenKey);
      const replayGrant = await createGrant(h, mine.who, stolen, theirs.heldKey);
      // "No such payment" (or, at the provider that has no approvals of its own, "not supported"): the same answer an id that never existed gets.
      const unknownToMe = (reply: { status: number; json: any }): boolean => reply.status === 404 || reasonOf(reply) === 'not_supported';
      const tries: [string, () => Promise<{ status: number; json: any }>, (reply: { status: number; json: any }) => boolean][] = [
        ['approve their payment', () => sendDecision(h, mine.who, 'approve', theirs.heldId, approve), unknownToMe],
        ['reject their payment', () => sendDecision(h, mine.who, 'reject', theirs.heldId, reject), unknownToMe],
        ['cancel their payment', () => sendDecision(h, mine.who, 'cancel', theirs.heldId, cancel), (reply) => reply.status === 404],
        ['find their payment by its key', () => h.call('GET', `/v1/payments/by-key/${theirs.heldKey}`, { token: mine.who.token }), (reply) => reply.json === null || reply.status === 404],
        ['find their conversion by its key', () => h.call('GET', `/v1/conversions/by-key/${theirs.conversionKey}`, { token: mine.who.token }), (reply) => reply.json === null || reply.status === 404],
        ['book their quote', () => h.call('POST', '/v1/conversions', { token: mine.who.token, body: { quoteId: theirs.quoteId }, headers: { 'idempotency-key': newKey('iso-book') } }), (reply) => reasonOf(reply) === 'quote_expired'],
        ['pay their payee', () => sendCreate(h, mine.who, stolen, stolenKey, stolenGrant), (reply) => reply.status === 400],
        ['use their idempotency key', () => sendCreate(h, mine.who, stolen, theirs.heldKey, replayGrant), (reply) => reply.status === 400],
        ['select their company', () => h.call('POST', '/v1/session/company', { token: mine.who.token, body: { companyId: theirs.companyId } }), (reply) => reply.status === 404],
      ];
      for (const [what, run, refused] of tries) {
        work.push(async () => {
          const reply = await run();
          look(mine, what, reply);
          if (!refused(reply)) crossed.push(`${mine.tag} could ${what} (${theirs.tag}): ${reply.status} ${JSON.stringify(reply.json).slice(0, 200)}`);
        });
      }
    }
  }
  // Dana: switches company 20 times and reads in between; each answer is wholly one of HER two companies'.
  for (let index = 0; index < 20; index += 1) {
    work.push(async () => {
      const to = danaMay[index % 2]!;
      const switched = await h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: to.companyId } });
      assert.equal(switched.status, 200);
      for (const url of ['/v1/company', '/v1/payments?page=1&perPage=50', '/v1/beneficiaries', '/v1/balances']) {
        const reply = await h.call('GET', url, { token: dana.token });
        assert.equal(reply.status, 200, `Dana ${url}: ${JSON.stringify(reply.json)}`);
        const text = JSON.stringify(reply.json);
        const seen = tenants.filter((item) => item.markers.filter((marker) => marker !== item.who.email && marker !== item.who.name).some((marker) => text.includes(marker)) || (url === '/v1/balances' && balancesOf(reply.json) === item.balances));
        if (seen.length > 1 || seen.some((item) => !danaMay.includes(item))) leaks.push(`Dana ${url} holds data of ${seen.map((item) => item.tag).join(' and ')}`);
        if (url === '/v1/balances' && seen.length !== 1) leaks.push(`Dana's balances are no single company's: ${text}`);
      }
    });
  }
  // Quotes last seconds, and getting the permissions above moved the clock: each company gets a fresh one now.
  for (const mine of tenants) {
    const quote = await h.call('POST', '/v1/quotes', { token: mine.who.token, body: { kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'USD', fixedSide: 'sell', amount: '50.00' } });
    assert.equal(quote.status, 200);
    mine.quoteId = quote.json.id as string;
    mine.markers.push(mine.quoteId);
  }

  let calls = 0;
  for (const provider of [s.a, s.b]) provider.plan = () => ({ delayTurns: 1 + ((calls += 1) % 4) });
  await Promise.all(work.map((run, index) => afterTurns(index % 31, run)));
  for (const provider of [s.a, s.b]) provider.plan = null;
  assert.ok(work.length > 350, `${work.length} pieces of work (about 500 requests)`);
  assert.ok(Math.max(s.a.peak, s.b.peak) > 10, 'provider calls really did overlap');
  assert.deepEqual(leaks.slice(0, 10), [], `${leaks.length} answers held another company's data`);
  assert.deepEqual(crossed, [], 'things that worked on another company’s id');

  // Each company's quote was used by nobody, and is still its own to book.
  for (const mine of tenants) {
    assert.equal((await h.stores.quotes.get(`${mine.companyId}:${mine.quoteId}`))?.usedBy, null, `${mine.tag}: its quote was not used by anyone`);
    assert.equal((await h.call('POST', '/v1/conversions', { token: mine.who.token, body: { quoteId: mine.quoteId }, headers: { 'idempotency-key': newKey('iso-own') } })).status, 200, `${mine.tag} books its own quote`);
  }
  // (A refusal says nothing about whether the id exists: an id that never existed is answered the same way.)
  for (const mine of tenants) {
    const theirs = tenants.find((item) => item !== mine)!.heldId;
    const real = await sendDecision(h, mine.who, 'approve', theirs, await decisionGrant(h, mine.who, 'approve', theirs));
    const never = await sendDecision(h, mine.who, 'approve', 'hp_neverexisted00000000', await decisionGrant(h, mine.who, 'approve', 'hp_neverexisted00000000'));
    assert.deepEqual([real.status, real.json], [never.status, never.json], mine.tag);
  }

  // NOTHING CROSSED. Each company's held payment is as it was; nothing was sent; each new payment is its creator's.
  for (const mine of tenants) {
    const stored = await h.stores.payments.get(mine.heldId);
    assert.deepEqual([stored?.status, stored?.approvals.length, stored?.companyId], ['awaiting_approval', 0, mine.companyId], mine.tag);
    const list = await h.stores.payments.list({ companyId: mine.companyId });
    assert.equal(list.length, 4, `${mine.tag}: its own four payments and nobody else's`);
    assert.ok(list.every((item) => item.reference.startsWith(`REF-${mine.tag}-`) && item.payee.id === mine.payee), mine.tag);
  }
  assert.equal(providerPayments(h, { id: 'co_northfield' }).length + providerPayments(h, { id: 'co_castlebrook' }).length, 0, 'no payment reached either provider');
  assert.equal(((h.providerA as any).accounts.get('sample-contact-0002').mock.state.payments as any[]).filter((row) => row.unique_request_id).length, 0);
  assert.equal(((h.providerB as any).states.get('S00002').paymentOrders as any[]).filter((row) => row.clientReference).length, 0);
  // Every provider request carried the scope of one of the four companies.
  assert.deepEqual([...new Set(h.providerA.seen.map((item) => item.onBehalfOf))].sort(), ['sample-contact-0001', 'sample-contact-0002']);
  assert.deepEqual([...new Set(h.providerB.seen.map((item) => item.accountId))].sort(), ['S00001', 'S00002']);
  // The audit log: every successful entry about a company was made by one of its own people.
  const members = new Map(tenants.map((item) => [item.companyId, [item.who.email, ...(danaMay.includes(item) ? [dana.email] : [])]]));
  for (const entry of await h.stores.audit.query({ limit: 100_000 })) {
    if (entry.target?.type !== 'company' || entry.actor.type !== 'client' || entry.outcome !== 'success') continue;
    assert.ok(members.get(entry.target.id ?? '')?.includes(entry.actor.label), `${entry.action} on ${entry.target.id} by ${entry.actor.label}`);
  }
  assertAuditIntact(h, 'after the isolation storm');
});
