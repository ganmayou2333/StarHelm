import { en } from './messages/en';
import { zhCN, type MessageKey } from './messages/zh-CN';
import type { Locale } from '../theme/preferences';

export type { MessageKey };

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  'zh-CN': zhCN,
  en,
};

export function formatMessage(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
  });
}

export function lookupMessage(locale: Locale, key: string): string | undefined {
  const active = MESSAGES[locale] as Record<string, string> | undefined;
  if (active && Object.prototype.hasOwnProperty.call(active, key)) return active[key];
  if (Object.prototype.hasOwnProperty.call(zhCN, key)) return (zhCN as Record<string, string>)[key];
  return undefined;
}

export function createTranslator(locale: Locale): Translate {
  return (key, params) => {
    const template = lookupMessage(locale, key);
    if (template === undefined) {
      if (import.meta.env.DEV) console.warn('[i18n] missing message:', locale, key);
      return key;
    }
    return formatMessage(template, params);
  };
}
