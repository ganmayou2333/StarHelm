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
 * Shared language resolution used by both the first-paint script and I18nProvider.
 * It is serialized into the inline boot script, so it must remain self-contained.
 */
export function resolveLocalePreference(
  stored: string | null | undefined,
  languages: readonly string[] | null | undefined,
  language: string | null | undefined,
  supportedLocales: readonly Locale[],
  defaultLocale: Locale,
): Locale {
  if (typeof stored === 'string' && (supportedLocales as readonly string[]).includes(stored)) {
    return stored as Locale;
  }
  const candidates: string[] = [];
  if (Array.isArray(languages) && languages.length > 0) {
    for (let index = 0; index < languages.length; index += 1) candidates.push(String(languages[index]));
  } else if (typeof language === 'string' && language.length > 0) {
    candidates.push(language);
  }
  for (let index = 0; index < candidates.length; index += 1) {
    const code = candidates[index].toLowerCase();
    if (code === 'zh' || code.indexOf('zh-') === 0) return 'zh-CN';
    if (code === 'en' || code.indexOf('en-') === 0) return 'en';
  }
  return defaultLocale;
}

/**
 * Self-contained first-paint preference resolver. Its source is serialized into
 * web/skeleton/index.html by vite.skeleton.config.ts; locale resolution is
 * injected as the shared resolver argument so both phases cannot drift.
 */
export function bootPreferences(
  config: BootPreferenceConfig,
  localeResolver: (
    stored: string | null | undefined,
    languages: readonly string[] | null | undefined,
    language: string | null | undefined,
    supportedLocales: readonly Locale[],
    defaultLocale: Locale,
  ) => Locale,
): void {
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
  const storedLocale = read(localeKey);
  let browsers: readonly string[] = [];
  let browserLanguage = '';
  try {
    browsers = Array.isArray(navigator.languages) ? navigator.languages : [];
    browserLanguage = typeof navigator.language === 'string' ? navigator.language : '';
  } catch {
    browsers = [];
    browserLanguage = '';
  }
  const locale = localeResolver(storedLocale, browsers, browserLanguage, config.locales, config.defaultLocale);
  if (storedLocale !== null && storedLocale !== locale) remove(localeKey);
  root.lang = locale;
}

export function createPreferenceBootScript(): string {
  const resolverSource = resolveLocalePreference.toString();
  const bootSource = bootPreferences.toString();
  return (
    '(function(){\n' +
    '  const resolveLocalePreference = ' + resolverSource + ';\n' +
    '  (' + bootSource + ')(' + JSON.stringify(BOOT_PREFERENCE_CONFIG) + ', resolveLocalePreference);\n' +
    '})();'
  );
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

export function detectBrowserLocale(languages?: readonly string[], language?: string): Locale {
  const navLanguages = languages ?? (typeof navigator !== 'undefined' ? navigator.languages : []);
  const navLanguage = language ?? (typeof navigator !== 'undefined' ? navigator.language : '');
  return resolveLocalePreference(null, navLanguages, navLanguage, SUPPORTED_LOCALES, DEFAULT_LOCALE);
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
