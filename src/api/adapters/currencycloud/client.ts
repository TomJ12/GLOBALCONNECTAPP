/**
 * ProviderClient implemented over a Transport that speaks Currencycloud-shaped
 * requests. The same class serves the mock (in-memory transport) and, later, a
 * real HTTP transport. Every response is validated with zod before mapping.
 */
import { Big } from 'big.js';
import { z } from 'zod';

import { payeeDigestSource } from '../../payeeDigest';

import { ProviderError } from '../../errors';
import type { ProviderClient } from '../../provider';
import type {
  AccountDetails,
  ApprovalResult,
  Balance,
  Beneficiary,
  BookConversionRequest,
  CompanyProfile,
  Beneficiary as BeneficiaryType,
  Conversion,
  ForwardContract,
  Ledger,
  LedgerRequest,
  ListResult,
  NewBeneficiary,
  NewPayment,
  Page,
  PageRequest,
  Payment,
  PendingApproval,
  Quote,
  QuoteRequest,
  RateHistory,
  RatePair,
  StatementExchange,
  Transaction,
} from '../../types';
import {
  isOpenForward,
  mapAccountDetails,
  mapApprovalResult,
  mapBalance,
  mapBeneficiary,
  mapCompanyProfile,
  mapConversion,
  mapForwardContract,
  mapHttpError,
  mapPage,
  mapPayment,
  mapPendingApproval,
  mapQuote,
  mapRate,
  mapRateHistory,
  mapTransaction,
  parseBody,
  transactionKindOf,
  toCreateBeneficiaryParams,
} from './mapping';
import {
  rawAccount,
  rawAuthToken,
  rawBasicRates,
  rawBeneficiary,
  rawContact,
  rawConversion,
  rawFindBalances,
  rawFindBeneficiaries,
  rawFindConversions,
  rawFindFundingAccounts,
  rawFindPayments,
  rawFindTransactions,
  rawHeldRateQuote,
  rawPayment,
  rawPaymentAuthorisations,
  rawRateHistory,
  rawSenderDetails,
  type RawPayment,
  type RawTransaction,
  type RawContact,
} from './raw';
import type { Transport, TransportParams } from './transport';

export interface CurrencycloudClientOptions {
  /** The provider has no "plan" concept, so the label is supplied by the app. */
  planName: string | null;
  /** How long to ask the provider to hold a quote, in seconds. */
  quoteHoldSeconds?: number;
  /** Give up waiting for a response after this long. */
  requestTimeoutMs?: number;
  /** Most pages a "read everything" loop will fetch (100 rows each). */
  maxPages?: number;
  now?: () => number;
  /** Payee fields left out of the payee digest, beyond PAYEE_DIGEST_IGNORED. */
  ignorePayeeFields?: readonly string[];
  /**
   * The contact id of the client this instance acts for. When set (always, on
   * the server, where one set of API credentials serves many clients) it is
   * sent as `on_behalf_of` with EVERY call after login, so the provider scopes
   * the call to that client's account.
   */
  onBehalfOf?: string;
}

const MAX_PAGE_SIZE = 100;
/** Default safety stop for "read every page" loops: 50 pages of 100. Reaching it truncates; it is not an error. */
const DEFAULT_MAX_PAGES = 50;
/** How long a payee looked up for a list row is reused. Approvals always look payees up fresh. */
const PAYEE_CACHE_MS = 5 * 60 * 1000;
/** How many "who sent this?" questions are put to the provider at once while a ledger is read. */
const LEDGER_LOOKUPS_AT_ONCE = 6;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Fields of a payee that are NOT part of its digest: they move without the destination of a payment changing.
 * Everything else is, including fields this code has never heard of. More can be named by whoever builds the
 * client (`ignorePayeeFields`; "a.b" for a field inside another), for a field the provider turns out to update
 * on its own. Leaving a field out is a decision about where money may go: keep the list short and explicit.
 */
export const PAYEE_DIGEST_IGNORED: readonly string[] = ['created_at', 'updated_at'];

export class CurrencycloudClient implements ProviderClient {
  private token: string | null = null;
  private readonly payeeCache = new Map<string, { at: number; payee: BeneficiaryType | null }>();
  private readonly now: () => number;

  constructor(
    private readonly transport: Transport,
    private readonly options: CurrencycloudClientOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  private async call<S extends z.ZodType>(
    schema: S,
    method: 'GET' | 'POST',
    path: string,
    params?: TransportParams,
  ): Promise<z.infer<S>> {
    let response;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    try {
      // A request that never answers must not leave a spinner and a lock forever.
      // The request may still have been applied, so `timeout` counts as outcome-unknown.
      response = await Promise.race([
        this.transport.request({ method, path, params: this.scoped(path, params), token: this.token }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('timeout', { detail: `No response after ${timeoutMs} ms` })), timeoutMs);
        }),
      ]);
    } catch (cause) {
      if (cause instanceof ProviderError) throw cause;
      throw new ProviderError('network', {
        detail: cause instanceof Error ? cause.message : 'No response',
        cause,
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (response.status < 200 || response.status >= 300) {
      throw mapHttpError(response.status, response.body);
    }
    return parseBody(schema, response.body);
  }

  private scoped(path: string, params: TransportParams | undefined): TransportParams | undefined {
    const onBehalfOf = this.options.onBehalfOf;
    if (onBehalfOf === undefined || path.startsWith('/v2/authenticate/')) return params;
    return { ...params, on_behalf_of: onBehalfOf };
  }

  /** Whether the provider knows this account id for the contact this instance acts for. */
  async accountExists(accountId: string): Promise<boolean> {
    try {
      const raw = await this.call(rawAccount, 'GET', `/v2/accounts/${encodeURIComponent(accountId)}`);
      return raw.id === accountId;
    } catch (error) {
      if (error instanceof ProviderError && (error.kind === 'not_found' || error.kind === 'forbidden' || error.kind === 'validation')) return false;
      throw error;
    }
  }

  // --- Provider session ----------------------------------------------------------------

  /**
   * Open a provider session with API credentials (the provider's documented
   * login). These are Global Connect's credentials, held by the server; the
   * customer's own sign-in is a separate Global Connect service.
   */
  async authenticate(loginId: string, apiKey: string): Promise<void> {
    const raw = await this.call(rawAuthToken, 'POST', '/v2/authenticate/api', { login_id: loginId, api_key: apiKey });
    this.payeeCache.clear();
    this.token = raw.auth_token;
  }

  async closeSession(): Promise<void> {
    const token = this.token;
    // Drop the token first so the app is signed out even if the request fails.
    this.token = null;
    this.payeeCache.clear();
    if (!token) return;
    try {
      await this.transport.request({ method: 'POST', path: '/v2/authenticate/close_session', token });
    } catch {
      // Best effort. The local session is already gone.
    }
  }

  /**
   * Read every page of a list endpoint, up to the page cap. Reaching the cap is
   * reported as `truncated`, not thrown: a very large account must still load.
   */
  private async allPages<S extends z.ZodType, T>(
    schema: S,
    method: 'GET' | 'POST',
    path: string,
    params: TransportParams,
    pick: (page: z.infer<S>) => { items: T[]; nextPage: number },
  ): Promise<ListResult<T>> {
    const all: T[] = [];
    const maxPages = this.options.maxPages ?? DEFAULT_MAX_PAGES;
    let page = 1;
    for (let count = 0; count < maxPages; count += 1) {
      const raw = await this.call(schema, method, path, { ...params, page: String(page), per_page: String(MAX_PAGE_SIZE) });
      const { items, nextPage } = pick(raw);
      all.push(...items);
      if (nextPage <= page) return { items: all, truncated: false };
      page = nextPage;
    }
    return { items: all, truncated: true };
  }

  // --- Accounts ---------------------------------------------------------------

  async getCompanyProfile(): Promise<CompanyProfile> {
    const raw = await this.call(rawAccount, 'GET', '/v2/accounts/current');
    return mapCompanyProfile(raw, this.options.planName);
  }

  async listBalances(): Promise<Balance[]> {
    const rows = await this.allPages(rawFindBalances, 'GET', '/v2/balances/find', { order: 'created_at', order_asc_desc: 'asc' }, (page) => ({
      items: page.balances,
      nextPage: page.pagination.next_page,
    }));
    return rows.items.map(mapBalance);
  }

  async getAccountDetails(currency: string): Promise<AccountDetails> {
    const raw = await this.call(rawFindFundingAccounts, 'GET', '/v2/funding_accounts/find', {
      currency: currency.toUpperCase(),
      per_page: String(MAX_PAGE_SIZE),
    });
    return mapAccountDetails(currency, raw.funding_accounts);
  }

  async listTransactions(request: PageRequest): Promise<Page<Transaction>> {
    const raw = await this.call(rawFindTransactions, 'GET', '/v2/transactions/find', {
      page: String(request.page),
      per_page: String(request.perPage),
      order: 'created_at',
      order_asc_desc: 'desc',
    });
    return mapPage(raw.pagination, raw.transactions.map(mapTransaction));
  }

  /**
   * THE LEDGER of one currency account for a period (for statements). Every page is read, oldest first; a period
   * with more entries than `maxEntries` is refused, never cut short. Each entry carries the balance after it,
   * as the provider recorded it; the balance at the start is the balance before the first entry (or, in a period
   * with none, the balance after the last entry before it).
   */
  async getLedger(request: LedgerRequest): Promise<Ledger> {
    const currency = request.currency.toUpperCase();
    const [fromMs, toMs] = [Date.parse(request.from), Date.parse(request.to)];
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) throw new ProviderError('validation', { reason: 'statement_period', fields: ['from', 'to'] });
    const find = (params: TransportParams) => this.call(rawFindTransactions, 'GET', '/v2/transactions/find', { currency, order: 'created_at', ...params });
    // (The provider's "to" includes the instant it names; the period does not include its end.)
    const within = { created_at_from: new Date(fromMs).toISOString(), created_at_to: new Date(toMs - 1).toISOString(), order_asc_desc: 'asc', per_page: String(MAX_PAGE_SIZE) };
    const rows: RawTransaction[] = [];
    for (let page = 1; ; ) {
      const raw = await find({ ...within, page: String(page) });
      // COMPLETE OR REFUSED: too many is said before any more are read, and a list that stops early is never returned.
      if (raw.pagination.total_entries > request.maxEntries || rows.length + raw.transactions.length > request.maxEntries) throw new ProviderError('validation', { reason: 'statement_too_long', detail: `${raw.pagination.total_entries} entries in the period` });
      rows.push(...raw.transactions);
      if (raw.pagination.next_page <= page) break;
      page = raw.pagination.next_page;
    }
    const inPeriod = rows.filter((row) => row.currency.toUpperCase() === currency && Date.parse(row.created_at) >= fromMs && Date.parse(row.created_at) < toMs);
    const balanceAfter = (row: RawTransaction): Big => {
      if (row.balance_amount === null || row.balance_amount === undefined) throw new ProviderError('malformed_response', { detail: `Ledger entry ${row.id} has no balance` });
      return new Big(row.balance_amount);
    };
    const balanceBefore = (row: RawTransaction): Big => (row.type === 'credit' ? balanceAfter(row).minus(new Big(row.amount).abs()) : balanceAfter(row).plus(new Big(row.amount).abs()));
    let opening: Big;
    const first = inPeriod[0];
    if (first) opening = balanceBefore(first);
    else {
      // Nothing in the period: the balance stood where the last entry before it left it; failing that, where the
      // first entry after it found it; failing that (an account with no entries at all), where it stands now.
      const before = (await find({ created_at_to: new Date(fromMs - 1).toISOString(), order_asc_desc: 'desc', per_page: '1', page: '1' })).transactions[0];
      const after = before ? undefined : (await find({ created_at_from: new Date(toMs).toISOString(), order_asc_desc: 'asc', per_page: '1', page: '1' })).transactions[0];
      opening = before ? balanceAfter(before) : after ? balanceBefore(after) : new Big((await this.listBalances()).find((balance) => balance.currency === currency)?.amount ?? '0');
    }

    // Who was paid, and who paid: the payee of each payment, the sender of each inbound payment.
    const payments = new Map<string, RawPayment>();
    if (inPeriod.some((row) => row.related_entity_type === 'payment')) {
      const found = await this.allPages(rawFindPayments, 'GET', '/v2/payments/find', { currency, order: 'created_at', order_asc_desc: 'desc' }, (page) => ({ items: page.payments, nextPage: page.pagination.next_page }));
      for (const payment of found.items) payments.set(payment.id, payment);
    }
    const payees = payments.size > 0 ? new Map((await this.listBeneficiaries()).items.map((payee) => [payee.id, payee.name])) : new Map<string, string>();
    const senders = new Map<string, { name: string | null; reference: string | null }>();
    const inbound = inPeriod.filter((row) => row.type === 'credit' && row.related_entity_type === 'inbound_funds');
    for (let at = 0; at < inbound.length; at += LEDGER_LOOKUPS_AT_ONCE) {
      await Promise.all(
        inbound.slice(at, at + LEDGER_LOOKUPS_AT_ONCE).map(async (row) => {
          // A sender the provider cannot name is left unnamed; the entry itself is still on the statement.
          const details = await this.call(rawSenderDetails, 'GET', `/v2/transactions/sender/${encodeURIComponent(row.related_entity_id)}`).catch(() => null);
          senders.set(row.id, { name: details?.sender?.split(';')[0]?.trim() || null, reference: details?.additional_information?.trim() || null });
        }),
      );
    }
    return {
      currency,
      openingBalance: opening.toFixed(),
      entries: inPeriod.map((row) => {
        const payment = row.related_entity_type === 'payment' ? payments.get(row.related_entity_id) : undefined;
        const sender = senders.get(row.id);
        return {
          id: row.id,
          postedAt: row.created_at,
          direction: row.type,
          amount: new Big(row.amount).abs().toFixed(),
          balanceAfter: balanceAfter(row).toFixed(),
          kind: transactionKindOf(row.action),
          counterparty: payment ? (payees.get(payment.beneficiary_id) ?? null) : (sender?.name ?? null),
          reference: payment ? payment.reference || null : (sender?.reference ?? null),
          relatedId: row.related_entity_id || null,
          shortReference: row.related_entity_short_reference || payment?.short_reference || null,
        };
      }),
    };
  }

  /**
   * THE IN-APP DEMO ONLY: the terms of every conversion on the account, by its id, for the demo's statements. The
   * demo has no server and no margin: the rate the mock booked IS the rate the demo showed. The Global Connect
   * server never calls this: it describes an exchange from its own record of the client's side (and nothing else).
   */
  async conversionTermsForDemo(): Promise<Map<string, StatementExchange>> {
    const rows = await this.allPages(rawFindConversions, 'GET', '/v2/conversions/find', { order: 'created_at', order_asc_desc: 'desc' }, (page) => ({ items: page.conversions, nextPage: page.pagination.next_page }));
    return new Map(
      rows.items.map(mapConversion).map((conversion) => [conversion.id, { soldAmount: conversion.sellAmount, soldCurrency: conversion.sellCurrency, boughtAmount: conversion.buyAmount, boughtCurrency: conversion.buyCurrency, rate: conversion.rate, rateBase: conversion.rateBase, rateQuote: conversion.rateQuote }]),
    );
  }

  // --- Rates and conversions --------------------------------------------------

  async getRate(base: string, quote: string): Promise<RatePair> {
    const raw = await this.call(rawBasicRates, 'GET', '/v2/rates/find', {
      currency_pair: `${base}${quote}`.toUpperCase(),
    });
    return mapRate(base, quote, raw, new Date(this.now()).toISOString());
  }

  async getRateHistory(base: string, quote: string): Promise<RateHistory> {
    // NOT PART OF THE PROVIDER API. See raw.ts.
    const raw = await this.call(rawRateHistory, 'GET', '/v2/rates/history', {
      currency_pair: `${base}${quote}`.toUpperCase(),
    });
    return mapRateHistory(raw);
  }

  async createQuote(request: QuoteRequest): Promise<Quote> {
    if (request.kind === 'forward' && !request.settlementDate) {
      throw new ProviderError('validation', { detail: 'A forward needs a settlement date', fields: ['settlementDate'] });
    }
    const raw = await this.call(rawHeldRateQuote, 'POST', '/v2/quotes/create', {
      buy_currency: request.buyCurrency,
      sell_currency: request.sellCurrency,
      fixed_side: request.fixedSide,
      amount: request.amount,
      hold_period: String(this.options.quoteHoldSeconds ?? 30),
      conversion_date: request.kind === 'forward' ? request.settlementDate : undefined,
    });
    const quote = mapQuote(raw, request);
    // The countdown runs on this device's clock, which may differ from the server's.
    // Keep the server's hold LENGTH and start it when the answer arrived here.
    const holdMs = Date.parse(raw.expires_at) - Date.parse(raw.created_at);
    if (Number.isNaN(holdMs) || holdMs <= 0) {
      throw new ProviderError('malformed_response', { detail: 'Quote hold period is not positive' });
    }
    const receivedAt = this.now();
    return { ...quote, createdAt: new Date(receivedAt).toISOString(), expiresAt: new Date(receivedAt + holdMs).toISOString() };
  }

  async bookConversion(request: BookConversionRequest): Promise<Conversion> {
    const { quote } = request;
    const raw = await this.call(rawConversion, 'POST', '/v2/conversions/create', {
      buy_currency: quote.buyCurrency,
      sell_currency: quote.sellCurrency,
      fixed_side: quote.fixedSide,
      amount: quote.fixedSide === 'sell' ? quote.sellAmount : quote.buyAmount,
      term_agreement: 'true',
      quote_id: quote.id,
      conversion_date: quote.kind === 'forward' ? (quote.settlementDate ?? undefined) : undefined,
      unique_request_id: request.idempotencyKey,
      // The client's own terms, when Global Connect's margin is applied by the server. UNVERIFIED against the
      // provider: confirm these two parameters, and how the difference is settled, before going live.
      client_buy_amount: request.clientTerms?.buyAmount,
      client_sell_amount: request.clientTerms?.sellAmount,
    });
    return mapConversion(raw);
  }

  async listForwardContracts(): Promise<ForwardContract[]> {
    const rows = await this.allPages(rawFindConversions, 'GET', '/v2/conversions/find', { order: 'created_at', order_asc_desc: 'desc' }, (page) => ({
      items: page.conversions,
      nextPage: page.pagination.next_page,
    }));
    return rows.items.filter(isOpenForward).map(mapForwardContract);
  }

  async findConversionByIdempotencyKey(idempotencyKey: string): Promise<Conversion | null> {
    const raw = await this.call(rawFindConversions, 'GET', '/v2/conversions/find', { unique_request_id: idempotencyKey });
    // Filter again here: never trust that the server applied the filter.
    const match = raw.conversions.find((conversion) => conversion.unique_request_id === idempotencyKey);
    return match ? mapConversion(match) : null;
  }

  // --- Payees -----------------------------------------------------------------

  async listBeneficiaries(): Promise<ListResult<Beneficiary>> {
    const rows = await this.allPages(rawFindBeneficiaries, 'POST', '/v2/beneficiaries/find', {}, (page) => ({
      items: page.beneficiaries,
      nextPage: page.pagination.next_page,
    }));
    const items = rows.items.map(mapBeneficiary);
    const at = this.now();
    for (const payee of items) this.payeeCache.set(payee.id, { at, payee });
    return { items, truncated: rows.truncated };
  }

  /**
   * Everything the provider holds about one payee, read fresh and unfiltered
   * (no schema drops a field here), normalised for comparison. `created_at`
   * and `updated_at` are the only fields left out.
   */
  async beneficiaryDigestSource(beneficiaryId: string): Promise<string | null> {
    try {
      const raw = await this.call(z.record(z.string(), z.unknown()), 'GET', `/v2/beneficiaries/${encodeURIComponent(beneficiaryId)}`);
      return payeeDigestSource(raw, [...PAYEE_DIGEST_IGNORED, ...(this.options.ignorePayeeFields ?? [])]);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  async createBeneficiary(input: NewBeneficiary): Promise<Beneficiary> {
    const raw = await this.call(rawBeneficiary, 'POST', '/v2/beneficiaries/create', toCreateBeneficiaryParams(input));
    const payee = mapBeneficiary(raw);
    this.payeeCache.set(payee.id, { at: this.now(), payee });
    return payee;
  }

  /**
   * Look up just these payees, one request per id that is not cached. The whole
   * payee list is never downloaded to label a page of payments.
   * `fresh` skips the cache: used where the details are about to be approved.
   * A payee that cannot be found is null; only an expired session is rethrown.
   */
  private async payeesById(ids: readonly string[], fresh = false): Promise<Map<string, Beneficiary>> {
    const found = new Map<string, Beneficiary>();
    const now = this.now();
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const cached = this.payeeCache.get(id);
        if (!fresh && cached && now - cached.at < PAYEE_CACHE_MS) {
          if (cached.payee) found.set(id, cached.payee);
          return;
        }
        try {
          const payee = mapBeneficiary(await this.call(rawBeneficiary, 'GET', `/v2/beneficiaries/${encodeURIComponent(id)}`));
          this.payeeCache.set(id, { at: now, payee });
          found.set(id, payee);
        } catch (error) {
          if (error instanceof ProviderError && error.kind === 'unauthorized') throw error;
          if (error instanceof ProviderError && error.kind === 'not_found') this.payeeCache.set(id, { at: now, payee: null });
        }
      }),
    );
    return found;
  }

  private async payeeNames(ids: readonly string[]): Promise<Map<string, string>> {
    const payees = await this.payeesById(ids);
    return new Map([...payees].map(([id, payee]) => [id, payee.name]));
  }

  // --- Payments ---------------------------------------------------------------

  async listPayments(request: PageRequest): Promise<Page<Payment>> {
    const raw = await this.call(rawFindPayments, 'GET', '/v2/payments/find', {
      page: String(request.page),
      per_page: String(request.perPage),
      order: 'created_at',
      order_asc_desc: 'desc',
    });
    const names = await this.payeeNames(raw.payments.map((payment) => payment.beneficiary_id));
    return mapPage(
      raw.pagination,
      raw.payments.map((payment) => mapPayment(payment, names)),
    );
  }

  async createPayment(input: NewPayment): Promise<Payment> {
    const raw = await this.call(rawPayment, 'POST', '/v2/payments/create', {
      currency: input.currency,
      beneficiary_id: input.beneficiaryId,
      amount: input.amount,
      reason: input.reason,
      reference: input.reference,
      unique_request_id: input.idempotencyKey,
    });
    // The payment is made at this point. Do not fail it because the name lookup failed.
    const names = await this.payeeNames([raw.beneficiary_id]).catch(() => new Map<string, string>());
    return mapPayment(raw, names);
  }

  async findPaymentByIdempotencyKey(idempotencyKey: string): Promise<Payment | null> {
    const raw = await this.call(rawFindPayments, 'GET', '/v2/payments/find', { unique_request_id: idempotencyKey });
    const match = raw.payments.find((payment) => payment.unique_request_id === idempotencyKey);
    if (!match) return null;
    const names = await this.payeeNames([match.beneficiary_id]).catch(() => new Map<string, string>());
    return mapPayment(match, names);
  }

  async listPendingApprovals(): Promise<PendingApproval[]> {
    const pending = await this.allPages(
      rawFindPayments,
      'GET',
      '/v2/payments/find',
      { status: 'awaiting_authorisation', order: 'created_at', order_asc_desc: 'desc' },
      (page) => ({ items: page.payments, nextPage: page.pagination.next_page }),
    );
    const raw = { payments: pending.items };
    // Fresh, not cached: these are the bank details someone is about to approve.
    const byId = await this.payeesById(raw.payments.map((payment) => payment.beneficiary_id), true);
    const names = new Map([...byId].map(([id, payee]) => [id, payee.name]));
    const creatorIds = [...new Set(raw.payments.map((payment) => payment.creator_contact_id).filter(Boolean))] as string[];
    const creators = new Map<string, RawContact>();
    await Promise.all(
      creatorIds.map(async (id) => {
        try {
          creators.set(id, await this.call(rawContact, 'GET', `/v2/contacts/${encodeURIComponent(id)}`));
        } catch (error) {
          // The creator's name is a nicety. Only an expired session should stop the list.
          if (error instanceof ProviderError && error.kind === 'unauthorized') throw error;
        }
      }),
    );
    return raw.payments.map((payment) =>
      mapPendingApproval(payment, names, creators.get(payment.creator_contact_id ?? '') ?? null, byId.get(payment.beneficiary_id) ?? null),
    );
  }

  async approvePayment(paymentId: string): Promise<ApprovalResult> {
    const raw = await this.call(rawPaymentAuthorisations, 'POST', '/v2/payments/authorise', {
      'payment_ids[]': [paymentId],
    });
    const result = raw.authorisations.find((item) => item.payment_id === paymentId);
    if (!result) {
      throw new ProviderError('malformed_response', { detail: 'Authorisation result missing for payment' });
    }
    const updated = result.updated === true || result.updated === 'true';
    if (!updated) {
      const kind =
        result.error === 'insufficient_funds'
          ? 'insufficient_funds'
          : result.error === 'payment_not_found'
            ? 'not_found'
            : 'validation';
      throw new ProviderError(kind, { detail: result.error ?? 'Payment was not authorised' });
    }
    return mapApprovalResult(result);
  }

  async rejectPayment(paymentId: string): Promise<void> {
    // The provider has no "reject" endpoint; deleting the unreleased payment is the closest match.
    await this.call(rawPayment, 'POST', `/v2/payments/${encodeURIComponent(paymentId)}/delete`);
  }
}
