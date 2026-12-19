export const STORAGE_KEYS = {
  theme: 'starhelm.theme',
  accent: 'starhelm.accent',
  reduceTransparency: 'starhelm.reduce-transparency',
  locale: 'starhelm.locale',
} as const;

export const THEME_PREFERENCES = ['system', 'light', 'dark'] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'zh-CN';

export interface BootPreferenceConfig {
  readonly keys: typeof STORAGE_KEYS;
  readonly themes: readonly ThemePreference[];
  readonly locales: readonly Locale[];
  readonly defaultLocale: Locale;
}

export const BOOT_PREFERENCE_CONFIG: BootPreferenceConfig = {
  keys: STORAGE_KEYS,
  themes: THEME_PREFERENCES,
  locales: SUPPORTED_LOCALES,
  defaultLocale: DEFAULT_LOCALE,
};

/**
 * Self-contained first-paint preference resolver. Its source is serialized into
 * web/skeleton/index.html by vite.skeleton.config.ts, so it must not reference
 * helpers outside this function.
 */
export function bootPreferences(config: BootPreferenceConfig): void {
  const root = document.documentElement;
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  const read = (key: string): string | null => {
    try {
      return storage ? storage.getItem(key) : null;
    } catch {
      return null;
    }
  };
  const remove = (key: string): void => {
    try {
      storage?.removeItem(key);
    } catch {
      // Storage may be unavailable; the in-memory defaults still work.
    }
  };
  const matches = (query: string): boolean => {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
    } catch {
      return false;
    }
  };

  const themeKey = config.keys.theme;
  let storedTheme = read(themeKey);
  if (storedTheme !== null && (config.themes as readonly string[]).indexOf(storedTheme) === -1) {
    remove(themeKey);
    storedTheme = null;
  }
  const preference = storedTheme === null ? 'system' : storedTheme;
  const resolved =
    preference === 'light' || preference === 'dark'
      ? preference
      : matches('(prefers-color-scheme: dark)')
        ? 'dark'
        : 'light';
  root.classList.remove('light', 'dark');
  root.classList.add(resolved);
  root.style.colorScheme = resolved;

  const reduceKey = config.keys.reduceTransparency;
  const storedReduce = read(reduceKey);
  let reduce = false;
  if (storedReduce === '1') reduce = true;
  else if (storedReduce !== null && storedReduce !== '0') remove(reduceKey);
  if (matches('(prefers-reduced-transparency: reduce)')) reduce = true;
  root.dataset.glass = reduce ? 'solid' : 'clear';

  const localeKey = config.keys.locale;
  let storedLocale = read(localeKey);
  if (storedLocale !== null && (config.locales as readonly string[]).indexOf(storedLocale) === -1) {
    remove(localeKey);
    storedLocale = null;
  }
  let locale = storedLocale ?? '';
  if (locale === '') {
    let languages: readonly string[] = [];
    try {
      languages =
        Array.isArray(navigator.languages) && navigator.languages.length > 0
          ? navigator.languages
          : navigator.language
            ? [navigator.language]
            : [];
    } catch {
      languages = [];
    }
    locale = config.defaultLocale;
    for (let index = 0; index < languages.length; index += 1) {
      const code = String(languages[index]).toLowerCase();
      if (code === 'zh' || code.indexOf('zh-') === 0) {
        locale = 'zh-CN';
        break;
      }
      if (code === 'en' || code.indexOf('en-') === 0) {
        locale = 'en';
        break;
      }
    }
  }
  root.lang = locale;
}

export function createPreferenceBootScript(): string {
  return '(' + bootPreferences.toString() + ')(' + JSON.stringify(BOOT_PREFERENCE_CONFIG) + ');';
}

export function safeGetItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A browser without storage still works for this tab.
  }
}

export function safeRemoveItem(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

export function parseThemePreference(raw: string | null): ThemePreference | null {
  return raw !== null && (THEME_PREFERENCES as readonly string[]).includes(raw) ? (raw as ThemePreference) : null;
}

export function parseLocalePreference(raw: string | null): Locale | null {
  return raw !== null && (SUPPORTED_LOCALES as readonly string[]).includes(raw) ? (raw as Locale) : null;
}

export function parseReduceTransparency(raw: string | null): boolean | null {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return null;
}

export function detectBrowserLocale(languages?: readonly string[]): Locale {
  const source = languages ?? (typeof navigator !== 'undefined' ? navigator.languages : []);
  const list = Array.isArray(source) && source.length > 0 ? source : [];
  for (const raw of list) {
    const code = String(raw).toLowerCase();
    if (code === 'zh' || code.startsWith('zh-')) return 'zh-CN';
    if (code === 'en' || code.startsWith('en-')) return 'en';
  }
  return DEFAULT_LOCALE;
}

export function prefersReducedTransparency(): boolean {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
  } catch {
    return false;
  }
}

/** Mirrors the boot script's sanitization for callers that mount without it. */
export function sanitizeStoredPreferences(): void {
  const themeRaw = safeGetItem(STORAGE_KEYS.theme);
  if (themeRaw !== null && parseThemePreference(themeRaw) === null) safeRemoveItem(STORAGE_KEYS.theme);
  const reduceRaw = safeGetItem(STORAGE_KEYS.reduceTransparency);
  if (reduceRaw !== null && parseReduceTransparency(reduceRaw) === null) safeRemoveItem(STORAGE_KEYS.reduceTransparency);
  const localeRaw = safeGetItem(STORAGE_KEYS.locale);
  if (localeRaw !== null && parseLocalePreference(localeRaw) === null) safeRemoveItem(STORAGE_KEYS.locale);
}
