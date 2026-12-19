import { useEffect, useState, type CSSProperties } from 'react';
import { Field, Input, SegmentGroup, Switch } from '@chakra-ui/react';
import { useTheme } from 'next-themes';
import { ACCENT_PRESETS, presetColor } from '../theme/accent';
import { useAppearance } from '../theme/AppearanceProvider';
import { useI18n } from '../i18n/I18nProvider';
import type { MessageKey } from '../i18n/translate';
import type { Locale } from '../theme/preferences';

const ACCENT_LABEL_KEYS: Record<string, MessageKey> = {
  graphite: 'prefs.accent.graphite',
  teal: 'prefs.accent.teal',
  ocean: 'prefs.accent.ocean',
  rose: 'prefs.accent.rose',
};

const THEME_OPTIONS = [
  { value: 'system', labelKey: 'prefs.theme.system' },
  { value: 'light', labelKey: 'prefs.theme.light' },
  { value: 'dark', labelKey: 'prefs.theme.dark' },
] as const;

export function PreferencesPanel() {
  const { theme, setTheme } = useTheme();
  const {
    accentChoice,
    selectPreset,
    selectCustom,
    resolvedAccent,
    resolvedTheme,
    reducedTransparency,
    setReducedTransparency,
    systemReducedTransparency,
  } = useAppearance();
  const { locale, setLocale, t, formatNumber } = useI18n();
  const [hexDraft, setHexDraft] = useState(resolvedAccent);
  const [hexError, setHexError] = useState('');

  useEffect(() => {
    setHexDraft(resolvedAccent);
    setHexError('');
  }, [resolvedAccent]);

  const themeValue = theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';

  function applyCustom(value: string): void {
    const trimmed = value.trim();
    if (selectCustom(trimmed)) {
      setHexError('');
      return;
    }
    setHexError(t('prefs.accent.customError'));
  }

  function handleHexCommit(): void {
    const trimmed = hexDraft.trim();
    if (selectCustom(trimmed)) {
      setHexError('');
    } else {
      setHexError(t('prefs.accent.customError'));
    }
  }

  return (
    <section className="sh-prefs" aria-label={t('prefs.title')} data-testid="preferences-panel">
      <h2 className="sh-prefs-title">{t('prefs.title')}</h2>

      <div className="sh-prefs-group">
        <p className="sh-prefs-label">{t('prefs.theme')}</p>
        <SegmentGroup.Root
          className="sh-segment"
          value={themeValue}
          onValueChange={(details) => {
            if (details.value === 'system' || details.value === 'light' || details.value === 'dark') {
              setTheme(details.value);
            }
          }}
          data-testid="theme-segment"
        >
          <SegmentGroup.Indicator className="sh-segment-indicator" />
          {THEME_OPTIONS.map(({ value, labelKey }) => (
            <SegmentGroup.Item key={value} value={value} className="sh-segment-item" data-testid={'theme-' + value}>
              <SegmentGroup.ItemText>{t(labelKey)}</SegmentGroup.ItemText>
              <SegmentGroup.ItemHiddenInput />
            </SegmentGroup.Item>
          ))}
        </SegmentGroup.Root>
      </div>

      <div className="sh-prefs-group">
        <p className="sh-prefs-label">{t('prefs.accent')}</p>
        <div className="sh-accent-grid">
          {ACCENT_PRESETS.map((preset) => {
            const selected = accentChoice.kind === 'preset' && accentChoice.id === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className="sh-accent-swatch"
                aria-pressed={selected}
                data-testid={'accent-' + preset.id}
                onClick={() => selectPreset(preset.id)}
              >
                <span
                  className="sh-swatch-dot"
                  style={{ '--swatch-color': presetColor(preset, resolvedTheme) } as CSSProperties}
                  aria-hidden="true"
                />
                <span className="sh-accent-swatch-name">{t(ACCENT_LABEL_KEYS[preset.id] ?? 'prefs.accent.graphite')}</span>
              </button>
            );
          })}
        </div>

        <Field.Root invalid={hexError !== ''}>
          <Field.Label className="sh-prefs-label" htmlFor="custom-accent-input">
            {t('prefs.accent.custom')}
          </Field.Label>
          <div className="sh-custom-row">
            <input
              type="color"
              className="sh-color-input"
              aria-label={t('prefs.accent.custom')}
              data-testid="custom-accent-color"
              value={resolvedAccent}
              onChange={(event) => {
                setHexDraft(event.target.value);
                applyCustom(event.target.value);
              }}
            />
            <Input
              id="custom-accent-input"
              className="sh-input"
              data-testid="custom-accent-input"
              value={hexDraft}
              placeholder={t('prefs.accent.customPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setHexDraft(event.target.value);
                if (hexError !== '') setHexError('');
              }}
              onBlur={handleHexCommit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleHexCommit();
                }
              }}
              aria-invalid={hexError !== ''}
            />
          </div>
          {hexError !== '' ? (
            <Field.ErrorText data-testid="custom-accent-error" role="alert">
              {hexError}
            </Field.ErrorText>
          ) : null}
        </Field.Root>
      </div>

      <div className="sh-prefs-group">
        <Switch.Root
          className="sh-switch-root"
          checked={reducedTransparency}
          disabled={systemReducedTransparency}
          onCheckedChange={(details) => setReducedTransparency(details.checked)}
          data-testid="reduce-transparency"
        >
          <div className="sh-switch-row">
            <Switch.HiddenInput />
            <Switch.Control className="sh-switch-control">
              <Switch.Thumb className="sh-switch-thumb" />
            </Switch.Control>
            <span className="sh-switch-copy">
              <Switch.Label className="sh-switch-label">{t('prefs.reduceTransparency')}</Switch.Label>
              <span className="sh-prefs-hint">
                {systemReducedTransparency ? t('prefs.reduceTransparencySystem') : t('prefs.reduceTransparencyHint')}
              </span>
            </span>
          </div>
        </Switch.Root>
      </div>

      <div className="sh-prefs-group">
        <p className="sh-prefs-label">{t('prefs.language')}</p>
        <SegmentGroup.Root
          className="sh-segment"
          value={locale}
          onValueChange={(details) => {
            if (details.value === 'zh-CN' || details.value === 'en') {
              setLocale(details.value as Locale);
            }
          }}
          data-testid="locale-segment"
        >
          <SegmentGroup.Indicator className="sh-segment-indicator" />
          <SegmentGroup.Item value="zh-CN" className="sh-segment-item" data-testid="locale-zh-CN">
            <SegmentGroup.ItemText>{t('prefs.language.zh-CN')}</SegmentGroup.ItemText>
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
          <SegmentGroup.Item value="en" className="sh-segment-item" data-testid="locale-en">
            <SegmentGroup.ItemText>{t('prefs.language.en')}</SegmentGroup.ItemText>
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
        </SegmentGroup.Root>
        <p className="sh-prefs-hint">{t('common.languageSample', { value: formatNumber(1234) })}</p>
      </div>

      <p className="sh-prefs-note">{t('prefs.note')}</p>
    </section>
  );
}
