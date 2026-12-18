import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, useFonts } from '@expo-google-fonts/inter';
import { QueryClientProvider } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ConfirmDialogHost, StepUpDialogHost, ToastHost } from '@/components/Overlays';
import { installDevGlobals } from '@/lib/devGlobals';
import { startInactivityLock } from '@/lib/inactivity';
import { startOnlineTracking } from '@/lib/online';
import { queryClient } from '@/lib/queryClient';
import { useAppearance } from '@/state/appearance';
import { useSession } from '@/state/session';
import { useColorScheme, useColors, useThemedStyles, type Palette } from '@/theme';

void SplashScreen.preventAutoHideAsync().catch(() => undefined);
installDevGlobals();

export default function RootLayout() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  // If the fonts fail to load the app still opens, in the system font.
  const [fontsLoaded, fontError] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold });
  const signedIn = useSession((state) => state.session !== null);
  const scheme = useColorScheme();

  useEffect(() => {
    // The appearance the person chose on this device, if they chose one (until it is read: the phone's own).
    void useAppearance.getState().load();
    const stopOnline = startOnlineTracking();
    // After time in the background the session ends. There is no unlock: sign in again.
    const stopInactivity = startInactivityLock(() => void useSession.getState().signOut('inactive'));
    return () => {
      stopOnline();
      stopInactivity();
    };
  }, []);

  const ready = fontsLoaded || fontError !== null;
  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => undefined);
  }, [ready]);

  if (!ready) return <View style={styles.splash} />;

  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        {/* Signed out, the screens are navy in both modes (light marks). Signed in, the marks are whatever shows on the ground in force. */}
        <StatusBar style={!signedIn || scheme === 'dark' ? 'light' : 'dark'} />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
          <Stack.Screen name="(app)" />
          <Stack.Screen name="sign-in" options={{ contentStyle: { backgroundColor: colors.navy }, animation: 'fade' }} />
          <Stack.Screen name="activate" options={{ contentStyle: { backgroundColor: colors.navy } }} />
          <Stack.Screen name="reset" options={{ contentStyle: { backgroundColor: colors.navy } }} />
          <Stack.Screen name="cancel-reset" options={{ contentStyle: { backgroundColor: colors.navy } }} />
        </Stack>
        <ConfirmDialogHost />
        <StepUpDialogHost />
        <ToastHost />
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  splash: { flex: 1, backgroundColor: colors.navy },
});
