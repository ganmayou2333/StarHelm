import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useTheme } from 'next-themes';
import {
  ACCENT_PRESETS,
  accentTokens,
  normalizeHex,
  parseAccentChoice,
  presetColor,
  type AccentChoice,
  type AccentTokens,
  type ThemeMode,
} from './accent';
import {
  STORAGE_KEYS,
  parseReduceTransparency,
  prefersReducedTransparency,
  safeGetItem,
  safeSetItem,
} from './preferences';

interface AppearanceContextValue {
  readonly accentChoice: AccentChoice;
  readonly selectPreset: (id: string) => void;
  readonly selectCustom: (hex: string) => boolean;
  readonly resolvedAccent: string;
  readonly accentTokens: AccentTokens;
  readonly resolvedTheme: ThemeMode;
  readonly reducedTransparency: boolean;
  readonly setReducedTransparency: (value: boolean) => void;
  readonly systemReducedTransparency: boolean;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

function readInitialAccent(): AccentChoice {
  return parseAccentChoice(safeGetItem(STORAGE_KEYS.accent));
}

function readInitialReducedTransparency(): boolean {
  return parseReduceTransparency(safeGetItem(STORAGE_KEYS.reduceTransparency)) ?? false;
}

export function AppearanceProvider({ children }: { readonly children: ReactNode }) {
  const { resolvedTheme } = useTheme();
  const themeMode: ThemeMode = resolvedTheme === 'dark' ? 'dark' : 'light';
  const [accentChoice, setAccentChoice] = useState<AccentChoice>(readInitialAccent);
  const [reducedTransparency, setReducedTransparencyState] = useState<boolean>(readInitialReducedTransparency);
  const [systemReducedTransparency, setSystemReducedTransparency] = useState<boolean>(prefersReducedTransparency);

  const activePreset = accentChoice.kind === 'preset' ? ACCENT_PRESETS.find((item) => item.id === accentChoice.id) : undefined;
  const resolvedAccent =
    accentChoice.kind === 'custom'
      ? accentChoice.color
      : presetColor(activePreset ?? ACCENT_PRESETS[0], themeMode);
  const tokens = useMemo(() => accentTokens(resolvedAccent, themeMode), [resolvedAccent, themeMode]);

  const persistChoice = useCallback((choice: AccentChoice) => {
    setAccentChoice(choice);
    safeSetItem(STORAGE_KEYS.accent, JSON.stringify(choice));
  }, []);

  const selectPreset = useCallback(
    (id: string) => {
      const preset = ACCENT_PRESETS.find((item) => item.id === id);
      if (preset) persistChoice({ kind: 'preset', id: preset.id });
    },
    [persistChoice],
  );

  const selectCustom = useCallback(
    (value: string): boolean => {
      const hex = normalizeHex(value);
      if (!hex) return false;
      persistChoice({ kind: 'custom', color: hex });
      return true;
    },
    [persistChoice],
  );

  const setReducedTransparency = useCallback((value: boolean) => {
    setReducedTransparencyState(value);
    safeSetItem(STORAGE_KEYS.reduceTransparency, value ? '1' : '0');
  }, []);

  useEffect(() => {
    let media: MediaQueryList | null = null;
    try {
      media = window.matchMedia('(prefers-reduced-transparency: reduce)');
    } catch {
      media = null;
    }
    if (!media) return;
    setSystemReducedTransparency(media.matches);
    const listener = (event: MediaQueryListEvent) => setSystemReducedTransparency(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--starhelm-accent', tokens.accent);
    root.style.setProperty('--starhelm-accent-ink', tokens.ink);
    root.style.setProperty('--starhelm-accent-ring', tokens.ring);
    root.style.setProperty('--starhelm-accent-tint', tokens.tint);
    root.style.setProperty('--starhelm-accent-edge', tokens.edge);
  }, [tokens]);

  useLayoutEffect(() => {
    document.documentElement.dataset.glass = reducedTransparency || systemReducedTransparency ? 'solid' : 'clear';
  }, [reducedTransparency, systemReducedTransparency]);

  const value = useMemo<AppearanceContextValue>(
    () => ({
      accentChoice,
      selectPreset,
      selectCustom,
      resolvedAccent,
      accentTokens: tokens,
      resolvedTheme: themeMode,
      reducedTransparency,
      setReducedTransparency,
      systemReducedTransparency,
    }),
    [accentChoice, selectPreset, selectCustom, resolvedAccent, tokens, themeMode, reducedTransparency, setReducedTransparency, systemReducedTransparency],
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance(): AppearanceContextValue {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error('useAppearance must be used inside AppearanceProvider');
  return value;
}
