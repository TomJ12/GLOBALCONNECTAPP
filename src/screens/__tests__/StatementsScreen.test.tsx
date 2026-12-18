import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';

import { getAuthClient, getProviderClient } from '@/api';
import { ProviderError } from '@/api/errors';
import type { Statement } from '@/api/types';
import { parseTypedDate, StatementsScreen } from '@/screens/StatementsScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { useSession } from '@/state/session';
import { assertReconciles } from '@/statements/build';
import { CSV_BOM } from '@/statements/csv';
import { setStatementOutput, type OutputResult, type StatementOutput } from '@/statements/output';
import { useToastStore } from '@/state/toast';
import { formatDate, lastMonth, londonDateOf, thisMonth } from '@/statements/period';
import { statementHtml } from '@/statements/template';
import { formatMoney } from '@/lib/money';
import { installMockBackend, renderScreen, sleep, startTestSession } from '@/test/utils';

const expoRouter = jest.requireMock<{ router: { push: jest.Mock } }>('expo-router');

let output: jest.Mocked<StatementOutput>;
beforeEach(async () => {
  installMockBackend();
  useSession.setState({ session: null, signedOutReason: null });
  await AsyncStorage.clear();
  output = { canPdf: jest.fn(() => true), pdf: jest.fn<Promise<OutputResult>, [Statement[]]>(async () => 'done'), csv: jest.fn<Promise<OutputResult>, [string, string]>(async () => 'done') };
  useToastStore.setState({ message: null });
  setStatementOutput(output);
  await startTestSession('finance@example.com');
  expoRouter.router.push.mockClear();
});
afterEach(() => setStatementOutput(null));

const chip = (name: string | RegExp) => screen.getByRole('radio', { name });
const isChosen = (name: string | RegExp) => chip(name).props.accessibilityState?.checked === true;
const rowValue = (label: string) => screen.getByLabelText(new RegExp(`^${label}`)).props.accessibilityLabel as string;

describe('Settings → Documents → Statements', () => {
  it('is reached from Settings, under Documents', async () => {
    await renderScreen(<SettingsScreen />);
    expect(await screen.findByRole('header', { name: 'Documents' })).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('open-statements'));
    expect(expoRouter.router.push).toHaveBeenCalledWith('/statements');
    expect(screen.getByLabelText('Statements. Download by account and period')).toBeOnTheScreen();
  });

  it('offers each currency account and "All", this month by default, PDF by default, and previews the summary FROM THE STATEMENT ITSELF', async () => {
    const get = jest.spyOn(getAuthClient().statements, 'get');
    await renderScreen(<StatementsScreen />);
    expect(await screen.findByRole('radio', { name: 'GBP account' })).toBeOnTheScreen();
    const currencies = (await getProviderClient().listBalances()).map((balance) => balance.currency);
    for (const currency of currencies) expect(chip(`${currency} account`)).toBeOnTheScreen();
    expect(chip('All accounts')).toBeOnTheScreen();
    expect(isChosen(`${currencies[0]} account`)).toBe(true);
    expect([isChosen('This month'), isChosen('Last month'), isChosen('Custom')]).toEqual([true, false, false]);
    expect([isChosen('PDF'), isChosen('Spreadsheet (CSV)')]).toEqual([true, false]);
    const period = thisMonth(Date.now());
    expect(screen.getByTestId('statement-period')).toHaveTextContent(`${formatDate(period.from)} to ${formatDate(period.to)}`);

    // The summary is what the backend's statement says: the same five figures, formatted for the currency.
    await screen.findByTestId(`statement-summary-${currencies[0]}`);
    expect(get).toHaveBeenLastCalledWith({ currency: currencies[0], from: period.from, to: period.to });
    const [statement] = (await get.mock.results.at(-1)?.value) as Statement[];
    const money = (amount: string) => formatMoney(amount, statement?.currency ?? '');
    expect(screen.getByText('Opening balance')).toBeOnTheScreen();
    for (const [label, value] of [['Opening balance', money(statement?.openingBalance ?? '')], ['Money in', money(statement?.moneyIn ?? '')], ['Money out', money(statement?.moneyOut ?? '')], ['Closing balance', money(statement?.closingBalance ?? '')], ['Transactions', String(statement?.lines.length)]] as const) {
      expect(rowValue(label)).toContain(value);
    }
    expect(() => assertReconciles(statement as Statement)).not.toThrow();
    expect(screen.getByTestId('statement-download')).toBeEnabled();
  });

  it('changing the account or the period asks for THAT statement; "All" shows a summary for each account', async () => {
    const get = jest.spyOn(getAuthClient().statements, 'get');
    await renderScreen(<StatementsScreen />);
    await fireEvent.press(await screen.findByRole('radio', { name: 'EUR account' }));
    await fireEvent.press(chip('Last month'));
    const last = lastMonth(Date.now());
    await waitFor(() => expect(get).toHaveBeenLastCalledWith({ currency: 'EUR', from: last.from, to: last.to }));
    expect(await screen.findByTestId('statement-summary-EUR')).toBeOnTheScreen();
    expect(screen.getByTestId('statement-period')).toHaveTextContent(`${formatDate(last.from)} to ${formatDate(last.to)}`);

    await fireEvent.press(chip('All accounts'));
    await waitFor(() => expect(get).toHaveBeenLastCalledWith({ currency: 'all', from: last.from, to: last.to }));
    for (const currency of (await getProviderClient().listBalances()).map((balance) => balance.currency)) {
      expect(await screen.findByTestId(`statement-summary-${currency}`)).toBeOnTheScreen();
      expect(screen.getByRole('header', { name: `${currency} account` })).toBeOnTheScreen();
    }
    // Going back to a statement already looked at does not ask again (the allowance is not used up by tapping).
    const asked = get.mock.calls.length;
    await fireEvent.press(chip('EUR account'));
    expect(await screen.findByTestId('statement-summary-EUR')).toBeOnTheScreen();
    expect(get.mock.calls.length).toBe(asked);
  });

  it('a custom period is typed as day/month/year and checked before anything is asked: not a date, the wrong way round, in the future, too long', async () => {
    const get = jest.spyOn(getAuthClient().statements, 'get');
    await renderScreen(<StatementsScreen />);
    await screen.findByTestId('statement-summary-GBP').catch(() => screen.findAllByRole('radio'));
    const before = get.mock.calls.length;
    await fireEvent.press(chip('Custom'));
    expect(await screen.findByText('Enter the first and last day of the period.')).toBeOnTheScreen();
    expect(screen.getByTestId('statement-download')).toBeDisabled();
    const type = async (from: string, to: string) => {
      await fireEvent.changeText(screen.getByTestId('statement-from'), from);
      await fireEvent.changeText(screen.getByTestId('statement-to'), to);
    };
    const today = londonDateOf(Date.now());
    const uk = (iso: string) => formatDate(iso);
    const yearAgo = `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`;
    await type('tomorrow', uk(today));
    expect(await screen.findByText(/Enter the first day as day\/month\/year/)).toBeOnTheScreen();
    await type(uk(today), '31/02/2026');
    expect(await screen.findByText(/Enter the last day as day\/month\/year/)).toBeOnTheScreen();
    await type(uk(today), uk(thisMonth(Date.now()).from === today ? lastMonth(Date.now()).from : thisMonth(Date.now()).from));
    if (thisMonth(Date.now()).from !== today) expect(await screen.findByText('The first day is after the last day.')).toBeOnTheScreen();
    await type(uk(today), '01/01/2100');
    expect(await screen.findByText(/The last day is in the future/)).toBeOnTheScreen();
    await type(uk(yearAgo), uk(today));
    expect(await screen.findByText(/A statement covers 12 months at most/)).toBeOnTheScreen();
    expect(screen.getByTestId('statement-download')).toBeDisabled();
    // Nothing that cannot be a period was ever asked for (a period that happened to be good while it was being typed may have been).
    for (const [asked] of get.mock.calls.slice(before)) expect(asked.from <= asked.to && asked.to <= today).toBe(true);

    // A good one: asked for, in the backend's own form of the dates.
    const from = lastMonth(Date.now()).from;
    await type(uk(from), uk(today));
    await waitFor(() => expect(get).toHaveBeenLastCalledWith({ currency: expect.any(String), from, to: today }));
    await waitFor(() => expect(screen.getByTestId('statement-download')).toBeEnabled());
    expect(parseTypedDate('7/1/2026')).toBe('2026-01-07');
    expect(parseTypedDate('07.01.2026')).toBe('2026-01-07');
    expect(parseTypedDate('2026-01-07')).toBeNull();
  });

  it('DOWNLOAD as PDF: the document is made on the device from the very statement that was previewed (no second request), by the one template', async () => {
    const get = jest.spyOn(getAuthClient().statements, 'get');
    const csv = jest.spyOn(getAuthClient().statements, 'csv');
    await renderScreen(<StatementsScreen />);
    await fireEvent.press(await screen.findByRole('radio', { name: 'EUR account' }));
    await screen.findByTestId('statement-summary-EUR');
    const asked = get.mock.calls.length;
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(output.pdf).toHaveBeenCalledTimes(1));
    const previewed = (await get.mock.results.at(-1)?.value) as Statement[];
    expect(output.pdf).toHaveBeenCalledWith(previewed);
    expect(get.mock.calls.length).toBe(asked);
    expect(csv).not.toHaveBeenCalled();
    expect(output.csv).not.toHaveBeenCalled();
    expect(await screen.findByText('Statement ready')).toBeOnTheScreen();
    // What would be printed is that statement, as a document.
    expect(statementHtml(previewed)).toContain(previewed[0]?.reference);
  });

  it('DOWNLOAD as a spreadsheet: the backend’s CSV for the same account and period, handed over under a plain file name', async () => {
    const csv = jest.spyOn(getAuthClient().statements, 'csv');
    await renderScreen(<StatementsScreen />);
    await fireEvent.press(await screen.findByRole('radio', { name: 'All accounts' }));
    await fireEvent.press(chip('Last month'));
    await screen.findByTestId('statement-summary-GBP');
    await fireEvent.press(chip('Spreadsheet (CSV)'));
    expect(isChosen('Spreadsheet (CSV)')).toBe(true);
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(output.csv).toHaveBeenCalledTimes(1));
    const last = lastMonth(Date.now());
    expect(csv).toHaveBeenCalledWith({ currency: 'all', from: last.from, to: last.to });
    const [text, name] = output.csv.mock.calls[0] as [string, string];
    expect(text.startsWith(`${CSV_BOM}"statement_reference","currency"`)).toBe(true);
    expect(name).toBe(`global-connect-statement-all-accounts-${last.from}-to-${last.to}.csv`);
    expect(output.pdf).not.toHaveBeenCalled();
    expect(await screen.findByText('Spreadsheet ready')).toBeOnTheScreen();
  });

  it('a period with no transactions still gives a statement: it says so, shows the unchanged balance, and can be downloaded', async () => {
    await renderScreen(<StatementsScreen />);
    await fireEvent.press(await screen.findByRole('radio', { name: 'EUR account' }));
    await fireEvent.press(chip('Custom'));
    // Two years ago: long before the sample account's first entry.
    const year = Number(londonDateOf(Date.now()).slice(0, 4)) - 2;
    await fireEvent.changeText(screen.getByTestId('statement-from'), `01/03/${year}`);
    await fireEvent.changeText(screen.getByTestId('statement-to'), `31/03/${year}`);
    expect(await screen.findByText(/No transactions in this period/)).toBeOnTheScreen();
    expect(rowValue('Transactions')).toContain('0');
    expect(rowValue('Opening balance').replace('Opening balance', '')).toBe(rowValue('Closing balance').replace('Closing balance', ''));
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(output.pdf).toHaveBeenCalledTimes(1));
    const [[made]] = output.pdf.mock.calls as [[Statement[]]];
    expect(made[0]).toMatchObject({ lines: [], moneyIn: '0.00', moneyOut: '0.00' });
    expect(made[0]?.openingBalance).toBe(made[0]?.closingBalance);
    expect(statementHtml(made)).toContain('No transactions in this period');
  });

  it('LOADING shows a placeholder, not figures; a statement that cannot be produced says so, offers to try again, and cannot be downloaded', async () => {
    let release: (statements: Statement[]) => void = () => undefined;
    const real = getAuthClient().statements.get.bind(getAuthClient().statements);
    const get = jest.spyOn(getAuthClient().statements, 'get');
    get.mockImplementationOnce(() => new Promise<Statement[]>((resolve) => (release = resolve)));
    await renderScreen(<StatementsScreen />);
    expect(await screen.findByLabelText('Loading statement')).toBeOnTheScreen();
    expect(screen.queryByText('Opening balance')).toBeNull();
    expect(screen.getByTestId('statement-download')).toBeDisabled();
    release(await real({ currency: 'GBP', ...thisMonth(Date.now()) }));
    expect(await screen.findByText('Opening balance')).toBeOnTheScreen();

    // The backend refuses (its figures did not add up): nothing is shown as a statement.
    get.mockRejectedValueOnce(new ProviderError('server', { reason: 'statement_unreconciled' }));
    await fireEvent.press(chip('EUR account'));
    expect(await screen.findByText('The statement could not be produced')).toBeOnTheScreen();
    expect(screen.getByText(/its figures did not add up\. Nothing was issued/)).toBeOnTheScreen();
    expect(screen.queryByText('Opening balance')).toBeNull();
    expect(screen.getByTestId('statement-download')).toBeDisabled();
    await fireEvent.press(screen.getByRole('button', { name: /Try again/i }));
    expect(await screen.findByTestId('statement-summary-EUR')).toBeOnTheScreen();
    // Too many transactions for one statement: the backend's own words.
    get.mockRejectedValueOnce(new ProviderError('validation', { reason: 'statement_too_long' }));
    await fireEvent.press(chip('All accounts'));
    expect(await screen.findByText(/too many transactions in that period/)).toBeOnTheScreen();
  });

  it('a download that fails, or a device that cannot make one, is said plainly: never "ready"', async () => {
    await renderScreen(<StatementsScreen />);
    await screen.findByTestId('statement-summary-GBP');
    output.pdf.mockResolvedValueOnce('unavailable');
    await fireEvent.press(screen.getByTestId('statement-download'));
    expect(await screen.findByText(/A PDF cannot be made on this device\. Choose Spreadsheet \(CSV\) instead/)).toBeOnTheScreen();
    expect(screen.queryByText('Statement ready')).toBeNull();
    output.pdf.mockRejectedValueOnce(new Error('the share sheet failed'));
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(screen.getByTestId('statement-problem')).toHaveTextContent(/could not|went wrong|Try again/i));
    await sleep(10);
    expect(screen.queryByText('Statement ready')).toBeNull();
    // The spreadsheet: refused by the backend (too many requests), or nowhere to save it.
    await fireEvent.press(chip('Spreadsheet (CSV)'));
    expect(screen.queryByTestId('statement-problem')).toBeNull();
    jest.spyOn(getAuthClient().statements, 'csv').mockRejectedValueOnce(new ProviderError('rate_limited'));
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(screen.getByTestId('statement-problem')).toHaveTextContent(/Too many requests/));
    expect(output.csv).not.toHaveBeenCalled();
    output.csv.mockResolvedValueOnce('unavailable');
    await fireEvent.press(screen.getByTestId('statement-download'));
    await waitFor(() => expect(screen.getByTestId('statement-problem')).toHaveTextContent(/A file cannot be saved or shared from this device/));
    expect(screen.queryByText('Spreadsheet ready')).toBeNull();
  });
});

describe('statements in the in-app demo (so the feature can be tried without a server)', () => {
  it('are made from the sample ledger by the same function the server uses: they reconcile, end at the account’s balance, name payees and senders, and keep the placeholder wording', async () => {
    const today = londonDateOf(Date.now());
    const from = lastMonth(Date.now()).from;
    const all = await getAuthClient().statements.get({ currency: 'all', from, to: today });
    const balances = await getProviderClient().listBalances();
    expect(all.map((statement) => statement.currency)).toEqual(balances.map((balance) => balance.currency).sort());
    for (const statement of all) {
      expect(() => assertReconciles(statement)).not.toThrow();
      expect(Number(statement.closingBalance)).toBeCloseTo(Number(balances.find((balance) => balance.currency === statement.currency)?.amount), 6);
      expect(statement.issuer).toEqual({ name: 'Global Connect', addressLines: ['35/37 Ludgate Hill', 'London, United Kingdom, EC4M 7JN'], phone: '+44 203 667 3000', email: 'info@globalconnect.co.uk' });
      expect(statement.disclosure).toMatch(/^\[[^\]]+\]$/);
      expect(statement.reference).toMatch(/^GC-ST-\d{8}-DEMO\d{4}$/);
    }
    const lines = all.flatMap((statement) => statement.lines);
    expect(lines.some((line) => line.type === 'payment_sent' && line.counterparty && line.reference)).toBe(true);
    expect(lines.some((line) => line.type === 'payment_received' && line.counterparty)).toBe(true);
    // The spreadsheet is the same statements.
    const csv = await getAuthClient().statements.csv({ currency: 'all', from, to: today });
    expect(csv.split('\r\n').length - 2).toBe(all.reduce((sum, statement) => sum + statement.lines.length + 3, 0));
    // The same rules for the period and the account as the server's.
    await expect(getAuthClient().statements.get({ currency: 'EUR', from: today, to: from })).rejects.toMatchObject({ reason: 'statement_period' });
    await expect(getAuthClient().statements.get({ currency: 'EUR', from, to: '2999-01-01' })).rejects.toMatchObject({ reason: 'statement_period' });
    await expect(getAuthClient().statements.get({ currency: 'NOK', from, to: today })).rejects.toMatchObject({ kind: 'not_found' });
    await useSession.getState().signOut();
    await expect(getAuthClient().statements.get({ currency: 'EUR', from, to: today })).rejects.toMatchObject({ kind: 'unauthorized' });
  });

  it('an exchange made in the demo appears on both accounts with what was sold or bought and the rate the demo showed', async () => {
    const client = getProviderClient();
    const quote = await client.createQuote({ kind: 'spot', sellCurrency: 'GBP', buyCurrency: 'EUR', amount: '5000.00', fixedSide: 'sell' });
    const booked = await client.bookConversion({ quote, idempotencyKey: 'demo-statement-exchange-1' });
    const today = londonDateOf(Date.now());
    const [gbp, eur] = [(await getAuthClient().statements.get({ currency: 'GBP', from: today, to: today }))[0], (await getAuthClient().statements.get({ currency: 'EUR', from: today, to: today }))[0]];
    const terms = { soldAmount: booked.sellAmount, soldCurrency: 'GBP', boughtAmount: booked.buyAmount, boughtCurrency: 'EUR', rate: booked.rate, rateBase: booked.rateBase, rateQuote: booked.rateQuote };
    expect(gbp?.lines.find((line) => line.type === 'exchange')).toMatchObject({ heading: 'Exchange', exchange: terms, moneyIn: null });
    expect(eur?.lines.find((line) => line.type === 'exchange')).toMatchObject({ exchange: terms, moneyOut: null });
    for (const statement of [gbp, eur]) expect(() => assertReconciles(statement as Statement)).not.toThrow();
  });
});
