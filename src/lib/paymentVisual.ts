import type { Payment } from '@/api/types';

/**
 * WHAT A PAYMENT'S RESULT LOOKS LIKE. Exactly four pictures, chosen from the state the backend reported and from
 * nothing else:
 *
 *   tick      the payment is with the payment provider: `sent`, or `processing` (accepted and being processed).
 *             The WORD "sent", and the route's arrival dot, are for `sent` only (`sent` below).
 *   waiting   an amber clock: it is waiting for approval. Nothing has left the account.
 *   checking  a turning ring: we do not know yet whether it was made. Do not send it again.
 *   stopped   a plain mark, no celebration: failed, cancelled, rejected, expired, the payee changed, or it was
 *             made otherwise than approved.
 *
 * A payment Global Connect is holding says more exactly what became of it (`held.state`), so that is looked at
 * first. Anything this function does not recognise is `checking`: never a tick.
 */
export type PaymentVisualKind = 'tick' | 'waiting' | 'checking' | 'stopped';

export interface PaymentVisual {
  kind: PaymentVisualKind;
  /** True only for a payment the backend reports as SENT. Only then may the word "sent" or the arrival dot be shown. */
  sent: boolean;
}

export function paymentVisual(payment: Pick<Payment, 'status'> & { held?: Pick<NonNullable<Payment['held']>, 'state'> }): PaymentVisual {
  const hold = payment.held?.state;
  if (hold === 'awaiting_approval') return { kind: 'waiting', sent: false };
  if (hold === 'checking') return { kind: 'checking', sent: false };
  if (hold === 'rejected' || hold === 'cancelled' || hold === 'expired' || hold === 'payee_changed' || hold === 'failed' || hold === 'mismatch') return { kind: 'stopped', sent: false };
  // Not held, or held and approved (`sending`): what the backend says its status is.
  switch (payment.status) {
    case 'sent':
      return { kind: 'tick', sent: true };
    case 'processing':
      return { kind: 'tick', sent: false };
    case 'awaiting_approval':
      return { kind: 'waiting', sent: false };
    case 'failed':
    case 'cancelled':
      return { kind: 'stopped', sent: false };
    default:
      return { kind: 'checking', sent: false };
  }
}

/** How far along its route a payment is drawn: all the way and arrived, all the way, part of the way, or not set off. */
export type RouteProgress = 'arrived' | 'travelling' | 'partway' | 'not_started';

/** Null: no route is drawn for this picture (a payment that was stopped went nowhere). */
export function routeProgress(visual: PaymentVisual): RouteProgress | null {
  if (visual.kind === 'tick') return visual.sent ? 'arrived' : 'travelling';
  if (visual.kind === 'checking') return 'partway';
  if (visual.kind === 'waiting') return 'not_started';
  return null;
}
