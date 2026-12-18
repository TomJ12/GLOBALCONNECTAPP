import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View, type GestureResponderEvent } from 'react-native';
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { tapLight } from '@/lib/haptics';
import { motion, useReduceMotion, useScreenReader } from '@/lib/motion';
import { fonts, spacing, useColors, useThemedStyles, type Palette } from '@/theme';

import { AppText } from './AppText';
import { Button } from './Button';

export interface HoldToSendButtonProps {
  /** Exactly what tapping the ordinary button does. Called ONCE per completed hold (or activation). */
  onSend: () => void;
  /** The ordinary button's label, and what a screen reader is told this button does. */
  label?: string;
  disabled?: boolean;
  /** The action is under way: shows a spinner and takes no presses. */
  loading?: boolean;
  testID?: string;
}

/**
 * HOLD TO SEND. A dark button that fills with blue while it is pressed; held for the whole fill (about a second) it
 * sends, and letting go earlier cancels and the bar drains. It replaces the TAP on the review screen and nothing
 * else: completing the hold calls `onSend`, which is what the tap called, so every confirmation and the
 * authenticator code that follow are unchanged.
 *
 * NOT EVERYBODY CAN HOLD. With a screen reader on, or reduce-motion on, this is an ordinary "Send payment" button.
 * And whatever the settings, an activation that is not a touch held down (a keyboard's Enter or Space, a switch,
 * an assistive "activate") counts as an ordinary press.
 *
 * ONE SEND PER HOLD: when the hold completes the button is spent until it is pressed afresh, and takes nothing
 * while `loading` or `disabled`.
 */
export function HoldToSendButton({ onSend, label = 'Send payment', disabled = false, loading = false, testID }: HoldToSendButtonProps) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const screenReader = useScreenReader();
  const reduceMotion = useReduceMotion();
  const blocked = disabled || loading;
  const [holding, setHolding] = useState(false);
  const fill = useSharedValue(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A touch went down on the button and has not come up yet. */
  const touching = useRef(false);
  /** This press has already sent. Cleared only by a fresh press. */
  const spent = useRef(false);
  const blockedNow = useRef(blocked);
  useEffect(() => {
    blockedNow.current = blocked;
  }, [blocked]);

  const stop = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => stop, [stop]);

  const complete = useCallback(() => {
    stop();
    if (spent.current || blockedNow.current) return;
    spent.current = true;
    setHolding(false);
    tapLight();
    onSend();
  }, [onSend, stop]);

  const drain = useCallback(() => {
    cancelAnimation(fill);
    fill.set(withTiming(0, { duration: motion.holdDrain, easing: Easing.out(Easing.quad) }));
  }, [fill]);

  // Whatever interrupts it (the action starting, the button being disabled), the bar does not stay part-filled.
  useEffect(() => {
    if (blocked) {
      stop();
      drain();
    }
  }, [blocked, stop, drain]);

  const fillStyle = useAnimatedStyle(() => ({ width: `${fill.get() * 100}%` }));

  if (screenReader || reduceMotion) {
    return <Button label={label} onPress={onSend} disabled={disabled} loading={loading} testID={testID} />;
  }

  /** A touch is down and the bar is filling. */
  const held = holding && !blocked;
  const pressIn = (event: GestureResponderEvent) => {
    if (blocked) return;
    // A key held down is not a finger held down: it is an ordinary press, dealt with when it is released.
    const key = (event?.nativeEvent as { key?: string } | undefined)?.key;
    if (typeof key === 'string') return;
    touching.current = true;
    spent.current = false;
    setHolding(true);
    stop();
    cancelAnimation(fill);
    fill.set(withTiming(1, { duration: motion.holdFill, easing: Easing.linear }));
    timer.current = setTimeout(complete, motion.holdFill);
  };
  const pressOut = () => {
    if (!touching.current) return;
    // Let go before the bar was full: cancelled.
    if (timer.current) {
      stop();
      setHolding(false);
    }
    drain();
  };
  const press = () => {
    const wasTouch = touching.current;
    touching.current = false;
    // The end of a touch: it either completed (the timer sent) or was let go early (cancelled). Never both.
    if (wasTouch) return;
    // Activated without a touch being held: a keyboard, a switch, an assistive technology. An ordinary press.
    spent.current = false;
    complete();
  };

  return (
    <View style={styles.wrap}>
      <AppText variant="caption" tone="muted" align="center" testID={testID ? `${testID}-hint` : undefined}>
        {held ? 'Let go to cancel' : 'Press and hold the button for one second'}
      </AppText>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint="Press and hold for one second to send. Letting go sooner cancels."
        accessibilityState={{ disabled: blocked, busy: loading }}
        accessibilityActions={[{ name: 'activate', label }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'activate') {
            spent.current = false;
            complete();
          }
        }}
        disabled={blocked}
        onPressIn={pressIn}
        onPressOut={pressOut}
        onPress={press}
        // The hold is ours to time: the system's own long-press must not swallow the release.
        delayLongPress={60_000}
        testID={testID}
        style={[styles.button, disabled ? styles.disabled : null]}
      >
        <Animated.View style={[styles.fill, fillStyle]} testID={testID ? `${testID}-fill` : undefined} />
        {loading ? (
          <ActivityIndicator color={colors.textOnDark} />
        ) : (
          <AppText style={[styles.label, disabled ? styles.disabledLabel : null]} maxFontSizeMultiplier={1.4}>
            {held ? 'Keep holding' : 'Hold to send'}
          </AppText>
        )}
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  wrap: { gap: spacing.md },
  button: { minHeight: 56, borderRadius: 16, backgroundColor: colors.strong, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', paddingHorizontal: spacing.xl },
  disabled: { backgroundColor: colors.disabledBg },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: colors.primary },
  label: { fontFamily: fonts.semibold, fontSize: 16, lineHeight: 22, color: colors.textOnDark, textAlign: 'center' },
  disabledLabel: { color: colors.disabledText },
});
