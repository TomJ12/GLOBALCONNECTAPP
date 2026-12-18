import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

/**
 * APPEARANCE: "Match this phone" (the default), "Light" or "Dark". The person's choice, made in Settings and
 * remembered on this device. It is not a secret and not about anybody's account: it is kept in plain storage,
 * survives sign-out, and nothing is stored at all while it is the default.
 */
export type AppearanceChoice = 'system' | 'light' | 'dark';
export const APPEARANCE_CHOICES: readonly AppearanceChoice[] = ['system', 'light', 'dark'];
export const APPEARANCE_STORAGE_KEY = 'gc.appearance.v1';

interface AppearanceState {
  choice: AppearanceChoice;
  /** False until the stored choice has been read (the app paints "Match this phone" meanwhile). */
  loaded: boolean;
  setChoice: (choice: AppearanceChoice) => void;
  load: () => Promise<void>;
}

const isChoice = (value: unknown): value is AppearanceChoice => typeof value === 'string' && (APPEARANCE_CHOICES as readonly string[]).includes(value);

export const useAppearance = create<AppearanceState>((set, get) => ({
  choice: 'system',
  loaded: false,
  setChoice: (choice) => {
    // Applied at once; stored behind it. A failure to store costs nothing but the memory of it.
    set({ choice, loaded: true });
    void (choice === 'system' ? AsyncStorage.removeItem(APPEARANCE_STORAGE_KEY) : AsyncStorage.setItem(APPEARANCE_STORAGE_KEY, choice)).catch(() => undefined);
  },
  load: async () => {
    if (get().loaded) return;
    const stored = await AsyncStorage.getItem(APPEARANCE_STORAGE_KEY).catch(() => null);
    // (A choice made while the stored one was being read wins.)
    if (!get().loaded) set({ choice: isChoice(stored) ? stored : 'system', loaded: true });
  },
}));
