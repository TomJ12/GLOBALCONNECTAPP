/**
 * MAKING A STATEMENT from the ledger of one currency account. A pure function: the server uses it for the real
 * thing and the in-app demo for its sample data, and both get the same figures from the same entries.
 *
 * EVERY FIGURE IS CHECKED, in decimal arithmetic (big.js; no floats anywhere):
 *  - each entry's amount is positive and written in no more decimal places than the currency has;
 *  - each entry's balance is the balance before it plus (or minus) its amount, exactly;
 *  - the entries are in order of time and inside the period;
 *  - so the closing balance is the opening balance + money in − money out, and is the balance after the last line.
 * A ledger that fails any of these is NOT made into a statement: `StatementError` says which check failed, and
 * nothing is issued. A statement with wrong sums is worse than no statement.
 */
import { Big } from 'big.js';

import type { CurrencyCode, DecimalString, Ledger, LedgerEntry, Statement, StatementExchange, StatementLine, StatementLineType } from '@/api/types';
import { currencyDecimals } from '@/lib/money';

import { londonDateOf, periodBounds } from './period';

export type StatementProblem = 'amount' | 'balance' | 'order' | 'outside_period' | 'currency' | 'totals';
export class StatementError extends Error {
  constructor(
    readonly problem: StatementProblem,
    /** For logs. Never shown to a client. */
    readonly detail: string,
  ) {
    super(`statement does not reconcile: ${problem}`);
    this.name = 'StatementError';
  }
}

const DECIMAL = /^-?\d+(\.\d+)?$/;
/** A decimal string as a number of the currency's own decimals; refuses anything that is not one, or is finer than the currency. */
function exact(value: unknown, currency: CurrencyCode, what: string): Big {
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw new StatementError('amount', `${what} is not a decimal`);
  const places = value.includes('.') ? value.length - value.indexOf('.') - 1 : 0;
  const number = new Big(value);
  // "12.50" for a currency without decimals is refused; "12.00" is 12 and is accepted.
  if (places > currencyDecimals(currency) && !number.round(currencyDecimals(currency), Big.roundDown).eq(number)) throw new StatementError('amount', `${what} has more decimal places than ${currency} has`);
  return number;
}
const print = (value: Big, currency: CurrencyCode): DecimalString => value.toFixed(currencyDecimals(currency));

const HEADINGS: Record<StatementLineType, string> = {
  payment_received: 'Payment received',
  payment_sent: 'Payment sent',
  exchange: 'Exchange',
  fee: 'Fee',
  money_in: 'Money in',
  money_out: 'Money out',
};
/** What kind of line an entry is, in plain words. A kind the provider returns that is none of these is "Money in" or "Money out". */
function typeOf(entry: Pick<LedgerEntry, 'kind' | 'direction'>): StatementLineType {
  if (entry.kind === 'conversion') return 'exchange';
  if (entry.kind === 'fee') return 'fee';
  if (entry.kind === 'payment' && entry.direction === 'debit') return 'payment_sent';
  if ((entry.kind === 'funding' || entry.kind === 'payment') && entry.direction === 'credit') return 'payment_received';
  return entry.direction === 'credit' ? 'money_in' : 'money_out';
}
const text = (value: string | null | undefined): string | null => {
  const trimmed = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return trimmed === '' ? null : trimmed.slice(0, 140);
};

export interface StatementInput {
  reference: string;
  generatedAt: string;
  /** Both days included, London calendar (YYYY-MM-DD). */
  period: { from: string; to: string };
  issuer: Statement['issuer'];
  holder: Statement['holder'];
  disclosure: string;
  ledger: Ledger;
  /** The exchange an entry belongs to, in the CLIENT's terms, or null when it is not known. Only asked for exchange lines. */
  exchangeOf?: (entry: LedgerEntry) => StatementExchange | null;
}

export function buildStatement(input: StatementInput): Statement {
  const { ledger, period } = input;
  const currency = ledger.currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new StatementError('currency', 'not a currency code');
  const { startMs, endMs } = periodBounds(period.from, period.to);
  const opening = exact(ledger.openingBalance, currency, 'opening balance');
  let running = opening;
  let moneyIn = new Big(0);
  let moneyOut = new Big(0);
  let previousAt = -Infinity;
  const lines: StatementLine[] = [];
  for (const entry of ledger.entries) {
    const at = Date.parse(entry.postedAt);
    if (!Number.isFinite(at)) throw new StatementError('order', `entry ${entry.id} has no time`);
    if (at < startMs || at >= endMs) throw new StatementError('outside_period', `entry ${entry.id} is outside the period`);
    if (at < previousAt) throw new StatementError('order', `entry ${entry.id} is out of order`);
    previousAt = at;
    const amount = exact(entry.amount, currency, `amount of ${entry.id}`);
    if (amount.lte(0)) throw new StatementError('amount', `amount of ${entry.id} is not positive`);
    if (entry.direction !== 'credit' && entry.direction !== 'debit') throw new StatementError('amount', `entry ${entry.id} is neither in nor out`);
    running = entry.direction === 'credit' ? running.plus(amount) : running.minus(amount);
    // THE CHECK: what the provider says the balance was after this entry is what the sums say.
    if (!exact(entry.balanceAfter, currency, `balance after ${entry.id}`).eq(running)) throw new StatementError('balance', `balance after ${entry.id} does not follow from the balance before it`);
    if (entry.direction === 'credit') moneyIn = moneyIn.plus(amount);
    else moneyOut = moneyOut.plus(amount);
    const type = typeOf(entry);
    lines.push({
      date: londonDateOf(at),
      postedAt: new Date(at).toISOString(),
      type,
      heading: HEADINGS[type],
      counterparty: text(entry.counterparty),
      reference: text(entry.reference),
      id: text(entry.shortReference),
      exchange: type === 'exchange' ? (input.exchangeOf?.(entry) ?? null) : null,
      moneyIn: entry.direction === 'credit' ? print(amount, currency) : null,
      moneyOut: entry.direction === 'debit' ? print(amount, currency) : null,
      balance: print(running, currency),
    });
  }
  const statement: Statement = {
    reference: input.reference,
    generatedAt: input.generatedAt,
    currency,
    period: { from: period.from, to: period.to },
    issuer: { name: input.issuer.name, addressLines: [...input.issuer.addressLines], phone: input.issuer.phone, email: input.issuer.email },
    holder: {
      name: input.holder.name,
      addressLines: input.holder.addressLines.map((line) => text(line)).filter((line): line is string => line !== null),
      accountNumber: text(input.holder.accountNumber),
      sortCode: text(input.holder.sortCode),
      iban: text(input.holder.iban),
      bic: text(input.holder.bic),
    },
    openingBalance: print(opening, currency),
    moneyIn: print(moneyIn, currency),
    moneyOut: print(moneyOut, currency),
    closingBalance: print(running, currency),
    lines,
    disclosure: input.disclosure,
  };
  assertReconciles(statement);
  return statement;
}

/**
 * The check a statement must pass, on the statement AS IT WILL BE PRINTED (the strings in it): closing = opening
 * + in − out, the totals are the sums of the lines, each line's balance follows from the one before, and the
 * last line's balance is the closing balance. Run when a statement is made, and again by whoever receives one.
 */
export function assertReconciles(statement: Statement): void {
  const { currency } = statement;
  const [opening, closing, totalIn, totalOut] = [exact(statement.openingBalance, currency, 'opening balance'), exact(statement.closingBalance, currency, 'closing balance'), exact(statement.moneyIn, currency, 'money in'), exact(statement.moneyOut, currency, 'money out')];
  let running = opening;
  let sumIn = new Big(0);
  let sumOut = new Big(0);
  for (const [index, line] of statement.lines.entries()) {
    if ((line.moneyIn === null) === (line.moneyOut === null)) throw new StatementError('amount', `line ${index + 1} must be money in or money out, one of the two`);
    const moved = exact(line.moneyIn ?? line.moneyOut, currency, `amount of line ${index + 1}`);
    if (moved.lte(0)) throw new StatementError('amount', `amount of line ${index + 1} is not positive`);
    if (line.moneyIn !== null) sumIn = sumIn.plus(moved);
    else sumOut = sumOut.plus(moved);
    running = line.moneyIn !== null ? running.plus(moved) : running.minus(moved);
    if (!exact(line.balance, currency, `balance of line ${index + 1}`).eq(running)) throw new StatementError('balance', `balance of line ${index + 1} does not follow`);
  }
  if (!sumIn.eq(totalIn) || !sumOut.eq(totalOut)) throw new StatementError('totals', 'the totals are not the sums of the lines');
  if (!opening.plus(totalIn).minus(totalOut).eq(closing)) throw new StatementError('totals', 'closing is not opening + in − out');
  if (!running.eq(closing)) throw new StatementError('totals', 'the last balance is not the closing balance');
}

/** A statement reference: GC-ST-YYYYMMDD-XXXXXXXX. `random`: eight characters from the alphabet below (no 0/O, 1/I/L). */
export const REFERENCE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function statementReference(generatedAtMs: number, random: string): string {
  return `GC-ST-${londonDateOf(generatedAtMs).replace(/-/g, '')}-${random}`;
}
