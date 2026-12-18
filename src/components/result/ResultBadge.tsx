import { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import Animated, { Easing, cancelAnimation, useAnimatedProps, useAnimatedStyle, useSharedValue, withDelay, withRepeat, withTiming } from 'react-native-reanimated';
import Svg, { Circle, Path } from 'react-native-svg';

import { motion, useReduceMotion } from '@/lib/motion';
import type { PaymentVisualKind } from '@/lib/paymentVisual';
import { resultColors } from '@/theme';

const AnimatedPath = Animated.createAnimatedComponent(Path);

const LABELS: Record<PaymentVisualKind, string> = { tick: 'Completed', waiting: 'Waiting', checking: 'Being checked', stopped: 'Not sent' };
/** Longer than either drawn path, so that a dash of this length hides or shows the whole of it. */
const DASH = 60;

/**
 * The mark at the top of a result. `tick`: a white tick that draws itself in a blue badge. `waiting`: an amber
 * clock whose hands draw. `checking`: a ring that keeps turning. `stopped`: a plain cross in a quiet badge, which
 * neither pops nor draws: it is not a celebration. With reduce-motion every one of them is simply there, finished.
 */
export function ResultBadge({ kind, testID }: { kind: PaymentVisualKind; testID?: string }) {
  const still = useReduceMotion();
  const pop = useSharedValue(still || kind === 'stopped' ? 1 : 0);
  const drawn = useSharedValue(still ? 1 : 0);
  const turn = useSharedValue(0);

  useEffect(() => {
    if (still) {
      pop.set(1);
      drawn.set(1);
      return;
    }
    if (kind !== 'stopped') pop.set(withTiming(1, { duration: motion.badgePop, easing: Easing.bezier(0.2, 0.9, 0.3, 1.2) }));
    drawn.set(withDelay(motion.tickDelay, withTiming(1, { duration: motion.tickDraw, easing: Easing.out(Easing.quad) })));
    if (kind === 'checking') turn.set(withRepeat(withTiming(1, { duration: motion.ringTurn, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(turn);
  }, [still, kind, pop, drawn, turn]);

  const badgeStyle = useAnimatedStyle(() => ({ opacity: pop.get(), transform: [{ scale: 0.7 + 0.3 * pop.get() }] }));
  const strokeProps = useAnimatedProps(() => ({ strokeDashoffset: DASH * (1 - drawn.get()) }));
  const turnStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.get() * 360}deg` }] }));

  const background = kind === 'waiting' ? resultColors.badgeWaiting : kind === 'stopped' ? resultColors.raised : resultColors.badge;
  return (
    <Animated.View
      style={[styles.badge, { backgroundColor: background }, kind === 'stopped' ? styles.stopped : null, badgeStyle]}
      accessible
      accessibilityRole="image"
      accessibilityLabel={LABELS[kind]}
      testID={testID ?? `result-badge-${kind}`}
    >
      {kind === 'tick' ? (
        <Svg width={44} height={44} viewBox="0 0 44 44" fill="none">
          <AnimatedPath d="M11 23l8 8 15-17" stroke={resultColors.badgeMark} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={DASH} animatedProps={strokeProps} />
        </Svg>
      ) : kind === 'waiting' ? (
        <Svg width={44} height={44} viewBox="0 0 44 44" fill="none">
          <Circle cx={22} cy={22} r={15} stroke={resultColors.badgeMark} strokeWidth={3.5} />
          <AnimatedPath d="M22 13v9l6 4" stroke={resultColors.badgeMark} strokeWidth={3.5} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={DASH} animatedProps={strokeProps} />
        </Svg>
      ) : kind === 'checking' ? (
        <Animated.View style={turnStyle}>
          <Svg width={44} height={44} viewBox="0 0 44 44" fill="none">
            <Circle cx={22} cy={22} r={15} stroke={resultColors.badgeMark} strokeOpacity={0.25} strokeWidth={3.5} />
            <Path d="M22 7a15 15 0 0 1 15 15" stroke={resultColors.badgeMark} strokeWidth={3.5} strokeLinecap="round" />
          </Svg>
        </Animated.View>
      ) : (
        <Svg width={44} height={44} viewBox="0 0 44 44" fill="none">
          <Path d="M14 14l16 16M30 14L14 30" stroke={resultColors.muted} strokeWidth={3.5} strokeLinecap="round" />
        </Svg>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  badge: { width: 88, height: 88, borderRadius: 44, alignItems: 'center', justifyContent: 'center' },
  stopped: { borderWidth: 1, borderColor: resultColors.line },
});
