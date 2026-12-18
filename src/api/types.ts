/**
 * Provider-neutral domain types. Nothing in here may mention or depend on a
 * specific payments provider. Screens and hooks only ever see these shapes.
 *
 * Amounts and rates are decimal strings (see src/lib/money.ts). Timestamps are
 * ISO 8601 strings; dates without a time are "YYYY-MM-DD".
 */
import type { CurrencyCode, DecimalString } from '@/lib/money';

export type { CurrencyCode, DecimalString };
export type IsoDateTime = string;
export type IsoDate = string;

export interface Money {
  amount: DecimalString;
  currency: CurrencyCode;
}

// --- Sign-in, activation and step-up ------------------------------------------

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
}

/** A company the signed-in person can act for. */
export interface CompanyOption {
  id: string;
  name: string;
}

export type UserRole = 'creator' | 'approver' | 'admin';

/** What the selected company's account supports. The app hides what is not supported. */
export interface Capabilities {
  forwardContracts: boolean;
  paymentApprovals: boolean;
  /** The backend accepts biometric sign-in with a key held in the phone. Absent or false: the app never offers it. */
  deviceKeys?: boolean;
}

/** Actions that can need a fresh authenticator code. */
export type StepUpAction = 'payment.create' | 'payment.approve' | 'payment.reject' | 'payment.cancel' | 'beneficiary.create' | 'conversion.book' | 'device.enrol' | 'device.remove' | 'account.sign_out_everywhere';

/** A signed-in person acting for one company. */
export interface Session {
  user: SessionUser;
  company: CompanyOption;
  role: UserRole;
  capabilities: Capabilities;
  /** Actions the backend will refuse without a fresh authenticator code. */
  stepUpActions: StepUpAction[];
}

/** Password accepted; a code from the authenticator app is needed next. */
export interface LoginChallenge {
  challengeId: string;
}

export type CodeMethod = 'totp' | 'recovery';

/** Signed in. `session` is null until a company is chosen (only when there are several). */
export interface SignInResult {
  user: SessionUser;
  companies: CompanyOption[];
  session: Session | null;
}

export interface PasswordPolicy {
  minLength: number;
}

export interface ActivationStart {
  email: string;
  displayName: string;
  passwordPolicy: PasswordPolicy;
}

/** What the authenticator app needs: scan `otpauthUri` as a QR code or type `secret`. */
export interface TotpEnrolment {
  otpauthUri: string;
  secret: string;
}

/** A phone registered for biometric sign-in, as its owner's settings show it. Never its key. */
export interface RegisteredDevice {
  id: string;
  /** The name its owner gave it. */
  name: string;
  platform: 'ios' | 'android';
  addedAt: string;
  lastUsedAt: string | null;
}

/** A question the backend puts to a registered phone: answered once, soon, with the phone's signature over `message`. */
export interface DeviceChallenge {
  challengeId: string;
  /** The exact text to sign. It names what the answer is for (see device/messages.ts). */
  message: string;
  expiresInSeconds: number;
}

/** One of your own signed-in sessions, as your security settings show it: a device family and rough times, nothing that identifies a network. */
export interface OwnSession {
  /** A reference for ending it. Not the session itself. */
  id: string;
  current: boolean;
  device: string;
  /** Set when a phone registered for biometric sign-in opened it: the name its owner gave that phone. */
  phone?: string | null;
  signedInAt: string;
  lastActiveAt: string;
}

export interface ActivationResult {
  /** Shown once. Each works one time in place of an authenticator code at sign-in. */
  recoveryCodes: string[];
}

export interface CompanyProfile {
  id: string;
  companyName: string;
  /** The company's postal address, a line at a time, when the provider holds one. Absent or empty when it does not. */
  address?: string[];
  /** Commercial plan label. Null when the backend does not supply one. */
  planName: string | null;
}

// --- Accounts ---------------------------------------------------------------

export interface Balance {
  id: string;
  currency: CurrencyCode;
  amount: DecimalString;
  updatedAt: IsoDateTime;
}

/** Details a payer needs to send money into one currency account. */
export interface AccountDetails {
  currency: CurrencyCode;
  accountHolderName: string;
  sortCode: string | null;
  accountNumber: string | null;
  iban: string | null;
  bic: string | null;
}

/** A list that may have been cut short. `truncated` means more exist than were read. */
export interface ListResult<T> {
  items: T[];
  truncated: boolean;
}

export type TransactionKind = 'payment' | 'conversion' | 'funding' | 'fee' | 'other';
export type TransactionStatus = 'completed' | 'pending' | 'cancelled';

export interface Transaction {
  id: string;
  currency: CurrencyCode;
  /** Always positive. `direction` says whether money came in or went out. */
  amount: DecimalString;
  direction: 'credit' | 'debit';
  kind: TransactionKind;
  description: string;
  reference: string | null;
  status: TransactionStatus;
  createdAt: IsoDateTime;
}

// --- The ledger of one currency account, and statements made from it ------------------------------

/** One movement on a currency account, as the provider posted it. */
export interface LedgerEntry {
  id: string;
  /** When it was posted. */
  postedAt: IsoDateTime;
  direction: 'credit' | 'debit';
  /** Always positive. */
  amount: DecimalString;
  /** The account's balance straight after this entry. */
  balanceAfter: DecimalString;
  kind: TransactionKind;
  /** Who paid, or was paid, when the provider says. */
  counterparty: string | null;
  /** The payer's or the client's own reference. */
  reference: string | null;
  /** The provider's id of the payment or exchange this entry belongs to, when it belongs to one. */
  relatedId: string | null;
  /** The short reference of that payment or exchange. */
  shortReference: string | null;
}

/** A period of one currency account: `from` included, `to` excluded (instants). */
export interface LedgerRequest {
  currency: CurrencyCode;
  from: IsoDateTime;
  to: IsoDateTime;
  /** More entries than this in the period: refused (`statement_too_long`), never cut short. */
  maxEntries: number;
}

export interface Ledger {
  currency: CurrencyCode;
  /** The balance at `from`, before the first entry. */
  openingBalance: DecimalString;
  /** Every entry of the period, OLDEST FIRST. Complete, or the request was refused. */
  entries: LedgerEntry[];
}

export type StatementLineType = 'payment_received' | 'payment_sent' | 'exchange' | 'fee' | 'money_in' | 'money_out';

/** What an exchange line says about the trade: what was sold and bought, and the CLIENT's rate. Never anything else about the rate. */
export interface StatementExchange {
  soldAmount: DecimalString;
  soldCurrency: CurrencyCode;
  boughtAmount: DecimalString;
  boughtCurrency: CurrencyCode;
  /** Units of `rateQuote` per one `rateBase`. */
  rate: DecimalString;
  rateBase: CurrencyCode;
  rateQuote: CurrencyCode;
}

export interface StatementLine {
  /** The London calendar day it was posted, YYYY-MM-DD. */
  date: IsoDate;
  postedAt: IsoDateTime;
  type: StatementLineType;
  /** "Payment received", "Payment sent", "Exchange", "Fee", "Money in", "Money out". */
  heading: string;
  counterparty: string | null;
  reference: string | null;
  /** Global Connect's reference for the payment or exchange. */
  id: string | null;
  exchange: StatementExchange | null;
  /** Exactly one of the two is set. In the currency's own decimals. */
  moneyIn: DecimalString | null;
  moneyOut: DecimalString | null;
  /** The balance after this line. */
  balance: DecimalString;
}

/**
 * A statement of one currency account for a period. THE ONE SOURCE OF TRUTH: the PDF, the spreadsheet and the
 * page staff see are all printed from this, and it is only ever issued when its figures reconcile exactly
 * (closing = opening + money in − money out = the balance after the last line).
 */
export interface Statement {
  /** Statement reference, for example GC-ST-20261218-7K2M9QXA. */
  reference: string;
  generatedAt: IsoDateTime;
  currency: CurrencyCode;
  /** Both days included, London calendar. */
  period: { from: IsoDate; to: IsoDate };
  issuer: { name: string; addressLines: string[]; phone: string; email: string };
  holder: {
    name: string;
    /** Empty when no address is held: the lines are then left out, not filled in. */
    addressLines: string[];
    accountNumber: string | null;
    sortCode: string | null;
    iban: string | null;
    bic: string | null;
  };
  openingBalance: DecimalString;
  moneyIn: DecimalString;
  moneyOut: DecimalString;
  closingBalance: DecimalString;
  lines: StatementLine[];
  /** A bracketed placeholder until Global Connect compliance supplies the wording. */
  disclosure: string;
}

export interface StatementRequest {
  /** A currency code, or `all` for one statement per currency account. */
  currency: CurrencyCode | 'all';
  from: IsoDate;
  to: IsoDate;
}

export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  totalItems: number;
  /** Null on the last page. */
  nextPage: number | null;
}

export interface PageRequest {
  page: number;
  perPage: number;
}

// --- Rates and conversions --------------------------------------------------

/**
 * `rate` is how many units of `quote` one unit of `base` is worth.
 *
 * From the Global Connect server this is THE CUSTOMER'S OWN RATE, and there
 * are two of them: `rate` is what they get when they SELL the base currency,
 * `buyRate` what they pay when they BUY it. `indicative` says it is not a
 * held rate. (Without `buyRate`, both directions use `rate`.)
 */
export interface RatePair {
  base: CurrencyCode;
  quote: CurrencyCode;
  rate: DecimalString;
  buyRate?: DecimalString;
  indicative?: boolean;
  asOf: IsoDateTime;
}

export interface RatePoint {
  at: IsoDateTime;
  rate: DecimalString;
}

export interface RateHistory {
  base: CurrencyCode;
  quote: CurrencyCode;
  points: RatePoint[];
}

export type ConversionKind = 'spot' | 'forward';
export type FixedSide = 'sell' | 'buy';

export interface QuoteRequest {
  kind: ConversionKind;
  sellCurrency: CurrencyCode;
  buyCurrency: CurrencyCode;
  /** Which of the two amounts the customer typed. */
  fixedSide: FixedSide;
  /** The amount on the fixed side. */
  amount: DecimalString;
  /** Required for forwards, ignored for spot. */
  settlementDate?: IsoDate;
}

/** A rate held for the customer until `expiresAt`. */
export interface Quote {
  id: string;
  kind: ConversionKind;
  sellCurrency: CurrencyCode;
  buyCurrency: CurrencyCode;
  sellAmount: DecimalString;
  buyAmount: DecimalString;
  fixedSide: FixedSide;
  /** Market-convention pair the rate is quoted in. */
  rateBase: CurrencyCode;
  rateQuote: CurrencyCode;
  rate: DecimalString;
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
  settlementDate: IsoDate | null;
  /**
   * SERVER ONLY, never sent to the app: whether the provider's quote already carries a partner markup (its client
   * figures differ from its own). Absent when the provider's answer does not say.
   */
  markup?: 'present' | 'absent';
}

export type ConversionStatus = 'pending' | 'settled' | 'cancelled';

export interface Conversion {
  id: string;
  reference: string;
  kind: ConversionKind;
  status: ConversionStatus;
  sellCurrency: CurrencyCode;
  buyCurrency: CurrencyCode;
  sellAmount: DecimalString;
  buyAmount: DecimalString;
  rateBase: CurrencyCode;
  rateQuote: CurrencyCode;
  rate: DecimalString;
  settlementDate: IsoDate;
  createdAt: IsoDateTime;
  /**
   * True when what was BOOKED is not what was quoted: the figures here are what was booked (what moved on the
   * account). The customer should be told to get in touch (wording: disclosures.conversionDiffers).
   */
  differsFromQuote?: boolean;
}

export interface BookConversionRequest {
  quote: Quote;
  /** Same key on a retry means the provider must not book twice. */
  idempotencyKey: string;
  /** SERVER ONLY: the customer's side of the trade when it differs from the provider's quote. */
  clientTerms?: { sellAmount: DecimalString; buyAmount: DecimalString };
}

export interface ForwardContract {
  id: string;
  reference: string;
  sellCurrency: CurrencyCode;
  buyCurrency: CurrencyCode;
  sellAmount: DecimalString;
  buyAmount: DecimalString;
  rateBase: CurrencyCode;
  rateQuote: CurrencyCode;
  rate: DecimalString;
  settlementDate: IsoDate;
  /** Both in the buy currency. drawn + remaining = buyAmount. */
  drawnAmount: DecimalString;
  remainingAmount: DecimalString;
}

// --- Payees and payments ----------------------------------------------------

export type EntityType = 'company' | 'individual';

export interface Beneficiary {
  id: string;
  name: string;
  entityType: EntityType;
  currency: CurrencyCode;
  bankCountry: string;
  accountNumber: string | null;
  sortCode: string | null;
  iban: string | null;
  bic: string | null;
  /** US ABA routing number. */
  routingNumber: string | null;
}

export interface NewBeneficiary {
  name: string;
  entityType: EntityType;
  currency: CurrencyCode;
  bankCountry: string;
  accountNumber?: string;
  sortCode?: string;
  iban?: string;
  bic?: string;
  routingNumber?: string;
}

/** 'unknown' means the backend reported a status this app does not recognise. Never treat it as success. */
export type PaymentStatus = 'awaiting_approval' | 'processing' | 'sent' | 'failed' | 'cancelled' | 'unknown';
export type PaymentRoute = 'local' | 'swift';

export interface Payment {
  id: string;
  shortReference: string;
  amount: DecimalString;
  currency: CurrencyCode;
  beneficiaryId: string;
  /** Null if the payee can no longer be found. */
  beneficiaryName: string | null;
  reference: string;
  status: PaymentStatus;
  route: PaymentRoute | null;
  /** Null when the provider has not told us the fee. Never guess one. */
  fee: Money | null;
  /** Null when the provider has not told us. Never guess one. */
  estimatedArrival: IsoDate | null;
  createdAt: IsoDateTime;
  /**
   * Present only on a payment that Global Connect is holding (or held) until
   * the company's approvers have approved it. Such a payment has NOT been
   * sent to the bank and no money is set aside for it.
   */
  held?: PaymentHold;
}

/** `mismatch`: it was sent, but the provider's record of it differs from what was approved (amount, currency or payee). */
/** `checking`: approved and handed to the provider, but an attempt to send it went unanswered: it may or may not have been made, and must not be created again. */
export type PaymentHoldState = 'awaiting_approval' | 'sending' | 'rejected' | 'cancelled' | 'expired' | 'payee_changed' | 'failed' | 'mismatch' | 'checking';

export interface PaymentHold {
  state: PaymentHoldState;
  /** Display name of the person who created it. */
  createdBy: string;
  createdByYou: boolean;
  approvalsRequired: number;
  approvals: { by: string; at: IsoDateTime }[];
  /** After this moment it can no longer be approved. */
  expiresAt: IsoDateTime;
  /** Whether the person asking may approve or reject it now. Never true for its creator. */
  canApprove: boolean;
  /** Whether the person asking may cancel it now. */
  canCancel: boolean;
  /** Display names of the people who could still approve it. Empty means nobody can: the company needs another approver. */
  approvers: string[];
  /** On a rejected payment: who rejected it and the reason they typed, if any. Free text from a colleague: show it as text. */
  rejection?: { by: string; reason: string | null };
}

/** One entry in the person's notification list. `title` and `body` are plain text written by the server. */
export interface AppNotification {
  id: string;
  /** `security`: a notice about the account itself; always shown and always emailed. */
  category: 'rates' | 'approvals' | 'payments' | 'security';
  title: string;
  body: string;
  createdAt: IsoDateTime;
  read: boolean;
}

/** Which kinds of notification are also sent by email. Security notices are always sent and are not here. */
export interface NotificationEmailChoices {
  rates: boolean;
  approvals: boolean;
  payments: boolean;
}

export interface NewPayment {
  beneficiaryId: string;
  amount: DecimalString;
  currency: CurrencyCode;
  reference: string;
  reason: string;
  /** Same key on a retry means the provider must not pay twice. */
  idempotencyKey: string;
}

/** What the backend said after an approval was recorded. */
export interface ApprovalResult {
  status: PaymentStatus;
  /** Approvals still needed after yours. 0 means the payment is released. */
  approvalsRemaining: number;
}

export type ApprovalStepStatus = 'done' | 'waiting_for_you' | 'waiting';

export interface ApprovalStep {
  label: string;
  status: ApprovalStepStatus;
  at: IsoDateTime | null;
}

export interface PendingApproval {
  payment: Payment;
  /**
   * True for a payment that is waiting for approval somewhere other than
   * Global Connect (it was already pending there before approvals were held
   * here). Approving it does not go through Global Connect's own rules.
   */
  external?: boolean;
  /** The payee's saved details. Null if they could not be found: such a payment must not be approved. */
  beneficiary: Beneficiary | null;
  /** Approvals still needed before the payment is released, including yours. */
  approvalsRemaining: number;
  steps: ApprovalStep[];
}
