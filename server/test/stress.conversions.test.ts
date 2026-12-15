/**
 * STRESS, AREA 2: CONVERSIONS against one balance, many at once.
 *
 * Invariants: a quote is booked at most once, a key books at most once, the sold balance never goes below zero
 * (neither mock allows an overdraft), and both balances move by EXACTLY the sum of what the successful answers
 * said was sold and bought (decimal strings, compared with big.js, never floats).
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import Big from 'big.js';

import type { Harness } from './helpers';
import { afterTurns, assertAuditIntact, COMPANIES, faultyOf, isConversionCreate, newKey, reasonOf, signIn, stressHarness, type Company, type Person, type Stress } from './support/stress';

let s: Stress;
let h: Harness;
afterEach(async () => {
  await h?.close();
});

const balances = async (who: Person): Promise<Map<string, Big>> => new Map(((await h.call('GET', '/v1/balances', { token: who.token })).json.items as { currency: string; amount: string }[]).map((row) => [row.currency, new Big(row.amount)]));
async function quote(who: Person, amount: string, sell = 'USD', buy = 'GBP') {
  const reply = await h.call('POST', '/v1/quotes', { token: who.token, body: { kind: 'spot', sellCurrency: sell, buyCurrency: buy, fixedSide: 'sell', amount } });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json as { id: string; sellAmount: string; buyAmount: string; sellCurrency: string; buyCurrency: string };
}
const book = (who: Person, quoteId: string, key: string) => h.call('POST', '/v1/conversions', { token: who.token, body: { quoteId }, headers: { 'idempotency-key': key } });
const revenue = (company: Company) => h.stores.revenue.list({ companyId: company.id });

for (const company of COMPANIES) {
  const on = (name: string) => `stress conversions, ${company.label}: ${name}`;
  const begin = async (): Promise<Person> => {
    s = await stressHarness();
    h = s.h;
    return signIn(h, company.admin, company.id);
  };

  test(on('one quote booked 25 times at once under one key is one conversion; under 25 different keys, one wins and the rest are refused'), async () => {
    const who = await begin();
    const provider = faultyOf(s, company);
    const before = await balances(who);
    let sold = new Big(0);
    let bought = new Big(0);
    for (const delayTurns of [0, 2, 9]) {
      provider.plan = (request) => (isConversionCreate(request) ? { delayTurns } : null);
      // The same key.
      const one = await quote(who, '101.01');
      const key = newKey('conv');
      const same = await Promise.all(Array.from({ length: 25 }, (_, index) => afterTurns(index % 6, () => book(who, one.id, key))));
      assert.deepEqual([...new Set(same.map((reply) => reply.status))], [200], JSON.stringify(same.find((reply) => reply.status !== 200)?.json));
      assert.equal(new Set(same.map((reply) => reply.json.id)).size, 1, 'one conversion');
      assert.deepEqual([...new Set(same.map((reply) => `${reply.json.sellAmount}/${reply.json.buyAmount}`))], [`${one.sellAmount}/${one.buyAmount}`], 'on the quoted terms');
      sold = sold.plus(one.sellAmount);
      bought = bought.plus(one.buyAmount);
      // Different keys.
      const other = await quote(who, '77.77');
      const different = await Promise.all(Array.from({ length: 25 }, (_, index) => afterTurns(index % 6, () => book(who, other.id, newKey('conv')))));
      assert.equal(different.filter((reply) => reply.status === 200).length, 1, JSON.stringify(different.map((reply) => reply.status)));
      assert.deepEqual([...new Set(different.filter((reply) => reply.status !== 200).map(reasonOf))], ['quote_expired']);
      sold = sold.plus(other.sellAmount);
      bought = bought.plus(other.buyAmount);
      const now = await balances(who);
      assert.equal(now.get('USD')!.toFixed(2), before.get('USD')!.minus(sold).toFixed(2), `delay ${delayTurns}: sold exactly once each`);
      assert.equal(now.get('GBP')!.toFixed(2), before.get('GBP')!.plus(bought).toFixed(2), `delay ${delayTurns}: bought exactly once each`);
    }
    provider.plan = null;
    const records = await revenue(company);
    assert.equal(records.filter((row) => row.status === 'booked').length, 6);
    assert.equal(records.filter((row) => row.mismatch).length, 0);
    assert.equal(new Set(records.filter((row) => row.status === 'booked').map((row) => row.conversionId)).size, 6);
    assertAuditIntact(h, 'after one quote many times');
  });

  test(on('40 conversions at once that together want more than the balance: no overdraft, the balance moves by exactly the ones that were booked'), async () => {
    const who = await begin();
    const provider = faultyOf(s, company);
    provider.plan = (request) => (isConversionCreate(request) ? { delayTurns: 3 } : null);
    const before = await balances(who);
    const usd = before.get('USD')!;
    // Forty awkward amounts around a twenty-fifth of the balance: about twenty-five can be booked, not forty.
    const base = usd.div(25).round(2, Big.roundDown);
    const quotes: Awaited<ReturnType<typeof quote>>[] = [];
    for (let index = 0; index < 40; index += 1) quotes.push(await quote(who, base.plus(new Big('0.07').times(index)).plus('0.01').toFixed(2)));
    assert.ok(quotes.reduce((sum, item) => sum.plus(item.sellAmount), new Big(0)).gt(usd), 'together they want more than there is');
    const replies = await Promise.all(quotes.map((item, index) => afterTurns(index % 5, () => book(who, item.id, newKey('conv')))));
    const booked = replies.filter((reply) => reply.status === 200);
    const refused = replies.filter((reply) => reply.status !== 200);
    assert.ok(booked.length > 0 && refused.length > 0, `${booked.length} booked, ${refused.length} refused`);
    assert.deepEqual([...new Set(refused.map(reasonOf))], ['insufficient_funds'], JSON.stringify(refused.map((reply) => reply.json)));
    // Each answer is its own quote's terms, and each conversion exists once.
    for (const [index, reply] of replies.entries()) if (reply.status === 200) assert.deepEqual([reply.json.sellAmount, reply.json.buyAmount], [quotes[index]!.sellAmount, quotes[index]!.buyAmount]);
    assert.equal(new Set(booked.map((reply) => reply.json.id)).size, booked.length);
    const sold = booked.reduce((sum, reply) => sum.plus(reply.json.sellAmount), new Big(0));
    const bought = booked.reduce((sum, reply) => sum.plus(reply.json.buyAmount), new Big(0));
    const after = await balances(who);
    assert.ok(after.get('USD')!.gte(0), `no overdraft: ${after.get('USD')!.toFixed(2)}`);
    assert.equal(after.get('USD')!.toFixed(2), usd.minus(sold).toFixed(2), 'USD moved by exactly what was sold');
    assert.equal(after.get('GBP')!.toFixed(2), before.get('GBP')!.plus(bought).toFixed(2), 'GBP moved by exactly what was bought');
    // At least one refusal wanted more than is left (it was refused for a reason).
    assert.ok(quotes.filter((_, index) => replies[index]!.status !== 200).some((item) => new Big(item.sellAmount).gt(after.get('USD')!)));
    // The books: a record per attempt, booked or failed, none left open, and they add up to the same totals.
    const records = await revenue(company);
    assert.deepEqual([records.filter((row) => row.status === 'booked').length, records.filter((row) => row.status === 'failed').length, records.filter((row) => row.status === 'booking').length], [booked.length, refused.length, 0]);
    assert.equal(records.filter((row) => row.status === 'booked').reduce((sum, row) => sum.plus(row.clientSellAmount), new Big(0)).toFixed(2), sold.toFixed(2));
    assert.equal(records.filter((row) => row.mismatch).length, 0);
    assertAuditIntact(h, 'after forty conversions');
  });

  test(on('200 small conversions in both directions at once: every one booked once and both balances exact to the penny'), async () => {
    const who = await begin();
    const before = await balances(who);
    const quotes: Awaited<ReturnType<typeof quote>>[] = [];
    for (let index = 0; index < 200; index += 1) {
      const amount = new Big('0.37').plus(new Big('0.13').times(index % 41)).plus(new Big(index % 3)).toFixed(2);
      quotes.push(index % 2 === 0 ? await quote(who, amount, 'USD', 'GBP') : await quote(who, amount, 'GBP', 'USD'));
    }
    const replies = await Promise.all(quotes.map((item, index) => afterTurns(index % 9, () => book(who, item.id, newKey('conv')))));
    assert.deepEqual([...new Set(replies.map((reply) => reply.status))], [200], JSON.stringify(replies.find((reply) => reply.status !== 200)?.json));
    const expected = new Map([['USD', before.get('USD')!], ['GBP', before.get('GBP')!]]);
    for (const reply of replies) {
      expected.set(reply.json.sellCurrency, expected.get(reply.json.sellCurrency)!.minus(reply.json.sellAmount));
      expected.set(reply.json.buyCurrency, expected.get(reply.json.buyCurrency)!.plus(reply.json.buyAmount));
    }
    const after = await balances(who);
    assert.equal(after.get('USD')!.toFixed(2), expected.get('USD')!.toFixed(2));
    assert.equal(after.get('GBP')!.toFixed(2), expected.get('GBP')!.toFixed(2));
    assert.equal(new Set(replies.map((reply) => reply.json.id)).size, 200);
    assert.equal((await revenue(company)).filter((row) => row.status === 'booked' && !row.mismatch).length, 200);
  });

  test(on('a booking whose answer is lost, then asked again 10 times at once under the same key: one conversion, found by its key'), async () => {
    const who = await begin();
    const provider = faultyOf(s, company);
    const before = await balances(who);
    for (const outcome of ['lost_response', 'no_answer', 'http_500'] as const) {
      const held = await quote(who, '55.55');
      const key = newKey('conv');
      let first = true;
      provider.plan = (request) => (isConversionCreate(request) && first ? ((first = false), { outcome, delayTurns: 2 }) : null);
      const lost = await book(who, held.id, key);
      assert.notEqual(lost.status, 200, outcome);
      // Asked again five times and looked up by key five times, all at once.
      const again = await Promise.all(Array.from({ length: 10 }, (_, index) => afterTurns(index, () => (index % 2 === 0 ? book(who, held.id, key) : h.call('GET', `/v1/conversions/by-key/${key}`, { token: who.token })))));
      const posts = again.filter((_, index) => index % 2 === 0);
      assert.deepEqual([...new Set(posts.map((reply) => reply.status))], [200], `${outcome}: ${JSON.stringify(posts.map((reply) => reply.json))}`);
      assert.equal(new Set(posts.map((reply) => reply.json.id)).size, 1, outcome);
      const found = await h.call('GET', `/v1/conversions/by-key/${key}`, { token: who.token });
      assert.equal(found.json?.id, posts[0]!.json.id, outcome);
    }
    provider.plan = null;
    const after = await balances(who);
    assert.equal(after.get('USD')!.toFixed(2), before.get('USD')!.minus(new Big('55.55').times(3)).toFixed(2), 'three conversions, each once');
    const records = await revenue(company);
    assert.deepEqual([records.filter((row) => row.status === 'booked').length, records.filter((row) => row.status === 'booking').length], [3, 0]);
    assertAuditIntact(h, 'after lost answers');
  });
}
