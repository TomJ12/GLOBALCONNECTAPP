import { Tabs } from 'expo-router/js-tabs';
import { ArrowLeftRight, House, Send, TrendingUp } from 'lucide-react-native';

import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { fonts, useColors } from '@/theme';

export default function TabsLayout() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.active,
        tabBarInactiveTintColor: colors.textMuted,
        tabBarLabelStyle: { fontFamily: fonts.medium, fontSize: 12, lineHeight: 16 },
        // Tall enough for a 44pt target and an unclipped label on every platform.
        tabBarStyle: {
          backgroundColor: colors.tabBar,
          borderTopColor: colors.hairline,
          height: 76 + insets.bottom,
          paddingTop: 8,
          paddingBottom: 10 + insets.bottom,
        },
        sceneStyle: { backgroundColor: colors.background },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{ title: 'Home', tabBarIcon: ({ color, size, focused }) => <House color={color} size={size} strokeWidth={focused ? 2.6 : 2} /> }}
      />
      <Tabs.Screen
        name="payments"
        options={{ title: 'Payments', tabBarIcon: ({ color, size, focused }) => <Send color={color} size={size} strokeWidth={focused ? 2.6 : 2} /> }}
      />
      <Tabs.Screen
        name="convert"
        options={{ title: 'Convert', tabBarIcon: ({ color, size, focused }) => <ArrowLeftRight color={color} size={size} strokeWidth={focused ? 2.6 : 2} /> }}
      />
      <Tabs.Screen
        name="rates"
        options={{ title: 'Rates', tabBarIcon: ({ color, size, focused }) => <TrendingUp color={color} size={size} strokeWidth={focused ? 2.6 : 2} /> }}
      />
    </Tabs>
  );
}
