/**
 * Shared by the stress suites (stress.*.test.ts). Everything here goes through the harness in ../helpers.ts and
 * the public HTTP surface, the way approvals.test.ts and ops.test.ts do; `signIn`, `person` and `Browser` follow
 * the helpers of those files (which are not exported from them).
 *
 * WHAT MAKES A RACE HERE. The server is one process on a synchronous SQLite: two requests interleave only where
 * one of them awaits. The harness's `storeLatency` makes every store operation take a real turn of the event loop,
 * as a database round trip would, and the faulty providers below make every provider call take a turn (or a
 * number of them, or real time). `afterTurns(k, ...)` starts a competing request k turns of the event loop after
 * the first one, and the suites sweep k, so a race is tried at every point of the other request rather than at
 * one lucky interleaving.
 *
 * TWO STORE MODES are named in the suites. `latency`: `storeLatency` on (every store operation yields).
 * `inline`: the shipped in-process SQLite, where a request yields only at real I/O (password hashing, a provider
 * call, mail).
 */
import assert from 'node:assert/strict';

import { ProviderError } from '../../../src/api/errors';
import type { UserRole } from '../../../src/api/types';
import type { Config } from '../../src/config';
import { MockCurrencycloudPlatform } from '../../src/providers/currencycloudMock';
import { MockEqualsServer } from '../../src/providers/equals/mockServer';
import type { OpsRole } from '../../src/store/types';
import { AMIRA, BEN, confirmed, harness, OPS_PASSWORD, type Harness, type HarnessOptions } from '../helpers';

export const HOUR = 60 * 60_000;
/**
 * A stress run asks for many authenticator codes, and each fresh code moves the suite's clock on by 30 seconds;
 * the expiry tests move it by days. So that a permission obtained at the start of a round is still good when the
 * round fires, and nobody's session ends meanwhile, these three lifetimes are long. Nothing else about the server
 * is changed.
 */
export const LONG_LIVED: Partial<Config> = { stepUpTtlMs: 100 * HOUR, sessionIdleMs: 365 * 24 * HOUR, sessionAbsoluteMs: 730 * 24 * HOUR };

export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
export async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await turn();
}
/** Starts `run` after `count` turns of the event loop. */
export async function afterTurns<T>(count: number, run: () => Promise<T> | T): Promise<T> {
  await turns(count);
  return run();
}
/**
 * Runs `run` on a BUSY event loop: until it finishes, every turn of the loop is made to take `ms` of processor
 * time, as it does on a server with other work. Things that take real time off the event loop (password hashing)
 * then finish within the same turn or two of each other.
 */
export async function busyWhile<T>(ms: number, run: () => Promise<T>): Promise<T> {
  let busy = true;
  const spin = (): void => {
    if (!busy) return;
    const until = performance.now() + ms;
    while (performance.now() < until);
    setImmediate(spin);
  };
  setImmediate(spin);
  try {
    return await run();
  } finally {
    busy = false;
  }
}
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// --- Providers that are slow, time out or fail ----------------------------------------------------------------

/**
 * What a provider does with one request.
 *   ok             answered (after the delay)
 *   lost_response  carried out, but the answer never arrives (a network error)
 *   no_answer      never carried out, and a network error
 *   timeout_applied / timeout_unapplied   as the two above, reported as a timeout
 *   http_500       not carried out; the provider answers 500
 *   refused        not carried out; the provider answers 400 (a plain refusal)
 *   refused_applied  the payment EXISTS at the provider under this key, and this request is answered 400 (refused as a duplicate)
 *   hang_applied / hang_unapplied   the answer never comes at all (the server process "died" waiting for it);
 *                  the request was, or was not, carried out
 */
export interface Fault {
  delayTurns?: number;
  delayMs?: number;
  outcome?: 'ok' | 'lost_response' | 'no_answer' | 'timeout_applied' | 'timeout_unapplied' | 'http_500' | 'refused' | 'refused_applied' | 'hang_applied' | 'hang_unapplied';
}
export interface Seen {
  seq: number;
  method: string;
  path: string;
  /** For a payment: the key it was sent under. */
  key: string | null;
}
/** `key`: for a payment, the key it is sent under. `sameKeyInFlight`: another request to make a payment under that key is at the provider right now. */
export type Plan = (request: { method: string; path: string; key: string | null; sameKeyInFlight: boolean }) => Fault | null | undefined;

interface Faulty {
  plan: Plan | null;
  calls: Seen[];
  /** Requests under way at the provider right now, and the most there ever were. */
  inFlight: number;
  peak: number;
  /** Keys for which two requests to make the payment were at the provider at the same moment. */
  overlaps: string[];
  keysInFlight: Map<string, number>;
  /** Requests that are hanging: calling one lets it fail at last (so that no timer is left waiting for it). */
  hung: (() => void)[];
}
let sequence = 0;
/** A counter shared by both providers and by the tests, to put events in order. */
export const tick = (): number => (sequence += 1);

async function faulted<R>(self: Faulty, request: { method: string; path: string }, key: string | null, handle: () => Promise<R>, refusal: (status: number) => R): Promise<R> {
  self.calls.push({ seq: tick(), method: request.method, path: request.path, key });
  const sameKeyInFlight = key !== null && (self.keysInFlight.get(key) ?? 0) > 0;
  if (sameKeyInFlight) self.overlaps.push(key as string);
  if (key !== null) self.keysInFlight.set(key, (self.keysInFlight.get(key) ?? 0) + 1);
  const fault = self.plan?.({ method: request.method, path: request.path, key, sameKeyInFlight }) ?? null;
  self.inFlight += 1;
  self.peak = Math.max(self.peak, self.inFlight);
  try {
    if (!fault) return await handle();
    if (fault.delayTurns) await turns(fault.delayTurns);
    if (fault.delayMs) await sleep(fault.delayMs);
    switch (fault.outcome ?? 'ok') {
      case 'ok':
        return await handle();
      case 'lost_response':
        await handle();
        throw new TypeError('Network request failed');
      case 'no_answer':
        throw new TypeError('Network request failed');
      case 'timeout_applied':
        await handle();
        throw new ProviderError('timeout');
      case 'timeout_unapplied':
        throw new ProviderError('timeout');
      case 'http_500':
        return refusal(500);
      case 'refused':
        return refusal(400);
      case 'refused_applied':
        await handle();
        return refusal(400);
      case 'hang_applied':
        await handle();
        return await new Promise<R>((_, reject) => self.hung.push(() => reject(new TypeError('Network request failed'))));
      case 'hang_unapplied':
        return await new Promise<R>((_, reject) => self.hung.push(() => reject(new TypeError('Network request failed'))));
    }
    throw new Error('unreachable');
  } finally {
    self.inFlight -= 1;
    if (key !== null) self.keysInFlight.set(key, (self.keysInFlight.get(key) ?? 1) - 1);
  }
}

/** Provider A's mock, with a plan for how each request goes. Without a plan it is the mock itself. */
export class FaultyProviderA extends MockCurrencycloudPlatform implements Faulty {
  plan: Plan | null = null;
  calls: Seen[] = [];
  inFlight = 0;
  peak = 0;
  overlaps: string[] = [];
  keysInFlight = new Map<string, number>();
  hung: (() => void)[] = [];
  override async request(request: Parameters<MockCurrencycloudPlatform['request']>[0]): ReturnType<MockCurrencycloudPlatform['request']> {
    const raw = request.params?.unique_request_id;
    const key = request.method === 'POST' && request.path === '/v2/payments/create' ? String((Array.isArray(raw) ? raw[0] : raw) ?? '') : null;
    return faulted(this, request, key, () => super.request(request), (status) => ({
      status,
      body: JSON.stringify(
        status === 500
          ? { error_code: 'internal_server_error', error_messages: { base: [{ code: 'internal_server_error', message: 'internal server error', params: {} }] } }
          : { error_code: 'payment_create_failed', error_messages: { unique_request_id: [{ code: 'duplicate_request', message: 'duplicate request', params: {} }] } },
      ),
    }));
  }
}
/** Provider B's mock, likewise. */
export class FaultyProviderB extends MockEqualsServer implements Faulty {
  plan: Plan | null = null;
  calls: Seen[] = [];
  inFlight = 0;
  peak = 0;
  overlaps: string[] = [];
  keysInFlight = new Map<string, number>();
  hung: (() => void)[] = [];
  override async request(request: Parameters<MockEqualsServer['request']>[0]): ReturnType<MockEqualsServer['request']> {
    const key = request.method === 'POST' && request.path === '/v2/orders/payment' ? String((request.body as { clientReference?: string } | undefined)?.clientReference ?? '') : null;
    return faulted(this, request, key, () => super.request(request), (status) => ({
      status,
      body: JSON.stringify(status === 500 ? { code: 'internal_error', message: 'internal error' } : { code: 'duplicate_request', message: 'duplicate request', field: 'clientReference' }),
    }));
  }
}
export const isPaymentCreate = (request: { method: string; path: string }): boolean => request.method === 'POST' && (request.path === '/v2/payments/create' || request.path === '/v2/orders/payment');
export const isConversionCreate = (request: { method: string; path: string }): boolean => request.method === 'POST' && (request.path === '/v2/conversions/create' || request.path === '/v2/orders/trade');

// --- A harness, companies and people --------------------------------------------------------------------------

export interface Person {
  id: string;
  email: string;
  name: string;
  token: string;
  secret: string;
}
export interface Company {
  id: string;
  /** The sample person who is an admin of this company only. */
  admin: string;
  currency: string;
  amount: string;
  label: string;
  payee: string;
}
/** The two sample companies, one at each provider. Each has a seeded payee in the currency below. */
export const COMPANIES: Company[] = [
  { id: 'co_northfield', admin: AMIRA, currency: 'GBP', amount: '125.00', label: 'provider A', payee: 'sample-beneficiary-harbour' },
  { id: 'co_castlebrook', admin: BEN, currency: 'GBP', amount: '90.10', label: 'provider B', payee: 'sample-recipient-quayside' },
];
export const NORTHFIELD = COMPANIES[0] as Company;
export const CASTLEBROOK = COMPANIES[1] as Company;

export interface Stress {
  h: Harness;
  a: FaultyProviderA;
  b: FaultyProviderB;
}
/** A harness on faulty providers (which behave as the plain mocks until given a plan), with every store operation taking a turn unless told otherwise. */
export async function stressHarness(overrides: Partial<Config> = {}, options: HarnessOptions = {}): Promise<Stress> {
  const clock = options.clock ?? {
    now: Date.UTC(2026, 10, 11, 10, 0, 0),
    advance(ms: number) {
      clock.now += ms;
    },
  };
  const now = () => clock.now;
  const a = (options.providers?.a as FaultyProviderA | undefined) ?? new FaultyProviderA({ now, enforceOwnership: options.enforceOwnership, movingRates: false });
  const b = (options.providers?.b as FaultyProviderB | undefined) ?? new FaultyProviderB({ now, enforceOwnership: options.enforceOwnership, movingRates: false });
  const h = await harness({ ...LONG_LIVED, ...overrides }, undefined, { storeLatency: true, ...options, clock, providers: { a, b } });
  return { h, a, b };
}
export const faultyOf = (s: Stress, company: Company): FaultyProviderA | FaultyProviderB => (company.id === 'co_northfield' ? s.a : s.b);

/** Signs an existing sample person in and puts their session on the company. */
export async function signIn(h: Harness, email: string, companyId: string, known?: { secret: string }): Promise<Person> {
  const secret = known?.secret ?? (await h.activate(email)).secret;
  const reply = await h.login(email, secret);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const token = reply.json.token as string;
  if (!reply.json.session) assert.equal((await h.call('POST', '/v1/session/company', { token, body: { companyId } })).status, 200);
  const user = await h.stores.directory.findUserByEmail(email);
  return { id: user?.id as string, email, name: user?.name as string, token, secret };
}
/** A new person in the company with the given role, signed in. */
export async function person(h: Harness, name: string, companyId: string, role: UserRole): Promise<Person> {
  const id = `usr_${name.toLowerCase()}`;
  const email = `${name.toLowerCase()}@client.example`;
  await h.stores.directory.saveUser({ id, email, name, passwordHash: null, totpSecret: null, lastTotpStep: 0, recoveryCodeHashes: [], activatedAt: null });
  await h.stores.directory.setMembership({ userId: id, companyId, role });
  return signIn(h, email, companyId);
}
/** The company's sample admin, a creator, and `approvers` approvers, all signed in. */
export async function team(h: Harness, company: Company, approvers = 1, options: { admin?: boolean } = {}): Promise<{ admin: Person; creator: Person; approvers: Person[] }> {
  const tag = company.id === 'co_northfield' ? 'N' : 'C';
  const creator = await person(h, `Cara${tag}`, company.id, 'creator');
  // (`admin: false`: a test that has no use for the company's sample admin does not pay for setting one up; it gets the creator back in that place.)
  const admin = options.admin === false ? creator : await signIn(h, company.admin, company.id);
  const list: Person[] = [];
  for (let index = 0; index < approvers; index += 1) list.push(await person(h, `Abel${tag}${index + 1}`, company.id, 'approver'));
  return { admin, creator, approvers: list };
}

// --- Money actions --------------------------------------------------------------------------------------------

export const reasonOf = (reply: { json: any }): string | undefined => reply.json?.error?.reason ?? reply.json?.error?.kind;
let keys = 0;
export const newKey = (prefix = 'stress'): string => `${prefix}-key-${String((keys += 1)).padStart(8, '0')}`;
export interface PaymentBody {
  beneficiaryId: string;
  amount: string;
  currency: string;
  reference: string;
  reason: string;
}
export const bodyOf = (company: Company, change: Partial<PaymentBody> = {}): PaymentBody => ({ beneficiaryId: company.payee, amount: company.amount, currency: company.currency, reference: 'INV-1', reason: 'Invoice', ...change });

/** One permission to create this exact payment under this key. */
export const createGrant = (h: Harness, who: Person, body: PaymentBody, key: string): Promise<string> => h.stepUp(who.token, who.secret, 'payment.create', { ...body, idempotencyKey: key });
/** The create request itself, with a permission already in hand: nothing between the caller and the server but the request. */
export const sendCreate = (h: Harness, who: Person, body: PaymentBody, key: string, grant: string) => h.call('POST', '/v1/payments', { token: who.token, body, headers: { 'idempotency-key': key, 'x-step-up-token': grant } });
/** Creates a payment (permission, then request) and returns its id. */
export async function createPayment(h: Harness, company: Company, who: Person, change: Partial<PaymentBody> = {}, key = newKey()): Promise<{ id: string; key: string; body: PaymentBody }> {
  const body = bodyOf(company, change);
  const reply = await sendCreate(h, who, body, key, await createGrant(h, who, body, key));
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return { id: reply.json.id as string, key, body };
}
export type Decision = 'approve' | 'reject' | 'cancel';
export const decisionGrant = (h: Harness, who: Person, action: Decision, paymentId: string): Promise<string> => h.stepUp(who.token, who.secret, `payment.${action}`, { paymentId });
export const sendDecision = (h: Harness, who: Person, action: Decision, paymentId: string, grant: string) => h.call('POST', `/v1/payments/${paymentId}/${action}`, { token: who.token, headers: { 'x-step-up-token': grant } });
export async function decide(h: Harness, who: Person, action: Decision, paymentId: string) {
  return sendDecision(h, who, action, paymentId, await decisionGrant(h, who, action, paymentId));
}

/** The provider's own record of the payments it made for the company's account (seeded history left out). */
export function providerPayments(h: Harness, company: Pick<Company, 'id'>): { key: string; amount: string; id: string }[] {
  if (company.id === 'co_northfield') {
    return ((h.providerA as any).accounts.get('sample-contact-0001').mock.state.payments as any[]).filter((row) => row.unique_request_id).map((row) => ({ key: String(row.unique_request_id), amount: String(row.amount), id: String(row.id) }));
  }
  return ((h.providerB as any).states.get('S00001').paymentOrders as any[]).filter((row) => row.clientReference).map((row) => ({ key: String(row.clientReference), amount: String(row.payments.amount), id: String(row.orderId) }));
}
/** The provider's own record of a payee, to change it behind the server's back. */
export function providerPayee(h: Harness, company: Company): any {
  if (company.id === 'co_northfield') return (h.providerA as any).accounts.get('sample-contact-0001').mock.state.beneficiaries.find((row: any) => row.id === company.payee);
  return (h.providerB as any).states.get('S00001').recipients.find((row: any) => row.id === company.payee);
}
/** Changes the payee's bank details at the provider, behind the server's back. Returns how to put them back. */
export function editPayee(h: Harness, company: Company): () => void {
  const row = providerPayee(h, company);
  if (company.id === 'co_northfield') {
    const before = row.account_number;
    row.account_number = '99999999';
    return () => void (row.account_number = before);
  }
  const before = row.accountIdentifier;
  row.accountIdentifier = '11111111';
  return () => void (row.accountIdentifier = before);
}
/** The company's balance in a currency, as the server reports it to the client. */
export async function balanceOf(h: Harness, who: Person, currency: string): Promise<string> {
  const reply = await h.call('GET', '/v1/balances', { token: who.token });
  assert.equal(reply.status, 200);
  return (reply.json.items as { currency: string; amount: string }[]).find((row) => row.currency === currency)?.amount ?? '0';
}
/** The audit log verifies: one unbroken chain, nothing missing, nothing forked. */
export function assertAuditIntact(h: Harness, where: string): void {
  const result = h.stores.verifyAudit();
  assert.equal(result.ok, true, `${where}: the audit log does not verify: ${JSON.stringify(result)}`);
}

// --- The ops console ------------------------------------------------------------------------------------------

/** A browser, as far as the console can tell: a cookie jar and the CSRF field of the last page (as in ops.test.ts). */
export class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  /** Sent with every request (for example the address a proxy says the request came from). */
  headers: Record<string, string> = {};
  constructor(private readonly h: Harness) {}
  async request(method: 'GET' | 'POST', url: string, form?: Record<string, string>) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await this.h.app.inject({
      method,
      url,
      headers: { ...this.headers, ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      ...(form ? { payload: new URLSearchParams(form).toString() } : {}),
    });
    for (const line of [response.headers['set-cookie'] ?? []].flat()) {
      const [pair = ''] = line.split(';');
      const at = pair.indexOf('=');
      if (/Max-Age=0/.test(line)) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const csrf = /name="_csrf" value="([^"]+)"/.exec(response.body);
    if (csrf?.[1]) this.csrf = csrf[1];
    return { status: response.statusCode, body: response.body, location: String(response.headers.location ?? '') };
  }
  get(url: string) {
    return this.request('GET', url);
  }
  post(url: string, form: Record<string, string> = {}) {
    return this.request('POST', url, { _csrf: this.csrf, ...form });
  }
}
export interface Staff {
  browser: Browser;
  id: string;
  email: string;
  secret: string;
  recoveryCodes: string[];
  /** Press the button, read the confirmation page, press Confirm (helpers.ts `confirmed`). */
  act: (url: string, form?: Record<string, string>) => ReturnType<Browser['post']>;
}
/** A member of staff: created, activated through the console's own pages, and signed in. */
export async function staff(h: Harness, email: string, role: OpsRole): Promise<Staff> {
  const user = (await h.stores.ops.users.findByEmail(email)) ?? (await h.opsAuth.createUser(email, 'Staff Person', role));
  const { activationCode } = await h.opsAuth.createInvite(user.id);
  const browser = new Browser(h);
  assert.equal((await browser.get('/ops/activate')).status, 200);
  assert.match((await browser.post('/ops/activate', { activationCode })).body, /Choose a password/);
  const enrol = await browser.post('/ops/activate/password', { activationCode, password: OPS_PASSWORD });
  const secret = /<p class="secret">([A-Z2-7]+)<\/p>/.exec(enrol.body)?.[1] ?? '';
  assert.ok(secret.length >= 32, enrol.body.slice(0, 400));
  const done = await browser.post('/ops/activate/confirm', { activationCode, code: h.code(secret) });
  assert.equal(done.status, 200, done.body.slice(0, 400));
  const recoveryCodes = [...done.body.matchAll(/<li>([A-Z2-7-]+)<\/li>/g)].map((match) => match[1] as string);
  await browser.get('/ops/login');
  const first = await browser.post('/ops/login', { email, password: OPS_PASSWORD });
  const challengeId = /name="challengeId" value="([^"]+)"/.exec(first.body)?.[1] ?? '';
  const reply = await browser.post('/ops/login/verify', { challengeId, code: h.freshCode(secret) });
  assert.equal(reply.status, 303, reply.body.slice(0, 400));
  await browser.get('/ops/users');
  return { browser, id: user.id, email, secret, recoveryCodes, act: (url, form = {}) => confirmed((to, fields) => browser.post(to, fields), url, form) };
}
