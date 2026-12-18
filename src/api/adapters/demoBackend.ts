/**
 * The offline demo backend, used when EXPO_PUBLIC_API_URL is not set: the
 * Currencycloud-shaped client wired to an in-memory server, plus a stand-in
 * for Global Connect sign-in. Nothing here touches the network.
 *
 *   screens -> ProviderClient -> CurrencycloudClient -> Transport
 *                                 (validate + map)      (MockCurrencycloudServer)
 *
 * THE SIGN-IN HERE CHECKS NOTHING REAL. It accepts any email and password and
 * one fixed sample code, so the screens can be shown without a server. The real
 * rules (password hashing, authenticator codes, lockout, step-up tokens) live
 * in server/.
 */
import { disclosures } from '@/config/disclosures';
import { ISSUER } from '@/config/issuer';
import { fakeSignature } from '@/device/fakeDeviceKeyStore';
import { enrolmentMessage, payloadHash } from '@/device/messages';
import { buildStatement, StatementError, statementReference } from '@/statements/build';
import { statementsCsv } from '@/statements/csv';
import { londonDateOf, periodBounds, periodProblem } from '@/statements/period';

import type { AuthClient, DeviceKeysClient, StatementsClient } from '../auth';
import { canonicalJson } from '../canonical';
import { ProviderError } from '../errors';
import type { MockControls } from '../mockControls';
import type { ProviderClient } from '../provider';
import type { ActivationResult, ActivationStart, CodeMethod, DeviceChallenge, LoginChallenge, Session, SessionUser, SignInResult, Statement, StatementRequest, StepUpAction, TotpEnrolment } from '../types';
import { CurrencycloudClient } from './currencycloud/client';
import { MockCurrencycloudServer } from './currencycloud/mockServer';

/** The one authenticator code the demo accepts. */
export const DEMO_CODE = '000000';
export const DEMO_RECOVERY_CODE = 'SAMPLE-RECOVERY';
export const DEMO_ACTIVATION_CODE = 'SAMPLE-ACTIVATION';
/** Not a real key: the demo never checks a code computed from it. */
const DEMO_TOTP_KEY = 'SAMPLEKEYSAMPLEKEYSAMPLEKEY23456';
const DEMO_COMPANY = { id: 'demo-company', name: 'Northfield Trading Ltd' };
export const DEMO_MIN_PASSWORD_LENGTH = 12;

export interface DemoBackendOptions {
  getControls: () => MockControls;
  planName: string | null;
  /** Server clock. */
  now?: () => number;
  /** Device clock, when a test wants it to differ from the server's. Defaults to `now`. */
  clientNow?: () => number;
  requestTimeoutMs?: number;
  random?: () => number;
  /** Biometric sign-in, with the STAND-IN key store's signatures (tests and demonstrations only). Off by default: see below. */
  deviceKeys?: boolean;
}

export interface DemoBackend {
  client: ProviderClient;
  auth: AuthClient;
  /** Restore the sample data. */
  reset: () => void;
  /** Tests: open a session without going through the screens. */
  signInDirectly: (email?: string) => Promise<Session>;
}

function displayNameFor(email: string): string {
  return email.split('@')[0] ?? email;
}

export function createDemoBackend(options: DemoBackendOptions): DemoBackend {
  const server = new MockCurrencycloudServer({ getControls: options.getControls, now: options.now, random: options.random });
  const client = new CurrencycloudClient(server, {
    planName: options.planName,
    now: options.clientNow ?? options.now,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  let pendingEmail: string | null = null;
  let user: SessionUser | null = null;
  let activating = false;

  const withDeviceKeys = options.deviceKeys === true;
  const sessionFor = (who: SessionUser): Session => ({
    user: who,
    company: DEMO_COMPANY,
    role: 'admin',
    capabilities: { forwardContracts: true, paymentApprovals: true, deviceKeys: withDeviceKeys },
    stepUpActions: ['payment.create', 'payment.approve', 'payment.reject', 'beneficiary.create', 'account.sign_out_everywhere', ...(withDeviceKeys ? (['device.enrol', 'device.remove'] as const) : [])],
  });

  const openSession = async (email: string): Promise<Session> => {
    await client.authenticate(email, 'demo-api-key');
    user = { id: `demo-user-${email.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, email, displayName: displayNameFor(email) };
    return sessionFor(user);
  };

  /**
   * BIOMETRIC SIGN-IN, IN THE DEMO. Off unless a test (or a demonstration) turns it on with `deviceKeys: true`,
   * because the demo cannot check a real phone's signature: it accepts the stand-in key store's
   * (device/fakeDeviceKeyStore.ts). It mirrors what the server does: phones are registered with a code and the
   * phone's proof, up to a limit; a question is random, works once and for a minute, and is for one phone and one
   * purpose (and, for a step-up, one action and payload); a wrong answer, a used or expired question and a
   * removed phone all get the same refusal. It has no lockout and no audit log: those are the server's.
   */
  const DEVICE_LIMIT = 3;
  const DEVICE_QUESTION_MS = 60_000;
  const phones: { id: string; owner: string; publicKey: string; name: string; platform: 'ios' | 'android'; addedAt: string; lastUsedAt: string | null }[] = [];
  const questions = new Map<string, { deviceId: string; purpose: 'sign_in' | 'step_up'; message: string; expiresAt: number; action?: StepUpAction; payload?: string; owner?: string }>();
  /** Fresh checks by CODE that are waiting to be spent on registering or removing a phone, by action and exact payload. */
  const deviceGrants = new Map<string, string>();
  let made = 0;
  const invalid = () => new ProviderError('validation', { reason: 'device_invalid' });
  const ask = (deviceId: string, purpose: 'sign_in' | 'step_up', keep: boolean, more: { action?: StepUpAction; payload?: string; owner?: string } = {}): DeviceChallenge => {
    made += 1;
    const challengeId = `demo-question-${made}-${Date.now().toString(36)}`;
    const message = ['Global Connect device check v1', `purpose: ${purpose}`, `challenge: ${challengeId}`, `device: ${deviceId}`, `session: ${purpose === 'step_up' ? 'demo' : '-'}`, `company: ${purpose === 'step_up' ? DEMO_COMPANY.id : '-'}`, `action: ${more.action ?? '-'}`, `payload: ${more.payload ?? '-'}`].join('\n');
    if (keep) questions.set(challengeId, { deviceId, purpose, message, expiresAt: Date.now() + DEVICE_QUESTION_MS, ...more });
    return { challengeId, message, expiresInSeconds: DEVICE_QUESTION_MS / 1000 };
  };
  /** A question is taken (used up) the moment an answer arrives; then everything about it is checked. */
  const answered = (challengeId: string, signature: string, purpose: 'sign_in' | 'step_up') => {
    const question = questions.get(challengeId);
    questions.delete(challengeId);
    const phone = question ? phones.find((item) => item.id === question.deviceId) : undefined;
    if (!question || !phone || question.purpose !== purpose || question.expiresAt <= Date.now() || signature !== fakeSignature(phone.publicKey, question.message)) throw invalid();
    return { question, phone };
  };
  const deviceKeys: DeviceKeysClient = {
    async list() {
      if (!user) throw new ProviderError('unauthorized');
      return { items: phones.filter((item) => item.owner === user?.email).map(({ id, name, platform, addedAt, lastUsedAt }) => ({ id, name, platform, addedAt, lastUsedAt })), max: DEVICE_LIMIT };
    },
    async enrol(input, prove) {
      if (!user) throw new ProviderError('unauthorized');
      const key = `device.enrol:${canonicalJson(input)}`;
      const grant = deviceGrants.get(key);
      if (!grant) throw new ProviderError('forbidden', { reason: 'step_up_required' });
      deviceGrants.delete(key);
      const proof = await prove(enrolmentMessage(input, grant));
      if (proof !== fakeSignature(input.publicKey, enrolmentMessage(input, grant))) throw new ProviderError('validation', { fields: ['proof'] });
      if (phones.some((item) => item.publicKey === input.publicKey)) throw new ProviderError('validation', { fields: ['publicKey'] });
      if (phones.filter((item) => item.owner === user?.email).length >= DEVICE_LIMIT) throw new ProviderError('validation', { reason: 'too_many_devices' });
      made += 1;
      const phone = { id: `dev_demo${String(made).padStart(4, '0')}phone`, owner: user.email, publicKey: input.publicKey, name: input.name.trim(), platform: input.platform, addedAt: new Date().toISOString(), lastUsedAt: null };
      phones.push(phone);
      return { id: phone.id, name: phone.name, platform: phone.platform, addedAt: phone.addedAt, lastUsedAt: null };
    },
    async remove(deviceId) {
      if (!user) throw new ProviderError('unauthorized');
      const key = `device.remove:${canonicalJson({ deviceId })}`;
      if (!deviceGrants.has(key)) throw new ProviderError('forbidden', { reason: 'step_up_required' });
      deviceGrants.delete(key);
      const index = phones.findIndex((item) => item.id === deviceId && item.owner === user?.email);
      if (index < 0) throw new ProviderError('not_found');
      phones.splice(index, 1);
      for (const [id, question] of questions) if (question.deviceId === deviceId) questions.delete(id);
    },
    // (A phone that is not registered is asked a question like any other, which nothing can answer.)
    async signInChallenge(deviceId) {
      return ask(deviceId, 'sign_in', phones.some((item) => item.id === deviceId));
    },
    async completeSignIn(challengeId, signature) {
      const { phone } = answered(challengeId, signature, 'sign_in');
      phone.lastUsedAt = new Date().toISOString();
      const session = await openSession(phone.owner);
      return { user: session.user, companies: [DEMO_COMPANY], session };
    },
    async stepUpChallenge(action, payload, deviceId) {
      if (!user) throw new ProviderError('unauthorized');
      // Registering a phone and signing out everywhere take the authenticator code, and so does removing ANOTHER
      // phone: a phone answers only for itself.
      const forAnother = action === 'device.remove' && (payload as { deviceId?: unknown } | null)?.deviceId !== deviceId;
      if (action === 'device.enrol' || action === 'account.sign_out_everywhere' || forAnother || !phones.some((item) => item.id === deviceId && item.owner === user?.email)) throw invalid();
      return ask(deviceId, 'step_up', true, { action, payload: payloadHash(payload), owner: user.email });
    },
    async authorizeAction(action, payload, challengeId, signature) {
      if (!user) throw new ProviderError('unauthorized');
      const { question, phone } = answered(challengeId, signature, 'step_up');
      if (question.owner !== user.email || question.action !== action || question.payload !== payloadHash(payload)) throw invalid();
      phone.lastUsedAt = new Date().toISOString();
      if (action === 'device.remove') deviceGrants.set(`${action}:${canonicalJson(payload)}`, 'by-phone');
    },
    discardAuthorization(action, payload) {
      deviceGrants.delete(`${action}:${canonicalJson(payload)}`);
    },
  };

  /**
   * STATEMENTS, IN THE DEMO: made on the device from the sample ledger by the same function the server uses
   * (statements/build.ts), with the same checks, so the screen, the PDF and the spreadsheet can all be tried
   * without a server. The same rules for the period (whole London days, not in the future, twelve months at most).
   */
  const DEMO_MAX_MONTHS = 12;
  const DEMO_MAX_ENTRIES = 5000;
  let statementsMade = 0;
  const makeStatements = async (request: StatementRequest): Promise<Statement[]> => {
    if (!user) throw new ProviderError('unauthorized');
    const at = (options.clientNow ?? options.now ?? Date.now)();
    if (!/^([A-Za-z]{3}|all)$/.test(request.currency)) throw new ProviderError('validation', { fields: ['currency'] });
    const problem = periodProblem(request.from, request.to, londonDateOf(at), DEMO_MAX_MONTHS);
    if (problem) throw new ProviderError('validation', { reason: 'statement_period', fields: problem === 'from' ? ['from'] : problem === 'to' || problem === 'future' ? ['to'] : ['from', 'to'] });
    const held = (await client.listBalances()).map((balance) => balance.currency).sort();
    const currencies = request.currency === 'all' ? held : [request.currency.toUpperCase()];
    if (currencies.some((currency) => !held.includes(currency))) throw new ProviderError('not_found');
    const { startMs, endMs } = periodBounds(request.from, request.to);
    const [profile, exchanges] = [await client.getCompanyProfile(), await client.conversionTermsForDemo()];
    const made: Statement[] = [];
    for (const currency of currencies) {
      const ledger = await client.getLedger({ currency, from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString(), maxEntries: DEMO_MAX_ENTRIES });
      const account = await client.getAccountDetails(currency).catch(() => null);
      statementsMade += 1;
      try {
        made.push(
          buildStatement({
            // (A demo reference: the same form, numbered rather than random.)
            reference: statementReference(at, `DEMO${String(statementsMade).padStart(4, '0')}`),
            generatedAt: new Date(at).toISOString(),
            period: { from: request.from, to: request.to },
            issuer: { name: ISSUER.name, addressLines: [...ISSUER.addressLines], phone: ISSUER.phone, email: ISSUER.email },
            holder: { name: profile.companyName, addressLines: profile.address ?? [], accountNumber: account?.accountNumber ?? null, sortCode: account?.sortCode ?? null, iban: account?.iban ?? null, bic: account?.bic ?? null },
            disclosure: disclosures.regulatoryFooter,
            ledger,
            exchangeOf: (entry) => (entry.relatedId ? (exchanges.get(entry.relatedId) ?? null) : null),
          }),
        );
      } catch (cause) {
        if (cause instanceof StatementError) throw new ProviderError('server', { reason: 'statement_unreconciled', cause });
        throw cause;
      }
    }
    return made;
  };
  const statements: StatementsClient = { get: makeStatements, csv: async (request) => statementsCsv(await makeStatements(request)) };

  const auth: AuthClient = {
    statements,
    deviceKeys: withDeviceKeys ? deviceKeys : null,
    /** As the server does: a fresh CODE, then every phone of the person is removed and they are signed out. */
    async signOutEverywhere() {
      if (!user) throw new ProviderError('unauthorized');
      const key = `account.sign_out_everywhere:${canonicalJson({})}`;
      if (!deviceGrants.has(key)) throw new ProviderError('forbidden', { reason: 'step_up_required' });
      deviceGrants.delete(key);
      const owner = user.email;
      for (let index = phones.length - 1; index >= 0; index -= 1) if (phones[index]?.owner === owner) phones.splice(index, 1);
      for (const [id, question] of questions) if (!phones.some((item) => item.id === question.deviceId)) questions.delete(id);
      await auth.signOut();
    },
    sampleCode: DEMO_CODE,
    selfService: null,
    notifications: null,
    alerts: null,

    async signIn(email: string, password: string): Promise<LoginChallenge> {
      const address = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address) || password === '') {
        throw new ProviderError('validation', { reason: 'invalid_credentials' });
      }
      pendingEmail = address;
      return { challengeId: 'demo-challenge' };
    },

    async completeSignIn(_challengeId: string, code: string, method: CodeMethod): Promise<SignInResult> {
      if (!pendingEmail) throw new ProviderError('validation', { reason: 'challenge_expired' });
      if (code.trim() !== (method === 'totp' ? DEMO_CODE : DEMO_RECOVERY_CODE)) {
        throw new ProviderError('validation', { reason: 'invalid_code' });
      }
      const session = await openSession(pendingEmail);
      pendingEmail = null;
      return { user: session.user, companies: [DEMO_COMPANY], session };
    },

    async selectCompany(): Promise<Session> {
      if (!user) throw new ProviderError('unauthorized');
      return sessionFor(user);
    },

    async signOut(): Promise<void> {
      user = null;
      pendingEmail = null;
      await client.closeSession();
    },

    async beginActivation(activationCode: string): Promise<ActivationStart> {
      if (activationCode.trim().toUpperCase() !== DEMO_ACTIVATION_CODE) {
        throw new ProviderError('validation', { reason: 'activation_invalid' });
      }
      activating = true;
      return { email: 'sample.user@example.com', displayName: 'Sample User', passwordPolicy: { minLength: DEMO_MIN_PASSWORD_LENGTH } };
    },

    async setActivationPassword(password: string): Promise<TotpEnrolment> {
      if (!activating) throw new ProviderError('validation', { reason: 'activation_invalid' });
      if (password.length < DEMO_MIN_PASSWORD_LENGTH) throw new ProviderError('validation', { reason: 'weak_password' });
      return {
        secret: DEMO_TOTP_KEY,
        otpauthUri: `otpauth://totp/Global%20Connect:sample.user%40example.com?secret=${DEMO_TOTP_KEY}&issuer=Global%20Connect`,
      };
    },

    async confirmActivation(code: string): Promise<ActivationResult> {
      if (!activating) throw new ProviderError('validation', { reason: 'activation_invalid' });
      if (code.trim() !== DEMO_CODE) throw new ProviderError('validation', { reason: 'invalid_code' });
      activating = false;
      return { recoveryCodes: ['SAMPLE-RECOVERY', 'SAMPLE-CODE-0002', 'SAMPLE-CODE-0003', 'SAMPLE-CODE-0004'] };
    },

    async authorizeAction(action, payload, code: string): Promise<void> {
      if (code.trim() !== DEMO_CODE) throw new ProviderError('validation', { reason: 'invalid_code' });
      // A fresh check for registering or removing a phone is kept, to be spent on exactly that.
      if (action === 'account.sign_out_everywhere' || (withDeviceKeys && (action === 'device.enrol' || action === 'device.remove'))) {
        made += 1;
        deviceGrants.set(`${action}:${canonicalJson(payload)}`, `demo-permission-${made}`);
      }
    },
  };

  return { client, auth, reset: () => server.reset(), signInDirectly: (email = 'tester@example.com') => openSession(email) };
}
