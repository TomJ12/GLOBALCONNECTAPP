import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

type Setting = 'reduceMotionChanged' | 'screenReaderChanged';

/**
 * What the device said last. Asked once when the app starts, so that a screen drawn later already knows on its
 * FIRST frame (an animation must not start and then be taken back).
 */
const known: Record<Setting, boolean> = { reduceMotionChanged: false, screenReaderChanged: false };
const readReduceMotion = () => AccessibilityInfo.isReduceMotionEnabled();
const readScreenReader = () => AccessibilityInfo.isScreenReaderEnabled();
const ask = (read: () => Promise<boolean>, event: Setting): Promise<boolean> =>
  Promise.resolve()
    .then(read)
    .then((value) => (known[event] = value === true))
    .catch(() => known[event]);
void ask(readReduceMotion, 'reduceMotionChanged');
void ask(readScreenReader, 'screenReaderChanged');

/** TESTS ONLY: forget what the device said, so that one test's settings are not the next test's first frame. */
export function forgetAccessibilitySettingsForTests(): void {
  known.reduceMotionChanged = false;
  known.screenReaderChanged = false;
}

/** One accessibility setting of the device, kept up to date. */
function useAccessibilitySetting(read: () => Promise<boolean>, event: Setting): boolean {
  const [on, setOn] = useState(known[event]);
  useEffect(() => {
    let live = true;
    void ask(read, event).then((value) => {
      if (live) setOn(value);
    });
    const subscription = AccessibilityInfo.addEventListener(event, (value) => {
      known[event] = value === true;
      setOn(value === true);
    });
    return () => {
      live = false;
      subscription?.remove?.();
    };
  }, [read, event]);
  return on;
}

/**
 * "Reduce motion" is on. EVERY animation in the app asks this and, when it is on, shows its final state at once:
 * nothing draws, pops, rolls, fills or flashes.
 */
export function useReduceMotion(): boolean {
  return useAccessibilitySetting(readReduceMotion, 'reduceMotionChanged');
}

/** A screen reader (VoiceOver, TalkBack) is on. */
export function useScreenReader(): boolean {
  return useAccessibilitySetting(readScreenReader, 'screenReaderChanged');
}

/** The timings of the result screens and the small touches, in one place (milliseconds). Nothing but the hold runs longer than about a second. */
export const motion = {
  badgePop: 320,
  tickDelay: 220,
  tickDraw: 340,
  riseDelay: 340,
  riseDelayLate: 440,
  rise: 300,
  arcDelay: 300,
  arcDraw: 700,
  landDelay: 950,
  land: 300,
  ringTurn: 1800,
  holdFill: 1100,
  holdDrain: 180,
  countUp: 900,
  chipShown: 4000,
  chipFade: 400,
  press: 90,
  rateFlash: 900,
} as const;
