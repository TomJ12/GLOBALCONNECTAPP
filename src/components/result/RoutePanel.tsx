import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { Easing, useAnimatedProps, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import Svg, { Circle, Path } from 'react-native-svg';

import { AppText } from '@/components/AppText';
import { motion, useReduceMotion } from '@/lib/motion';
import type { RouteProgress } from '@/lib/paymentVisual';
import type { PaymentRouteCountries } from '@/lib/route';
import { fonts, resultColors, spacing } from '@/theme';

const AnimatedPath = Animated.createAnimatedComponent(Path);

const WIDTH = 342;
const HEIGHT = 100;
/** From the account's country (left) over to the payee's (right). */
const ARC = 'M40 84 Q171 -18 302 84';
/** The first half of the same curve: as far as a payment that is being checked is drawn. */
const HALF_ARC = 'M40 84 Q105 33 171 33';
/** Longer than the curve, so a dash of this length hides or shows the whole of it. */
const ARC_LENGTH = 330;

const SPOKEN: Record<RouteProgress, string> = { arrived: 'sent', travelling: 'on its way', partway: 'being checked', not_started: 'not yet sent' };

export interface RoutePanelProps {
  /** Null (a country is not known, or both ends are the same country): NOTHING is shown. */
  countries: PaymentRouteCountries | null;
  progress: RouteProgress;
  /** The short word between the two ends: "SENT", "1 OF 2 APPROVALS", "CHECKING". */
  label: string;
}

/**
 * Where a payment goes: an arc from the country of the account it is paid from to the payee's country. Country
 * names only: no bank, no payment network, no time. A SOLID line that draws means the payment is on its way; the
 * dot at the far end LANDS only when the payment has been sent. A dotted line is a path not yet travelled
 * (waiting for approval), and a line that stops half-way is a payment whose outcome is being checked.
 */
export function RoutePanel({ countries, progress, label }: RoutePanelProps) {
  const still = useReduceMotion();
  const solid = progress === 'arrived' || progress === 'travelling' || progress === 'partway';
  const drawn = useSharedValue(still ? 1 : 0);
  const landed = useSharedValue(still ? 1 : 0);

  useEffect(() => {
    if (still) {
      drawn.set(1);
      landed.set(1);
      return;
    }
    drawn.set(withDelay(motion.arcDelay, withTiming(1, { duration: motion.arcDraw, easing: Easing.inOut(Easing.quad) })));
    landed.set(withDelay(motion.landDelay, withTiming(1, { duration: motion.land, easing: Easing.bezier(0.2, 0.9, 0.3, 1.2) })));
  }, [still, drawn, landed]);

  const arcProps = useAnimatedProps(() => ({ strokeDashoffset: ARC_LENGTH * (1 - drawn.get()) }));
  const landStyle = useAnimatedStyle(() => ({ opacity: landed.get(), transform: [{ scale: 0.7 + 0.3 * landed.get() }] }));

  if (!countries) return null;
  const waiting = progress === 'not_started';
  return (
    <View style={styles.panel} testID="route-panel">
      <View accessible accessibilityRole="image" accessibilityLabel={`Route from ${countries.from} to ${countries.to}, ${SPOKEN[progress]}`} style={styles.drawing}>
        <Svg width="100%" height="100%" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} fill="none">
          {waiting ? (
            <Path d={ARC} stroke={resultColors.muted} strokeOpacity={0.6} strokeWidth={2} strokeLinecap="round" strokeDasharray="2 7" />
          ) : (
            <>
              {progress === 'partway' ? <Path d={ARC} stroke={resultColors.line} strokeWidth={2} strokeLinecap="round" /> : null}
              {solid ? (
                <AnimatedPath d={progress === 'partway' ? HALF_ARC : ARC} stroke={resultColors.route} strokeWidth={2} strokeLinecap="round" strokeDasharray={ARC_LENGTH} animatedProps={arcProps} />
              ) : null}
            </>
          )}
          <Circle cx={40} cy={84} r={5} fill={waiting ? resultColors.waitingAccent : resultColors.route} />
          {progress === 'arrived' ? null : <Circle cx={302} cy={84} r={5} fill={resultColors.ground} stroke={resultColors.muted} strokeWidth={2} />}
        </Svg>
        {progress === 'arrived' ? (
          // The arrival: only for a payment that has been sent.
          <Animated.View style={[styles.landing, landStyle]} testID="route-arrived">
            <View style={styles.landingHalo} />
            <View style={styles.landingDot} />
          </Animated.View>
        ) : null}
      </View>
      <View style={styles.ends}>
        <View style={styles.end}>
          <AppText style={styles.caption} maxFontSizeMultiplier={1.3}>
            FROM
          </AppText>
          <AppText style={styles.country} numberOfLines={2}>
            {countries.from}
          </AppText>
        </View>
        <AppText style={[styles.caption, styles.status, { color: waiting ? resultColors.waitingAccent : resultColors.link }]} maxFontSizeMultiplier={1.3} testID="route-label">
          {label.toUpperCase()}
        </AppText>
        <View style={[styles.end, styles.right]}>
          <AppText style={[styles.caption, styles.textRight]} maxFontSizeMultiplier={1.3}>
            TO
          </AppText>
          <AppText style={[styles.country, styles.textRight]} numberOfLines={2}>
            {countries.to}
          </AppText>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderRadius: 16, backgroundColor: resultColors.card, borderWidth: 1, borderColor: resultColors.line, paddingTop: spacing.sm, paddingBottom: spacing.md },
  drawing: { width: '100%', aspectRatio: WIDTH / HEIGHT },
  // The far end of the arc is at 302/342 across and 84/100 down.
  landing: { position: 'absolute', left: `${(302 / WIDTH) * 100}%`, top: `${(84 / HEIGHT) * 100}%`, width: 20, height: 20, marginLeft: -10, marginTop: -10, alignItems: 'center', justifyContent: 'center' },
  landingHalo: { position: 'absolute', width: 20, height: 20, borderRadius: 10, backgroundColor: resultColors.route, opacity: 0.25 },
  landingDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: resultColors.route },
  ends: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', gap: spacing.sm, paddingHorizontal: spacing.lg },
  end: { flex: 1, minWidth: 0 },
  right: { alignItems: 'flex-end' },
  caption: { fontFamily: fonts.semibold, fontSize: 11, lineHeight: 16, letterSpacing: 0.9, color: resultColors.muted },
  status: { textAlign: 'center', flexShrink: 1 },
  country: { fontFamily: fonts.semibold, fontSize: 14, lineHeight: 20, color: resultColors.ink },
  textRight: { textAlign: 'right' },
});
