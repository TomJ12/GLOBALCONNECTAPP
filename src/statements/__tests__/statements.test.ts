import { Big } from 'big.js';

import type { Ledger, LedgerEntry, Statement } from '@/api/types';
import { assertReconciles, buildStatement, StatementError, statementReference, type StatementInput } from '@/statements/build';
import { CSV_BOM, CSV_COLUMNS, csvCell, statementsCsv } from '@/statements/csv';
import { addDays, formatDate, formatLongDate, formatPeriod, isIsoDate, lastMonth, londonDateOf, londonDayStart, londonOffsetMs, periodBounds, periodProblem, thisMonth, withinMonths } from '@/statements/period';
import { detailOf, escapeHtml, STATEMENT_CSS, statementFileName, statementHtml } from '@/statements/template';

const ISSUER = { name: 'Global Connect', addressLines: ['35/37 Ludgate Hill', 'London, United Kingdom, EC4M 7JN'], phone: '+44 203 667 3000', email: 'info@globalconnect.co.uk' };
const HOLDER = { name: 'Northfield Trading Ltd', addressLines: ['14 Sample Wharf', 'Sampleton, SA1 2PL'], accountNumber: null, sortCode: null, iban: 'GB00SMPL00000000000002', bic: 'SMPLGB00' };

/** A ledger from [direction, amount] pairs, a day apart from `from`, with the balances worked out here in decimal. */
function ledgerOf(currency: string, opening: string, moves: [direction: 'credit' | 'debit', amount: string, more?: Partial<LedgerEntry>][], from = '2026-11-17'): Ledger {
  let running = new Big(opening);
  return {
    currency,
    openingBalance: opening,
    entries: moves.map(([direction, amount, more], index) => {
      running = direction === 'credit' ? running.plus(amount) : running.minus(amount);
      return { id: `e${index}`, postedAt: new Date(londonDayStart(from) + index * 3_600_000 + 60_000).toISOString(), direction, amount, balanceAfter: running.toFixed(), kind: direction === 'credit' ? 'funding' : 'payment', counterparty: 'Meridian Logistics GmbH', reference: `INV-${index}`, relatedId: `r${index}`, shortReference: `GC-${index}`, ...more };
    }),
  };
}
const input = (ledger: Ledger, more: Partial<StatementInput> = {}): StatementInput => ({ reference: 'GC-ST-20261218-ABCDEFGH', generatedAt: '2026-12-18T09:30:00.000Z', period: { from: '2026-11-17', to: '2026-12-17' }, issuer: ISSUER, holder: HOLDER, disclosure: '[REGULATORY DISCLOSURE]', ledger, ...more });
const problemOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof StatementError ? error.problem : `other: ${String(error)}`;
  }
  return 'none';
};

describe('the sums of a statement (decimal, exact)', () => {
  it('closing = opening + in − out = the last running balance, in the currency’s own decimals: two, none and three', () => {
    for (const [currency, opening, moves, expected] of [
      ['EUR', '12480.00', [['credit', '9990.95'], ['debit', '12400.00'], ['credit', '5742.10'], ['credit', '18400.00'], ['debit', '3120.00']], { opening: '12480.00', moneyIn: '34133.05', moneyOut: '15520.00', closing: '31093.05', balances: ['22470.95', '10070.95', '15813.05', '34213.05', '31093.05'] }],
      ['JPY', '1500000', [['credit', '250000'], ['debit', '1'], ['debit', '749999']], { opening: '1500000', moneyIn: '250000', moneyOut: '750000', closing: '1000000', balances: ['1750000', '1749999', '1000000'] }],
      ['KWD', '10.000', [['credit', '0.001'], ['debit', '0.002'], ['credit', '1234.567']], { opening: '10.000', moneyIn: '1234.568', moneyOut: '0.002', closing: '1244.566', balances: ['10.001', '9.999', '1244.566'] }],
    ] as const) {
      const statement = buildStatement(input(ledgerOf(currency, opening, moves.map(([direction, amount]) => [direction, amount]))));
      expect([statement.openingBalance, statement.moneyIn, statement.moneyOut, statement.closingBalance]).toEqual([expected.opening, expected.moneyIn, expected.moneyOut, expected.closing]);
      expect(statement.lines.map((line) => line.balance)).toEqual(expected.balances);
      expect(statement.lines.at(-1)?.balance).toBe(statement.closingBalance);
      expect(new Big(statement.openingBalance).plus(statement.moneyIn).minus(statement.moneyOut).eq(statement.closingBalance)).toBe(true);
      expect(() => assertReconciles(statement)).not.toThrow();
    }
  });

  it('is exact where floating point is not: a thousand lines of 0.10 and 0.20, and amounts far past what a float holds', () => {
    const many = buildStatement(input(ledgerOf('GBP', '0.00', Array.from({ length: 1000 }, (_, index) => ['credit', index % 2 === 0 ? '0.10' : '0.20'] as ['credit', string]), '2026-11-17'), { period: { from: '2026-11-17', to: '2027-01-17' } }));
    expect([many.moneyIn, many.closingBalance]).toEqual(['150.00', '150.00']);
    expect(0.1 + 0.2).not.toBe(0.3);
    const huge = buildStatement(input(ledgerOf('GBP', '9007199254740993.01', [['credit', '0.02'], ['debit', '9007199254740993.03']])));
    expect([huge.moneyIn, huge.moneyOut, huge.closingBalance]).toEqual(['0.02', '9007199254740993.03', '0.00']);
    // A balance may go below nothing and come back: the sums still hold.
    const overdrawn = buildStatement(input(ledgerOf('GBP', '5.00', [['debit', '7.50'], ['credit', '2.50']])));
    expect(overdrawn.lines.map((line) => line.balance)).toEqual(['-2.50', '0.00']);
  });

  it('an empty period is a valid statement: opening = closing, nothing in, nothing out', () => {
    const statement = buildStatement(input({ currency: 'EUR', openingBalance: '31093.05', entries: [] }));
    expect(statement).toMatchObject({ openingBalance: '31093.05', closingBalance: '31093.05', moneyIn: '0.00', moneyOut: '0.00', lines: [] });
    expect(buildStatement(input({ currency: 'JPY', openingBalance: '0', entries: [] }))).toMatchObject({ openingBalance: '0', closingBalance: '0', moneyIn: '0', moneyOut: '0' });
  });

  it('REFUSES a ledger that does not add up, and says which check failed: nothing is issued', () => {
    const good = () => ledgerOf('EUR', '100.00', [['credit', '10.00'], ['debit', '5.00'], ['credit', '1.00']]);
    const change = (index: number, patch: Partial<LedgerEntry>) => {
      const ledger = good();
      ledger.entries[index] = { ...(ledger.entries[index] as LedgerEntry), ...patch };
      return ledger;
    };
    expect(problemOf(() => buildStatement(input(good())))).toBe('none');
    // A balance a penny out, in the middle; and at the end.
    expect(problemOf(() => buildStatement(input(change(1, { balanceAfter: '105.01' }))))).toBe('balance');
    expect(problemOf(() => buildStatement(input(change(2, { balanceAfter: '105.99' }))))).toBe('balance');
    // An amount that is not what moved the balance.
    expect(problemOf(() => buildStatement(input(change(0, { amount: '10.01' }))))).toBe('balance');
    // Amounts that are not amounts: zero, negative, words, finer than the currency, a float's leftovers.
    for (const amount of ['0', '0.00', '-10.00', 'ten', '', '10.001', '10.0000001', '1e2', ' 10.00']) expect(problemOf(() => buildStatement(input(change(0, { amount }))))).toMatch(/amount|balance/);
    expect(problemOf(() => buildStatement(input(ledgerOf('JPY', '100', [['credit', '10.5']]))))).toBe('amount');
    expect(problemOf(() => buildStatement(input({ ...good(), openingBalance: 'lots' })))).toBe('amount');
    // (Trailing zeros beyond the currency's decimals are the same number, and are accepted.)
    expect(problemOf(() => buildStatement(input(ledgerOf('JPY', '100.00', [['credit', '10.000']]))))).toBe('none');
    // Out of order; outside the period (before it, and at the first instant after it).
    const swapped = good();
    [swapped.entries[0], swapped.entries[1]] = [swapped.entries[1] as LedgerEntry, swapped.entries[0] as LedgerEntry];
    expect(problemOf(() => buildStatement(input(swapped)))).toMatch(/order|balance/);
    // (Out of order with balances that still follow: only the times are the wrong way round.)
    const backwards = good();
    const [first, second] = [backwards.entries[0] as LedgerEntry, backwards.entries[1] as LedgerEntry];
    [first.postedAt, second.postedAt] = [second.postedAt, first.postedAt];
    expect(problemOf(() => buildStatement(input(backwards)))).toBe('order');
    // (Nothing moved, or moved backwards, with balances that agree with it: still not an entry.)
    expect(problemOf(() => buildStatement(input(ledgerOf('EUR', '100.00', [['credit', '0.00']]))))).toBe('amount');
    expect(problemOf(() => buildStatement(input(ledgerOf('EUR', '100.00', [['credit', '-10.00']]))))).toBe('amount');
    expect(problemOf(() => buildStatement(input(change(0, { postedAt: new Date(londonDayStart('2026-11-17') - 1).toISOString() }))))).toBe('outside_period');
    expect(problemOf(() => buildStatement(input(change(2, { postedAt: new Date(londonDayStart('2026-12-18')).toISOString() }))))).toBe('outside_period');
    expect(problemOf(() => buildStatement(input(change(2, { postedAt: new Date(londonDayStart('2026-12-18') - 1).toISOString() }))))).toBe('none');
    expect(problemOf(() => buildStatement(input(change(1, { postedAt: 'yesterday' }))))).toBe('order');
    expect(problemOf(() => buildStatement(input({ ...good(), currency: 'EURO' })))).toBe('currency');
  });

  it('a statement that was tampered with after it was made fails the same check (whoever receives one runs it again)', () => {
    const statement = buildStatement(input(ledgerOf('EUR', '100.00', [['credit', '10.00'], ['debit', '5.00']])));
    const tampered = (patch: (copy: Statement) => void) => {
      const copy = JSON.parse(JSON.stringify(statement)) as Statement;
      patch(copy);
      return problemOf(() => assertReconciles(copy));
    };
    expect(tampered(() => undefined)).toBe('none');
    expect(tampered((copy) => (copy.closingBalance = '105.01'))).toBe('totals');
    expect(tampered((copy) => (copy.moneyIn = '11.00'))).toBe('totals');
    expect(tampered((copy) => (copy.openingBalance = '99.00'))).toBe('balance');
    expect(tampered((copy) => ((copy.lines[0] as Statement['lines'][number]).balance = '111.00'))).toBe('balance');
    expect(tampered((copy) => ((copy.lines[1] as Statement['lines'][number]).moneyOut = '6.00'))).toBe('balance');
    expect(tampered((copy) => ((copy.lines[1] as Statement['lines'][number]).moneyIn = '5.00'))).toBe('amount');
    expect(tampered((copy) => copy.lines.pop())).toBe('totals');
    // (Both totals raised by the same amount: closing still equals opening + in − out, but they are not the sums of the lines.)
    expect(tampered((copy) => ([copy.moneyIn, copy.moneyOut] = ['11.00', '6.00']))).toBe('totals');
  });

  it('names each kind of line plainly, and describes an exchange only when it is told the client’s terms', () => {
    const moves: [LedgerEntry['direction'], string, Partial<LedgerEntry>][] = [
      ['credit', '1.00', { kind: 'funding' }],
      ['debit', '1.00', { kind: 'payment' }],
      ['credit', '1.00', { kind: 'payment' }],
      ['credit', '1.00', { kind: 'conversion', relatedId: 'conv-1' }],
      ['debit', '1.00', { kind: 'conversion', relatedId: 'conv-unknown' }],
      ['debit', '1.00', { kind: 'fee' }],
      ['credit', '1.00', { kind: 'other' }],
      ['debit', '1.00', { kind: 'other' }],
      ['debit', '1.00', { kind: 'funding' }],
    ];
    const terms = { soldAmount: '5000.00', soldCurrency: 'GBP', boughtAmount: '5742.10', boughtCurrency: 'EUR', rate: '1.1484', rateBase: 'GBP', rateQuote: 'EUR' };
    const statement = buildStatement(input(ledgerOf('EUR', '100.00', moves), { exchangeOf: (entry) => (entry.relatedId === 'conv-1' ? terms : null) }));
    expect(statement.lines.map((line) => [line.type, line.heading])).toEqual([
      ['payment_received', 'Payment received'],
      ['payment_sent', 'Payment sent'],
      ['payment_received', 'Payment received'],
      ['exchange', 'Exchange'],
      ['exchange', 'Exchange'],
      ['fee', 'Fee'],
      ['money_in', 'Money in'],
      ['money_out', 'Money out'],
      ['money_out', 'Money out'],
    ]);
    expect(statement.lines.map((line) => line.exchange)).toEqual([null, null, null, terms, null, null, null, null, null]);
    expect(detailOf(statement.lines[3] as Statement['lines'][number], 'EUR')).toEqual(['Sold £5,000.00', 'Your rate 1 GBP = 1.1484 EUR', 'Ref INV-3', 'GC-3']);
    expect(detailOf(statement.lines[3] as Statement['lines'][number], 'GBP')[0]).toBe('Bought €5,742.10');
    expect(detailOf(statement.lines[0] as Statement['lines'][number], 'EUR')).toEqual(['From Meridian Logistics GmbH', 'Ref INV-0', 'GC-0']);
    expect(detailOf(statement.lines[1] as Statement['lines'][number], 'EUR')[0]).toBe('To Meridian Logistics GmbH');
    // The statement holds nothing of the entry but what is printed: no provider's ids.
    expect(JSON.stringify(statement)).not.toMatch(/"e0"|r0|conv-1|relatedId/);
    // Blank text is no text; long text is cut.
    const tidy = buildStatement(input(ledgerOf('EUR', '0.00', [['credit', '1.00', { counterparty: '   ', reference: ' a\n b ', shortReference: 'x'.repeat(300) }]])));
    expect([tidy.lines[0]?.counterparty, tidy.lines[0]?.reference, tidy.lines[0]?.id?.length]).toEqual([null, 'a b', 140]);
  });

  it('a statement reference names the London day it was made and eight characters that cannot be misread', () => {
    expect(statementReference(Date.parse('2026-12-17T23:30:00Z'), 'ABCDEFGH')).toBe('GC-ST-20261217-ABCDEFGH');
    expect(statementReference(Date.parse('2026-06-30T23:30:00Z'), 'ABCDEFGH')).toBe('GC-ST-20260701-ABCDEFGH');
  });
});

describe('London’s calendar, by rule (the same on a phone and a server, whatever time zone either is set to)', () => {
  it('summer time runs from 01:00 UTC on the last Sunday of March to 01:00 UTC on the last Sunday of October', () => {
    for (const [instant, hours] of [
      ['2026-03-29T00:59:59Z', 0],
      ['2026-03-29T01:00:00Z', 1],
      ['2026-10-25T00:59:59Z', 1],
      ['2026-10-25T01:00:00Z', 0],
      ['2027-03-28T01:00:00Z', 1],
      ['2027-10-31T00:59:59Z', 1],
      ['2027-10-31T01:00:00Z', 0],
      ['2026-01-15T12:00:00Z', 0],
      ['2026-07-15T12:00:00Z', 1],
      ['2024-03-31T01:00:00Z', 1],
      ['2024-03-31T00:59:59Z', 0],
    ] as const) expect([instant, londonOffsetMs(Date.parse(instant)) / 3_600_000]).toEqual([instant, hours]);
  });

  it('agrees with the platform’s own Europe/London for every day of five years (where the platform has it)', () => {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    for (let ms = Date.parse('2024-01-01T00:30:00Z'); ms < Date.parse('2029-01-01T00:00:00Z'); ms += 3_600_000 * 7) {
      const parts = Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, part.value]));
      expect(londonDateOf(ms)).toBe(`${parts.year}-${parts.month}-${parts.day}`);
    }
  });

  it('a day begins at London midnight: 00:00 UTC in winter, 23:00 UTC the day before in summer; the two change days are 23 and 25 hours long', () => {
    expect(new Date(londonDayStart('2026-01-15')).toISOString()).toBe('2026-01-15T00:00:00.000Z');
    expect(new Date(londonDayStart('2026-07-15')).toISOString()).toBe('2026-07-14T23:00:00.000Z');
    expect(new Date(londonDayStart('2026-03-29')).toISOString()).toBe('2026-03-29T00:00:00.000Z');
    expect(new Date(londonDayStart('2026-03-30')).toISOString()).toBe('2026-03-29T23:00:00.000Z');
    expect(new Date(londonDayStart('2026-10-25')).toISOString()).toBe('2026-10-24T23:00:00.000Z');
    expect(new Date(londonDayStart('2026-10-26')).toISOString()).toBe('2026-10-26T00:00:00.000Z');
    const hours = (date: string) => (periodBounds(date, date).endMs - periodBounds(date, date).startMs) / 3_600_000;
    expect([hours('2026-03-28'), hours('2026-03-29'), hours('2026-03-30'), hours('2026-10-24'), hours('2026-10-25'), hours('2026-10-26')]).toEqual([24, 23, 24, 24, 25, 24]);
    // 23:59:59 London on a day is that day; 00:00:00 is the next: winter, summer, and both change days.
    for (const date of ['2026-01-15', '2026-07-15', '2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25', '2026-12-31', '2028-02-29']) {
      const { startMs, endMs } = periodBounds(date, date);
      expect([londonDateOf(startMs), londonDateOf(endMs - 1000), londonDateOf(endMs), londonDateOf(startMs - 1000)]).toEqual([date, date, addDays(date, 1), addDays(date, -1)]);
    }
    // A period's end is the start of the day after its last day: nothing between two periods that meet.
    expect(periodBounds('2026-03-01', '2026-03-28').endMs).toBe(periodBounds('2026-03-29', '2026-03-29').startMs);
  });

  it('knows a date from something that only looks like one, and prints dates dd/mm/yyyy', () => {
    for (const good of ['2026-01-01', '2028-02-29', '2026-12-31']) expect(isIsoDate(good)).toBe(true);
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-1-1', '26-01-01', '01/01/2026', '2026-01-01T00:00:00Z', '', null, 20260101, '1999-12-31']) expect(isIsoDate(bad)).toBe(false);
    expect(formatDate('2026-11-17')).toBe('17/11/2026');
    expect(formatLongDate('2026-11-07')).toBe('7 November 2026');
    expect(formatPeriod('2026-11-17', '2026-12-17')).toBe('17 November to 17 December 2026');
    expect(formatPeriod('2025-12-17', '2026-01-17')).toBe('17 December 2025 to 17 January 2026');
    expect(formatPeriod('2026-11-17', '2026-11-17')).toBe('17 November 2026');
  });

  it('a period must be dates, in order, not in the future, and within the span: each problem by name', () => {
    const today = '2026-12-18';
    expect(periodProblem('2026-11-17', '2026-12-17', today, 12)).toBeNull();
    expect(periodProblem('2026-12-18', '2026-12-18', today, 12)).toBeNull();
    expect(periodProblem('17/11/2026', '2026-12-17', today, 12)).toBe('from');
    expect(periodProblem('2026-11-17', 'soon', today, 12)).toBe('to');
    expect(periodProblem('2026-12-17', '2026-11-17', today, 12)).toBe('order');
    expect(periodProblem('2026-11-17', '2026-12-19', today, 12)).toBe('future');
    // Twelve months: from the 19th of last December to the 18th of this one, and not a day more.
    expect(periodProblem('2025-12-19', today, today, 12)).toBeNull();
    expect(periodProblem('2025-12-18', today, today, 12)).toBe('span');
    expect(withinMonths('2026-01-31', '2026-02-27', 1)).toBe(true);
    expect(withinMonths('2026-01-31', '2026-02-28', 1)).toBe(false);
    expect(withinMonths('2024-02-29', '2025-02-27', 12)).toBe(true);
    expect(withinMonths('2024-02-29', '2025-02-28', 12)).toBe(false);
  });

  it('"This month" is the 1st to today and "Last month" the whole of it, in London’s calendar even when UTC is a day behind or ahead', () => {
    expect(thisMonth(Date.parse('2026-12-18T10:00:00Z'))).toEqual({ from: '2026-12-01', to: '2026-12-18' });
    expect(lastMonth(Date.parse('2026-12-18T10:00:00Z'))).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    // 23:30 UTC on 30 June is already 1 July in London.
    expect(thisMonth(Date.parse('2026-06-30T23:30:00Z'))).toEqual({ from: '2026-07-01', to: '2026-07-01' });
    expect(lastMonth(Date.parse('2026-06-30T23:30:00Z'))).toEqual({ from: '2026-06-01', to: '2026-06-30' });
    expect(lastMonth(Date.parse('2026-01-05T10:00:00Z'))).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(lastMonth(Date.parse('2028-03-10T10:00:00Z'))).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });
});

const SAMPLE = (): Statement =>
  buildStatement(
    input(
      ledgerOf('EUR', '12480.00', [
        ['credit', '9990.95', { counterparty: 'Meridian Logistics GmbH', reference: 'INV-3301', shortReference: null }],
        ['debit', '12400.00', { counterparty: 'Hartmann Logistik GmbH', reference: 'INV-2041', shortReference: 'GC-PY-77120' }],
        ['credit', '5742.10', { kind: 'conversion', counterparty: null, reference: null, shortReference: 'GC-EX-48213', relatedId: 'c1' }],
      ]),
      { exchangeOf: () => ({ soldAmount: '5000.00', soldCurrency: 'GBP', boughtAmount: '5742.10', boughtCurrency: 'EUR', rate: '1.1484', rateBase: 'GBP', rateQuote: 'EUR' }) },
    ),
  );

describe('the spreadsheet (CSV)', () => {
  it('a cell that would be a formula is made text; quotes are doubled; a line break cannot split a row', () => {
    for (const dangerous of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '\tSUM(A1)', '=HYPERLINK("http://x","y")', "=cmd|' /C calc'!A0", '  =1+1', ' -5', '\n=1']) {
      const cell = csvCell(dangerous);
      expect(cell.startsWith(`"'`)).toBe(true);
      expect(cell).not.toMatch(/[\r\n]/);
    }
    for (const fine of ['Meridian Logistics GmbH', '12480.00', '17/11/2026', 'a=b', 'co-operative', 'e@mail', '1 GBP = 1.1484 EUR', '']) expect(csvCell(fine)).toBe(`"${fine}"`);
    expect(csvCell('say "hi", now')).toBe('"say ""hi"", now"');
    expect(csvCell('two\r\nlines')).toBe('"two lines"');
    expect(csvCell(null)).toBe('""');
  });

  it('is the statement: a byte-order mark, the columns in their fixed order, opening, each line, totals and closing; several statements one after another', () => {
    const statement = SAMPLE();
    const csv = statementsCsv([statement, { ...statement, currency: 'GBP', reference: 'GC-ST-20261218-ZZZZZZZZ' }]);
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe(CSV_COLUMNS.map((name) => `"${name}"`).join(','));
    expect(CSV_COLUMNS).toEqual(['statement_reference', 'currency', 'period_from', 'period_to', 'date', 'type', 'counterparty', 'reference', 'id', 'sold_amount', 'sold_currency', 'bought_amount', 'bought_currency', 'your_rate', 'money_in', 'money_out', 'balance']);
    expect(lines).toHaveLength(1 + 2 * (1 + 3 + 2));
    expect(lines[1]).toBe('"GC-ST-20261218-ABCDEFGH","EUR","17/11/2026","17/12/2026","17/11/2026","Opening balance","","","","","","","","","","","12480.00"');
    expect(lines[2]).toBe('"GC-ST-20261218-ABCDEFGH","EUR","17/11/2026","17/12/2026","17/11/2026","Payment received","Meridian Logistics GmbH","INV-3301","","","","","","","9990.95","","22470.95"');
    expect(lines[4]).toBe('"GC-ST-20261218-ABCDEFGH","EUR","17/11/2026","17/12/2026","17/11/2026","Exchange","","","GC-EX-48213","5000.00","GBP","5742.10","EUR","1 GBP = 1.1484 EUR","5742.10","","15813.05"');
    expect(lines[5]).toBe('"GC-ST-20261218-ABCDEFGH","EUR","17/11/2026","17/12/2026","17/12/2026","Totals for the period","","","","","","","","","15733.05","12400.00",""');
    expect(lines[6]).toBe('"GC-ST-20261218-ABCDEFGH","EUR","17/11/2026","17/12/2026","17/12/2026","Closing balance","","","","","","","","","","","15813.05"');
    expect(lines[7]?.startsWith('"GC-ST-20261218-ZZZZZZZZ","GBP"')).toBe(true);
    // The same statement gives the same bytes.
    expect(statementsCsv([statement])).toBe(statementsCsv([SAMPLE()]));
  });
});

describe('the statement document (one HTML template)', () => {
  it('is the approved layout: header, account holder, summary, a table with a header row, totals and a footer (kept small)', () => {
    const html = statementHtml([SAMPLE()]);
    const words = html
      .replace(/<style>[^]*?<\/style>/, '')
      .replace(/<[^>]+>/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(words).toMatchInlineSnapshot(`
[
  "Statement EUR 17 November to 17 December 2026",
  "Global Connect",
  "35/37 Ludgate Hill",
  "London, United Kingdom, EC4M 7JN",
  "+44 203 667 3000 · info@globalconnect.co.uk",
  "Statement",
  "EUR account · 17 November to 17 December 2026",
  "EUR",
  "Account holder",
  "Northfield Trading Ltd",
  "14 Sample Wharf",
  "Sampleton, SA1 2PL",
  "IBAN",
  "GB00SMPL00000000000002",
  "BIC",
  "SMPLGB00",
  "Summary",
  "Opening balance",
  "12,480.00 EUR",
  "Money in",
  "15,733.05 EUR",
  "Money out",
  "12,400.00 EUR",
  "Closing balance",
  "15,813.05 EUR",
  "Transactions",
  "Date",
  "Description",
  "Money in",
  "Money out",
  "Balance",
  "17/11/2026",
  "Opening balance",
  "12,480.00",
  "17/11/2026",
  "Payment received",
  "From Meridian Logistics GmbH · Ref INV-3301",
  "9,990.95",
  "22,470.95",
  "17/11/2026",
  "Payment sent",
  "To Hartmann Logistik GmbH · Ref INV-2041 · GC-PY-77120",
  "12,400.00",
  "10,070.95",
  "17/11/2026",
  "Exchange",
  "Sold £5,000.00 · Your rate 1 GBP = 1.1484 EUR · GC-EX-48213",
  "5,742.10",
  "15,813.05",
  "17/12/2026",
  "Closing balance",
  "15,813.05",
  "Totals for the period",
  "15,733.05",
  "12,400.00",
  "All amounts are in EUR. Generated on 18 December 2026 for Northfield Trading Ltd. Statement reference",
  "GC-ST-20261218-ABCDEFGH",
  ".",
  "[REGULATORY DISCLOSURE]",
  "Questions about this statement: info@globalconnect.co.uk",
]
`);
  });

  it('EVERYTHING FROM OUTSIDE IS ESCAPED: hostile payee names, references, ids, holder and address arrive as words, never as markup', () => {
    const hostile = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "';alert(1);//", '</td></tr></table><h1>x</h1>', '<style>*{display:none}</style>', '&lt;already&gt; & more', '`backtick`', 'java\u0000script:alert(1)', '<svg/onload=alert(1)>'];
    const ledger = ledgerOf('EUR', '0.00', hostile.map((name, index) => ['credit', '1.00', { counterparty: name, reference: hostile[(index + 1) % hostile.length] ?? null, shortReference: hostile[(index + 2) % hostile.length] ?? null }]));
    const statement = buildStatement(input(ledger, { holder: { ...HOLDER, name: '<b>Holder</b> & Co', addressLines: ['<i>1</i> "Quote" Street'], iban: '<u>IBAN</u>', accountNumber: "1'2", sortCode: '<3', bic: '>4' }, reference: 'GC-<ST>', disclosure: '[<DISCLOSURE> & "more"]' }));
    const html = statementHtml([statement], { logo: 'data:image/png;base64,AAAA' });
    const body = html.replace(/<style>[^]*?<\/style>/, '');
    const tags = body.match(/<[^>]+>/g) ?? [];
    // Only the template's own elements, and no attribute but its own.
    expect([...new Set(tags.map((tag) => tag.replace(/^<\/?([a-z0-9!]+)[^]*$/i, '$1').toLowerCase()))].sort()).toEqual(['!doctype', 'b', 'body', 'div', 'h1', 'h2', 'head', 'html', 'img', 'meta', 'p', 'section', 'span', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'title', 'tr'].sort());
    expect(tags.filter((tag) => /^<(script|svg|style|i|u|iframe|a|link|object|embed|form|input)\b/i.test(tag))).toEqual([]);
    expect(tags.filter((tag) => /\son[a-z]+\s*=|javascript:|style=/i.test(tag))).toEqual([]);
    expect(tags.filter((tag) => /^<img/i.test(tag))).toEqual(['<img class="logo" src="data:image/png;base64,AAAA" alt="Global Connect">']);
    expect((body.match(/<h1/g) ?? []).length).toBe(1);
    expect((body.match(/<table/g) ?? []).length).toBe(2);
    // The words are all there, as words.
    for (const escaped of ['&lt;script&gt;alert(1)&lt;/script&gt;', '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;', '&#39;;alert(1);//', '&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;&lt;h1&gt;x&lt;/h1&gt;', '&amp;lt;already&amp;gt; &amp; more', '&#96;backtick&#96;', 'javascript:alert(1)', '&lt;b&gt;Holder&lt;/b&gt; &amp; Co', '&lt;i&gt;1&lt;/i&gt; &quot;Quote&quot; Street', '&lt;u&gt;IBAN&lt;/u&gt;', 'GC-&lt;ST&gt;', '[&lt;DISCLOSURE&gt; &amp; &quot;more&quot;]']) expect(body).toContain(escaped);
    expect(body).not.toContain('\u0000');
    // (The title of the page too, were a currency ever not a code.)
    const titled = statementHtml([{ ...statement, currency: '</title><script>alert(1)</script>' }]);
    expect(titled).not.toMatch(/<script/i);
    expect(titled).toContain('<title>Statement &lt;/title&gt;&lt;script&gt;');
    expect(escapeHtml(`<&>"'\``)).toBe('&lt;&amp;&gt;&quot;&#39;&#96;');
    expect(escapeHtml(null)).toBe('');
    // A logo is embedded or it is not there: a URL to load is never put in the document.
    for (const bad of ['https://evil.example/logo.png', 'javascript:alert(1)', 'data:text/html;base64,AAAA', 'data:image/png;base64,AA"onerror="x', '//evil.example/x.png']) {
      const without = statementHtml([statement], { logo: bad });
      expect(without).not.toContain('<img');
      expect(without).toContain('<div class="brand">Global Connect</div>');
    }
  });

  it('what is not held is left out, not filled in: no address line, no account number, no placeholder', () => {
    const bare = buildStatement(input({ currency: 'EUR', openingBalance: '1.00', entries: [] }, { holder: { name: 'Castlebrook Imports Ltd', addressLines: [], accountNumber: null, sortCode: null, iban: null, bic: null } }));
    const html = statementHtml([bare]);
    expect(html).not.toMatch(/Account number|Sort code|IBAN|BIC|\[CLIENT ADDRESS\]|\[ACCOUNT NUMBER\]|\[IBAN\]|undefined|null/);
    expect(html).toContain('Castlebrook Imports Ltd');
    expect(html).toContain('No transactions in this period');
    // ...and what IS held is printed.
    expect(statementHtml([buildStatement(input({ currency: 'GBP', openingBalance: '1.00', entries: [] }, { holder: { ...HOLDER, accountNumber: '00000000', sortCode: '000000' } }))])).toMatch(/Account number <b>00000000<\/b>[^]*Sort code <b>000000<\/b>[^]*IBAN <b>GB00SMPL00000000000002<\/b>[^]*BIC <b>SMPLGB00<\/b>/);
  });

  it('paginates sensibly and reads in greyscale: the table header repeats on every page, a row is never split, each account starts a new page, nothing is loaded and nothing is said by colour alone', () => {
    expect(STATEMENT_CSS).toMatch(/table\.lines thead \{ display: table-header-group; \}/);
    expect(STATEMENT_CSS).toMatch(/table\.lines tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
    expect(STATEMENT_CSS).toMatch(/\.statement \+ \.statement \{ break-before: page; page-break-before: always; \}/);
    expect(STATEMENT_CSS).toMatch(/@page \{ size: A4; margin: 14mm; \}/);
    expect(STATEMENT_CSS).not.toMatch(/url\(|@import|expression\(|position:\s*fixed/i);
    // Greyscale: every text colour is dark on white or near-white (no colour carries meaning; money in and out are columns).
    const luminance = (hex: string) => {
      const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(1 + at, 3 + at), 16) / 255).map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const textColours = [...STATEMENT_CSS.matchAll(/[^-]color: (#[0-9A-F]{6})/g)].map((match) => match[1] as string);
    expect(textColours.length).toBeGreaterThan(5);
    for (const colour of textColours) expect((1.05 / (luminance(colour) + 0.05))).toBeGreaterThan(7);
    const long = buildStatement(input(ledgerOf('GBP', '0.00', Array.from({ length: 400 }, () => ['credit', '1.00'] as ['credit', string])), { period: { from: '2026-11-17', to: '2026-12-17' } }));
    const html = statementHtml([long, SAMPLE()]);
    expect((html.match(/<thead>/g) ?? []).length).toBe(2);
    expect((html.match(/<section class="statement">/g) ?? []).length).toBe(2);
    expect((html.match(/<tr>/g) ?? []).length).toBeGreaterThan(400);
    expect(html).not.toMatch(/<script|<link|<iframe|src="http|href=/i);
    expect(html).toContain('<title>Statements</title>');
  });

  it('names its file plainly', () => {
    expect(statementFileName([SAMPLE()], 'pdf')).toBe('global-connect-statement-eur-2026-11-17-to-2026-12-17.pdf');
    expect(statementFileName([SAMPLE(), SAMPLE()], 'csv')).toBe('global-connect-statement-all-accounts-2026-11-17-to-2026-12-17.csv');
    expect(statementFileName([{ ...SAMPLE(), currency: '../x' }], 'pdf')).toMatch(/^[a-z0-9.-]+$/);
  });
});
