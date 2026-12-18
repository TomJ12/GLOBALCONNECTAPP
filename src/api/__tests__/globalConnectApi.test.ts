import { GlobalConnectApi } from '../adapters/globalConnectApi';
import type { NewPayment } from '../types';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const SESSION = {
  user: { id: 'u1', email: 'a@b.example', displayName: 'A' },
  company: { id: 'co1', name: 'Co Ltd' },
  role: 'admin',
  capabilities: { forwardContracts: false, paymentApprovals: true },
  stepUpActions: ['payment.create'],
};
const PAYMENT = {
  id: 'p1',
  shortReference: 'R1',
  amount: '10.00',
  currency: 'GBP',
  beneficiaryId: 'b1',
  beneficiaryName: 'B',
  reference: 'ref',
  status: 'processing',
  route: null,
  fee: null,
  estimatedArrival: null,
  createdAt: '2026-11-11T10:00:00.000Z',
};

function setup(routes: Record<string, { status?: number; body: unknown } | (() => never)>) {
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const route = routes[`${init.method} ${url.replace('https://api.test/v1', '')}`];
    if (!route) return { status: 404, text: async () => JSON.stringify({ error: { kind: 'not_found' } }) };
    if (typeof route === 'function') return route();
    return { status: route.status ?? 200, text: async () => (typeof route.body === 'string' ? route.body : JSON.stringify(route.body)) };
  }) as unknown as typeof fetch;
  return { api: new GlobalConnectApi({ baseUrl: 'https://api.test/', fetch: fakeFetch }), calls };
}

const signedIn = { 'POST /auth/login/verify': { body: { token: 't'.repeat(40), user: SESSION.user, companies: [SESSION.company], session: SESSION } } };
const input: NewPayment = { beneficiaryId: 'b1', amount: '10.00', currency: 'GBP', reference: 'ref', reason: 'ref', idempotencyKey: 'payment-key-1' };

describe('GlobalConnectApi', () => {
  it('keeps the session token to itself and sends it as a bearer token', async () => {
    const { api, calls } = setup({ ...signedIn, 'GET /balances': { body: { items: [], truncated: false } } });
    const result = await api.completeSignIn('c1', ' 123456 ', 'totp');
    expect(JSON.stringify(result)).not.toContain('tttt');
    expect(calls[0]?.body).toEqual({ challengeId: 'c1', code: '123456', method: 'totp' });
    expect(calls[0]?.headers.Authorization).toBeUndefined();
    await api.listBalances();
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${'t'.repeat(40)}`);
    await api.signOut();
    expect(calls[2]).toMatchObject({ url: 'https://api.test/v1/auth/logout', method: 'POST' });
    await api.listBalances();
    expect(calls[3]?.headers.Authorization).toBeUndefined();
  });

  it('attaches a step-up permission only to the exact payload it was granted for, once', async () => {
    const { api, calls } = setup({
      ...signedIn,
      'POST /step-up': { body: { token: 's'.repeat(40), expiresInSeconds: 120 } },
      'POST /payments': { body: PAYMENT },
    });
    await api.completeSignIn('c1', '123456', 'totp');
    await api.authorizeAction('payment.create', input, '654321');
    expect(calls[1]?.body).toEqual({ action: 'payment.create', payload: input, code: '654321' });

    // A different amount does not get the token.
    await api.createPayment({ ...input, amount: '99.00' });
    expect(calls[2]?.headers['X-Step-Up-Token']).toBeUndefined();
    await api.createPayment(input);
    expect(calls[3]?.headers).toMatchObject({ 'X-Step-Up-Token': 's'.repeat(40), 'Idempotency-Key': 'payment-key-1' });
    expect(calls[3]?.body).toEqual({ beneficiaryId: 'b1', amount: '10.00', currency: 'GBP', reference: 'ref', reason: 'ref' });
    await api.createPayment(input);
    expect(calls[4]?.headers['X-Step-Up-Token']).toBeUndefined();
  });

  it('cancels a held payment with a code bound to that payment, and reads what the server says about a held payment', async () => {
    const held = { ...PAYMENT, id: 'hp_1', status: 'awaiting_approval', held: { state: 'awaiting_approval', createdBy: 'Cara', createdByYou: true, approvalsRequired: 1, approvals: [], expiresAt: '2026-11-13T10:00:00.000Z', canApprove: false, canCancel: true, approvers: ['Abel'] } };
    const { api, calls } = setup({
      ...signedIn,
      'POST /step-up': { body: { token: 's'.repeat(40), expiresInSeconds: 120 } },
      'POST /payments': { body: held },
      'POST /payments/hp_1/cancel': { body: { ok: true } },
    });
    await api.completeSignIn('c1', '123456', 'totp');
    const created = await api.createPayment(input);
    expect(created.held).toMatchObject({ createdByYou: true, canApprove: false, canCancel: true, approvers: ['Abel'] });
    await api.authorizeAction('payment.cancel', { paymentId: 'hp_1' }, '654321');
    // A permission for one payment is not sent with another.
    await api.cancelPayment('hp_2').catch(() => undefined);
    expect(calls.at(-1)?.headers['X-Step-Up-Token']).toBeUndefined();
    await api.cancelPayment('hp_1');
    expect(calls.at(-1)).toMatchObject({ url: 'https://api.test/v1/payments/hp_1/cancel', method: 'POST' });
    expect(calls.at(-1)?.headers['X-Step-Up-Token']).toBe('s'.repeat(40));
  });

  it('maps server errors to the neutral kinds and reasons, and bad responses to malformed_response', async () => {
    const { api } = setup({
      'POST /auth/login': { status: 429, body: { error: { kind: 'rate_limited', reason: 'locked', retryAfterSeconds: 120 } } },
      'GET /balances': { status: 401, body: { error: { kind: 'unauthorized' } } },
      'GET /company': { body: { unexpected: true } },
      'GET /forwards': { body: '{"items": [' },
      'GET /beneficiaries': { status: 502, body: '<html>bad gateway</html>' },
      'GET /approvals': () => {
        throw new TypeError('Network request failed');
      },
    });
    await expect(api.signIn('A@B.example', 'pw')).rejects.toMatchObject({ kind: 'rate_limited', reason: 'locked', retryAfterSeconds: 120 });
    await expect(api.listBalances()).rejects.toMatchObject({ kind: 'unauthorized' });
    await expect(api.getCompanyProfile()).rejects.toMatchObject({ kind: 'malformed_response' });
    await expect(api.listForwardContracts()).rejects.toMatchObject({ kind: 'malformed_response' });
    await expect(api.listBeneficiaries()).rejects.toMatchObject({ kind: 'server', outcomeUnknown: true });
    await expect(api.listPendingApprovals()).rejects.toMatchObject({ kind: 'network' });
    await expect(api.getRate('GBP', 'USD')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('signs out everywhere with the permission for exactly that, drops its token, and reads which phone opened a session', async () => {
    const { api, calls } = setup({
      ...signedIn,
      'POST /step-up': { body: { token: 'g'.repeat(40), expiresInSeconds: 120 } },
      'POST /account/sign-out-everywhere': { body: { ok: true } },
      'GET /account/sessions': { body: { items: [{ id: 'a'.repeat(24), current: true, device: 'Phone', phone: 'Work phone', signedInAt: '2026-12-17T10:00:00.000Z', lastActiveAt: '2026-12-17T10:15:00.000Z' }, { id: 'b'.repeat(24), current: false, device: 'Chrome on Windows', signedInAt: '2026-12-17T09:00:00.000Z', lastActiveAt: '2026-12-17T09:15:00.000Z' }] } },
      'GET /balances': { body: { items: [], truncated: false } },
    });
    await api.completeSignIn('c1', '123456', 'totp');
    expect((await api.selfService.listSessions()).map((item) => item.phone ?? null)).toEqual(['Work phone', null]);
    // No permission waiting: the request carries none (and the server refuses it).
    await api.signOutEverywhere();
    expect(calls.at(-1)?.headers['X-Step-Up-Token']).toBeUndefined();
    // (That call dropped the token, as a real one would have ended the session. Sign in again for the real thing.)
    await api.completeSignIn('c1', '123456', 'totp');
    await api.authorizeAction('account.sign_out_everywhere', {}, '123456');
    await api.signOutEverywhere();
    expect(calls.at(-1)).toMatchObject({ url: 'https://api.test/v1/account/sign-out-everywhere', method: 'POST', body: {} });
    expect(calls.at(-1)?.headers['X-Step-Up-Token']).toBe('g'.repeat(40));
    await api.listBalances();
    expect(calls.at(-1)?.headers.Authorization).toBeUndefined();
    // A permission fetched for a request the person then cancelled can be thrown away.
    await api.completeSignIn('c1', '123456', 'totp');
    await api.authorizeAction('account.sign_out_everywhere', {}, '123456');
    api.deviceKeys.discardAuthorization('account.sign_out_everywhere', {});
    await api.signOutEverywhere();
    expect(calls.at(-1)?.headers['X-Step-Up-Token']).toBeUndefined();
  });

  it('statements: asks for the account and period, checks the sums of what arrives before anything is shown, and takes the spreadsheet as text', async () => {
    const statement = {
      reference: 'GC-ST-20261218-ABCDEFGH',
      generatedAt: '2026-12-18T09:30:00.000Z',
      currency: 'EUR',
      period: { from: '2026-11-17', to: '2026-12-17' },
      issuer: { name: 'Global Connect', addressLines: ['35/37 Ludgate Hill'], phone: '+44 203 667 3000', email: 'info@globalconnect.co.uk' },
      holder: { name: 'Northfield Trading Ltd', addressLines: [], accountNumber: null, sortCode: null, iban: null, bic: null },
      openingBalance: '100.00',
      moneyIn: '10.00',
      moneyOut: '0.00',
      closingBalance: '110.00',
      lines: [{ date: '2026-11-20', postedAt: '2026-11-20T10:00:00.000Z', type: 'payment_received', heading: 'Payment received', counterparty: 'A payer', reference: null, id: null, exchange: null, moneyIn: '10.00', moneyOut: null, balance: '110.00' }],
      disclosure: '[REGULATORY DISCLOSURE]',
    };
    const query = '?currency=EUR&from=2026-11-17&to=2026-12-17';
    const csv = '\uFEFF"statement_reference","currency"\r\n"GC-ST-20261218-ABCDEFGH","EUR"\r\n';
    const { api, calls } = setup({ ...signedIn, [`GET /statements${query}`]: { body: { statements: [statement] } }, [`GET /statements${query}&format=csv`]: { body: csv } });
    await api.completeSignIn('c1', '123456', 'totp');
    const request = { currency: 'EUR', from: '2026-11-17', to: '2026-12-17' };
    expect(await api.statements.get(request)).toEqual([statement]);
    expect(calls.at(-1)).toMatchObject({ url: `https://api.test/v1/statements${query}`, method: 'GET' });
    expect(calls.at(-1)?.headers.Authorization).toBe(`Bearer ${'t'.repeat(40)}`);
    expect(await api.statements.csv(request)).toBe(csv);
    expect(calls.at(-1)?.headers.Accept).toBe('text/csv');

    // A statement whose sums do not hold is not handed on, wherever the fault arose.
    for (const wrong of [{ ...statement, closingBalance: '110.01' }, { ...statement, moneyIn: '11.00' }, { ...statement, lines: [{ ...statement.lines[0], balance: '109.00' }] }]) {
      const tampered = setup({ ...signedIn, [`GET /statements${query}`]: { body: { statements: [wrong] } } });
      await tampered.api.completeSignIn('c1', '123456', 'totp');
      await expect(tampered.api.statements.get(request)).rejects.toMatchObject({ kind: 'server', reason: 'statement_unreconciled' });
    }
    // Something that is not a statement, or not the spreadsheet, is not passed off as one.
    const odd = setup({ ...signedIn, [`GET /statements${query}`]: { body: { statements: [{ ...statement, openingBalance: 100 }] } }, [`GET /statements${query}&format=csv`]: { body: '<html>Sign in</html>' } });
    await odd.api.completeSignIn('c1', '123456', 'totp');
    await expect(odd.api.statements.get(request)).rejects.toMatchObject({ kind: 'malformed_response' });
    await expect(odd.api.statements.csv(request)).rejects.toMatchObject({ kind: 'malformed_response' });
    // The backend's refusals arrive with their reasons.
    const refused = setup({ ...signedIn, [`GET /statements${query}`]: { status: 400, body: { error: { kind: 'validation', reason: 'statement_too_long' } } } });
    await refused.api.completeSignIn('c1', '123456', 'totp');
    await expect(refused.api.statements.get(request)).rejects.toMatchObject({ kind: 'validation', reason: 'statement_too_long' });
  });

  it('times out a request that never answers', async () => {
    const hang = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch;
    const api = new GlobalConnectApi({ baseUrl: 'https://api.test', fetch: hang, requestTimeoutMs: 30 });
    await expect(api.listBalances()).rejects.toMatchObject({ kind: 'timeout', outcomeUnknown: true });
  });
});
