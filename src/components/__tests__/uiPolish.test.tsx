import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { AccessibilityInfo } from 'react-native';

import { AnimatedBalance } from '@/components/AnimatedBalance';
import { HoldToSendButton } from '@/components/HoldToSendButton';
import { RateFigure } from '@/components/RateFigure';
import { ResultBadge } from '@/components/result/ResultBadge';
import { RoutePanel } from '@/components/result/RoutePanel';
import { formatMoney } from '@/lib/money';
import { motion } from '@/lib/motion';

const HOLD = motion.holdFill;

/** What the device says about a screen reader and reduce-motion, for one test. */
function device(settings: { screenReader?: boolean; reduceMotion?: boolean }) {
  jest.spyOn(AccessibilityInfo, 'isScreenReaderEnabled').mockResolvedValue(settings.screenReader === true);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(settings.reduceMotion === true);
}
/** Lets the device's answers (promises) arrive. */
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  device({});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('hold to send', () => {
  it('sends only after the WHOLE hold, once, with one light tap; the release afterwards does nothing more', async () => {
    const onSend = jest.fn();
    await render(<HoldToSendButton onSend={onSend} testID="send" />);
    await settle();
    const button = screen.getByTestId('send');
    expect(screen.getByText('Hold to send')).toBeOnTheScreen();
    expect(screen.getByText('Press and hold the button for one second')).toBeOnTheScreen();

    await fireEvent(button, 'pressIn', { nativeEvent: {} });
    expect(screen.getByText('Keep holding')).toBeOnTheScreen();
    expect(screen.getByText('Let go to cancel')).toBeOnTheScreen();
    await act(async () => void jest.advanceTimersByTime(HOLD - 1));
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => void jest.advanceTimersByTime(1));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(Haptics.impactAsync).toHaveBeenCalledTimes(1);
    expect(Haptics.impactAsync).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);
    // The finger comes up: that is the end of this hold, not another send.
    await fireEvent(button, 'pressOut', { nativeEvent: {} });
    await fireEvent.press(button);
    await act(async () => void jest.advanceTimersByTime(5 * HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('letting go early CANCELS: nothing is sent, however short of the end it was, and the button is back at rest', async () => {
    const onSend = jest.fn();
    await render(<HoldToSendButton onSend={onSend} testID="send" />);
    await settle();
    const button = screen.getByTestId('send');
    for (const heldFor of [1, 300, HOLD - 1]) {
      await fireEvent(button, 'pressIn', { nativeEvent: {} });
      await act(async () => void jest.advanceTimersByTime(heldFor));
      await fireEvent(button, 'pressOut', { nativeEvent: {} });
      await fireEvent.press(button);
      expect(screen.getByText('Hold to send')).toBeOnTheScreen();
      await act(async () => void jest.advanceTimersByTime(3 * HOLD));
    }
    expect(onSend).not.toHaveBeenCalled();
    expect(Haptics.impactAsync).not.toHaveBeenCalled();
    // Several short presses do not add up to one long one.
    await fireEvent(button, 'pressIn', { nativeEvent: {} });
    await act(async () => void jest.advanceTimersByTime(HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('CANNOT double-submit: one send per hold, and nothing at all while the action is under way or the button is disabled', async () => {
    const onSend = jest.fn();
    const view = await render(<HoldToSendButton onSend={onSend} testID="send" />);
    await settle();
    await fireEvent(screen.getByTestId('send'), 'pressIn', { nativeEvent: {} });
    await act(async () => void jest.advanceTimersByTime(HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
    // The action it started is under way.
    await view.rerender(<HoldToSendButton onSend={onSend} loading testID="send" />);
    const busy = screen.getByTestId('send');
    expect(busy).toBeDisabled();
    await fireEvent(busy, 'pressOut', { nativeEvent: {} });
    await fireEvent.press(busy);
    await fireEvent(busy, 'pressIn', { nativeEvent: {} });
    await act(async () => void jest.advanceTimersByTime(3 * HOLD));
    await fireEvent(busy, 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
    expect(onSend).toHaveBeenCalledTimes(1);
    // Disabled (offline, say): the same.
    await view.rerender(<HoldToSendButton onSend={onSend} disabled testID="send" />);
    await fireEvent(screen.getByTestId('send'), 'pressIn', { nativeEvent: {} });
    await act(async () => void jest.advanceTimersByTime(3 * HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
    // A hold that was under way when the button became busy does not fire later.
    await view.rerender(<HoldToSendButton onSend={onSend} testID="send" />);
    await fireEvent(screen.getByTestId('send'), 'pressIn', { nativeEvent: {} });
    await act(async () => void jest.advanceTimersByTime(HOLD / 2));
    await view.rerender(<HoldToSendButton onSend={onSend} loading testID="send" />);
    await act(async () => void jest.advanceTimersByTime(3 * HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('says what it is to assistive technology, and an activation that is not a held touch (a keyboard, a switch) is an ordinary press', async () => {
    const onSend = jest.fn();
    await render(<HoldToSendButton onSend={onSend} testID="send" />);
    await settle();
    const button = screen.getByRole('button', { name: 'Send payment' });
    expect(button.props.accessibilityHint).toBe('Press and hold for one second to send. Letting go sooner cancels.');
    // Activated with no touch held down: sends at once, once.
    await fireEvent.press(button);
    expect(onSend).toHaveBeenCalledTimes(1);
    // A key held down is not a finger held down: nothing fills, and the press at its release sends.
    await fireEvent(button, 'pressIn', { nativeEvent: { key: 'Enter' } });
    expect(screen.getByText('Hold to send')).toBeOnTheScreen();
    await act(async () => void jest.advanceTimersByTime(3 * HOLD));
    expect(onSend).toHaveBeenCalledTimes(1);
    await fireEvent.press(button);
    expect(onSend).toHaveBeenCalledTimes(2);
    // The assistive "activate" action.
    await fireEvent(button, 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
    expect(onSend).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['a screen reader', { screenReader: true }],
    ['reduce-motion', { reduceMotion: true }],
  ])('with %s on it is an ORDINARY "Send payment" button: no hold, no hint to hold', async (_name, settings) => {
    device(settings);
    const onSend = jest.fn();
    await render(<HoldToSendButton onSend={onSend} testID="send" />);
    await waitFor(() => expect(screen.queryByText('Hold to send')).not.toBeOnTheScreen());
    expect(screen.queryByText('Press and hold the button for one second')).not.toBeOnTheScreen();
    const button = screen.getByRole('button', { name: 'Send payment' });
    expect(screen.getByText('Send payment')).toBeOnTheScreen();
    expect(button.props.accessibilityHint).toBeUndefined();
    await fireEvent.press(button);
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

describe('a balance that rolls to its new value', () => {
  const text = (id: string) => {
    const children = screen.getByTestId(id).props.children as string | string[];
    return Array.isArray(children) ? children.join('') : children;
  };

  it('rolls from the old value to EXACTLY the new one, with a chip for the change that fades; what is read out is always the true value', async () => {
    const view = await render(<AnimatedBalance amount="13218.32" currency="EUR" testID="balance" />);
    await settle();
    // The first value it is given is simply shown.
    expect(text('balance')).toBe('€13,218.32');
    expect(screen.queryByTestId('balance-change')).not.toBeOnTheScreen();

    await view.rerender(<AnimatedBalance amount="18960.42" currency="EUR" testID="balance" />);
    await act(async () => void jest.advanceTimersByTime(motion.countUp / 3));
    const midway = text('balance');
    expect(midway).not.toBe('€13,218.32');
    expect(midway).not.toBe('€18,960.42');
    expect(midway).toMatch(/^€1\d,\d{3}\.\d{2}$/);
    // MID-ROLL, the accessible value is the true balance.
    expect(screen.getByTestId('balance').props.accessibilityLabel).toBe('€18,960.42');
    expect(screen.getByTestId('balance-change')).toHaveTextContent('+€5,742.10');

    await act(async () => void jest.advanceTimersByTime(motion.countUp));
    expect(text('balance')).toBe(formatMoney('18960.42', 'EUR'));
    expect(text('balance')).toBe('€18,960.42');
    // The chip stays a few seconds, then goes.
    expect(screen.getByTestId('balance-change')).toBeOnTheScreen();
    await act(async () => void jest.advanceTimersByTime(motion.chipShown + motion.chipFade));
    expect(screen.queryByTestId('balance-change')).not.toBeOnTheScreen();
    expect(text('balance')).toBe('€18,960.42');
  });

  it.each([
    ['0.10', '0.30', 'GBP', '£0.30'],
    ['1000', '1500001', 'JPY', '¥1,500,001'],
    ['12250.00', '7250.00', 'GBP', '£7,250.00'],
    ['99999999999.98', '99999999999.99', 'USD', '$99,999,999,999.99'],
  ])('from %s to %s %s ends on %s, whatever the frames in between were', async (from, to, currency, expected) => {
    const view = await render(<AnimatedBalance amount={from} currency={currency} testID="balance" />);
    await settle();
    await view.rerender(<AnimatedBalance amount={to} currency={currency} testID="balance" />);
    for (let elapsed = 0; elapsed < motion.countUp + 100; elapsed += 37) {
      await act(async () => void jest.advanceTimersByTime(37));
      if (currency === 'JPY') expect(text('balance')).not.toContain('.');
      expect(screen.getByTestId('balance').props.accessibilityLabel).toBe(expected);
    }
    expect(text('balance')).toBe(expected);
    expect(text('balance')).toBe(formatMoney(to, currency));
  });

  it('a newer value arriving mid-roll is never left on a figure in between; with reduce-motion the new value is shown at once', async () => {
    const view = await render(<AnimatedBalance amount="100.00" currency="GBP" testID="balance" />);
    await settle();
    await view.rerender(<AnimatedBalance amount="900.00" currency="GBP" testID="balance" />);
    await act(async () => void jest.advanceTimersByTime(200));
    await view.rerender(<AnimatedBalance amount="250.55" currency="GBP" testID="balance" />);
    await act(async () => void jest.advanceTimersByTime(motion.countUp + 50));
    expect(text('balance')).toBe('£250.55');
    await view.unmount();

    device({ reduceMotion: true });
    const still = await render(<AnimatedBalance amount="100.00" currency="GBP" testID="still" />);
    await settle();
    await still.rerender(<AnimatedBalance amount="900.00" currency="GBP" testID="still" />);
    await settle();
    expect(text('still')).toBe('£900.00');
    expect(screen.getByTestId('still-change')).toHaveTextContent('+£800.00');
  });
});

describe('the route panel and the badge', () => {
  it('is not shown at all without both countries', async () => {
    await render(<RoutePanel countries={null} progress="arrived" label="Sent" />);
    expect(screen.queryByTestId('route-panel')).not.toBeOnTheScreen();
    expect(screen.toJSON()).toBeNull();
  });

  it('names the two countries and nothing else; the arrival dot is there ONLY for a payment that was sent', async () => {
    const countries = { from: 'United Kingdom', to: 'Germany' };
    for (const [progress, label, spoken] of [
      ['arrived', 'Sent', 'sent'],
      ['travelling', 'On its way', 'on its way'],
      ['partway', 'Checking', 'being checked'],
      ['not_started', '1 of 2 approvals', 'not yet sent'],
    ] as const) {
      const view = await render(<RoutePanel countries={countries} progress={progress} label={label} />);
      expect(screen.getByText('United Kingdom')).toBeOnTheScreen();
      expect(screen.getByText('Germany')).toBeOnTheScreen();
      expect(screen.getByTestId('route-label')).toHaveTextContent(label.toUpperCase());
      expect(screen.getByLabelText(`Route from United Kingdom to Germany, ${spoken}`)).toBeOnTheScreen();
      expect(screen.queryByTestId('route-arrived') !== null).toBe(progress === 'arrived');
      await view.unmount();
    }
  });

  it('one badge per picture, each named for a screen reader', async () => {
    for (const [kind, label] of [
      ['tick', 'Completed'],
      ['waiting', 'Waiting'],
      ['checking', 'Being checked'],
      ['stopped', 'Not sent'],
    ] as const) {
      const view = await render(<ResultBadge kind={kind} />);
      expect(screen.getByTestId(`result-badge-${kind}`).props.accessibilityLabel).toBe(label);
      await view.unmount();
    }
  });
});

describe('a rate that flashes when it changes', () => {
  // (The arrow is hidden from screen readers: the row's own label says the rate.)
  it('green with an up arrow when it rose, red with a down arrow when it fell, then ordinary again; not on first sight, and never with reduce-motion', async () => {
    const view = await render(<RateFigure value="1.2935" testID="rate" />);
    await settle();
    expect(screen.queryByTestId('rate-moved-up', { includeHiddenElements: true })).not.toBeOnTheScreen();
    await view.rerender(<RateFigure value="1.2941" testID="rate" />);
    await settle();
    expect(screen.getByTestId('rate-moved-up', { includeHiddenElements: true })).toHaveTextContent('▲');
    await act(async () => void jest.advanceTimersByTime(motion.rateFlash));
    expect(screen.queryByTestId('rate-moved-up', { includeHiddenElements: true })).not.toBeOnTheScreen();
    await view.rerender(<RateFigure value="1.2930" testID="rate" />);
    await settle();
    expect(screen.getByTestId('rate-moved-down', { includeHiddenElements: true })).toHaveTextContent('▼');
    await act(async () => void jest.advanceTimersByTime(motion.rateFlash));
    expect(screen.queryByTestId('rate-moved-down', { includeHiddenElements: true })).not.toBeOnTheScreen();
    // The same rate again: nothing.
    await view.rerender(<RateFigure value="1.2930" testID="rate" />);
    await settle();
    expect(screen.queryByTestId('rate-moved-up', { includeHiddenElements: true }) ?? screen.queryByTestId('rate-moved-down', { includeHiddenElements: true })).toBeNull();
    await view.unmount();

    device({ reduceMotion: true });
    const still = await render(<RateFigure value="1.2935" testID="still" />);
    await settle();
    await still.rerender(<RateFigure value="1.3000" testID="still" />);
    await settle();
    expect(screen.queryByTestId('still-moved-up', { includeHiddenElements: true })).not.toBeOnTheScreen();
    expect(screen.getByTestId('still')).toHaveTextContent('1.3000');
  });
});
