/**
 * Sign-in, activation and step-up: the Global Connect account, which is
 * separate from whichever provider holds the company's money. Implemented by
 * the server adapter (adapters/globalConnectApi.ts) and by an in-app stand-in
 * for the offline demo (adapters/demoBackend.ts).
 *
 * Every method rejects with a ProviderError and nothing else.
 */
import type { AlertsStore } from '@/alerts/AlertsStore';

import type { ActivationResult, ActivationStart, AppNotification, CodeMethod, DeviceChallenge, LoginChallenge, NotificationEmailChoices, OwnSession, RegisteredDevice, Session, SignInResult, Statement, StatementRequest, StepUpAction, TotpEnrolment } from './types';

/**
 * What a person can do about their own account without Global Connect staff:
 * reset a forgotten password (with the emailed link AND a second factor),
 * change the password, renew the recovery codes, see and end their sessions.
 * Only the Global Connect server offers it; the in-app demo has no accounts
 * to recover.
 */
export interface SelfServiceClient {
  /** Always resolves the same way, whether or not the address belongs to an account. */
  requestPasswordReset(email: string): Promise<void>;
  /** Checks the emailed link. The client keeps the code in memory until the reset completes. */
  beginPasswordReset(resetCode: string): Promise<{ minLength: number }>;
  /** The link, a code from the authenticator app (or a recovery code), and the new password. */
  completePasswordReset(code: string, method: CodeMethod, password: string): Promise<void>;
  /** "This was not me": cancels the reset of the authenticator that the emailed link names. Always resolves the same way. */
  cancelAuthenticatorReset(token: string): Promise<void>;
  changePassword(currentPassword: string, code: string, newPassword: string): Promise<void>;
  /** New recovery codes, to be shown once. The old ones stop working. */
  regenerateRecoveryCodes(code: string): Promise<string[]>;
  listSessions(): Promise<OwnSession[]>;
  endSession(id: string): Promise<void>;
}

/** The person's notification list, kept by the Global Connect server. */
export interface NotificationsClient {
  list(): Promise<{ items: AppNotification[]; unread: number }>;
  /** Marks one notification as read, or all of them. Returns how many are still unread. */
  markRead(id?: string): Promise<number>;
  emailChoices(): Promise<NotificationEmailChoices>;
  setEmailChoices(choices: NotificationEmailChoices): Promise<NotificationEmailChoices>;
}

/**
 * Biometric sign-in with a key held in the phone (see src/device). The backend's half: it keeps the PUBLIC half
 * of each registered phone's key, puts single-use questions to a phone, and accepts its signature in place of
 * the password and code (to sign in) or of a code (to step up). Offered only where the backend says so
 * (`capabilities.deviceKeys`) and the phone can do it.
 */
export interface DeviceKeysClient {
  list(): Promise<{ items: RegisteredDevice[]; max: number }>;
  /**
   * Registers this phone's key. A permission for exactly this registration must be waiting (`authorizeAction`
   * for `device.enrol` with this `input`, by authenticator CODE). `prove` signs the text it is given with the
   * new key: the phone shows that it holds the private half.
   */
  enrol(input: { publicKey: string; name: string; platform: 'ios' | 'android' }, prove: (message: string) => Promise<string>): Promise<RegisteredDevice>;
  /** Removes one of the person's phones. A permission for `device.remove` with `{ deviceId }` must be waiting. */
  remove(deviceId: string): Promise<void>;
  /** A question for a phone that wants to sign in. Nobody is signed in yet. */
  signInChallenge(deviceId: string): Promise<DeviceChallenge>;
  /** The phone's answer, in place of password and code. The client keeps the session token in memory. */
  completeSignIn(challengeId: string, signature: string): Promise<SignInResult>;
  /** A question for one of the person's phones: "this action, with exactly this payload". */
  stepUpChallenge(action: StepUpAction, payload: unknown, deviceId: string): Promise<DeviceChallenge>;
  /** The phone's answer, in place of a code: the same one-time permission, kept and attached to the matching request. */
  authorizeAction(action: StepUpAction, payload: unknown, challengeId: string, signature: string): Promise<void>;
  /** Throws away a permission that is waiting for this action and payload (the person cancelled while it was being fetched). */
  discardAuthorization(action: StepUpAction, payload: unknown): void;
}

/**
 * Statements of the company's currency accounts. `get` is the statement itself (the one source of truth: the PDF
 * is printed from it on the device); `csv` is the same statement as a spreadsheet, made by the backend.
 */
export interface StatementsClient {
  get(request: StatementRequest): Promise<Statement[]>;
  csv(request: StatementRequest): Promise<string>;
}

export interface AuthClient {
  readonly statements: StatementsClient;
  /** Null where the backend has no such thing (the in-app demo, unless a test turns it on). */
  readonly deviceKeys: DeviceKeysClient | null;
  /**
   * "Sign out everywhere": ends every session of the person (this one too) and turns biometric sign-in off on
   * every phone. A permission for `account.sign_out_everywhere` with `{}` must be waiting (by authenticator
   * CODE). Null where there is no server to ask.
   */
  readonly signOutEverywhere: (() => Promise<void>) | null;
  /** Null where there is nothing to recover (the in-app demo). */
  readonly selfService: SelfServiceClient | null;
  /** Null in the in-app demo: nothing there sends notifications. */
  readonly notifications: NotificationsClient | null;
  /** Rate alerts kept and checked by the server. Null in the in-app demo, which keeps them on the device and checks nothing. */
  readonly alerts: AlertsStore | null;
  /**
   * Set only by the in-app demo, so screens can show the sample code to type.
   * Always null against a server.
   */
  readonly sampleCode: string | null;

  /** Step 1: email and password. */
  signIn(email: string, password: string): Promise<LoginChallenge>;
  /** Step 2: a code from the authenticator app, or a one-time recovery code. The client keeps the session token in memory. */
  completeSignIn(challengeId: string, code: string, method: CodeMethod): Promise<SignInResult>;
  /** Scope the session to one of the person's companies. */
  selectCompany(companyId: string): Promise<Session>;
  /** Revoke the session on the backend and forget the token. Never rejects. */
  signOut(): Promise<void>;

  /** Activation, in order. The activation code is held in memory by the client until it completes. */
  beginActivation(activationCode: string): Promise<ActivationStart>;
  setActivationPassword(password: string): Promise<TotpEnrolment>;
  confirmActivation(code: string): Promise<ActivationResult>;

  /**
   * Exchange a fresh authenticator code for a one-time permission to perform
   * exactly this action with exactly this payload. The client keeps it and
   * attaches it to the matching request; nothing is returned to the screen.
   */
  authorizeAction(action: StepUpAction, payload: unknown, code: string): Promise<void>;
}
