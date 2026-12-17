/**
 * BIOMETRIC SIGN-IN WITH A KEY HELD IN THE PHONE (setting DEVICE_KEYS; off by default).
 *
 * A phone that has signed in the ordinary way (password and authenticator code) can be registered: it makes a
 * key pair whose private half stays in the phone's secure hardware and can be used only after the owner's face or
 * fingerprint, and gives this server the public half. From then on that phone can answer a question from this
 * server with a signature, INSTEAD of typing a code:
 *
 *   to sign in    the registered phone, and the biometric that unlocks its key, in place of password and code;
 *   to step up    a signature over a question that names the session, the company, the action and the hash of
 *                 the exact payload (the amount and the payee of a payment), which buys the SAME single-use
 *                 permission an authenticator code buys. Everything after that is unchanged.
 *
 * WHAT IS REFUSED, AND HOW. A question is random, works once (it is deleted the moment an answer arrives, whether
 * or not the answer is right) and for a short time; it is for one phone, one person, one purpose and, for a
 * step-up, one session, company, action and payload. A wrong or malformed signature, a question that was used,
 * has run out, was never asked, or was asked of another phone or in another session, and a phone that has been
 * removed: all get ONE answer (`device_invalid`), so nothing can be learnt from which it was.
 *
 * WRONG SIGNATURES ARE COUNTED ON THE PHONE, not on its owner. Each registered phone has its own counter and its
 * own lock (auth/lockout.ts, scope `device`), counted BEFORE the signature is looked at. While it runs that phone
 * gets the same `device_invalid` as for anything else, and nothing else is affected: the owner's password and
 * authenticator code are counted elsewhere, so nobody who has learnt a phone's id can lock its owner out of
 * them. (And a lock on the password does not stop a registered phone: it is a different pair of factors.)
 *
 * A session a phone opens REMEMBERS the phone, and ends with it: removing a phone ends the sessions it opened in
 * the transaction that removes it. A good signature from the owner's phone, like a good code, cancels an
 * authenticator reset that is waiting out its delay.
 *
 * A phone that is removed while it is answering gets nothing: that the phone is still registered is checked in
 * the transaction that writes the session or the permission (store/sqlite/devices.ts).
 *
 * Registering a phone needs a live session AND a fresh authenticator CODE for exactly that registration (a
 * signature from another phone will not do), and the new phone must prove it holds the key. Every registration,
 * removal and failed use is in the audit log, and the person is told of each registration and removal.
 */
import { canonicalJson } from '@/api/canonical';
import type { StepUpAction } from '@/api/types';

import type { Config } from '../config';
import { deviceRef, isP256PublicKey, randomToken, sha256, verifyP256 } from '../crypto';
import { ApiError } from '../errors';
import type { AuditParty, DeviceChallengeRecord, DeviceRecord, Stores, UserRecord } from '../store/types';
import { hasControlCharacters } from '../validate';
import { partyOf, type AuthService, type SessionContext, type SignedIn } from './service';

export interface DeviceView {
  id: string;
  name: string;
  platform: 'ios' | 'android';
  addedAt: string;
  lastUsedAt: string | null;
}
export interface DeviceChallenge {
  challengeId: string;
  /** The exact text to sign. */
  message: string;
  expiresInSeconds: number;
}
export interface NewDevice {
  publicKey: string;
  name: string;
  platform: 'ios' | 'android';
  /** The new key's signature over `enrolmentMessage`: the phone holds the private half. */
  proof: string;
}

const view = (record: DeviceRecord): DeviceView => ({ id: record.id, name: record.name, platform: record.platform, addedAt: new Date(record.createdAt).toISOString(), lastUsedAt: record.lastUsedAt === null ? null : new Date(record.lastUsedAt).toISOString() });
const usable = (user: UserRecord | null): user is UserRecord => user !== null && user.activatedAt !== null && !user.disabledAt;
/** The one answer to anything that is not a good signature over a live question from a registered phone. */
const refused = (): ApiError => new ApiError('validation', { reason: 'device_invalid' });
const NOBODY: AuditParty = { type: 'client', id: null, label: 'unidentified phone' };
/**
 * The most questions one phone can have waiting FOR ONE PURPOSE. More than any real use; a bound on what a caller
 * can make the server store. At the bound the oldest question makes room (it is never "too many": that would
 * say the phone exists, and would let anybody who knows its id stop it being asked). Sign-in questions, which
 * anybody can ask for, never push out step-up questions, which only the owner's session can.
 */
export const MAX_LIVE_CHALLENGES = 20;
/** Actions a phone's signature never buys: they take the authenticator code. */
const CODE_ONLY: readonly StepUpAction[] = ['device.enrol', 'account.sign_out_everywhere'];
/** A phone may answer for this action with this payload? Removing a phone: only the phone itself. */
const phoneMayAnswer = (action: StepUpAction, payload: unknown, deviceId: string): boolean =>
  !CODE_ONLY.includes(action) && (action !== 'device.remove' || (typeof payload === 'object' && payload !== null && (payload as { deviceId?: unknown }).deviceId === deviceId));
export const DEVICE_NAME_MAX = 40;

/** What a new phone signs to show that it holds the key it registers. Bound to the single-use permission the registration is made with. */
export const enrolmentMessage = (input: Pick<NewDevice, 'publicKey' | 'name' | 'platform'>, stepUpToken: string): string =>
  ['Global Connect device enrolment v1', `key: ${input.publicKey}`, `name: ${input.name}`, `platform: ${input.platform}`, `permission: ${sha256(stepUpToken)}`].join('\n');

/** The text of a question. Everything the answer is good for is in it, so the signature covers all of it. */
export function challengeMessage(challengeId: string, record: Pick<DeviceChallengeRecord, 'deviceId' | 'purpose' | 'sessionId' | 'companyId' | 'action' | 'payloadHash'>): string {
  return [
    'Global Connect device check v1',
    `purpose: ${record.purpose}`,
    `challenge: ${challengeId}`,
    `device: ${record.deviceId}`,
    // (The session is named by a hash: its own id is nobody's to see.)
    `session: ${record.sessionId ? sha256(`session:${record.sessionId}`) : '-'}`,
    `company: ${record.companyId ?? '-'}`,
    `action: ${record.action ?? '-'}`,
    `payload: ${record.payloadHash ?? '-'}`,
  ].join('\n');
}

export class DeviceKeys {
  constructor(
    private readonly stores: Stores,
    private readonly config: Pick<Config, 'deviceKeysMax' | 'deviceChallengeTtlMs' | 'stepUpTtlMs'>,
    private readonly auth: AuthService,
    private readonly now: () => number = Date.now,
  ) {}

  // --- The person's own phones ---------------------------------------------------------------------------------

  async list(context: SessionContext): Promise<DeviceView[]> {
    return (await this.stores.devices.listFor(context.user.id)).map(view);
  }

  /**
   * Registers this phone. The caller has ALREADY spent a step-up permission for exactly this registration
   * (`grant`); one given for a phone's signature is not accepted here, only one given for an authenticator code.
   */
  async enrol(context: SessionContext, input: NewDevice, stepUpToken: string, grantedByDevice: boolean, source = ''): Promise<DeviceView> {
    const who = partyOf(context.user);
    const fail = async (reason: string, error: ApiError): Promise<never> => {
      await this.auth.record('client.device.enrol', 'failure', who, source, { reason });
      throw error;
    };
    if (grantedByDevice) return fail('not_a_code', new ApiError('forbidden', { reason: 'step_up_invalid' }));
    const name = input.name.trim();
    if (name === '' || name.length > DEVICE_NAME_MAX || hasControlCharacters(name)) return fail('name', new ApiError('validation', { fields: ['name'] }));
    if (input.platform !== 'ios' && input.platform !== 'android') return fail('platform', new ApiError('validation', { fields: ['platform'] }));
    if (!isP256PublicKey(input.publicKey)) return fail('key', new ApiError('validation', { fields: ['publicKey'] }));
    // The phone holds the private half: it signed this registration, with this permission.
    if (!verifyP256(input.publicKey, enrolmentMessage({ ...input, name: input.name }, stepUpToken), input.proof)) return fail('proof', new ApiError('validation', { fields: ['proof'] }));
    const at = this.now();
    const record: DeviceRecord = { id: `dev_${randomToken().slice(0, 24)}`, userId: context.user.id, publicKey: input.publicKey, name, platform: input.platform, createdAt: at, lastUsedAt: null };
    // Counted and written in one transaction, with its audit entry: the limit holds however many arrive at once.
    const outcome = await this.stores.devices.add(record, this.config.deviceKeysMax, (saved) => ({ at, actor: who, target: who, action: 'client.device.enrol', outcome: 'success', source, detail: { device: deviceRef(saved.id), name: saved.name, platform: saved.platform } }));
    if (outcome === 'limit') return fail('limit', new ApiError('validation', { reason: 'too_many_devices' }));
    if (outcome === 'duplicate') return fail('duplicate', new ApiError('validation', { fields: ['publicKey'] }));
    await this.auth.notice(context.user, 'device_added', { about: record.name });
    return view(record);
  }

  /**
   * Removes one of the person's own phones, and ends the sessions it opened. The caller has already spent a step-up
   * permission for exactly this removal; `grantedBy` is the phone whose signature bought it, if one did. A phone's
   * signature removes THAT phone only: to remove another takes the authenticator code.
   */
  async remove(context: SessionContext, deviceId: string, grantedBy: string | undefined, source = ''): Promise<void> {
    const who = partyOf(context.user);
    const at = this.now();
    if (grantedBy !== undefined && grantedBy !== deviceId) {
      await this.auth.record('client.device.remove', 'failure', who, source, { reason: 'not_a_code' });
      throw new ApiError('forbidden', { reason: 'step_up_invalid' });
    }
    const removed = await this.stores.devices.remove(deviceId, context.user.id, (record) => ({ at, actor: who, target: who, action: 'client.device.remove', outcome: 'success', source, detail: { device: deviceRef(record.id), name: record.name } }));
    if (!removed) {
      await this.auth.record('client.device.remove', 'failure', who, source, { reason: 'not_found' });
      throw new ApiError('not_found');
    }
    await this.auth.forgetDevice(removed.id);
    await this.auth.notice(context.user, 'device_removed', { about: removed.name });
  }

  // --- Questions -------------------------------------------------------------------------------------------------

  private async ask(record: Omit<DeviceChallengeRecord, 'message' | 'expiresAt'>, real: boolean): Promise<DeviceChallenge> {
    const challengeId = randomToken();
    const message = challengeMessage(challengeId, record);
    const expiresInSeconds = Math.floor(this.config.deviceChallengeTtlMs / 1000);
    if (real) {
      const now = this.now();
      // Stored in one transaction with the clearing of this phone's old questions; the oldest make room. Never refused.
      await this.stores.devices.ask(sha256(challengeId), { ...record, message, expiresAt: now + this.config.deviceChallengeTtlMs }, MAX_LIVE_CHALLENGES, now);
    }
    return { challengeId, message, expiresInSeconds };
  }

  /**
   * A question for a phone that wants to sign in. Nobody is signed in yet, so the answer looks the same whether
   * or not the phone is registered: for one that is not (or whose owner cannot sign in) a question is made up
   * that nothing can answer.
   */
  async signInChallenge(deviceId: string): Promise<DeviceChallenge> {
    const device = /^dev_[A-Za-z0-9_-]{8,64}$/.test(deviceId) ? await this.stores.devices.get(deviceId) : null;
    const user = device ? await this.stores.directory.getUser(device.userId) : null;
    const real = device !== null && usable(user);
    return this.ask({ userId: real ? device.userId : '', deviceId: real ? device.id : deviceId.slice(0, 80), purpose: 'sign_in' }, real);
  }

  /** A question for one of the person's phones: "do this action with exactly this payload, in this session, for this company". */
  async stepUpChallenge(context: SessionContext, action: StepUpAction, payload: unknown, deviceId: string): Promise<DeviceChallenge> {
    const device = await this.stores.devices.get(deviceId);
    if (!device || device.userId !== context.user.id) throw refused();
    // Registering a phone, signing out everywhere and removing ANOTHER phone take an authenticator code: no phone
    // can vouch for a new phone or switch another one off.
    if (!phoneMayAnswer(action, payload, device.id)) throw refused();
    return this.ask({ userId: context.user.id, deviceId: device.id, purpose: 'step_up', sessionId: context.session.id, companyId: context.company?.id ?? null, action, payloadHash: sha256(canonicalJson(payload)) }, true);
  }

  // --- Answers ---------------------------------------------------------------------------------------------------

  /**
   * The question is TAKEN (it can be answered once, by one request, whatever the answer is), then everything it is
   * bound to is compared, then the attempt is counted, and only then is the signature looked at.
   */
  private async answer(
    challengeId: string,
    signature: string,
    purpose: DeviceChallengeRecord['purpose'],
    source: string,
    fits: (challenge: DeviceChallengeRecord) => boolean,
    failed: (who: AuditParty, reason: string) => Promise<void>,
  ): Promise<{ challenge: DeviceChallengeRecord; device: DeviceRecord; user: UserRecord; attempt: Awaited<ReturnType<AuthService['countAttempt']>> }> {
    const challenge = typeof challengeId === 'string' && challengeId.length <= 128 ? await this.stores.auth.deviceChallenges.take(sha256(challengeId)) : null;
    if (!challenge || challenge.purpose !== purpose || challenge.expiresAt <= this.now() || !fits(challenge)) {
      // An answer to a question that does not exist, from nobody in particular, is NOT put on record: anybody can
      // send any number of them, and each would be a row in the audit log. (In a session it is: `failed` knows who.)
      if (challenge || purpose === 'step_up') await failed(NOBODY, !challenge ? 'no_such_challenge' : challenge.expiresAt <= this.now() ? 'expired' : 'not_for_this');
      throw refused();
    }
    const device = await this.stores.devices.get(challenge.deviceId);
    const found = await this.stores.directory.getUser(challenge.userId);
    if (!device || device.userId !== challenge.userId || !usable(found)) {
      await failed(found ? partyOf(found) : NOBODY, !device ? 'device_removed' : 'account_unusable');
      throw refused();
    }
    // Counted BEFORE the signature is looked at, on THIS PHONE's counter. While its lock runs the answer is the one
    // answer, like every other refusal; the owner's password and code are not counted here and are not locked.
    let attempt: Awaited<ReturnType<AuthService['countAttempt']>>;
    try {
      attempt = await this.auth.countAttempt(device.id, found, source);
    } catch (error) {
      if (!(error instanceof ApiError) || error.options.reason !== 'locked') throw error;
      await failed(partyOf(found), 'device_locked');
      throw refused();
    }
    if (!verifyP256(device.publicKey, challenge.message, signature)) {
      await this.auth.attemptFailed(attempt, found, deviceRef(device.id), source);
      await failed(partyOf(found), 'bad_signature');
      throw refused();
    }
    return { challenge, device, user: found, attempt };
  }

  /** The registered phone, and the biometric that unlocks its key, in place of password and code. An ordinary session. */
  async signIn(challengeId: string, signature: string, source = '', agent = ''): Promise<SignedIn> {
    const failed = (who: AuditParty, reason: string) => this.auth.record('client.sign_in', 'failure', who, source, { stage: 'device', method: 'device', reason });
    const { device, user, attempt } = await this.answer(challengeId, signature, 'sign_in', source, () => true, failed);
    // The session is written in the transaction that checks the phone is STILL registered, and remembers the phone.
    const opened = await this.auth.openSession(user, source, agent, { method: 'device', device: deviceRef(device.id) }, (sessionKey, session) => this.stores.devices.signIn(device.id, user.id, this.now(), sessionKey, session), device.id);
    if (!opened) {
      // Removed while it was answering. Not a wrong signature: not counted.
      await this.auth.attemptForgiven(attempt);
      await failed(partyOf(user), 'device_removed');
      throw refused();
    }
    await this.auth.attemptPassed(attempt);
    // The real owner is here, with a factor a pending authenticator reset would have thrown away: it is cancelled,
    // exactly as a sign-in with password and code cancels it.
    await this.auth.cancelAuthenticatorResets(opened.context.user, 'signed in with a registered phone', source);
    return opened;
  }

  /** A signature over a step-up question buys the SAME permission an authenticator code buys: one action, one payload, this session, a short time. */
  async stepUp(context: SessionContext, challengeId: string, signature: string, source = ''): Promise<{ token: string; expiresInSeconds: number }> {
    let wanted: StepUpAction | null = null;
    const failed = (who: AuditParty, reason: string) => this.auth.record('client.step_up', 'failure', who.id ? who : partyOf(context.user), source, { ...(wanted ? { for: wanted } : {}), method: 'device', reason });
    const fits = (challenge: DeviceChallengeRecord): boolean => {
      wanted = challenge.action ?? null;
      return challenge.userId === context.user.id && challenge.sessionId === context.session.id && (challenge.companyId ?? null) === (context.company?.id ?? null) && challenge.action !== undefined && challenge.payloadHash !== undefined && !CODE_ONLY.includes(challenge.action);
    };
    const { challenge, device, user, attempt } = await this.answer(challengeId, signature, 'step_up', source, fits, failed);
    const token = randomToken();
    const granted = await this.stores.devices.stepUp(device.id, user.id, this.now(), context.tokenHash, sha256(token), {
      userId: user.id,
      sessionId: context.session.id,
      companyId: context.company?.id ?? null,
      action: challenge.action as StepUpAction,
      payloadHash: challenge.payloadHash as string,
      expiresAt: this.now() + this.config.stepUpTtlMs,
      deviceId: device.id,
    });
    if (!granted) {
      await this.auth.attemptForgiven(attempt);
      await failed(partyOf(user), 'device_removed');
      throw refused();
    }
    await this.auth.attemptPassed(attempt);
    await this.auth.record('client.step_up', 'success', partyOf(user), source, { for: challenge.action as string, method: 'device', device: deviceRef(device.id) });
    await this.auth.cancelAuthenticatorResets(user, 'a registered phone’s signature was accepted', source);
    return { token, expiresInSeconds: Math.floor(this.config.stepUpTtlMs / 1000) };
  }
}
