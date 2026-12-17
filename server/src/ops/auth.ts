/**
 * Staff (ops) accounts. Same strength as client sign-in, but nothing is
 * shared with it: a separate account table, separate invitations, challenges,
 * sessions and lockout counters (stores.ops). A client session token means
 * nothing here and a staff session token means nothing on the client API.
 *
 * The authenticator code is asked for at sign-in and activation only. Actions
 * in the console are confirmed on a confirmation page (see console.ts); the
 * few highest-impact ones also ask for the password again (`confirmPassword`).
 *
 * As in the client service, security state is only ever changed through the
 * store's atomic operations.
 */
import { claimResetLink, endResetLinks, holdResetLink, isLiveResetLink, releaseResetLink, resetLinkSent } from '../auth/resetLedger';
import type { Config } from '../config';
import { PASSWORD_RESET_TTL_MS, reasonOf, RESET_SEND_WITHIN_MS, secondsToNextCode, SEEN_WRITE_MS, type Invitation } from '../auth/service';
import type { MailQueue } from '../mail/queue';
import { mailOf, type SecurityNotice } from '../mail/templates';
import type { SecurityNotices } from '../notify/security';
import { isKnownSource, Lockout, withKnownSource } from '../auth/lockout';
import {
  checkTotp,
  decoyVerify,
  hashPassword,
  hashRecoveryCodes,
  matchRecoveryCode,
  newTotpSecret,
  normaliseCode,
  otpauthUri,
  passwordNeedsRehash,
  passwordProblem,
  randomCode,
  randomToken,
  RECOVERY_CODE_GROUPS,
  sha256,
  verifyPassword,
} from '../crypto';
import { ApiError } from '../errors';
import type { AuditParty, AuditWith, OpsRole, OpsSessionRecord, OpsUserRecord, Stores } from '../store/types';

const ISSUER = 'Global Connect Ops';
const RESET_REF = 'reset.staff:';
const RECOVERY_CODE_COUNT = 10;
const MAX_CHALLENGE_ATTEMPTS = 5;

export interface OpsContext {
  session: OpsSessionRecord;
  /** The raw session token, kept only for the lifetime of the request (CSRF binding). */
  token: string;
  user: OpsUserRecord;
}

export type { Invitation };

export const opsParty = (user: OpsUserRecord): AuditParty => ({ type: 'ops', id: user.id, label: user.email });
/** Activated and not disabled: someone who can act, and approve. */
export const isActiveStaff = (user: OpsUserRecord): boolean => user.activatedAt !== null && user.disabledAt === null;

export class OpsAuthService {
  private readonly lockout: Lockout;

  constructor(
    private readonly stores: Stores,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {
    this.lockout = new Lockout(stores.ops.attempts, config, now);
  }

  private get ops() {
    return this.stores.ops;
  }

  private log(action: string, outcome: 'success' | 'failure', actor: AuditParty, source: string, detail: Record<string, string> = {}): Promise<void> {
    return this.stores.audit.append({ at: this.now(), actor, target: null, action, outcome, source, detail });
  }

  // --- Accounts and invitations ------------------------------------------------

  /** Adds a staff account that still has to be activated. The caller decides who may do this. */
  async createUser(email: string, name: string, role: OpsRole, audit?: AuditWith<OpsUserRecord>): Promise<OpsUserRecord> {
    const address = email.trim().toLowerCase();
    if (await this.ops.users.findByEmail(address)) throw new ApiError('validation', { fields: ['email'] });
    const user: OpsUserRecord = {
      id: `ops_${randomToken().slice(0, 12)}`,
      email: address,
      name: name.trim(),
      role,
      passwordHash: null,
      totpSecret: null,
      lastTotpStep: 0,
      recoveryCodeHashes: [],
      activatedAt: null,
      disabledAt: null,
      lastSignInAt: null,
    };
    await this.ops.users.save(user, audit);
    return user;
  }

  /** Replaces any earlier unused invitation. For the mailer only: never returned over HTTP. The code is in the link's fragment. */
  async createInvite(userId: string): Promise<Invitation> {
    const user = await this.ops.users.get(userId);
    if (!user) throw new ApiError('not_found');
    if (user.activatedAt !== null || user.disabledAt !== null) throw new ApiError('validation');
    await this.ops.activations.deleteWhere({ userId: user.id });
    const activationCode = randomCode(4);
    const expiresAt = this.now() + this.config.activationTtlMs;
    await this.ops.activations.put(sha256(normaliseCode(activationCode)), { userId: user.id, expiresAt, pendingPasswordHash: null, pendingTotpSecret: null });
    return { activationCode, activationLink: `${this.config.opsUrl}/ops/activate#code=${activationCode}`, expiresAt };
  }

  private async activation(activationCode: string) {
    const key = sha256(normaliseCode(activationCode));
    const record = await this.ops.activations.get(key);
    const user = record && record.expiresAt > this.now() ? await this.ops.users.get(record.userId) : null;
    if (!record || !user || user.activatedAt !== null || user.disabledAt !== null) throw new ApiError('validation', { reason: 'activation_invalid' });
    return { key, record, user };
  }

  async activationStart(activationCode: string) {
    const { user } = await this.activation(activationCode);
    return { email: user.email, name: user.name };
  }

  async activationPassword(activationCode: string, password: string) {
    const { key, user } = await this.activation(activationCode);
    if (passwordProblem(password) !== null) throw new ApiError('validation', { reason: 'weak_password', fields: ['password'] });
    const pendingPasswordHash = await hashPassword(password, 'staff');
    const pendingTotpSecret = newTotpSecret();
    // Written only onto the same, still-live invitation: one replaced during the hash is not brought back.
    const stored = await this.ops.activations.mutate(key, (current) =>
      current && current.userId === user.id && current.expiresAt > this.now() ? { ...current, pendingPasswordHash, pendingTotpSecret } : undefined,
    );
    if (!stored || stored.pendingTotpSecret !== pendingTotpSecret) throw new ApiError('validation', { reason: 'activation_invalid' });
    return { email: user.email, secret: pendingTotpSecret, otpauthUri: otpauthUri(ISSUER, user.email, pendingTotpSecret) };
  }

  /** The enrolment in progress, so the page can be shown again after a wrong code. */
  async activationPending(activationCode: string) {
    const { record, user } = await this.activation(activationCode);
    if (!record.pendingTotpSecret) throw new ApiError('validation', { reason: 'activation_invalid' });
    return { email: user.email, secret: record.pendingTotpSecret, otpauthUri: otpauthUri(ISSUER, user.email, record.pendingTotpSecret) };
  }

  async activationConfirm(activationCode: string, code: string, source: string) {
    const { key, record, user } = await this.activation(activationCode);
    if (!record.pendingPasswordHash || !record.pendingTotpSecret) throw new ApiError('validation', { reason: 'activation_invalid' });
    const attempt = await this.lockout.begin('activation', `invite:${key}`, source);
    const check = checkTotp(record.pendingTotpSecret, code, this.now(), 0);
    if (!check.ok) {
      if (attempt.locked) await this.log('ops.lockout', 'failure', opsParty(user), source, { guarded: 'activation' });
      await this.log('ops.activation', 'failure', opsParty(user), source, { reason: 'invalid_code' });
      throw new ApiError('validation', { reason: 'invalid_code', fields: ['code'] });
    }
    const taken = await this.ops.activations.take(key);
    if (!taken || taken.pendingTotpSecret !== record.pendingTotpSecret || taken.pendingPasswordHash !== record.pendingPasswordHash) {
      throw new ApiError('validation', { reason: 'activation_invalid' });
    }
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => randomCode(RECOVERY_CODE_GROUPS));
    const recoveryCodeHashes = await hashRecoveryCodes(recoveryCodes, 'staff');
    const saved = await this.ops.users.update(user.id, (current) =>
      current.activatedAt !== null || current.disabledAt !== null
        ? null
        : { ...current, passwordHash: taken.pendingPasswordHash, totpSecret: taken.pendingTotpSecret, lastTotpStep: check.step, recoveryCodeHashes, activatedAt: this.now() },
    );
    if (!saved) throw new ApiError('validation', { reason: 'activation_invalid' });
    await this.lockout.succeed(attempt);
    await this.log('ops.activation', 'success', opsParty(user), source);
    return { recoveryCodes };
  }

  // --- Sign-in -------------------------------------------------------------------

  /** Unknown email, wrong password, not-yet-activated and disabled all give the same answer after one scrypt verification. */
  async login(email: string, password: string, source: string): Promise<{ challengeId: string }> {
    const address = email.trim().toLowerCase();
    const who: AuditParty = { type: 'ops', id: null, label: address };
    try {
      const user = await this.ops.users.findByEmail(address);
      const attempt = await this.lockout.begin('password', `email:${address}`, source, isKnownSource(user, source));
      const usable = user !== null && user.passwordHash !== null && isActiveStaff(user);
      // Staff hashes have their own reserved capacity; attempts on addresses with no usable account do not use it.
      const matches = usable ? await verifyPassword(password, user.passwordHash as string, 'staff') : await decoyVerify(password);
      if (!usable || !matches) {
        if (attempt.locked) await this.log('ops.lockout', 'failure', who, source, { guarded: 'password' });
        throw new ApiError('validation', { reason: 'invalid_credentials' });
      }
      await this.lockout.succeed(attempt);
      if (passwordNeedsRehash(user.passwordHash as string)) {
        const stronger = await hashPassword(password, 'staff');
        await this.ops.users.update(user.id, (current) => (current.passwordHash === user.passwordHash ? { ...current, passwordHash: stronger } : null));
      }
      const challengeId = randomToken();
      await this.ops.challenges.put(sha256(challengeId), { userId: user.id, expiresAt: this.now() + this.config.loginChallengeTtlMs, attempts: 0 });
      return { challengeId };
    } catch (error) {
      await this.log('ops.sign_in', 'failure', who, source, { stage: 'password', reason: reasonOf(error) });
      throw error;
    }
  }

  private async verifyTotp(user: OpsUserRecord, code: string, scope: 'code', source: string): Promise<OpsUserRecord> {
    const attempt = await this.lockout.begin(scope, `user:${user.id}`, source, isKnownSource(user, source));
    const check = user.totpSecret ? checkTotp(user.totpSecret, code, this.now(), user.lastTotpStep) : ({ ok: false, reason: 'invalid' } as const);
    const reused = async (): Promise<never> => {
      await this.lockout.forgive(attempt);
      throw new ApiError('validation', { reason: 'code_reused', fields: ['code'], retryAfterSeconds: secondsToNextCode(this.now()) });
    };
    if (!check.ok) {
      if (check.reason === 'reused') return reused();
      if (attempt.locked) await this.log('ops.lockout', 'failure', opsParty(user), source, { guarded: scope });
      throw new ApiError('validation', { reason: 'invalid_code', fields: ['code'] });
    }
    const updated = await this.ops.users.update(user.id, (current) =>
      current.totpSecret === user.totpSecret && current.lastTotpStep < check.step ? { ...current, lastTotpStep: check.step } : null,
    );
    if (!updated) return reused();
    await this.lockout.succeed(attempt);
    return updated;
  }

  private async verifyRecoveryCode(user: OpsUserRecord, code: string, source: string): Promise<OpsUserRecord> {
    const attempt = await this.lockout.begin('code', `user:${user.id}`, source, isKnownSource(user, source));
    const match = await matchRecoveryCode(code, user.recoveryCodeHashes, 'staff');
    const updated = match
      ? await this.ops.users.update(user.id, (current) =>
          current.recoveryCodeHashes.includes(match) ? { ...current, recoveryCodeHashes: current.recoveryCodeHashes.filter((item) => item !== match) } : null,
        )
      : null;
    if (!updated) {
      if (attempt.locked) await this.log('ops.lockout', 'failure', opsParty(user), source, { guarded: 'code' });
      throw new ApiError('validation', { reason: 'invalid_code', fields: ['code'] });
    }
    await this.lockout.succeed(attempt);
    return updated;
  }

  async verifyLogin(challengeId: string, code: string, method: 'totp' | 'recovery', source: string): Promise<{ token: string; user: OpsUserRecord }> {
    const challengeKey = sha256(challengeId);
    const challenge = await this.ops.challenges.get(challengeKey);
    const found = challenge && challenge.expiresAt > this.now() ? await this.ops.users.get(challenge.userId) : null;
    let user = found && isActiveStaff(found) ? found : null;
    if (!challenge || !user) {
      await this.ops.challenges.delete(challengeKey);
      throw new ApiError('validation', { reason: 'challenge_expired' });
    }
    try {
      user = method === 'totp' ? await this.verifyTotp(user, code, 'code', source) : await this.verifyRecoveryCode(user, code, source);
    } catch (error) {
      if (reasonOf(error) !== 'code_reused') {
        await this.ops.challenges.mutate(challengeKey, (current) =>
          current === null ? undefined : current.attempts + 1 >= MAX_CHALLENGE_ATTEMPTS ? null : { ...current, attempts: current.attempts + 1 },
        );
      }
      await this.log('ops.sign_in', 'failure', opsParty(user), source, { stage: 'code', method, reason: reasonOf(error) });
      throw error;
    }
    if (!(await this.ops.challenges.take(challengeKey))) throw new ApiError('validation', { reason: 'challenge_expired' });
    user = (await this.ops.users.update(user.id, (current) => ({ ...current, lastSignInAt: this.now(), knownSources: withKnownSource(current.knownSources, source) }))) ?? user;
    const token = randomToken();
    await this.ops.sessions.put(sha256(token), { id: randomToken(), userId: user.id, createdAt: this.now(), lastSeenAt: this.now() });
    await this.log('ops.sign_in', 'success', opsParty(user), source, { method });
    return { token, user };
  }

  // --- Sessions ------------------------------------------------------------------

  async authenticate(token: string | undefined): Promise<OpsContext> {
    if (!token) throw new ApiError('unauthorized');
    const tokenHash = sha256(token);
    const found = await this.ops.sessions.get(tokenHash);
    const now = this.now();
    const live = found !== null && now - found.lastSeenAt <= this.config.opsSessionIdleMs && now - found.createdAt <= this.config.opsSessionAbsoluteMs;
    const user = live ? await this.ops.users.get(found.userId) : null;
    if (!found || !user || !isActiveStaff(user)) {
      await this.ops.sessions.delete(tokenHash);
      throw new ApiError('unauthorized');
    }
    // Written at most once a minute per session (see the client service): the session can end up to a minute early, never late.
    if (now - found.lastSeenAt < SEEN_WRITE_MS) return { session: found, token, user };
    // Only an existing session is touched: one revoked a moment ago is not written back.
    const session = await this.ops.sessions.mutate(tokenHash, (current) => (current ? { ...current, lastSeenAt: now } : undefined));
    if (!session) throw new ApiError('unauthorized');
    return { session, token, user };
  }

  async logout(token: string | undefined, source: string): Promise<void> {
    if (!token) return;
    const session = await this.ops.sessions.take(sha256(token));
    if (!session) return;
    const user = await this.ops.users.get(session.userId);
    if (user) await this.log('ops.sign_out', 'success', opsParty(user), source);
  }

  async revokeAllSessions(userId: string): Promise<number> {
    const total = await this.ops.sessions.count({ userId });
    await this.ops.sessions.deleteWhere({ userId });
    await this.ops.challenges.deleteWhere({ userId });
    return total;
  }

  // --- Forgotten password (staff): the same rules as for clients ------------------------------
  // The emailed link AND a code from the authenticator (or a recovery code). A lost authenticator is NOT
  // self-service: that stays with a second ops admin's approval, or break-glass.

  private mail: MailQueue | null = null;
  private notices: SecurityNotices | null = null;
  attach(mail: MailQueue, notices: SecurityNotices): void {
    this.mail = mail;
    // A staff reset link is good for half an hour from the moment its email was accepted.
    mail.onSent(RESET_REF, (ref, sentAt) => resetLinkSent(this.ops.passwordResets, ref.slice(RESET_REF.length), sentAt, PASSWORD_RESET_TTL_MS));
    this.notices = notices;
  }
  private async notice(user: OpsUserRecord, kind: SecurityNotice): Promise<void> {
    await this.notices?.send({ id: user.id, email: user.email, name: user.name }, 'staff', kind);
  }
  private readonly background = new Set<Promise<unknown>>();
  async settle(): Promise<void> {
    while (this.background.size > 0) await Promise.all([...this.background]);
  }

  /** Always the same answer after the same work; what follows happens after the answer has gone. */
  async requestPasswordReset(email: string, source: string): Promise<void> {
    const address = email.trim().toLowerCase();
    const work = this.issuePasswordReset(address, source)
      .catch(() => {})
      .finally(() => this.background.delete(work));
    this.background.add(work);
    await decoyVerify(address);
  }
  private async issuePasswordReset(address: string, source: string): Promise<void> {
    const user = await this.ops.users.findByEmail(address);
    if (!user || !isActiveStaff(user) || user.passwordHash === null) {
      await this.log('ops.password_reset.request', 'failure', { type: 'ops', id: null, label: address }, source, { reason: 'no_usable_account' });
      return;
    }
    const resetCode = randomCode(4);
    const codeKey = sha256(normaliseCode(resetCode));
    const at = this.now();
    // The same rules as for clients (auth/resetLedger.ts): limits per source network and per account, a new link
    // does not kill an older one, and the link is good for half an hour from when its email is accepted.
    const refused = await claimResetLink(this.ops.passwordResets, user.id, codeKey, at, { source, known: isKnownSource(user, source) }, RESET_SEND_WITHIN_MS + PASSWORD_RESET_TTL_MS);
    if (refused) {
      await this.log('ops.password_reset.request', 'failure', opsParty(user), source, { reason: 'rate_limited', limit: refused });
      return;
    }
    await this.ops.passwordResets.put(codeKey, { userId: user.id, expiresAt: at + PASSWORD_RESET_TTL_MS, attempts: 0 });
    const delivery = await this.mail?.enqueue(
      mailOf({ to: user.email, template: 'reset.staff', data: { name: user.name, link: `${this.config.opsUrl}/ops/reset#code=${resetCode}`, validForMs: PASSWORD_RESET_TTL_MS }, key: `reset:staff:${sha256(resetCode)}`, category: 'security', deadline: at + RESET_SEND_WITHIN_MS, ref: `${RESET_REF}${codeKey}` }),
    );
    await this.log('ops.password_reset.request', delivery?.state === 'failed' ? 'failure' : 'success', opsParty(user), source, { validForMinutes: String(PASSWORD_RESET_TTL_MS / 60_000), email: delivery?.state ?? 'none' });
  }

  private async passwordReset(resetCode: string) {
    const key = sha256(normaliseCode(resetCode));
    const record = await this.ops.passwordResets.get(key);
    const user = record && record.expiresAt > this.now() ? await this.ops.users.get(record.userId) : null;
    if (!record || !user || !isActiveStaff(user) || !(await isLiveResetLink(this.ops.passwordResets, user.id, key))) throw new ApiError('validation', { reason: 'reset_invalid' });
    return { key, user };
  }
  async passwordResetStart(resetCode: string): Promise<void> {
    await this.passwordReset(resetCode);
  }
  async passwordResetComplete(resetCode: string, code: string, method: 'totp' | 'recovery', password: string, source: string): Promise<void> {
    const { key, user } = await this.passwordReset(resetCode);
    if (passwordProblem(password) !== null) throw new ApiError('validation', { reason: 'weak_password', fields: ['password'] });
    // The link is HELD first, by one request, before any second factor is looked at; held, not deleted (as for clients: auth/service.ts).
    const hold = await holdResetLink(this.ops.passwordResets, key, user.id, this.now());
    if (hold.state === 'busy') throw new ApiError('rate_limited', { retryAfterSeconds: Math.max(1, Math.ceil((hold.until - this.now()) / 1000)) });
    if (hold.state === 'gone') throw new ApiError('validation', { reason: 'reset_invalid' });
    let verified: OpsUserRecord;
    try {
      verified = method === 'totp' ? await this.verifyTotp(user, code, 'code', source) : await this.verifyRecoveryCode(user, code, source);
    } catch (error) {
      const counts = reasonOf(error) === 'invalid_code';
      await releaseResetLink(this.ops.passwordResets, key, counts, MAX_CHALLENGE_ATTEMPTS);
      await this.log('ops.password_reset', 'failure', opsParty(user), source, { stage: 'code', method, reason: reasonOf(error) });
      throw error;
    }
    const passwordHash = await hashPassword(password, 'staff');
    // ONLY the password: the authenticator key and recovery codes are not touched.
    const saved = await this.ops.users.update(user.id, (current) => (isActiveStaff(current) && current.totpSecret === verified.totpSecret ? { ...current, passwordHash } : null));
    if (!saved) throw new ApiError('validation', { reason: 'reset_invalid' });
    await endResetLinks(this.ops.passwordResets, user.id);
    const sessions = await this.revokeAllSessions(user.id);
    await this.lockout.unlock([`email:${user.email}`]);
    await this.log('ops.password_reset', 'success', opsParty(user), source, { method, sessionsEnded: String(sessions) });
    await this.notice(saved, 'password_reset');
  }

  /** Removes password, authenticator key and recovery codes and ends every session. */
  async clearCredentials(userId: string, guard?: (current: OpsUserRecord, everyone: () => OpsUserRecord[]) => void): Promise<number> {
    // `guard` runs in the transaction that clears the account (it may throw): a rule about the staff as a whole is checked there.
    const user = await this.ops.users.update(userId, (current, everyone) => {
      guard?.(current, everyone);
      return { ...current, passwordHash: null, totpSecret: null, recoveryCodeHashes: [], activatedAt: null };
    });
    if (!user) throw new ApiError('not_found');
    await this.ops.activations.deleteWhere({ userId });
    await this.lockout.unlock([`email:${user.email}`, `user:${user.id}`]);
    return this.revokeAllSessions(userId);
  }

  private subjectsOf(user: OpsUserRecord): string[] {
    return [`email:${user.email}`, `user:${user.id}`];
  }

  isLocked(user: OpsUserRecord): Promise<boolean> {
    return this.lockout.isLocked(this.subjectsOf(user));
  }

  /** Clears every failed-attempt counter of this staff member, from every source. */
  unlock(user: OpsUserRecord): Promise<void> {
    return this.lockout.unlock(this.subjectsOf(user));
  }

  // --- Password again, for the few highest-impact approvals -----------------------------------

  /**
   * The staff member's own password, typed again. Counted before it is
   * checked, like sign-in, so an unattended signed-in browser does not give
   * unlimited guesses at it.
   */
  async confirmPassword(context: OpsContext, password: string, action: string, source: string): Promise<void> {
    const { user } = context;
    try {
      const attempt = await this.lockout.begin('password', `user:${user.id}`, source, isKnownSource(user, source));
      if (!password || !user.passwordHash || !(await verifyPassword(password, user.passwordHash, 'staff'))) {
        if (attempt.locked) await this.log('ops.lockout', 'failure', opsParty(user), source, { guarded: 'password' });
        throw new ApiError('validation', { reason: 'invalid_credentials', fields: ['password'] });
      }
      await this.lockout.succeed(attempt);
    } catch (error) {
      await this.log('ops.password_check', 'failure', opsParty(user), source, { for: action, reason: reasonOf(error) });
      throw error;
    }
  }
}
