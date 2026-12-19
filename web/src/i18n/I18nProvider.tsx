import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  DEFAULT_LOCALE,
  STORAGE_KEYS,
  SUPPORTED_LOCALES,
  resolveLocalePreference,
  safeGetItem,
  safeSetItem,
  type Locale,
} from '../theme/preferences';
import { createTranslator, type Translate } from './translate';

interface I18nContextValue {
  readonly locale: Locale;
  readonly setLocale: (locale: Locale) => void;
  readonly t: Translate;
  readonly formatNumber: (value: number) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readInitialLocale(): Locale {
  const stored = safeGetItem(STORAGE_KEYS.locale);
  const languages = typeof navigator !== 'undefined' && Array.isArray(navigator.languages) ? navigator.languages : [];
  const language = typeof navigator !== 'undefined' && typeof navigator.language === 'string' ? navigator.language : '';
  return resolveLocalePreference(stored, languages, language, SUPPORTED_LOCALES, DEFAULT_LOCALE);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(readInitialLocale);
  const t = useMemo(() => createTranslator(locale), [locale]);
  const formatNumber = useCallback((value: number) => new Intl.NumberFormat(locale).format(value), [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    safeSetItem(STORAGE_KEYS.locale, next);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.title = t('app.title');
  }, [locale, t]);

  const value = useMemo<I18nContextValue>(() => ({ locale, setLocale, t, formatNumber }), [locale, setLocale, t, formatNumber]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n must be used inside I18nProvider');
  return value;
}
