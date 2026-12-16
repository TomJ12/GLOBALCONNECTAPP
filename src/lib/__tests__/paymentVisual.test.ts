import type { PaymentHoldState, PaymentStatus } from '@/api/types';
import { paymentVisual, routeProgress, type PaymentVisualKind } from '@/lib/paymentVisual';

const STATUSES: PaymentStatus[] = ['awaiting_approval', 'processing', 'sent', 'failed', 'cancelled', 'unknown'];
const HOLDS: PaymentHoldState[] = ['awaiting_approval', 'sending', 'rejected', 'cancelled', 'expired', 'payee_changed', 'failed', 'mismatch', 'checking'];

describe('what a payment result looks like, from the state the backend reported', () => {
  it('a payment that is not held: one picture per status', () => {
    const expected: Record<PaymentStatus, PaymentVisualKind> = {
      sent: 'tick',
      processing: 'tick',
      awaiting_approval: 'waiting',
      unknown: 'checking',
      failed: 'stopped',
      cancelled: 'stopped',
    };
    for (const status of STATUSES) expect([status, paymentVisual({ status }).kind]).toEqual([status, expected[status]]);
  });

  it('a held payment: its hold state decides, whatever its status says', () => {
    const expected: Record<Exclude<PaymentHoldState, 'sending'>, PaymentVisualKind> = {
      awaiting_approval: 'waiting',
      checking: 'checking',
      rejected: 'stopped',
      cancelled: 'stopped',
      expired: 'stopped',
      payee_changed: 'stopped',
      failed: 'stopped',
      mismatch: 'stopped',
    };
    for (const state of HOLDS) {
      if (state === 'sending') continue;
      for (const status of STATUSES) expect([state, status, paymentVisual({ status, held: { state } }).kind]).toEqual([state, status, expected[state]]);
    }
  });

  it('THE TICK is shown only for a payment that is with the provider (sent or processing) and that no hold state contradicts; the word "sent" only for one that is sent', () => {
    for (const status of STATUSES) {
      for (const state of [undefined, ...HOLDS]) {
        const visual = paymentVisual({ status, ...(state ? { held: { state } } : {}) });
        const withProvider = (status === 'sent' || status === 'processing') && (state === undefined || state === 'sending');
        expect([status, state, visual.kind === 'tick']).toEqual([status, state, withProvider]);
        expect([status, state, visual.sent]).toEqual([status, state, withProvider && status === 'sent']);
        // Never "sent" without the tick.
        if (visual.sent) expect(visual.kind).toBe('tick');
      }
    }
  });

  it('a status this version does not know is being checked, never a tick', () => {
    expect(paymentVisual({ status: 'something_new' as PaymentStatus })).toEqual({ kind: 'checking', sent: false });
  });

  it('the route: arrived only when sent, the whole way when processing, part of the way when being checked, not set off when waiting, none when stopped', () => {
    expect(routeProgress(paymentVisual({ status: 'sent' }))).toBe('arrived');
    expect(routeProgress(paymentVisual({ status: 'processing' }))).toBe('travelling');
    expect(routeProgress(paymentVisual({ status: 'unknown' }))).toBe('partway');
    expect(routeProgress(paymentVisual({ status: 'awaiting_approval' }))).toBe('not_started');
    expect(routeProgress(paymentVisual({ status: 'failed' }))).toBeNull();
    expect(routeProgress(paymentVisual({ status: 'processing', held: { state: 'payee_changed' } }))).toBeNull();
  });
});
