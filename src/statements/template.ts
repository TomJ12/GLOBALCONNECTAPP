/**
 * THE STATEMENT DOCUMENT: one HTML template, used three ways. The app prints it to a PDF on the phone, the web
 * app opens it in a print view, and the ops console serves it as a page. A pure function of the statement(s):
 * the same statement gives the same document everywhere.
 *
 * EVERYTHING FROM OUTSIDE IS ESCAPED. A payee called `<script>…` or a reference with a quote in it is printed as
 * those characters. There is no script in the document, no link, nothing loaded from anywhere (the logo, when
 * there is one, is embedded), and no inline style attribute: one style block, so that a page served under a
 * strict content-security policy can allow exactly that block by its hash (`STATEMENT_CSS`).
 *
 * A PRINTED PAGE, NOT APP CHROME: black on white whatever the app's appearance, and legible in greyscale
 * (nothing is told by colour alone: money in and money out have their own columns). The colours below are the
 * document's own; this is the one file besides the theme that writes colours.
 *
 * LONG STATEMENTS: the table's header row is repeated on every page (a `thead`), a row is never split across
 * pages, and with several statements ("All accounts") each starts on a new page.
 */
import type { Statement, StatementLine } from '@/api/types';
import { currencyDecimals, formatMoney } from '@/lib/money';

import { formatDate, formatLongDate, formatPeriod, londonDateOf } from './period';

/** The London calendar day a statement was made. */
const generatedOn = (generatedAt: string): string => (Number.isFinite(Date.parse(generatedAt)) ? londonDateOf(Date.parse(generatedAt)) : generatedAt.slice(0, 10));

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };
/** Text as HTML text or an attribute value: the six characters that could end either are replaced; control characters are dropped. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[&<>"'`]/g, (character) => ESCAPES[character] ?? character);
}

/** 12480 → "12,480.00" in the currency's own decimals. The amounts of a statement are already exact strings: only commas are added. */
function grouped(amount: string, currency: string): string {
  const [whole = '0', fraction] = amount.split('.');
  const digits = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return currencyDecimals(currency) > 0 ? `${digits}.${(fraction ?? '').padEnd(currencyDecimals(currency), '0')}` : digits;
}

/** The second line of a transaction: who, the reference, and Global Connect's own id; for an exchange, what was sold or bought and the client's rate. */
export function detailOf(line: StatementLine, currency: string): string[] {
  const parts: string[] = [];
  if (line.exchange) {
    const { soldCurrency, soldAmount, boughtCurrency, boughtAmount, rate, rateBase, rateQuote } = line.exchange;
    // On the account that was bought INTO, what was sold for it; on the account that was sold FROM, what it bought.
    parts.push(soldCurrency === currency ? `Bought ${formatMoney(boughtAmount, boughtCurrency)}` : `Sold ${formatMoney(soldAmount, soldCurrency)}`);
    parts.push(`Your rate 1 ${rateBase} = ${rate} ${rateQuote}`);
  } else if (line.counterparty) parts.push(`${line.moneyIn !== null ? 'From' : 'To'} ${line.counterparty}`);
  if (line.reference) parts.push(`Ref ${line.reference}`);
  if (line.id) parts.push(line.id);
  return parts;
}

export const STATEMENT_CSS = `
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #FFFFFF; }
body { font-family: Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #0F172A; font-size: 13px; line-height: 1.45; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.statement { padding: 8px 0 0; }
.statement + .statement { break-before: page; page-break-before: always; }
.top { display: table; width: 100%; }
.top > div { display: table-cell; vertical-align: top; }
.logo { height: 44px; width: auto; display: block; }
.brand { font-size: 20px; font-weight: 700; letter-spacing: 0.02em; }
.issuer { text-align: right; font-size: 12px; line-height: 1.5; color: #334155; }
.issuer .first { font-weight: 700; color: #0F172A; }
.title { margin-top: 28px; padding-bottom: 14px; border-bottom: 1px solid #94A3B8; display: table; width: 100%; }
.title > div { display: table-cell; vertical-align: bottom; }
h1 { margin: 0; font-size: 28px; font-weight: 700; letter-spacing: -0.02em; }
.sub { margin-top: 4px; font-size: 14px; color: #334155; }
.code { text-align: right; }
.code span { display: inline-block; padding: 6px 12px; border-radius: 8px; border: 1px solid #0F172A; font-size: 13px; font-weight: 700; }
.about { margin-top: 22px; display: table; width: 100%; table-layout: fixed; }
.about > div { display: table-cell; vertical-align: top; }
.holder { padding-right: 24px; line-height: 1.6; }
.label { font-size: 12px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #334155; }
.holder .name { margin-top: 6px; font-size: 15px; font-weight: 700; }
.holder .line { color: #334155; }
.holder .account { color: #334155; }
.holder .account:first-of-type { margin-top: 10px; }
.holder .account b { font-weight: 600; color: #0F172A; }
.summary { padding: 14px 18px; border-radius: 12px; border: 1px solid #94A3B8; background: #F8FAFC; }
.summary table { width: 100%; border-collapse: collapse; margin-top: 4px; }
.summary td { padding: 6px 0; font-size: 13px; }
.summary td:first-child { color: #334155; }
.summary td:last-child { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.summary tr.closing td { border-top: 1px solid #64748B; }
.summary tr.closing td:last-child { font-weight: 700; }
h2 { margin: 28px 0 8px; font-size: 16px; font-weight: 700; }
table.lines { width: 100%; border-collapse: collapse; }
table.lines thead { display: table-header-group; }
table.lines tfoot { display: table-row-group; }
table.lines tr { break-inside: avoid; page-break-inside: avoid; }
table.lines th, table.lines td { padding: 10px 8px; font-size: 13px; vertical-align: top; text-align: left; }
table.lines thead th { border-bottom: 2px solid #0F172A; font-size: 12px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
table.lines tbody th, table.lines tbody td { border-bottom: 1px solid #CBD5E1; }
table.lines tbody tr:last-child th, table.lines tbody tr:last-child td { border-bottom: 2px solid #0F172A; }
table.lines .date { width: 13%; white-space: nowrap; color: #334155; }
table.lines .what { width: 45%; font-weight: 600; }
table.lines .num { width: 14%; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
table.lines .detail { margin-top: 2px; font-size: 12px; font-weight: 400; color: #334155; overflow-wrap: anywhere; }
table.lines tr.balance th, table.lines tr.balance td.num:last-child { font-weight: 700; }
table.lines tfoot th, table.lines tfoot td { font-weight: 700; }
.none { padding: 18px 8px; color: #334155; }
.foot { margin-top: 30px; padding-top: 14px; border-top: 1px solid #94A3B8; font-size: 12px; line-height: 1.55; color: #334155; break-inside: avoid; page-break-inside: avoid; }
.foot p { margin: 0 0 6px; }
.nowrap { white-space: nowrap; }
`.trim();

function statementSection(statement: Statement, logo: string | null): string {
  const e = escapeHtml;
  const { currency, holder, issuer } = statement;
  const money = (amount: string) => e(grouped(amount, currency));
  const withCode = (amount: string) => `${money(amount)} ${e(currency)}`;
  const row = (line: StatementLine) => {
    const detail = detailOf(line, currency);
    return `<tr><td class="date">${e(formatDate(line.date))}</td><th scope="row" class="what"><div>${e(line.heading)}</div>${detail.length ? `<div class="detail">${detail.map((part) => e(part)).join(' · ')}</div>` : ''}</th><td class="num">${line.moneyIn !== null ? money(line.moneyIn) : ''}</td><td class="num">${line.moneyOut !== null ? money(line.moneyOut) : ''}</td><td class="num">${money(line.balance)}</td></tr>`;
  };
  const balanceRow = (date: string, label: string, amount: string) => `<tr class="balance"><td class="date">${e(formatDate(date))}</td><th scope="row" class="what">${e(label)}</th><td class="num"></td><td class="num"></td><td class="num">${money(amount)}</td></tr>`;
  // A line the statement does not have is not printed: no placeholder stands in for an address or an account number.
  const account = [
    holder.accountNumber ? `<div class="account">Account number <b>${e(holder.accountNumber)}</b></div>` : '',
    holder.sortCode ? `<div class="account">Sort code <b>${e(holder.sortCode)}</b></div>` : '',
    holder.iban ? `<div class="account">IBAN <b>${e(holder.iban)}</b></div>` : '',
    holder.bic ? `<div class="account">BIC <b>${e(holder.bic)}</b></div>` : '',
  ].join('');
  return `<section class="statement">
<div class="top"><div>${logo ? `<img class="logo" src="${e(logo)}" alt="${e(issuer.name)}">` : `<div class="brand">${e(issuer.name)}</div>`}</div><div class="issuer">${logo ? `<div class="first">${e(issuer.name)}</div>` : ''}${issuer.addressLines.map((line, index) => `<div${index === 0 && !logo ? ' class="first"' : ''}>${e(line)}</div>`).join('')}<div>${e(issuer.phone)} · ${e(issuer.email)}</div></div></div>
<div class="title"><div><h1>Statement</h1><div class="sub">${e(currency)} account · ${e(formatPeriod(statement.period.from, statement.period.to))}</div></div><div class="code"><span>${e(currency)}</span></div></div>
<div class="about"><div class="holder"><div class="label">Account holder</div><div class="name">${e(holder.name)}</div>${holder.addressLines.map((line) => `<div class="line">${e(line)}</div>`).join('')}${account}</div><div><div class="summary"><div class="label">Summary</div><table><tr><td>Opening balance</td><td>${withCode(statement.openingBalance)}</td></tr><tr><td>Money in</td><td>${withCode(statement.moneyIn)}</td></tr><tr><td>Money out</td><td>${withCode(statement.moneyOut)}</td></tr><tr class="closing"><td>Closing balance</td><td>${withCode(statement.closingBalance)}</td></tr></table></div></div></div>
<h2>Transactions</h2>
<table class="lines"><thead><tr><th scope="col" class="date">Date</th><th scope="col" class="what">Description</th><th scope="col" class="num">Money in</th><th scope="col" class="num">Money out</th><th scope="col" class="num">Balance</th></tr></thead>
<tbody>
${balanceRow(statement.period.from, 'Opening balance', statement.openingBalance)}
${statement.lines.length === 0 ? '<tr><td class="date"></td><th scope="row" class="what none" colspan="4">No transactions in this period</th></tr>' : statement.lines.map(row).join('\n')}
${balanceRow(statement.period.to, 'Closing balance', statement.closingBalance)}
</tbody>
<tfoot><tr><td class="date"></td><th scope="row" class="what">Totals for the period</th><td class="num">${money(statement.moneyIn)}</td><td class="num">${money(statement.moneyOut)}</td><td class="num"></td></tr></tfoot></table>
<div class="foot"><p>All amounts are in ${e(currency)}. Generated on ${e(formatLongDate(generatedOn(statement.generatedAt)))} for ${e(holder.name)}. Statement reference <span class="nowrap">${e(statement.reference)}</span>.</p><p>${e(statement.disclosure)}</p><p>Questions about this statement: ${e(issuer.email)}</p></div>
</section>`;
}

export interface StatementHtmlOptions {
  /** The logo as a `data:` URI (embedded: nothing is loaded from anywhere). Without one the name is printed in its place. */
  logo?: string | null;
}

/** The whole document, for one statement or for several (each on a new page). */
export function statementHtml(statements: Statement[], options: StatementHtmlOptions = {}): string {
  // Only an embedded image is ever put in the document.
  const logo = options.logo && /^data:image\/(png|jpeg|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(options.logo) ? options.logo : null;
  const title = statements.length === 1 && statements[0] ? `Statement ${statements[0].currency} ${formatPeriod(statements[0].period.from, statements[0].period.to)}` : 'Statements';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${STATEMENT_CSS}</style></head>
<body>
${statements.map((statement) => statementSection(statement, logo)).join('\n')}
</body></html>`;
}

/** A file name for a statement or a set of them: letters, digits and dashes only. */
export function statementFileName(statements: Statement[], extension: 'pdf' | 'csv'): string {
  const first = statements[0];
  const which = statements.length === 1 && first ? first.currency : 'all-accounts';
  const period = first ? `${first.period.from}-to-${first.period.to}` : 'empty';
  return `global-connect-statement-${which}-${period}.${extension}`.replace(/[^A-Za-z0-9.-]/g, '-').toLowerCase();
}
