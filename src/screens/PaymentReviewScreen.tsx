import { useLocalSearchParams, useRouter } from 'expo-router';
import { Check, CircleCheck, Clock } from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { toProviderError } from '@/api/errors';
import type { ApprovalResult, ApprovalStep, PendingApproval } from '@/api/types';
import { AppText } from '@/components/AppText';
import { Avatar, DetailRow } from '@/components/Bits';
import { Button } from '@/components/Button';
import { Card, Divider } from '@/components/Card';
import { Header } from '@/components/Header';
import { QueryState } from '@/components/QueryState';
import { ResultButton, ResultCard, ResultNote, ResultRow, ResultScreen } from '@/components/result/ResultScreen';
import { RoutePanel } from '@/components/result/RoutePanel';
import { Screen } from '@/components/Screen';
import { TextField } from '@/components/TextField';
import { SkeletonCard, SkeletonList } from '@/components/Skeleton';
import { EmptyState, InlineMessage } from '@/components/StateViews';
import { outcomeCheckTiming } from '@/config/app';
import { disclosures } from '@/config/disclosures';
import { useAccountDetails, useApprovePayment, useBalances, useCancelPayment, usePendingApprovals, useRejectPayment } from '@/hooks/queries';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { confirmAction } from '@/lib/confirmAction';
import { formatDate, formatDateTime, formatRelativeDay } from '@/lib/dates';
import { compareAmounts, formatMoney } from '@/lib/money';
import { useIsOnline } from '@/lib/online';
import { paymentVisual, routeProgress, type PaymentVisual } from '@/lib/paymentVisual';
import { accountCountryCode, routeCountries, type PaymentRouteCountries } from '@/lib/route';
import { formatSortCode } from '@/lib/validation';
import { spacing, useColors } from '@/theme';

import { describeBeneficiaryAccount, listNames, maskAccountIdentifier } from './shared';

/** What every outcome carries for the result screen: the reference, the route's two ends (null: no route is shown) and how many approvals the payment needs, when that is known. */
interface OutcomeFacts {
  amount: string;
  payee: string;
  reference?: string;
  countries?: PaymentRouteCountries | null;
  approvalsRequired?: number | null;
}
export type ReviewOutcome =
  | ({ kind: 'approved'; result: ApprovalResult } & OutcomeFacts)
  | ({ kind: 'rejected' } & OutcomeFacts)
  | ({ kind: 'cancelled' } & OutcomeFacts)
  /** We could not read the answer, and the payment has since left the pending list. We do not know why. */
  | ({ kind: 'no_longer_pending'; attempted: Decision } & OutcomeFacts);

/**
 * Which picture an outcome of the review screen gets (lib/paymentVisual.ts). An approval is a tick ONLY when the
 * backend says the payment is now with the provider; one that still needs approvals is the clock; an answer we
 * could not read is the ring; a rejection or a cancellation is the plain stop mark.
 */
export function reviewOutcomeVisual(outcome: ReviewOutcome): PaymentVisual {
  if (outcome.kind === 'rejected' || outcome.kind === 'cancelled') return { kind: 'stopped', sent: false };
  if (outcome.kind === 'no_longer_pending') return { kind: 'checking', sent: false };
  if (outcome.result.approvalsRemaining > 0) return { kind: 'waiting', sent: false };
  return paymentVisual({ status: outcome.result.status });
}

type Decision = 'approve' | 'reject' | 'cancel';
/** The server's own limit. */
const REJECT_REASON_MAX = 200;

/** Everything an approver is agreeing to. If any of it changes, the approval must be looked at again. */
export function approvalSignature(approval: PendingApproval): string {
  const { payment, beneficiary } = approval;
  return JSON.stringify([
    payment.amount,
    payment.currency,
    payment.reference,
    payment.status,
    payment.beneficiaryId,
    approval.approvalsRemaining,
    beneficiary
      ? [beneficiary.name, beneficiary.bankCountry, beneficiary.iban, beneficiary.accountNumber, beneficiary.sortCode, beneficiary.bic, beneficiary.routingNumber]
      : null,
  ]);
}

/** Truthful wording when the payment is simply gone from the pending list after an unread answer. */
export function noLongerPendingCopy(attempted: Decision): { title: string; body: string } {
  return {
    title: 'No longer waiting for approval',
    body:
      attempted === 'approve'
        ? 'We did not get a clear answer to your approval. This payment is no longer waiting, which may be because of your approval or because someone else approved or rejected it. Check Payments for its status.'
        : attempted === 'cancel'
          ? 'We did not get a clear answer when you cancelled. This payment is no longer waiting, which may be because it was cancelled or because someone else approved or rejected it. Do not assume it was cancelled: check Payments for its status.'
          : 'We did not get a clear answer to your rejection. This payment is no longer waiting, which may be because of your rejection or because someone else approved or rejected it. Do not assume it was cancelled: check Payments for its status.',
  };
}

/** What to say after an approval, from what the backend reported. "Approved" alone is not enough. */
export function approvalOutcomeCopy(result: ApprovalResult): { title: string; body: string; tone: 'positive' | 'warning' | 'danger' } {
  if (result.approvalsRemaining > 0 || result.status === 'awaiting_approval') {
    const count = Math.max(1, result.approvalsRemaining);
    return {
      title: 'Approval recorded',
      body: `Your approval is saved. ${count} more ${count === 1 ? 'approval is' : 'approvals are'} needed before this payment is sent.`,
      tone: 'warning',
    };
  }
  if (result.status === 'failed' || result.status === 'cancelled') {
    return { title: 'Payment not sent', body: 'Your approval was recorded but the payment was not sent. Check Payments for its status.', tone: 'danger' };
  }
  if (result.status === 'unknown') {
    return { title: 'Approval recorded', body: 'We could not confirm what happens next. Check Payments for the status of this payment.', tone: 'warning' };
  }
  return { title: 'Approved', body: 'The payment is released and is now being processed.', tone: 'positive' };
}

function routeLabel(route: PendingApproval['payment']['route']): string {
  if (route === 'local') return 'Local transfer';
  if (route === 'swift') return 'SWIFT';
  return disclosures.paymentRoute;
}

function StepRow({ step }: { step: ApprovalStep }) {
  const colors = useColors();
  const done = step.status === 'done';
  const status = done ? 'Done' : step.status === 'waiting_for_you' ? 'Your turn' : 'Waiting';
  const when = step.at ? `, ${formatRelativeDay(step.at).toLowerCase()}` : '';
  return (
    <View style={styles.step} accessible accessibilityLabel={`${step.label}${when}. ${status}`}>
      {done ? <CircleCheck color={colors.positive} size={22} /> : <Clock color={colors.warningAccent} size={22} />}
      <View style={styles.grow}>
        <AppText variant="bodyStrong">{`${step.label}${when}`}</AppText>
        <AppText variant="caption" tone={done ? 'positive' : 'warning'}>
          {status}
        </AppText>
      </View>
    </View>
  );
}

function Review({ approval, onOutcome }: { approval: PendingApproval; onOutcome: (outcome: ReviewOutcome) => void }) {
  const colors = useColors();
  const { payment, beneficiary } = approval;
  const balances = useBalances();
  const approvals = usePendingApprovals();
  const approve = useApprovePayment();
  const reject = useRejectPayment();
  const cancel = useCancelPayment();
  /** Set when Global Connect is holding this payment: who made it, who may act on it, until when. */
  const hold = payment.held;
  /** Its creator, and anyone who has already approved it, is not asked to approve it. */
  const mayDecide = hold ? hold.canApprove : true;
  const online = useIsOnline();
  const [error, setError] = useState<string | null>(null);
  /** Optional, in the approver's own words. The person who created the payment is shown it. */
  const [rejectReason, setRejectReason] = useState('');
  /** Set after an action whose outcome we could not establish. Nothing more is allowed until it is resolved. */
  const [unresolved, setUnresolved] = useState<{ kind: Decision; startedAt: number } | null>(null);
  const windowSeconds = Math.round(outcomeCheckTiming.windowMs / 1000);
  const { refetch } = approvals;

  const amount = formatMoney(payment.amount, payment.currency);
  const payee = payment.beneficiaryName ?? 'Unknown payee';
  const balance = balances.data?.find((item) => item.currency === payment.currency);
  const available = balances.data ? (balance?.amount ?? '0') : null;
  const insufficient = available !== null && compareAmounts(payment.amount, available) > 0;
  const accountLine = beneficiary ? describeBeneficiaryAccount(beneficiary) : null;
  // For the route shown with the result: where the account it is paid from is held, and the payee's country.
  const accountDetails = useAccountDetails(payment.currency);
  const fromCountry = accountCountryCode(accountDetails.data);
  const toCountry = beneficiary?.bankCountry ?? null;
  const approvalsRequired = hold ? hold.approvalsRequired : null;
  const facts = useMemo(
    () => ({ amount, payee, reference: payment.reference, countries: routeCountries(fromCountry, toCountry), approvalsRequired }),
    [amount, payee, payment.reference, fromCountry, toCountry, approvalsRequired],
  );

  /**
   * After an answer we could not read, ask the backend what is true, and keep
   * asking for the whole processing window. One early look proves nothing: the
   * request may still be on its way. Approve and reject take no idempotency key
   * (the provider's endpoints do not accept one); they are safe to repeat because
   * a payment that is no longer waiting cannot be approved or rejected again.
   */
  const checkOutcome = useCallback(
    async (pending: { kind: Decision; startedAt: number }) => {
      const fresh = await refetch();
      if (fresh.isError || !fresh.data) return; // Could not ask. Stay blocked and ask again.
      const current = fresh.data.find((item) => item.payment.id === payment.id);
      if (!current) {
        // Gone from the pending list. That does not say WHO did WHAT, so the outcome does not claim it.
        setUnresolved(null);
        onOutcome({ kind: 'no_longer_pending', attempted: pending.kind, ...facts });
      } else if (pending.kind === 'approve' && current.approvalsRemaining < approval.approvalsRemaining) {
        setUnresolved(null);
        onOutcome({ kind: 'approved', ...facts, result: { status: 'awaiting_approval', approvalsRemaining: current.approvalsRemaining } });
      } else if (Date.now() - pending.startedAt >= outcomeCheckTiming.windowMs) {
        setUnresolved(null);
        setError(`We kept checking for ${windowSeconds} seconds and this payment is still waiting for approval. Look at it again before you retry.`);
      }
    },
    [refetch, payment.id, approval.approvalsRemaining, facts, onOutcome, windowSeconds],
  );

  useEffect(() => {
    if (!unresolved) return;
    // Look at once (on the next tick), then at intervals for the rest of the window.
    const first = setTimeout(() => void checkOutcome(unresolved), 0);
    const timer = setInterval(() => void checkOutcome(unresolved), outcomeCheckTiming.intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [unresolved, checkOutcome]);

  // One lock for both buttons: approving and rejecting can never overlap.
  const action = useSingleFlight(async (kind: Decision) => {
    if (unresolved) return;
    setError(null);

    // Act on what is true NOW, not on the copy this screen loaded earlier.
    const fresh = await refetch();
    if (fresh.isError || !fresh.data) {
      setError('We could not check that this payment is still up to date. Try again.');
      return;
    }
    const current = fresh.data.find((item) => item.payment.id === payment.id);
    if (!current) {
      setError('This payment no longer needs approval.');
      return;
    }
    if (approvalSignature(current) !== approvalSignature(approval)) {
      setError('This payment changed after you opened it. Check the details shown now, then confirm again.');
      return;
    }

    const details = `${amount} to ${payee}${accountLine ? `, ${accountLine}` : ''}. Reference ${payment.reference}.`;
    const confirmed =
      kind === 'approve'
        ? await confirmAction({
            title: 'Approve this payment?',
            message: details,
            confirmLabel: 'Approve payment',
            stepUp: { action: 'payment.approve', payload: { paymentId: payment.id } },
          })
        : kind === 'cancel'
          ? await confirmAction({
              title: 'Cancel this payment?',
              message: `${details} It will not be sent. This cannot be undone.`,
              confirmLabel: 'Cancel payment',
              cancelLabel: 'Keep payment',
              tone: 'danger',
              stepUp: { action: 'payment.cancel', payload: { paymentId: payment.id } },
            })
          : await confirmAction({
            title: 'Reject this payment?',
            message: `${details} It will be cancelled. This cannot be undone.`,
            confirmLabel: 'Reject payment',
            cancelLabel: 'Keep payment',
            tone: 'danger',
            stepUp: { action: 'payment.reject', payload: { paymentId: payment.id } },
          });
    if (!confirmed) return;
    const startedAt = Date.now();
    try {
      if (kind === 'approve') {
        onOutcome({ kind: 'approved', ...facts, result: await approve.mutateAsync(payment.id) });
      } else if (kind === 'cancel') {
        await cancel.mutateAsync(payment.id);
        onOutcome({ kind: 'cancelled', ...facts });
      } else {
        await reject.mutateAsync({ paymentId: payment.id, reason: hold ? rejectReason.trim() || undefined : undefined });
        onOutcome({ kind: 'rejected', ...facts });
      }
    } catch (caught) {
      const providerError = toProviderError(caught);
      if (providerError.outcomeUnknown) {
        setError(`We did not get an answer, so we are checking whether that went through. This can take up to ${windowSeconds} seconds. Do not try again.`);
        const pending = { kind, startedAt };
        setUnresolved(pending);
        // Look once straight away, from here rather than from an effect: the list refresh that
        // follows a mutation can take this part of the screen away before an effect would run.
        await checkOutcome(pending);
        return;
      }
      setError(
        providerError.kind === 'insufficient_funds'
          ? `There is not enough ${payment.currency} to send this payment.`
          : providerError.reason
            ? providerError.userMessage
            : providerError.kind === 'not_found' || providerError.kind === 'validation'
              ? 'This payment has changed and can no longer be actioned here. Go back and refresh.'
            : providerError.userMessage,
      );
    }
  });

  const recheck = useSingleFlight(async () => {
    if (unresolved) await checkOutcome(unresolved);
  });

  const remaining = approval.approvalsRemaining;
  const canApprove = mayDecide && beneficiary !== null && !insufficient && online && !unresolved;

  return (
    <>
      <Card style={styles.center}>
        <AppText tone="muted">You send</AppText>
        <AppText variant="amountLarge" adjustsFontSizeToFit numberOfLines={1} testID="review-amount">
          {amount}
        </AppText>
        {available !== null ? (
          <AppText variant="caption" tone="muted">
            {`From ${payment.currency} balance, ${formatMoney(available, payment.currency)} available`}
          </AppText>
        ) : null}
      </Card>

      <Card padded={false}>
        <View style={styles.payee}>
          <Avatar name={payee} />
          <View style={styles.grow}>
            <AppText variant="caption" tone="muted">
              To
            </AppText>
            <AppText variant="bodyStrong">{payee}</AppText>
          </View>
        </View>
        {/* The approver must be able to see WHERE the money is going, not just a name. */}
        {beneficiary ? (
          <>
            <Divider />
            <DetailRow label="Bank country" value={beneficiary.bankCountry} />
            {beneficiary.iban ? (
              <>
                <Divider />
                <DetailRow label="IBAN" value={maskAccountIdentifier(beneficiary.iban) ?? ''} />
              </>
            ) : null}
            {beneficiary.accountNumber ? (
              <>
                <Divider />
                <DetailRow label="Account number" value={maskAccountIdentifier(beneficiary.accountNumber) ?? ''} />
              </>
            ) : null}
            {beneficiary.sortCode ? (
              <>
                <Divider />
                <DetailRow label="Sort code" value={formatSortCode(beneficiary.sortCode)} />
              </>
            ) : null}
            {beneficiary.routingNumber ? (
              <>
                <Divider />
                <DetailRow label="Routing number" value={beneficiary.routingNumber} />
              </>
            ) : null}
            {beneficiary.bic ? (
              <>
                <Divider />
                <DetailRow label="BIC" value={beneficiary.bic} />
              </>
            ) : null}
          </>
        ) : null}
        <Divider />
        <DetailRow label="Reference" value={payment.reference} />
        <Divider />
        <DetailRow label="Route" value={routeLabel(payment.route)} />
        <Divider />
        <DetailRow label="Fee" value={payment.fee ? formatMoney(payment.fee.amount, payment.fee.currency) : disclosures.fee} />
        <Divider />
        <DetailRow label="Arrives" value={payment.estimatedArrival ? formatDate(payment.estimatedArrival) : disclosures.deliveryEstimate} />
      </Card>

      {hold ? (
        <Card style={{ gap: spacing.sm }}>
          <AppText variant="title" accessibilityRole="header">
            {hold.createdByYou ? 'Waiting for approval' : `Created by ${hold.createdBy}`}
          </AppText>
          <AppText>Global Connect is holding this payment. It has not been sent, and no money has been set aside for it.</AppText>
          <AppText>
            {hold.createdByYou
              ? hold.approvers.length > 0
                ? `You created it, so someone else has to approve it: ${listNames(hold.approvers)} can.`
                : 'You created it, so someone else has to approve it, and nobody else on this account can approve payments yet. Ask Global Connect to add an approver.'
              : mayDecide
                ? 'Check where the money is going before you approve.'
                : hold.approvers.length > 0
                  ? `It is waiting for ${listNames(hold.approvers)}.`
                  : 'Nobody else on this account can approve it yet. Ask Global Connect to add an approver.'}
          </AppText>
          <AppText tone="muted">{`If it is not approved by ${formatDateTime(hold.expiresAt)} it expires and is not sent.`}</AppText>
        </Card>
      ) : approval.external ? (
        <InlineMessage tone="info">This payment was already waiting before Global Connect started holding payments for approval. It is not held by Global Connect, and it cannot be cancelled here.</InlineMessage>
      ) : null}

      <Card style={{ gap: spacing.md }}>
        <AppText variant="title" accessibilityRole="header">
          {`Approval, ${remaining} more needed`}
        </AppText>
        {approval.steps.map((step, index) => (
          <StepRow key={`${step.label}-${index}`} step={step} />
        ))}
      </Card>

      {mayDecide && beneficiary === null ? (
        <InlineMessage tone="danger">
          We could not load this payee&apos;s bank details, so this payment cannot be approved here. You can still reject it.
        </InlineMessage>
      ) : null}
      {insufficient ? (
        <InlineMessage tone="warning">{`There is not enough ${payment.currency} to send this payment. Add or convert funds first.`}</InlineMessage>
      ) : null}
      {error ? <InlineMessage tone="danger">{error}</InlineMessage> : null}

      {unresolved ? (
        <Button label="Check again" onPress={recheck.run} loading={recheck.busy} disabled={!online} testID="review-recheck" />
      ) : (
        <View style={{ gap: spacing.sm }}>
          {/* Its creator is never offered Approve: the server would refuse, and offering it would mislead. */}
          {mayDecide ? (
            <>
              <Button
                label="Approve payment"
                icon={<Check color={canApprove ? colors.textOnDark : colors.disabledText} size={22} />}
                onPress={() => action.run('approve')}
                loading={action.busy}
                disabled={!canApprove}
                testID="approve-button"
              />
              {hold ? (
                <TextField
                  label="Reason for rejecting (optional)"
                  hint={`${hold.createdBy} will be shown this if you reject the payment.`}
                  value={rejectReason}
                  // No line breaks or other control characters: the server refuses them.
                  onChangeText={(text) => setRejectReason(text.replace(/[\u0000-\u001f\u007f]/g, ' '))}
                  maxLength={REJECT_REASON_MAX}
                  editable={!action.busy}
                  testID="reject-reason"
                />
              ) : null}
              <Button label="Reject payment" variant="danger" onPress={() => action.run('reject')} disabled={action.busy || !online} testID="reject-button" />
            </>
          ) : null}
          {hold?.canCancel ? (
            <Button label="Cancel payment" variant="danger" onPress={() => action.run('cancel')} loading={!mayDecide && action.busy} disabled={action.busy || !online} testID="cancel-button" />
          ) : null}
        </View>
      )}
    </>
  );
}

export function PaymentReviewScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const approvals = usePendingApprovals();
  const [outcome, setOutcome] = useState<ReviewOutcome | null>(null);

  const done = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/payments');
  };

  if (outcome) {
    const copy =
      outcome.kind === 'approved'
        ? approvalOutcomeCopy(outcome.result)
        : outcome.kind === 'no_longer_pending'
          ? { ...noLongerPendingCopy(outcome.attempted), tone: 'warning' as const }
          : outcome.kind === 'cancelled'
            ? { title: 'Cancelled', body: 'The payment was cancelled before it was sent. No money has left your account.', tone: 'positive' as const }
            : { title: 'Rejected', body: 'The payment was cancelled. No money has left your account.', tone: 'positive' as const };
    const visual = reviewOutcomeVisual(outcome);
    const progress = routeProgress(visual);
    // "n of m approvals", when the payment says how many it needs.
    const required = outcome.approvalsRequired ?? null;
    const remaining = outcome.kind === 'approved' ? outcome.result.approvalsRemaining : 0;
    const approvals = visual.kind === 'waiting' && required !== null && required >= remaining ? { done: required - remaining, required } : null;
    const label =
      visual.kind === 'tick'
        ? visual.sent
          ? 'Sent'
          : 'On its way'
        : visual.kind === 'checking'
          ? 'Checking'
          : approvals
            ? `${approvals.done} of ${approvals.required} ${approvals.required === 1 ? 'approval' : 'approvals'}`
            : `${Math.max(1, remaining)} more needed`;
    return (
      <ResultScreen
        kind={visual.kind}
        title={copy.title}
        titleTestID="review-outcome-title"
        amount={outcome.amount}
        caption={`to ${outcome.payee}`}
        onClose={done}
        testID="review-outcome"
        footer={
          <>
            <ResultButton label="Done" onPress={done} testID="review-outcome-done" />
            <ResultButton label="View payments" variant="link" onPress={() => router.replace('/payments')} />
          </>
        }
      >
        {progress ? <RoutePanel countries={outcome.countries ?? null} progress={progress} label={label} /> : null}
        {outcome.reference || approvals ? (
          <ResultCard>
            {outcome.reference ? <ResultRow first label="Reference" value={outcome.reference} /> : null}
            {approvals ? <ResultRow first={!outcome.reference} label="Approvals" value={`${approvals.done} of ${approvals.required}`} /> : null}
          </ResultCard>
        ) : null}
        <ResultNote strong testID="review-outcome-body">
          {copy.body}
        </ResultNote>
        {visual.kind === 'waiting' ? <ResultNote>Nothing has left your account yet.</ResultNote> : null}
        {visual.kind === 'checking' && outcome.kind === 'approved' ? <ResultNote>Please do not send this payment again.</ResultNote> : null}
      </ResultScreen>
    );
  }

  return (
    <Screen header={<Header title="Review payment" />}>
      <QueryState
        query={approvals}
        skeleton={
          <View style={{ gap: spacing.lg }}>
            <SkeletonCard label="Loading payment" />
            <SkeletonList rows={4} label="Loading payment details" />
          </View>
        }
      >
        {(data) => {
          const approval = data.find((item) => item.payment.id === id);
          if (!approval) {
            return (
              <EmptyState
                title="Nothing to approve here"
                body="This payment has already been approved or rejected."
                action={{ label: 'Back to payments', onPress: done }}
              />
            );
          }
          return <Review approval={approval} onOutcome={setOutcome} />;
        }}
      </QueryState>
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.xl },
  payee: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.lg },
  grow: { flex: 1, minWidth: 0 },
  step: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
});
