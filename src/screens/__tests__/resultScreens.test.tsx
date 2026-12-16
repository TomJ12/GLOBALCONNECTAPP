import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';

import { getProviderClient } from '@/api';
import type { ApprovalResult, PaymentHold, PaymentHoldState, PaymentStatus } from '@/api/types';
import { motion } from '@/lib/motion';
import type { PaymentVisualKind } from '@/lib/paymentVisual';
import { NewPaymentScreen } from '@/screens/NewPaymentScreen';
import { reviewOutcomeVisual } from '@/screens/PaymentReviewScreen';
import { useSession } from '@/state/session';
import { installMockBackend, renderScreen, setOutcomeTiming, signIn, sleep } from '@/test/utils';

const KINDS: PaymentVisualKind[] = ['tick', 'waiting', 'checking', 'stopped'];
const HARBOUR = /Harbour Print Ltd/; // a UK payee, paid from a UK account
const MERIDIAN = /Meridian Logistics GmbH/; // a payee in Germany

async function toReview(amount: string, reference: string, payee: RegExp): Promise<void> {
  await fireEvent.press(await screen.findByRole('button', { name: payee }));
  await fireEvent.changeText(screen.getByTestId('payment-amount'), amount);
  await fireEvent.changeText(screen.getByTestId('payment-reference'), reference);
  await fireEvent.press(screen.getByRole('button', { name: 'Continue' }));
}
async function sendAndConfirm(): Promise<void> {
  await fireEvent.press(screen.getByTestId('send-payment'));
  await fireEvent.press(await screen.findByTestId('confirm-dialog-confirm'));
}
const hold = (state: PaymentHoldState): PaymentHold => ({
  state,
  createdBy: 'You',
  createdByYou: true,
  approvalsRequired: 2,
  approvals: [{ by: 'Dana Reid', at: '2026-11-11T10:00:00.000Z' }],
  expiresAt: '2026-11-13T10:00:00.000Z',
  canApprove: false,
  canCancel: true,
  approvers: ['Amira Shah', 'Ben Okoro'],
});
/** The payment is created for real by the demo backend; what it REPORTS back is replaced, as each backend state would. */
function backendReports(status: PaymentStatus, state?: PaymentHoldState): void {
  const client = getProviderClient();
  const real = client.createPayment.bind(client);
  jest.spyOn(client, 'createPayment').mockImplementationOnce(async (input) => ({ ...(await real(input)), status, ...(state ? { held: hold(state) } : {}) }));
}
const shownBadges = () => KINDS.filter((kind) => screen.queryByTestId(`result-badge-${kind}`) !== null);

describe('the result of a payment: one picture per real state', () => {
  beforeEach(async () => {
    const mock = installMockBackend();
    useSession.setState({ session: null, signedOutReason: null });
    await signIn(mock.client);
    await AsyncStorage.clear();
    setOutcomeTiming(700, 100);
  });

  // [what the backend reported, the picture, the title (the app's existing wording), the word on the route (null: no route is drawn)]
  const STATES: [PaymentStatus, PaymentHoldState | undefined, PaymentVisualKind, string, string | null][] = [
    ['sent', undefined, 'tick', 'Payment sent', 'SENT'],
    ['processing', undefined, 'tick', 'Payment on its way', 'ON ITS WAY'],
    ['processing', 'sending', 'tick', 'Payment on its way', 'ON ITS WAY'],
    ['awaiting_approval', undefined, 'waiting', 'Not sent yet', 'NOT SENT YET'],
    ['awaiting_approval', 'awaiting_approval', 'waiting', 'Not sent yet', '1 OF 2 APPROVALS'],
    ['unknown', undefined, 'checking', 'Status not confirmed', 'CHECKING'],
    ['unknown', 'checking', 'checking', 'Status not confirmed', 'CHECKING'],
    ['failed', undefined, 'stopped', 'Payment failed', null],
    ['failed', 'failed', 'stopped', 'Payment failed', null],
    ['cancelled', undefined, 'stopped', 'Payment cancelled', null],
    ['cancelled', 'rejected', 'stopped', 'Payment cancelled', null],
    ['cancelled', 'cancelled', 'stopped', 'Payment cancelled', null],
    ['cancelled', 'expired', 'stopped', 'Payment cancelled', null],
    ['cancelled', 'payee_changed', 'stopped', 'Payment cancelled', null],
    // Made, but not as approved: NOT a tick, whatever its status says.
    ['processing', 'mismatch', 'stopped', 'Payment on its way', null],
    ['sent', 'mismatch', 'stopped', 'Payment sent', null],
  ];

  it.each(STATES)('reported as %s (held: %s): the %s picture', async (status, state, kind, title, routeWord) => {
    backendReports(status, state);
    await renderScreen(<NewPaymentScreen />);
    await toReview('100', 'ML-1', MERIDIAN);
    await sendAndConfirm();
    expect(await screen.findByTestId('payment-outcome-title')).toHaveTextContent(title);
    // Exactly one picture, and it is the one for this state.
    expect(shownBadges()).toEqual([kind]);
    // THE TICK only for a payment that is with the provider and that nothing contradicts.
    const tick = (status === 'sent' || status === 'processing') && (state === undefined || state === 'sending');
    expect(screen.queryByTestId('result-badge-tick') !== null).toBe(tick);
    // The route, and the word on it. "SENT" and the arrival dot only for a payment that was sent.
    if (routeWord === null) expect(screen.queryByTestId('route-panel')).not.toBeOnTheScreen();
    else {
      expect(screen.getByTestId('route-label')).toHaveTextContent(routeWord);
      expect(screen.getByText('United Kingdom')).toBeOnTheScreen();
      expect(screen.getByText('Germany')).toBeOnTheScreen();
    }
    const sent = status === 'sent' && tick;
    expect(screen.queryByTestId('route-arrived') !== null).toBe(sent);
    expect(screen.queryByText('SENT') !== null).toBe(sent);
    // What goes with each picture.
    expect(screen.queryByText('Nothing has left your account yet.') !== null).toBe(kind === 'waiting');
    expect(screen.queryByText('Please do not send this payment again.') !== null).toBe(kind === 'checking');
    expect(screen.queryByTestId('payment-outcome-approvals') !== null).toBe(state === 'awaiting_approval');
    if (state === 'awaiting_approval') expect(screen.getByTestId('payment-outcome-approvals')).toHaveTextContent(/1 of 2/);
    // No delivery promise for anything that has not gone, and a bracketed placeholder (never a time) for what has.
    expect(screen.queryByText('[DELIVERY ESTIMATE]') !== null).toBe(kind === 'tick');
    expect(screen.getByTestId('payment-outcome-amount')).toHaveTextContent('€100.00');
    expect(screen.getByRole('button', { name: 'Done' })).toBeOnTheScreen();
  });

  it('NO ROUTE when both ends are the same country, or when the account’s country is not known: the panel is not there at all', async () => {
    // A UK payee paid from a UK account.
    backendReports('sent');
    const first = await renderScreen(<NewPaymentScreen />);
    await toReview('100', 'HP-1', HARBOUR);
    await sendAndConfirm();
    expect(await screen.findByTestId('payment-outcome-title')).toHaveTextContent('Payment sent');
    expect(shownBadges()).toEqual(['tick']);
    expect(screen.queryByTestId('route-panel')).not.toBeOnTheScreen();
    expect(screen.queryByText('FROM')).not.toBeOnTheScreen();
    first.queryClient.clear();
    await screen.unmount();

    // A payee in Germany, but the account's details do not say where it is held.
    const client = getProviderClient();
    const details = client.getAccountDetails.bind(client);
    jest.spyOn(client, 'getAccountDetails').mockImplementation(async (currency) => ({ ...(await details(currency)), iban: null, sortCode: null, accountNumber: null }));
    backendReports('sent');
    await renderScreen(<NewPaymentScreen />);
    await toReview('100', 'ML-1', MERIDIAN);
    await sendAndConfirm();
    expect(await screen.findByTestId('payment-outcome-title')).toHaveTextContent('Payment sent');
    expect(screen.queryByTestId('route-panel')).not.toBeOnTheScreen();
    expect(screen.queryByText('Germany')).not.toBeOnTheScreen();
  });

  it('HOLD TO SEND on the review screen: the full hold opens the SAME confirmation as before (nothing is sent until it is confirmed); an early release opens nothing', async () => {
    const createSpy = jest.spyOn(getProviderClient(), 'createPayment');
    await renderScreen(<NewPaymentScreen />);
    await toReview('250', 'HP-9001', HARBOUR);
    expect(await screen.findByText('Hold to send')).toBeOnTheScreen();
    const button = screen.getByTestId('send-payment');
    // Let go early.
    await fireEvent(button, 'pressIn', { nativeEvent: {} });
    await act(async () => sleep(motion.holdFill / 3));
    await fireEvent(button, 'pressOut', { nativeEvent: {} });
    await fireEvent.press(button);
    await act(async () => sleep(motion.holdFill));
    expect(screen.queryByTestId('confirm-dialog-confirm')).not.toBeOnTheScreen();
    // Held to the end.
    await fireEvent(button, 'pressIn', { nativeEvent: {} });
    expect(await screen.findByText('£250.00 to Harbour Print Ltd, GBP account ending 0000. Reference HP-9001.', undefined, { timeout: 3000 })).toBeOnTheScreen();
    expect(createSpy).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('confirm-dialog-confirm'));
    expect(await screen.findByTestId('payment-outcome-title')).toHaveTextContent('Payment on its way');
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a screen reader', 'isScreenReaderEnabled'],
    ['reduce-motion', 'isReduceMotionEnabled'],
  ] as const)('with %s on, the review screen has an ordinary "Send payment" button', async (_name, setting) => {
    jest.spyOn(AccessibilityInfo, setting).mockResolvedValue(true);
    await renderScreen(<NewPaymentScreen />);
    await toReview('250', 'HP-9001', HARBOUR);
    await waitFor(() => expect(screen.queryByText('Hold to send')).not.toBeOnTheScreen());
    expect(screen.getByText('Send payment')).toBeOnTheScreen();
    expect(screen.queryByText('Press and hold the button for one second')).not.toBeOnTheScreen();
    await fireEvent.press(screen.getByRole('button', { name: 'Send payment' }));
    expect(await screen.findByTestId('confirm-dialog-confirm')).toBeOnTheScreen();
    // (Closed again: the dialog belongs to the app, not to this screen.)
    await fireEvent.press(screen.getByTestId('confirm-dialog-cancel'));
  });
});

describe('the result of approving, rejecting or cancelling a payment', () => {
  const facts = { amount: '£100.00', payee: 'Harbour Print Ltd' };
  const approved = (result: ApprovalResult) => reviewOutcomeVisual({ kind: 'approved', result, ...facts });

  it('an approval is a tick ONLY when the payment is now with the provider; "sent" only when it was sent', () => {
    expect(approved({ status: 'sent', approvalsRemaining: 0 })).toEqual({ kind: 'tick', sent: true });
    expect(approved({ status: 'processing', approvalsRemaining: 0 })).toEqual({ kind: 'tick', sent: false });
    // More approvals are needed: the clock, whatever else is said.
    for (const status of ['awaiting_approval', 'processing', 'sent', 'unknown'] as const) expect(approved({ status, approvalsRemaining: 1 })).toEqual({ kind: 'waiting', sent: false });
    expect(approved({ status: 'awaiting_approval', approvalsRemaining: 0 })).toEqual({ kind: 'waiting', sent: false });
    expect(approved({ status: 'unknown', approvalsRemaining: 0 })).toEqual({ kind: 'checking', sent: false });
    expect(approved({ status: 'failed', approvalsRemaining: 0 })).toEqual({ kind: 'stopped', sent: false });
    expect(approved({ status: 'cancelled', approvalsRemaining: 0 })).toEqual({ kind: 'stopped', sent: false });
  });

  it('a rejection and a cancellation are the plain stop mark; an answer we could not read is the ring', () => {
    expect(reviewOutcomeVisual({ kind: 'rejected', ...facts })).toEqual({ kind: 'stopped', sent: false });
    expect(reviewOutcomeVisual({ kind: 'cancelled', ...facts })).toEqual({ kind: 'stopped', sent: false });
    for (const attempted of ['approve', 'reject', 'cancel'] as const) expect(reviewOutcomeVisual({ kind: 'no_longer_pending', attempted, ...facts })).toEqual({ kind: 'checking', sent: false });
  });
});
