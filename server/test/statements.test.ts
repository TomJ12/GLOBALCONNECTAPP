/**
 * STATEMENTS over the API: GET /v1/statements (JSON, the one source of truth, and the same as CSV), for both
 * providers. The pure parts (the sums, London's calendar, the CSV cells, the document) have their own tests
 * beside the code (src/statements/__tests__); these are the server's: what is asked of the provider, what is
 * refused, who may ask, what is put on record, and what a statement must never say.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import Big from 'big.js';

import type { Statement } from '../../src/api/types';
import { assertReconciles } from '../../src/statements/build';
import { CSV_BOM, CSV_COLUMNS } from '../../src/statements/csv';
import { statementHtml } from '../../src/statements/template';
import type { Config } from '../src/config';
import { AMIRA, BEN, DANA, forbiddenInClientResponse, harness, type Harness, type HarnessOptions } from './helpers';

let h: Harness;
afterEach(async () => h?.close());

const A = 'sample-contact-0001';
const B = 'S00001';
const DAY = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
async function signedIn(email: string, companyId?: string) {
  const { secret } = await h.activate(email);
  return again(email, secret, companyId);
}
async function again(email: string, secret: string, companyId?: string) {
  const reply = await h.login(email, secret);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const token = reply.json.token as string;
  if (!reply.json.session && companyId) assert.equal((await h.call('POST', '/v1/session/company', { token, body: { companyId } })).status, 200);
  return { token, secret };
}
const url = (currency: string, from: string, to: string, format?: string) => `/v1/statements?currency=${currency}&from=${from}&to=${to}${format ? `&format=${format}` : ''}`;
const get = (token: string | undefined, currency: string, from: string, to: string, format?: string) => h.call('GET', url(currency, from, to, format), { token });
async function statementsOf(token: string, currency: string, from: string, to: string): Promise<Statement[]> {
  const reply = await get(token, currency, from, to);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json.statements as Statement[];
}
/** The CSV as the server sent it (bytes and headers), which `h.call` (JSON) does not keep. The response is scanned like every other. */
async function csvOf(token: string, currency: string, from: string, to: string) {
  const reply = await h.app.inject({ method: 'GET', url: url(currency, from, to, 'csv'), headers: { authorization: `Bearer ${token}` } });
  assert.equal(forbiddenInClientResponse(reply.body), null, 'the spreadsheet says nothing it must not');
  return reply;
}
const audit = (action = 'client.statement.download') => h.stores.audit.query({ action, limit: 10_000 });
const reasonOf = (reply: { json: any }) => reply.json?.error?.reason ?? reply.json?.error?.kind;
const start = (overrides: Partial<Config> = {}, options: HarnessOptions = {}) => harness(overrides, undefined, options);
/** Cells of one CSV line (every cell is quoted; quotes inside are doubled). */
const cells = (line: string): string[] => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map((match) => (match[1] as string).replace(/""/g, '"'));

test('A STATEMENT, from each provider: opening balance, every transaction with who and what, money in and out, a running balance, closing balance and totals; it reconciles exactly; it names Global Connect and the account holder and nothing about a provider', async () => {
  h = await start();
  const today = day(h.clock.now);
  const from = day(h.clock.now - 20 * DAY);
  for (const [email, holder, hasAddress] of [[AMIRA, 'Northfield Trading Ltd', true], [BEN, 'Castlebrook Imports Ltd', false]] as const) {
    const { token } = await signedIn(email);
    const [statement] = await statementsOf(token, 'EUR', from, today);
    assert.ok(statement);
    assert.deepEqual(Object.keys(statement).sort(), ['closingBalance', 'currency', 'disclosure', 'generatedAt', 'holder', 'issuer', 'lines', 'moneyIn', 'moneyOut', 'openingBalance', 'period', 'reference']);
    // The header: Global Connect's own details, from one place.
    assert.deepEqual(statement.issuer, { name: 'Global Connect', addressLines: ['35/37 Ludgate Hill', 'London, United Kingdom, EC4M 7JN'], phone: '+44 203 667 3000', email: 'info@globalconnect.co.uk' });
    assert.deepEqual([statement.currency, statement.period], ['EUR', { from, to: today }]);
    assert.match(statement.reference, /^GC-ST-\d{8}-[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(statement.generatedAt, new Date(h.clock.now).toISOString());
    // The account holder: our name for the company; the address and account numbers ONLY as far as the provider holds them.
    assert.equal(statement.holder.name, holder);
    assert.equal(statement.holder.addressLines.length > 0, hasAddress, 'an address that is not held is left out, not filled in');
    assert.ok(statement.holder.iban);
    assert.equal(statement.holder.accountNumber, null, 'no local account number is held for EUR: the line is simply not there');
    assert.ok(!/\[[A-Z ]+\]/.test(JSON.stringify(statement.holder)), 'no placeholder stands in for what is not held');
    // The regulatory wording is still the bracketed placeholder.
    assert.match(statement.disclosure, /^\[REGULATORY DISCLOSURE[^\]]+\]$/);

    // THE SUMS, exactly (decimal arithmetic, on the strings as they are printed).
    assert.ok(statement.lines.length >= 3);
    let running = new Big(statement.openingBalance);
    for (const line of statement.lines) {
      assert.equal((line.moneyIn === null) !== (line.moneyOut === null), true);
      running = line.moneyIn !== null ? running.plus(line.moneyIn) : running.minus(line.moneyOut as string);
      assert.equal(line.balance, running.toFixed(2), 'a running balance');
      assert.match(line.balance, /^\d+\.\d{2}$/);
      assert.match(line.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(['Payment received', 'Payment sent', 'Exchange', 'Fee', 'Money in', 'Money out'].includes(line.heading));
    }
    assert.equal(statement.closingBalance, running.toFixed(2), 'the closing balance is the last running balance');
    assert.equal(new Big(statement.openingBalance).plus(statement.moneyIn).minus(statement.moneyOut).toFixed(2), statement.closingBalance, 'closing = opening + in − out');
    assert.doesNotThrow(() => assertReconciles(statement));
    // ...and it ends where the account stands now.
    const balance = (await h.call('GET', '/v1/balances', { token })).json.items.find((item: { currency: string }) => item.currency === 'EUR').amount;
    assert.equal(new Big(statement.closingBalance).toFixed(2), new Big(balance).toFixed(2));
    // Who and what: a payment sent names the payee and the client's reference; one received names the sender.
    const sent = statement.lines.find((line) => line.type === 'payment_sent');
    const received = statement.lines.find((line) => line.type === 'payment_received');
    assert.ok(sent?.counterparty && sent.reference && sent.moneyOut, JSON.stringify(sent));
    assert.ok(received?.counterparty && received.moneyIn, JSON.stringify(received));
    // Oldest first.
    assert.deepEqual(statement.lines.map((line) => line.postedAt), [...statement.lines.map((line) => line.postedAt)].sort());
    // NOTHING ABOUT A PROVIDER, an internal account id, or what a provider calls anything.
    const text = JSON.stringify(statement);
    assert.ok(!/currencycloud|equals|sample-account|sample-contact|S0000\d|SMPLACT|txn/i.test(text), text.slice(0, 300));
    assert.equal(forbiddenInClientResponse(text), null);
  }
});

test('"ALL ACCOUNTS" is one statement per currency account in one answer; a currency the company has no account in is not found; a statement is only ever of the company the session is in', async () => {
  h = await start();
  const today = day(h.clock.now);
  const from = day(h.clock.now - 30 * DAY);
  const amira = await signedIn(AMIRA);
  const all = await statementsOf(amira.token, 'all', from, today);
  const held = ((await h.call('GET', '/v1/balances', { token: amira.token })).json.items as { currency: string }[]).map((item) => item.currency).sort();
  assert.deepEqual(all.map((statement) => statement.currency), held);
  assert.ok(held.length >= 3);
  for (const statement of all) assert.doesNotThrow(() => assertReconciles(statement));
  assert.equal(new Set(all.map((statement) => statement.reference)).size, all.length, 'each has its own reference');
  // One currency, in either case of letters, is the same statement as its part of "all".
  const [eur] = await statementsOf(amira.token, 'eur', from, today);
  assert.deepEqual({ ...eur, reference: '' }, { ...all.find((statement) => statement.currency === 'EUR'), reference: '' });
  // No account in that currency: not found (and not a statement of nothing).
  assert.equal((await get(amira.token, 'NOK', from, today)).status, 404);
  // Dana belongs to two companies: the statement is of the one her session is in, and changes with it.
  const dana = await signedIn(DANA, 'co_northfield');
  assert.equal((await statementsOf(dana.token, 'GBP', from, today))[0]?.holder.name, 'Northfield Trading Ltd');
  await h.call('POST', '/v1/session/company', { token: dana.token, body: { companyId: 'co_castlebrook' } });
  assert.equal((await statementsOf(dana.token, 'GBP', from, today))[0]?.holder.name, 'Castlebrook Imports Ltd');
});

test('THE PERIOD is whole days in London, both included: 23:59:59 on the last day is in and 00:00:00 the next day is not, in winter, in summer, and on the day the clocks go forward (a 23-hour day)', async () => {
  h = await start();
  const { secret } = await h.activate(AMIRA);
  const account = h.providerA.account(A);
  const arrive = (iso: string, reference: string) => {
    h.clock.now = Date.parse(iso);
    account.receive({ currency: 'GBP', amount: '1.00', sender: 'Boundary Ltd', reference });
  };
  // Saturday 27 March 2027 is winter time (London = UTC). The clocks go forward at 01:00 UTC on Sunday 28 March.
  arrive('2027-03-27T23:59:59Z', 'SAT-LAST-SECOND');
  arrive('2027-03-28T00:00:00Z', 'SUN-FIRST-SECOND');
  // Sunday ends at 23:00 UTC (it is summer time by then): 22:59:59 UTC is 23:59:59 in London...
  arrive('2027-03-28T22:59:59Z', 'SUN-LAST-SECOND');
  // ...and 23:00:00 UTC is already Monday there.
  arrive('2027-03-28T23:00:00Z', 'MON-FIRST-SECOND');
  // A summer day, well clear of the change: Wednesday 31 March. 23:00 UTC on the 30th is its first second.
  arrive('2027-03-30T22:59:59Z', 'TUE-LAST-SECOND');
  arrive('2027-03-30T23:00:00Z', 'WED-FIRST-SECOND');
  h.clock.now = Date.parse('2027-03-31T12:00:00Z');
  const { token } = await again(AMIRA, secret);
  const references = async (from: string, to: string) => (await statementsOf(token, 'GBP', from, to))[0]?.lines.map((line) => `${line.date} ${line.reference}`);
  assert.deepEqual(await references('2027-03-27', '2027-03-27'), ['2027-03-27 SAT-LAST-SECOND']);
  assert.deepEqual(await references('2027-03-28', '2027-03-28'), ['2027-03-28 SUN-FIRST-SECOND', '2027-03-28 SUN-LAST-SECOND']);
  assert.deepEqual(await references('2027-03-29', '2027-03-29'), ['2027-03-29 MON-FIRST-SECOND']);
  assert.deepEqual(await references('2027-03-30', '2027-03-30'), ['2027-03-30 TUE-LAST-SECOND']);
  assert.deepEqual(await references('2027-03-31', '2027-03-31'), ['2027-03-31 WED-FIRST-SECOND']);
  // Days that meet share nothing and lose nothing: each day's closing balance is the next day's opening balance.
  const days = await Promise.all(['2027-03-27', '2027-03-28', '2027-03-29', '2027-03-30', '2027-03-31'].map(async (date) => (await statementsOf(token, 'GBP', date, date))[0] as Statement));
  for (let index = 1; index < days.length; index += 1) assert.equal(days[index]?.openingBalance, days[index - 1]?.closingBalance);
  const whole = (await statementsOf(token, 'GBP', '2027-03-27', '2027-03-31'))[0] as Statement;
  assert.equal(whole.lines.length, 6);
  assert.deepEqual([whole.openingBalance, whole.closingBalance], [days[0]?.openingBalance, days.at(-1)?.closingBalance]);
});

test('...and on the day the clocks go back (a 25-hour day), for the other provider', async () => {
  h = await start();
  const { secret } = await h.activate(BEN);
  const arrive = (iso: string, reference: string) => {
    h.clock.now = Date.parse(iso);
    h.providerB.receive(B, { currency: 'GBP', amount: '1.00', sender: 'Boundary Ltd', reference });
  };
  // Sunday 31 October 2027: summer time until 01:00 UTC. Its first second is 23:00 UTC on Saturday; its last is 23:59:59 UTC.
  arrive('2027-10-30T22:59:59Z', 'SAT-LAST-SECOND');
  arrive('2027-10-30T23:00:00Z', 'SUN-FIRST-SECOND');
  arrive('2027-10-31T23:59:59Z', 'SUN-LAST-SECOND');
  arrive('2027-11-01T00:00:00Z', 'MON-FIRST-SECOND');
  h.clock.now = Date.parse('2027-11-01T12:00:00Z');
  const { token } = await again(BEN, secret);
  const references = async (date: string) => (await statementsOf(token, 'GBP', date, date))[0]?.lines.map((line) => line.reference);
  assert.deepEqual(await references('2027-10-30'), ['SAT-LAST-SECOND']);
  assert.deepEqual(await references('2027-10-31'), ['SUN-FIRST-SECOND', 'SUN-LAST-SECOND']);
  assert.deepEqual(await references('2027-11-01'), ['MON-FIRST-SECOND']);
});

test('A PERIOD THAT CANNOT BE USED is refused and says which part: not dates, the wrong way round, in the future, longer than the span allowed (12 months unless set otherwise); so is a currency that is not one and a format that is not one', async () => {
  h = await start();
  const { token } = await signedIn(AMIRA);
  const today = day(h.clock.now); // 2026-11-11
  const refused = async (currency: string, from: string, to: string, fields: string[], format?: string) => {
    const reply = await get(token, currency, from, to, format);
    assert.deepEqual([reply.status, reply.json.error.fields], [400, fields], `${currency} ${from} ${to} ${format ?? ''}`);
    return reply;
  };
  for (const bad of ['2026-13-01', '2026-02-30', '11/11/2026', '2026-1-1', '', 'yesterday']) await refused('EUR', bad, today, ['from']);
  await refused('EUR', '2026-11-01', '2026-11-31', ['to']);
  assert.equal(reasonOf(await refused('EUR', '2026-11-10', '2026-11-09', ['from', 'to'])), 'statement_period');
  await refused('EUR', '2026-11-01', '2026-11-12', ['to']); // tomorrow
  // Twelve months: 12 November 2025 to 11 November 2026 is allowed; a day more is not.
  assert.equal((await get(token, 'EUR', '2025-11-12', today)).status, 200);
  await refused('EUR', '2025-11-11', today, ['from', 'to']);
  for (const currency of ['EU', 'EURO', 'E1R', '', 'everything']) await refused(currency, '2026-11-01', today, ['currency']);
  await refused('EUR', '2026-11-01', today, ['format'], 'pdf');
  await refused('EUR', '2026-11-01', today, ['format'], 'xlsx');
  // What was typed is on record cut down to letters, digits and dashes: a tag does not fit in the log.
  await refused('EUR', encodeURIComponent('<script>'), today, ['from']);
  await refused(encodeURIComponent('<b>'), '2026-11-01', today, ['currency']);
  const recorded = (await audit()).filter((entry) => entry.outcome === 'failure');
  assert.ok(recorded.some((entry) => entry.detail.from === 'script') && recorded.some((entry) => entry.detail.currency === 'b'));
  assert.ok(!recorded.some((entry) => /[<>]/.test(JSON.stringify(entry.detail))));
  // A single day, and today, are periods like any other.
  assert.equal((await get(token, 'EUR', today, today)).status, 200);
  // The span is a setting.
  await h.close();
  h = await start({ statementMaxMonths: 1 });
  const short = await signedIn(AMIRA);
  assert.equal((await get(short.token, 'EUR', '2026-10-12', today)).status, 200);
  assert.equal((await get(short.token, 'EUR', '2026-10-11', today)).status, 400);
});

test('AN EMPTY PERIOD still gives a valid statement: no transactions, opening = closing, nothing in and nothing out; before the first entry ever, during a quiet week, and for an account that has never had one', async () => {
  h = await start();
  const { secret } = await h.activate(AMIRA);
  // A quiet stretch after the sample history: nothing happens for ten days.
  h.clock.advance(10 * DAY);
  const { token } = await again(AMIRA, secret);
  const today = day(h.clock.now);
  const balances = (await h.call('GET', '/v1/balances', { token })).json.items as { currency: string; amount: string }[];
  const eur = balances.find((item) => item.currency === 'EUR')?.amount as string;
  const [quiet] = await statementsOf(token, 'EUR', day(h.clock.now - 3 * DAY), today);
  assert.deepEqual([quiet?.lines, quiet?.moneyIn, quiet?.moneyOut], [[], '0.00', '0.00']);
  assert.deepEqual([quiet?.openingBalance, quiet?.closingBalance], [new Big(eur).toFixed(2), new Big(eur).toFixed(2)], 'where the last entry before it left the balance');
  assert.doesNotThrow(() => assertReconciles(quiet as Statement));
  // Before anything in the ledger: the balance the first entry found.
  const first = (await statementsOf(token, 'EUR', day(h.clock.now - 80 * DAY), day(h.clock.now - 70 * DAY)))[0] as Statement;
  const everything = (await statementsOf(token, 'EUR', day(h.clock.now - 80 * DAY), today))[0] as Statement;
  assert.deepEqual([first.lines.length, first.openingBalance, first.closingBalance], [0, everything.openingBalance, everything.openingBalance]);
  assert.ok(everything.lines.length > 0);
  // The same as a spreadsheet and as a document: valid, and saying so.
  const csv = await csvOf(token, 'EUR', day(h.clock.now - 3 * DAY), today);
  const lines = csv.body.slice(1).trimEnd().split('\r\n');
  assert.deepEqual(lines.slice(1).map((line) => cells(line)[5]), ['Opening balance', 'Totals for the period', 'Closing balance']);
  assert.match(statementHtml([quiet as Statement]), /No transactions in this period/);
  // The other provider, the same.
  const ben = await signedIn(BEN);
  const [none] = await statementsOf(ben.token, 'USD', today, today);
  assert.deepEqual([none?.lines.length, none?.openingBalance === none?.closingBalance], [0, true]);
});

test('A LONG PERIOD IS COMPLETE OR REFUSED, never cut short: every page of the provider’s ledger is read (several hundred entries, both providers); more entries than the bound is refused before anything is issued', async () => {
  h = await start();
  const { secret: amiraSecret } = await h.activate(AMIRA);
  const { secret: benSecret } = await h.activate(BEN);
  // 230 entries for provider A (pages of 100) and 430 for provider B (pages of 200), a minute apart, odd amounts.
  let expectedA = new Big(0);
  let expectedB = new Big(0);
  h.clock.advance(DAY);
  const from = day(h.clock.now);
  for (let index = 0; index < 430; index += 1) {
    h.clock.advance(60_000);
    const amount = `${1 + (index % 7)}.${String((index * 37) % 100).padStart(2, '0')}`;
    if (index < 230) {
      h.providerA.account(A).receive({ currency: 'USD', amount, sender: `Sender ${index}`, reference: `A-${index}` });
      expectedA = expectedA.plus(amount);
    }
    h.providerB.receive(B, { currency: 'USD', amount, sender: `Sender ${index}`, reference: `B-${index}` });
    expectedB = expectedB.plus(amount);
  }
  h.clock.advance(60_000);
  const today = day(h.clock.now);
  for (const [email, secret, count, expected, prefix] of [[AMIRA, amiraSecret, 230, expectedA, 'A'], [BEN, benSecret, 430, expectedB, 'B']] as const) {
    const { token } = await again(email, secret);
    const before = (email === AMIRA ? h.providerA.seen : h.providerB.seen).length;
    const [statement] = await statementsOf(token, 'USD', from, today);
    assert.equal(statement?.lines.length, count, 'every entry, not the first page of them');
    assert.deepEqual(statement?.lines.map((line) => line.reference), Array.from({ length: count }, (_, index) => `${prefix}-${index}`), 'in order, none twice, none missing');
    assert.equal(statement?.moneyIn, expected.toFixed(2));
    assert.equal(new Big(statement?.openingBalance as string).plus(expected).toFixed(2), statement?.closingBalance);
    assert.doesNotThrow(() => assertReconciles(statement as Statement));
    // Several pages really were asked for.
    const pages = (email === AMIRA ? h.providerA.seen : h.providerB.seen).slice(before).filter((request) => /transactions\/find|activity\/ledger/.test(request.path)).length;
    assert.ok(pages >= 3, `${pages} pages`);
    // The spreadsheet has every one of them too.
    const csv = await csvOf(token, 'USD', from, today);
    assert.equal(csv.body.trimEnd().split('\r\n').length, 1 + count + 3);
  }

  // THE BOUND: one entry too many is refused. Nothing is issued, and the refusal is on record.
  await h.close();
  h = await start({ statementMaxEntries: 5 });
  for (const [email, receiveIn] of [[AMIRA, (currency: string, reference: string) => h.providerA.account(A).receive({ currency, amount: '1.00', reference })], [BEN, (currency: string, reference: string) => h.providerB.receive(B, { currency, amount: '1.00', reference })]] as const) {
    const receive = (reference: string) => receiveIn('USD', reference);
    const { secret } = await h.activate(email);
    h.clock.advance(DAY);
    const day0 = day(h.clock.now);
    for (let index = 0; index < 5; index += 1) receive(`R-${index}`);
    let { token } = await again(email, secret);
    assert.equal((await statementsOf(token, 'USD', day0, day0))[0]?.lines.length, 5, 'exactly at the bound: issued whole');
    // THE BOUND IS ON THE WHOLE ANSWER: two accounts that each fit do not fit together.
    for (let index = 0; index < 3; index += 1) receiveIn('EUR', `E-${index}`);
    assert.equal((await statementsOf(token, 'EUR', day0, day0))[0]?.lines.length, 3);
    const together = await get(token, 'all', day0, day0);
    assert.deepEqual([together.status, reasonOf(together), Object.keys(together.json)], [400, 'statement_too_long', ['error']], 'all accounts together: refused whole');
    receive('R-5');
    const refused = await get(token, 'USD', day0, day0);
    assert.deepEqual([refused.status, reasonOf(refused), Object.keys(refused.json)], [400, 'statement_too_long', ['error']], 'refused, with no statement and no part of one');
    assert.equal((await h.app.inject({ method: 'GET', url: url('USD', day0, day0, 'csv'), headers: { authorization: `Bearer ${token}` } })).statusCode, 400);
    // "All accounts" is bounded as a whole as well.
    ({ token } = await again(email, secret));
    assert.equal(reasonOf(await get(token, 'all', day(h.clock.now - 40 * DAY), day0)), 'statement_too_long');
    assert.ok((await audit()).some((entry) => entry.outcome === 'failure' && entry.detail.reason === 'statement_too_long' && entry.actor.label === email));
    // REFUSED BEFORE IT IS READ: the provider says how many there are on the first page, and no second page is asked for.
    for (let index = 0; index < 450; index += 1) receive(`M-${index}`);
    ({ token } = await again(email, secret));
    const seen = email === AMIRA ? h.providerA.seen : h.providerB.seen;
    const before = seen.length;
    assert.equal(reasonOf(await get(token, 'USD', day0, day0)), 'statement_too_long');
    assert.equal(seen.slice(before).filter((request) => /transactions\/find|activity\/ledger/.test(request.path)).length, 1, 'one page was enough to know');
  }
});

test('A LEDGER THAT DOES NOT ADD UP IS REFUSED, not issued: a balance that does not follow from the one before it, for either provider; the client is told only that it could not be made, and why is logged', async () => {
  h = await start();
  const today = day(h.clock.now);
  const from = day(h.clock.now - 30 * DAY);
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  assert.equal((await get(amira.token, 'GBP', from, today)).status, 200);
  assert.equal((await get(ben.token, 'GBP', from, today)).status, 200);
  // One entry in the middle of each ledger is a penny out.
  const rowA = h.providerA.account(A).ledgerForTests.filter((row) => row.currency === 'GBP')[2] as Record<string, unknown>;
  rowA.balance_amount = new Big(rowA.balance_amount as string).plus('0.01').toFixed(2);
  const rowB = h.providerB.ledgerForTests(B).filter((row) => row.currencyCode === 'GBP')[1] as Record<string, unknown>;
  rowB.balanceAfter = Number(new Big(rowB.balanceAfter as number).minus('0.01').toString());
  for (const { token } of [amira, ben]) {
    const reply = await get(token, 'GBP', from, today);
    assert.deepEqual([reply.status, reply.json], [502, { error: { kind: 'server', reason: 'statement_unreconciled' } }]);
    assert.equal((await h.app.inject({ method: 'GET', url: url('GBP', from, today, 'csv'), headers: { authorization: `Bearer ${token}` } })).statusCode, 502);
    // "All accounts" with one account that does not add up issues none of them.
    assert.equal((await get(token, 'all', from, today)).status, 502);
    // An account that does add up is not affected.
    assert.equal((await get(token, 'EUR', from, today)).status, 200);
  }
  assert.ok((await audit()).filter((entry) => entry.outcome === 'failure' && entry.detail.reason === 'statement_unreconciled').length >= 4);
  assert.ok(h.logs.some((line) => /statement refused: the ledger does not reconcile/.test(line) && /balance/.test(line)), 'why is in the log');
  // An entry with no balance at all is refused too.
  delete (h.providerA.account(A).ledgerForTests.filter((row) => row.currency === 'EUR')[1] as Record<string, unknown>).balance_amount;
  assert.notEqual((await get(amira.token, 'EUR', from, today)).status, 200);
});

test('AN EXCHANGE is described from the CLIENT’s side only: what was sold or bought and the client’s rate, on both accounts it touched; the provider’s rate, the margin and what Global Connect keeps are nowhere in the statement or the spreadsheet', async () => {
  h = await start();
  const { token } = await signedIn(AMIRA);
  const quote = await h.call('POST', '/v1/quotes', { token, body: { kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'EUR', amount: '5000.00', fixedSide: 'sell' } });
  assert.equal(quote.status, 200, JSON.stringify(quote.json));
  const booked = await h.call('POST', '/v1/conversions', { token, body: { quoteId: quote.json.id }, headers: { 'idempotency-key': 'statement-exchange-000001' } });
  assert.equal(booked.status, 200, JSON.stringify(booked.json));
  const record = (await h.stores.revenue.list()).find((row) => row.conversionId === booked.json.id);
  assert.ok(record && record.appliedBy === 'server' && record.providerRate !== record.clientRate, 'a margin was applied: the two rates differ');
  const today = day(h.clock.now);
  const [gbp, eur] = [(await statementsOf(token, 'GBP', today, today))[0] as Statement, (await statementsOf(token, 'EUR', today, today))[0] as Statement];
  const [sold, bought] = [gbp.lines.find((line) => line.type === 'exchange'), eur.lines.find((line) => line.type === 'exchange')];
  const terms = { soldAmount: booked.json.sellAmount, soldCurrency: 'GBP', boughtAmount: booked.json.buyAmount, boughtCurrency: 'EUR', rate: booked.json.rate, rateBase: booked.json.rateBase, rateQuote: booked.json.rateQuote };
  // The same terms the client was shown when they booked it, on both sides.
  assert.deepEqual(sold?.exchange, terms);
  assert.deepEqual(bought?.exchange, terms);
  assert.deepEqual([sold?.heading, sold?.moneyOut, sold?.moneyIn], ['Exchange', '5000.00', null]);
  assert.deepEqual([bought?.moneyIn, bought?.moneyOut], [new Big(booked.json.buyAmount).toFixed(2), null]);
  assert.equal(sold?.id, bought?.id);
  assert.ok(sold?.id);
  // NOWHERE: the provider's rate, its side of the amounts, the margin, the revenue.
  const csv = (await csvOf(token, 'all', today, today)).body;
  const everything = `${JSON.stringify([gbp, eur])}\n${csv}`;
  const document = statementHtml([gbp, eur]);
  for (const secret of [record.providerRate, record.providerBuyAmount, record.revenueAmount, String(record.marginBps), record.effectiveBps].filter((value): value is string => typeof value === 'string' && value.length > 2 && value !== record.clientRate && value !== record.clientBuyAmount && value !== record.clientSellAmount)) {
    assert.ok(!everything.includes(secret), `${secret} is in the statement`);
    assert.ok(!document.includes(secret), `${secret} is in the document`);
  }
  // (The document's WORDS are scanned; its style sheet, where "margin" is a measurement, is not part of them.)
  assert.equal(forbiddenInClientResponse(document.replace(/<style>[^]*?<\/style>/, '').replace(/<[^>]+>/g, ' ')), null);
  assert.equal(forbiddenInClientResponse(everything), null);
  assert.ok(csv.includes(`"1 ${terms.rateBase} = ${terms.rate} ${terms.rateQuote}"`), 'the spreadsheet has the client’s rate, in words');
  // AN EXCHANGE THIS SERVER HAS NO RECORD OF (or whose booking differed): printed as an exchange that moved money, with no rate at all.
  await h.stores.revenue.mutate(record.key, (current) => (current ? { ...current, mismatch: true } : current));
  const mismatched = (await statementsOf(token, 'EUR', today, today))[0]?.lines.find((line) => line.type === 'exchange');
  assert.deepEqual([mismatched?.exchange, mismatched?.heading, mismatched?.moneyIn], [null, 'Exchange', bought?.moneyIn]);
  // (So is one whose record never reached "booked".)
  await h.stores.revenue.mutate(record.key, (current) => (current ? { ...current, mismatch: false, status: 'failed' } : current));
  assert.equal((await statementsOf(token, 'EUR', today, today))[0]?.lines.find((line) => line.type === 'exchange')?.exchange, null);
  await h.stores.revenue.delete(record.key);
  assert.equal((await statementsOf(token, 'GBP', today, today))[0]?.lines.find((line) => line.type === 'exchange')?.exchange, null);
  // ANOTHER COMPANY's record is never read for this one, even one that names the same conversion.
  await h.stores.revenue.mutate('another-company:planted', () => ({ ...record, key: 'another-company:planted', companyId: 'another-company', clientRate: '9.9999' }));
  const withForeign = await get(token, 'GBP', today, today);
  assert.equal((withForeign.json.statements as Statement[])[0]?.lines.find((line) => line.type === 'exchange')?.exchange, null);
  assert.ok(!JSON.stringify(withForeign.json).includes('9.9999'));
  await h.stores.revenue.delete('another-company:planted');
  // The other provider: an exchange there is described the same way.
  const ben = await signedIn(BEN);
  const quoteB = await h.call('POST', '/v1/quotes', { token: ben.token, body: { kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'EUR', amount: '1000.00', fixedSide: 'sell' } });
  const bookedB = await h.call('POST', '/v1/conversions', { token: ben.token, body: { quoteId: quoteB.json.id }, headers: { 'idempotency-key': 'statement-exchange-000002' } });
  assert.equal(bookedB.status, 200, JSON.stringify(bookedB.json));
  const lineB = (await statementsOf(ben.token, 'EUR', day(h.clock.now), day(h.clock.now)))[0]?.lines.find((line) => line.type === 'exchange');
  assert.deepEqual([lineB?.exchange?.rate, lineB?.exchange?.soldAmount, lineB?.moneyIn], [bookedB.json.rate, bookedB.json.sellAmount, new Big(bookedB.json.buyAmount).toFixed(2)]);
});

test('THE SPREADSHEET is the same statement: UTF-8 with a byte-order mark, the columns always in the same order, the same figures as the JSON; and a payee or a reference that would be a formula arrives as words', async () => {
  h = await start();
  const { secret } = await h.activate(AMIRA);
  h.clock.advance(DAY);
  const account = h.providerA.account(A);
  const hostile = ['=HYPERLINK("http://evil.example","Click")', '+44 1632 960000', '-2+3', '@SUM(A1:A9)', '\tTabbed', '\rReturned', ' =1+1', 'Normal, with "quotes" and a comma', 'Zoë & Søn GmbH £€'];
  for (const [index, name] of hostile.entries()) {
    h.clock.advance(60_000);
    account.receive({ currency: 'EUR', amount: '10.00', sender: name, reference: index % 2 === 0 ? `=cmd|' /C calc'!A${index}` : `REF-${index}` });
  }
  const { token } = await again(AMIRA, secret);
  const today = day(h.clock.now);
  const reply = await csvOf(token, 'EUR', today, today);
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(reply.headers['content-disposition'], `attachment; filename="global-connect-statement-eur-${today}-to-${today}.csv"`);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.deepEqual([...reply.rawPayload.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'a UTF-8 byte-order mark');
  assert.ok(reply.body.startsWith(CSV_BOM));
  const lines = reply.body.slice(1).split('\r\n');
  assert.equal(lines.at(-1), '', 'every line ends CR LF');
  const rows = lines.slice(0, -1).map(cells);
  // THE COLUMNS: these, in this order, always.
  assert.deepEqual(rows[0], ['statement_reference', 'currency', 'period_from', 'period_to', 'date', 'type', 'counterparty', 'reference', 'id', 'sold_amount', 'sold_currency', 'bought_amount', 'bought_currency', 'your_rate', 'money_in', 'money_out', 'balance']);
  assert.deepEqual(rows[0], [...CSV_COLUMNS]);
  assert.ok(rows.every((row) => row.length === CSV_COLUMNS.length), 'every row has every column');
  // THE SAME FIGURES as the JSON (asked for at the same moment).
  const [statement] = await statementsOf(token, 'EUR', today, today);
  const body = rows.slice(1);
  assert.deepEqual(body.map((row) => row[5]), ['Opening balance', ...hostile.map(() => 'Payment received'), 'Totals for the period', 'Closing balance']);
  assert.deepEqual([body[0]?.[16], body.at(-1)?.[16], body.at(-2)?.[14], body.at(-2)?.[15]], [statement?.openingBalance, statement?.closingBalance, statement?.moneyIn, statement?.moneyOut]);
  assert.deepEqual(body.slice(1, -2).map((row) => [row[14], row[15], row[16]]), statement?.lines.map((line) => [line.moneyIn ?? '', line.moneyOut ?? '', line.balance]));
  assert.deepEqual(body.map((row) => [row[1], row[2], row[3]]), body.map(() => ['EUR', today.split('-').reverse().join('/'), today.split('-').reverse().join('/')]), 'dates are dd/mm/yyyy');
  // NO CELL IS A FORMULA: nothing begins with = + - @, a tab or a carriage return (a leading apostrophe makes it text).
  for (const row of rows) for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell) && !/^\s+[=+\-@]/.test(cell), JSON.stringify(cell));
  const names = body.slice(1, -2).map((row) => row[6]);
  assert.deepEqual(names.slice(0, 5), ["'=HYPERLINK(\"http://evil.example\",\"Click\")", "'+44 1632 960000", "'-2+3", "'@SUM(A1:A9)", "'Tabbed"].map((value, index) => (index === 4 ? names[4] : value)));
  assert.ok(names[4]?.startsWith("'") || names[4] === 'Tabbed');
  assert.equal(names[7], 'Normal, with "quotes" and a comma', 'quotes and commas survive');
  assert.equal(names[8], 'Zoë & Søn GmbH £€', 'accents and currency signs survive');
  assert.ok(body.slice(1, -2).filter((_, index) => index % 2 === 0).every((row) => row[7]?.startsWith("'=cmd")), 'references too');
  // In the raw text every dangerous cell opens with the apostrophe straight after its quote.
  assert.ok(!/(^|,)"[=+\-@\t\r]/m.test(reply.body.slice(1)));
  // No line break inside a cell: one line per row.
  assert.equal(rows.length, 1 + 1 + hostile.length + 2);
});

test('WHO MAY ASK: any member of the company who can see its activity (creator, approver, admin), signed in and in a company; nobody else; each download is on record with who, which company, which account, which period and which format', async () => {
  h = await start();
  const today = day(h.clock.now);
  const from = day(h.clock.now - 7 * DAY);
  assert.equal((await get(undefined, 'EUR', from, today)).status, 401);
  assert.equal((await get('not-a-token', 'EUR', from, today)).status, 401);
  // Every role in the company.
  for (const [id, role] of [['usr_stmt_creator', 'creator'], ['usr_stmt_approver', 'approver']] as const) {
    await h.stores.directory.saveUser({ id, email: `${role}@northfield.example`, name: `The ${role}`, passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
    await h.stores.directory.setMembership({ userId: id, companyId: 'co_northfield', role });
  }
  const secrets = new Map<string, string>();
  for (const email of [AMIRA, 'creator@northfield.example', 'approver@northfield.example']) {
    const { token, secret } = await signedIn(email);
    secrets.set(email, secret);
    assert.equal((await get(token, 'EUR', from, today)).status, 200, email);
    // The same people can see the account's activity: the statement gives nobody more than they had.
    assert.equal((await h.call('GET', '/v1/transactions?page=1&perPage=10', { token })).status, 200, email);
  }
  // Two companies, none chosen yet: no statement.
  const { secret } = await h.activate(DANA);
  const dana = (await h.login(DANA, secret)).json.token as string;
  assert.deepEqual([(await get(dana, 'EUR', from, today)).status, reasonOf(await get(dana, 'EUR', from, today))], [403, 'company_not_selected']);
  // Removed from the company: none.
  const amira = await again(AMIRA, secrets.get(AMIRA) as string);
  await h.stores.directory.removeMembership('usr_amira', 'co_northfield');
  assert.notEqual((await get(amira.token, 'EUR', from, today)).status, 200);
  await h.stores.directory.setMembership({ userId: 'usr_amira', companyId: 'co_northfield', role: 'admin' });
  // It needs no fresh code: nothing moves.
  assert.ok(!(await h.call('GET', '/v1/session', { token: amira.token })).json?.stepUpActions?.some((action: string) => /statement/.test(action)));

  // ON RECORD.
  const before = (await audit()).length;
  const made = await statementsOf(amira.token, 'EUR', from, today);
  await csvOf(amira.token, 'all', from, today);
  await get(amira.token, 'EUR', today, from);
  const entries = (await audit()).slice(0, (await audit()).length - before).reverse();
  assert.deepEqual(entries.map((entry) => [entry.outcome, entry.actor.label, entry.target?.type, entry.target?.id, entry.detail.currency, entry.detail.from, entry.detail.to, entry.detail.format]), [
    ['success', AMIRA, 'company', 'co_northfield', 'EUR', from, today, 'json'],
    ['success', AMIRA, 'company', 'co_northfield', 'all', from, today, 'csv'],
    ['failure', AMIRA, 'company', 'co_northfield', 'EUR', today, from, 'json'],
  ].map((row) => row));
  assert.equal(entries[0]?.detail.references, made[0]?.reference, 'the statement reference ties the record to the document');
  assert.equal(entries[0]?.detail.transactions, String(made[0]?.lines.length));
  assert.equal(entries[2]?.detail.reason, 'statement_period');
  // The record holds no figure and no counterparty: what was downloaded, not what was in it.
  assert.ok(!entries.some((entry) => /\d+\.\d{2}|Meridian|IBAN|GB00/.test(JSON.stringify(entry.detail))));
});

test('STATEMENTS ARE COUNTED per person per minute (each reads a whole period from the provider): past the allowance the answer is "too many requests", for JSON and CSV alike; another person is not affected and the next minute starts again', async () => {
  h = await start({ statementsPerMinute: 3 });
  const today = day(h.clock.now);
  const amira = await signedIn(AMIRA);
  const ben = await signedIn(BEN);
  assert.equal((await get(amira.token, 'EUR', today, today)).status, 200);
  assert.equal((await get(amira.token, 'EUR', today, today, 'csv')).status, 200);
  // (A request that is refused for its dates is counted too: it is the asking that is limited.)
  assert.equal((await get(amira.token, 'EUR', today, '2020-01-01')).status, 400);
  const limited = await get(amira.token, 'EUR', today, today);
  assert.deepEqual([limited.status, limited.json.error.kind, limited.headers['retry-after']], [429, 'rate_limited', '60']);
  assert.equal((await get(amira.token, 'all', today, today, 'csv')).status, 429);
  // A second session of the same person shares the allowance; another person has their own.
  const second = await again(AMIRA, amira.secret);
  assert.equal((await get(second.token, 'EUR', today, today)).status, 429);
  assert.equal((await get(ben.token, 'EUR', today, today)).status, 200);
  // Ordinary reads are not held up by it.
  assert.equal((await h.call('GET', '/v1/balances', { token: amira.token })).status, 200);
  h.clock.advance(61_000);
  assert.equal((await get(amira.token, 'EUR', today, today)).status, 200);
});

test('EVERY RESPONSE OF THE ROUTE IS SCANNED like every other (and the scan would catch it): a statement that named a margin, a mid rate or revenue, in JSON or in a CSV column or cell, fails', async () => {
  h = await start();
  const { token } = await signedIn(AMIRA);
  const today = day(h.clock.now);
  const [statement] = await statementsOf(token, 'GBP', day(h.clock.now - 20 * DAY), today);
  const json = JSON.stringify({ statements: [statement] });
  assert.equal(forbiddenInClientResponse(json), null);
  const csv = (await csvOf(token, 'GBP', day(h.clock.now - 20 * DAY), today)).body;
  assert.equal(forbiddenInClientResponse(csv), null);
  for (const leak of [json.replace('"moneyIn"', '"marginBps":50,"moneyIn"'), json.replace('"heading"', '"providerRate":"1.3","heading"'), json.replace('"lines"', '"revenue":"12.00","lines"'), json.replace('Payment received', 'Payment received at mid-market'), csv.replace('"your_rate"', '"your_rate","margin_percent"'), csv.replace('"Opening balance"', '"Opening balance, wholesale"'), `${csv}"revenue","12.00"\r\n`]) {
    assert.notEqual(forbiddenInClientResponse(leak), null, leak.slice(0, 80));
  }
  // The harness applies the scan to what the route really sends: a company whose NAME trips it makes the call throw.
  await h.stores.directory.updateCompany('co_northfield', (company) => ({ ...company, name: 'Wholesale Margin Traders Ltd' }));
  await assert.rejects(get(token, 'GBP', today, today), /sent a client something it must never see/);
});
