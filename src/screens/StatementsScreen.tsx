import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { getAuthClient } from '@/api';
import { toProviderError } from '@/api/errors';
import type { Statement, StatementRequest } from '@/api/types';
import { AppText } from '@/components/AppText';
import { DetailRow } from '@/components/Bits';
import { Button } from '@/components/Button';
import { Card, Divider } from '@/components/Card';
import { ChipGroup } from '@/components/Controls';
import { Header } from '@/components/Header';
import { Screen } from '@/components/Screen';
import { SkeletonCard } from '@/components/Skeleton';
import { ErrorState, InlineMessage } from '@/components/StateViews';
import { TextField } from '@/components/TextField';
import { useBalances } from '@/hooks/queries';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { formatMoney } from '@/lib/money';
import { getStatementOutput } from '@/statements/output';
import { formatDate, formatPeriod, lastMonth, londonDateOf, periodProblem, thisMonth, type PeriodProblem } from '@/statements/period';
import { statementFileName } from '@/statements/template';
import { useSession } from '@/state/session';
import { showToast } from '@/state/toast';
import { spacing } from '@/theme';

type Preset = 'this' | 'last' | 'custom';
type Format = 'pdf' | 'csv';
/** The longest period the app offers. The backend has the last word. */
const MAX_MONTHS = 12;

/** "17/11/2026" (or 17-11-2026, 17.11.2026) as 2026-11-17; null if it is not a date written that way. */
export function parseTypedDate(text: string): string | null {
  const match = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s*$/.exec(text);
  return match ? `${match[3]}-${(match[2] as string).padStart(2, '0')}-${(match[1] as string).padStart(2, '0')}` : null;
}

const PROBLEMS: Record<PeriodProblem, string> = {
  from: 'Enter the first day as day/month/year, for example 17/11/2026.',
  to: 'Enter the last day as day/month/year, for example 17/12/2026.',
  order: 'The first day is after the last day.',
  future: 'The last day is in the future. A statement ends today at the latest.',
  span: `A statement covers ${MAX_MONTHS} months at most. Choose a shorter period.`,
};

function Summary({ statement }: { statement: Statement }) {
  const money = (amount: string) => formatMoney(amount, statement.currency);
  return (
    <View style={styles.block} testID={`statement-summary-${statement.currency}`}>
      <Card padded={false}>
        <DetailRow label="Opening balance" value={money(statement.openingBalance)} />
        <Divider />
        <DetailRow label="Money in" value={money(statement.moneyIn)} />
        <Divider />
        <DetailRow label="Money out" value={money(statement.moneyOut)} />
        <Divider />
        <DetailRow label="Closing balance" value={money(statement.closingBalance)} />
        <Divider />
        <DetailRow label="Transactions" value={String(statement.lines.length)} />
      </Card>
      {statement.lines.length === 0 ? (
        <AppText variant="caption" tone="muted">
          No transactions in this period. The statement shows the balance, which did not change.
        </AppText>
      ) : null}
    </View>
  );
}

/**
 * Settings → Documents → Statements. Choose an account (or all of them), a period and a format; the summary is
 * read from the statement itself, so what is previewed is what is downloaded. The PDF is made on the device from
 * that statement; the spreadsheet is made by the backend from the same one.
 */
export function StatementsScreen() {
  const balances = useBalances();
  const userId = useSession((state) => state.session?.user.id ?? '');
  const companyId = useSession((state) => state.session?.company.id ?? '');
  const [account, setAccount] = useState<string | null>(null);
  const [preset, setPreset] = useState<Preset>('this');
  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  const [format, setFormat] = useState<Format>('pdf');
  const [problem, setProblem] = useState<string | null>(null);

  const currencies = (balances.data ?? []).map((balance) => balance.currency);
  const chosen = account ?? currencies[0] ?? null;
  // "Now" is read when the screen is drawn: the presets are today's.
  const [now] = useState(() => Date.now());
  const period = preset === 'this' ? thisMonth(now) : preset === 'last' ? lastMonth(now) : { from: parseTypedDate(fromText) ?? '', to: parseTypedDate(toText) ?? '' };
  const untouched = preset === 'custom' && fromText.trim() === '' && toText.trim() === '';
  const wrong = untouched ? null : periodProblem(period.from, period.to, londonDateOf(now), MAX_MONTHS);
  const request: StatementRequest | null = chosen && !wrong && !untouched ? { currency: chosen, from: period.from, to: period.to } : null;

  const statements = useQuery({
    queryKey: ['statements', userId, companyId, request?.currency ?? '', request?.from ?? '', request?.to ?? ''],
    queryFn: () => getAuthClient().statements.get(request as StatementRequest),
    enabled: request !== null,
    // A statement of a period does not change while it is being looked at; asking again each time a pill is touched would only use up the allowance.
    staleTime: 60_000,
  });

  const output = getStatementOutput();
  const download = useSingleFlight(async () => {
    if (!request || !statements.data) return;
    setProblem(null);
    try {
      const result = format === 'pdf' ? await output.pdf(statements.data) : await output.csv(await getAuthClient().statements.csv(request), statementFileName(statements.data, 'csv'));
      if (result === 'unavailable') setProblem(format === 'pdf' ? 'A PDF cannot be made on this device. Choose Spreadsheet (CSV) instead, or use Global Connect in a web browser.' : 'A file cannot be saved or shared from this device. Use Global Connect in a web browser.');
      else showToast(format === 'pdf' ? 'Statement ready' : 'Spreadsheet ready');
    } catch (caught) {
      const providerError = toProviderError(caught);
      // Not produced: said plainly, with nothing half-made left behind.
      setProblem(providerError.kind === 'network' && !(caught instanceof Error && caught.name === 'ProviderError') ? 'The statement could not be saved or shared. Try again.' : providerError.userMessage);
    }
  });

  return (
    <Screen header={<Header title="Statements" />}>
      <View style={styles.block}>
        <AppText variant="label" tone="muted">
          Account
        </AppText>
        {balances.isPending ? (
          <SkeletonCard label="Loading accounts" height={44} />
        ) : balances.isError ? (
          <ErrorState error={balances.error} onRetry={() => void balances.refetch()} retrying={balances.isFetching} />
        ) : (
          <ChipGroup accessibilityLabel="Account" value={chosen ?? ''} onChange={setAccount} options={[...currencies.map((currency) => ({ value: currency, label: currency, accessibilityLabel: `${currency} account` })), { value: 'all', label: 'All', accessibilityLabel: 'All accounts' }]} />
        )}
      </View>

      <View style={styles.block}>
        <AppText variant="label" tone="muted">
          Period
        </AppText>
        <ChipGroup
          accessibilityLabel="Period"
          value={preset}
          onChange={setPreset}
          options={[
            { value: 'this', label: 'This month' },
            { value: 'last', label: 'Last month' },
            { value: 'custom', label: 'Custom' },
          ]}
        />
        {preset === 'custom' ? (
          <View style={styles.dates}>
            <View style={styles.date}>
              <TextField label="From" value={fromText} onChangeText={setFromText} placeholder="dd/mm/yyyy" keyboardType="numbers-and-punctuation" autoCorrect={false} maxLength={10} testID="statement-from" />
            </View>
            <View style={styles.date}>
              <TextField label="To" value={toText} onChangeText={setToText} placeholder="dd/mm/yyyy" keyboardType="numbers-and-punctuation" autoCorrect={false} maxLength={10} testID="statement-to" />
            </View>
          </View>
        ) : (
          <AppText variant="caption" tone="muted" testID="statement-period">{`${formatDate(period.from)} to ${formatDate(period.to)}`}</AppText>
        )}
        {wrong ? <InlineMessage tone="warning">{PROBLEMS[wrong]}</InlineMessage> : null}
      </View>

      <View style={styles.block} testID="statement-summary">
        {request === null ? (
          <AppText tone="muted">{untouched ? 'Enter the first and last day of the period.' : wrong ? 'Correct the period to see the statement.' : ''}</AppText>
        ) : statements.isPending ? (
          <SkeletonCard label="Loading statement" height={220} />
        ) : statements.isError ? (
          <ErrorState title="The statement could not be produced" error={statements.error} onRetry={() => void statements.refetch()} retrying={statements.isFetching} />
        ) : (
          statements.data.map((statement) => (
            <View key={statement.currency} style={styles.block}>
              {statements.data.length > 1 ? (
                <AppText variant="bodyStrong" accessibilityRole="header">{`${statement.currency} account`}</AppText>
              ) : null}
              <Summary statement={statement} />
            </View>
          ))
        )}
        {request !== null && statements.data ? (
          <AppText variant="caption" tone="muted">{`${formatPeriod(request.from, request.to)}. Days are counted in London time.`}</AppText>
        ) : null}
      </View>

      <View style={styles.block}>
        <AppText variant="label" tone="muted">
          Format
        </AppText>
        <ChipGroup
          accessibilityLabel="Format"
          value={format}
          onChange={(next) => {
            setFormat(next);
            setProblem(null);
          }}
          options={[
            { value: 'pdf', label: 'PDF' },
            { value: 'csv', label: 'Spreadsheet (CSV)' },
          ]}
        />
      </View>

      {problem ? (
        <View testID="statement-problem">
          <InlineMessage tone="danger">{problem}</InlineMessage>
        </View>
      ) : null}
      <Button label="Download statement" onPress={download.run} loading={download.busy} disabled={!statements.data || request === null} testID="statement-download" />
    </Screen>
  );
}

const styles = StyleSheet.create({
  block: { gap: spacing.sm },
  dates: { flexDirection: 'row', gap: spacing.sm },
  date: { flex: 1 },
});
