import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

/**
 * ONE LIGHT TAP, for a result appearing and for completing the hold to send. Nothing else in the app vibrates.
 * On the web, on a device without a vibration motor, or if the system refuses, it does nothing: a tap that cannot
 * be felt must never get in the way of what it accompanies, so nothing here throws or is awaited.
 */
export function tapLight(): void {
  if (Platform.OS === 'web') return;
  try {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  } catch {
    // Not available here.
  }
}
