/**
 * A STATEMENT AS A SPREADSHEET (CSV). The same figures as the statement it is made from, in a fixed order of
 * columns that does not change: one row for the opening balance, one for each line, one for the totals of the
 * period and one for the closing balance; several statements one after another (the first column says which).
 *
 * SAFE TO OPEN IN A SPREADSHEET. A cell that begins with = + - @, a tab or a carriage return would be run as a
 * formula by a spreadsheet: a payee called `=HYPERLINK(...)` must arrive as words. Every such cell of TEXT is
 * given a leading apostrophe, which a spreadsheet shows as nothing and treats as "this is text". Amounts are
 * never negative here (money out has its own column), so no number begins with a minus. Every cell is quoted,
 * quotes are doubled, and line breaks inside a cell are turned into spaces. UTF-8 with a byte-order mark, so
 * that "£" and names with accents open correctly; lines end CR LF.
 */
import type { Statement } from '@/api/types';

import { formatDate } from './period';

export const CSV_COLUMNS = [
  'statement_reference',
  'currency',
  'period_from',
  'period_to',
  'date',
  'type',
  'counterparty',
  'reference',
  'id',
  'sold_amount',
  'sold_currency',
  'bought_amount',
  'bought_currency',
  'your_rate',
  'money_in',
  'money_out',
  'balance',
] as const;
export const CSV_BOM = '\uFEFF';

const DANGEROUS = /^[=+\-@\t\r]/;
/** One cell: text made safe for a spreadsheet, then quoted. */
export function csvCell(value: string | null | undefined): string {
  let cell = (value ?? '').replace(/\r\n|\r|\n/g, ' ');
  // (Also when it only LOOKS empty to a person: leading spaces are not skipped by every spreadsheet, so they are looked past.)
  if (DANGEROUS.test(cell) || DANGEROUS.test(cell.trimStart())) cell = `'${cell}`;
  return `"${cell.replace(/"/g, '""')}"`;
}

type Row = Partial<Record<(typeof CSV_COLUMNS)[number], string | null>>;

export function statementsCsv(statements: Statement[]): string {
  const rows: Row[] = [];
  for (const statement of statements) {
    const base: Row = { statement_reference: statement.reference, currency: statement.currency, period_from: formatDate(statement.period.from), period_to: formatDate(statement.period.to) };
    rows.push({ ...base, date: formatDate(statement.period.from), type: 'Opening balance', balance: statement.openingBalance });
    for (const line of statement.lines) {
      rows.push({
        ...base,
        date: formatDate(line.date),
        type: line.heading,
        counterparty: line.counterparty,
        reference: line.reference,
        id: line.id,
        sold_amount: line.exchange?.soldAmount ?? null,
        sold_currency: line.exchange?.soldCurrency ?? null,
        bought_amount: line.exchange?.boughtAmount ?? null,
        bought_currency: line.exchange?.boughtCurrency ?? null,
        your_rate: line.exchange ? `1 ${line.exchange.rateBase} = ${line.exchange.rate} ${line.exchange.rateQuote}` : null,
        money_in: line.moneyIn,
        money_out: line.moneyOut,
        balance: line.balance,
      });
    }
    rows.push({ ...base, date: formatDate(statement.period.to), type: 'Totals for the period', money_in: statement.moneyIn, money_out: statement.moneyOut });
    rows.push({ ...base, date: formatDate(statement.period.to), type: 'Closing balance', balance: statement.closingBalance });
  }
  const lines = [CSV_COLUMNS.map((name) => csvCell(name)).join(','), ...rows.map((row) => CSV_COLUMNS.map((name) => csvCell(row[name])).join(','))];
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`;
}
