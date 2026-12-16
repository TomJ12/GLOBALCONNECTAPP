// Shared Jest setup: native modules that have no implementation under Node are replaced here.

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));

jest.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: jest.fn(async () => undefined) }));

jest.mock('expo-network', () => ({
  addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
}));

jest.mock('expo-router', () => {
  const router = {
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    canGoBack: jest.fn(() => true),
  };
  let params: Record<string, string> = {};
  let focused = true;
  return {
    __esModule: true,
    router,
    useRouter: () => router,
    useLocalSearchParams: () => params,
    __setParams: (next: Record<string, string>) => {
      params = next;
    },
    useIsFocused: () => focused,
    __setFocused: (next: boolean) => {
      focused = next;
    },
    Redirect: () => null,
  };
});

/**
 * ANIMATIONS. Reanimated runs on a native thread that does not exist under Node, so it is replaced by the few
 * things the app uses from it: a shared value is a plain box, and every animation is AT ITS END VALUE AT ONCE
 * (its completion callback is called straight away). What a screen shows in a test is therefore what it shows
 * when its animations have finished, which is also what it shows with reduce-motion on. Anything whose TIMING
 * matters (the hold to send, the count-up) is driven by ordinary timers in the app, not by this library.
 */
jest.mock('react-native-reanimated', () => {
  const { View, Text } = jest.requireActual('react-native');
  const identity = <T,>(value: T): T => value;
  const done = <T,>(value: T, callback?: (finished: boolean) => void): T => {
    callback?.(true);
    return value;
  };
  const Easing = new Proxy({}, { get: () => (...args: unknown[]) => (typeof args[0] === 'function' ? args[0] : identity) });
  return {
    __esModule: true,
    default: { View, Text, createAnimatedComponent: identity },
    createAnimatedComponent: identity,
    useSharedValue: (initial: unknown) =>
      jest.requireActual('react').useRef({
        value: initial,
        get() {
          return this.value;
        },
        set(next: unknown) {
          this.value = next;
        },
      }).current,
    useAnimatedStyle: (make: () => object) => make(),
    useAnimatedProps: (make: () => object) => make(),
    useDerivedValue: (make: () => unknown) => ({ value: make() }),
    withTiming: (to: unknown, _config?: unknown, callback?: (finished: boolean) => void) => done(to, callback),
    withSpring: (to: unknown, _config?: unknown, callback?: (finished: boolean) => void) => done(to, callback),
    withDelay: (_ms: number, animation: unknown) => animation,
    withSequence: (...animations: unknown[]) => animations[animations.length - 1],
    withRepeat: identity,
    cancelAnimation: () => undefined,
    runOnJS: identity,
    interpolate: (value: number, input: number[], output: number[]) => {
      const [a = 0, b = 1] = [input[0], input[input.length - 1]];
      const [x = 0, y = 1] = [output[0], output[output.length - 1]];
      return b === a ? y : x + ((Math.min(Math.max(value, a), b) - a) / (b - a)) * (y - x);
    },
    Easing,
  };
});

// What one test told the app about a screen reader or reduce-motion is not carried into the next.
afterEach(() => {
  (jest.requireActual('@/lib/motion') as { forgetAccessibilitySettingsForTests: () => void }).forgetAccessibilitySettingsForTests();
});
