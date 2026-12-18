/**
 * STATEMENTS. For one company, one currency account (or each of them) and a period: the statement, made from the
 * provider's ledger by the one function the app's demo also uses (src/statements/build.ts), and issued only if
 * its figures reconcile exactly.
 *
 * WHAT A STATEMENT NEVER SAYS: the provider's rate, the margin, or what Global Connect earns. An exchange line is
 * described from THIS SERVER's own record of the client's side of the trade (the client's rate, what they sold
 * and bought), found by the id of the conversion; nothing the provider says about a rate is copied into a
 * statement. An exchange this server has no such record of (or whose booking differed from what was quoted) is
 * printed as an exchange, with its reference and the amount that moved, and no rate at all.
 *
 * COMPLETE OR REFUSED. The adapter reads every page of the period or refuses (`statement_too_long`); a ledger
 * whose balances do not follow from one another is refused (`statement_unreconciled`), logged, and nothing is
 * issued. A period is whole days in London, both ends included, not in the future and no longer than the
 * configured span.
 */
import { randomInt } from 'node:crypto';

import type { LedgerEntry, Statement, StatementExchange } from '@/api/types';
import { disclosures } from '@/config/disclosures';
import { ISSUER } from '@/config/issuer';
import { assertReconciles, buildStatement, REFERENCE_ALPHABET, StatementError, statementReference } from '@/statements/build';
import { londonDateOf, periodBounds, periodProblem } from '@/statements/period';

import type { Config } from '../config';
import { ApiError } from '../errors';
import type { ProviderAdapter } from '../providers/adapter';
import type { CompanyRecord, RevenueRecord, Stores } from '../store/types';

export interface StatementQuery {
  currency: string;
  from: string;
  to: string;
}

/** The most currency accounts one "all accounts" request covers. */
const MAX_ACCOUNTS = 40;

export class Statements {
  constructor(
    private readonly stores: Pick<Stores, 'revenue'>,
    private readonly config: Pick<Config, 'statementMaxMonths' | 'statementMaxEntries'>,
    private readonly now: () => number,
    private readonly log: (message: string, detail: Record<string, string>) => void = () => undefined,
  ) {}

  /** What was asked for, checked: a currency code or `all`, and a period that can be used. */
  parse(query: Record<string, unknown>): StatementQuery {
    const currency = typeof query.currency === 'string' ? query.currency : '';
    if (!/^([A-Za-z]{3}|all)$/.test(currency)) throw new ApiError('validation', { fields: ['currency'] });
    const problem = periodProblem(query.from, query.to, londonDateOf(this.now()), this.config.statementMaxMonths);
    if (problem) throw new ApiError('validation', { reason: 'statement_period', fields: problem === 'from' ? ['from'] : problem === 'to' || problem === 'future' ? ['to'] : ['from', 'to'] });
    return { currency: currency === 'all' ? 'all' : currency.toUpperCase(), from: query.from as string, to: query.to as string };
  }

  private reference(at: number): string {
    return statementReference(at, Array.from({ length: 8 }, () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)]).join(''));
  }

  /** The client's side of an exchange, from this server's own record of it. Null when there is none that can be relied on. */
  private exchangeFrom(record: RevenueRecord | undefined): StatementExchange | null {
    if (!record || record.status !== 'booked' || record.mismatch) return null;
    const quotedAs = record.quotedAs ?? record.pair;
    return { soldAmount: record.clientSellAmount, soldCurrency: record.sellCurrency, boughtAmount: record.clientBuyAmount, boughtCurrency: record.buyCurrency, rate: record.clientRate, rateBase: quotedAs.slice(0, 3), rateQuote: quotedAs.slice(3) };
  }

  /** One statement per currency asked for. Rejects with an ApiError (or the adapter's ProviderError) and issues nothing if any of them cannot be made. */
  async make(company: CompanyRecord, provider: ProviderAdapter, query: StatementQuery): Promise<Statement[]> {
    const at = this.now();
    const { startMs, endMs } = periodBounds(query.from, query.to);
    // The company's own currency accounts. A statement is of one of them (or of each): never of a currency it has no account in.
    const held = (await provider.listBalances()).map((balance) => balance.currency.toUpperCase()).sort();
    let currencies: string[];
    if (query.currency === 'all') {
      currencies = held;
      if (currencies.length > MAX_ACCOUNTS) throw new ApiError('validation', { reason: 'statement_too_long', fields: ['currency'] });
    } else if (held.includes(query.currency)) currencies = [query.currency];
    else throw new ApiError('not_found');
    const profile = await provider.getCompanyProfile().catch(() => null);
    // This server's records of the company's exchanges, by the conversion each belongs to.
    const records = new Map<string, RevenueRecord>();
    for (const record of await this.stores.revenue.list({ companyId: company.id })) if (record.conversionId) records.set(record.conversionId, record);

    const statements: Statement[] = [];
    let entries = 0;
    for (const currency of currencies) {
      const ledger = await provider.getLedger({ currency, from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString(), maxEntries: this.config.statementMaxEntries });
      entries += ledger.entries.length;
      // (The bound is on the whole answer, not on each account of it.)
      if (entries > this.config.statementMaxEntries) throw new ApiError('validation', { reason: 'statement_too_long' });
      // Account details: what the provider holds for this currency. Where it holds none, the lines are left out.
      const account = await provider.getAccountDetails(currency).catch(() => null);
      try {
        const statement = buildStatement({
          reference: this.reference(at),
          generatedAt: new Date(at).toISOString(),
          period: { from: query.from, to: query.to },
          issuer: { name: ISSUER.name, addressLines: [...ISSUER.addressLines], phone: ISSUER.phone, email: ISSUER.email },
          holder: { name: company.name, addressLines: profile?.address ?? [], accountNumber: account?.accountNumber ?? null, sortCode: account?.sortCode ?? null, iban: account?.iban ?? null, bic: account?.bic ?? null },
          disclosure: disclosures.regulatoryFooter,
          ledger,
          exchangeOf: (entry: LedgerEntry) => this.exchangeFrom(entry.relatedId ? records.get(entry.relatedId) : undefined),
        });
        assertReconciles(statement);
        statements.push(statement);
      } catch (error) {
        if (!(error instanceof StatementError)) throw error;
        // Not issued. Why is for the log; the client is told only that it could not be made.
        this.log('statement refused: the ledger does not reconcile', { company: company.id, currency, problem: error.problem, detail: error.detail });
        throw new ApiError('server', { reason: 'statement_unreconciled', status: 502 });
      }
    }
    return statements;
  }
}
