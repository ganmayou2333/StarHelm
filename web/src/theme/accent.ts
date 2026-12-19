export type ThemeMode = 'light' | 'dark';

export interface AccentPreset {
  readonly id: string;
  readonly name: string;
  readonly light: string;
  readonly dark: string;
}

export type AccentChoice = { kind: 'preset'; id: string } | { kind: 'custom'; color: string };

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: 'graphite', name: '石墨', light: '#1f2226', dark: '#e8e8e5' },
  { id: 'teal', name: '松石', light: '#0e766e', dark: '#5dc9b8' },
  { id: 'ocean', name: '海蓝', light: '#1d5fa0', dark: '#7cb4f5' },
  { id: 'rose', name: '玫瑰', light: '#a23a5a', dark: '#f08fae' },
];

export const DEFAULT_ACCENT_CHOICE: AccentChoice = { kind: 'preset', id: 'graphite' };
export const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function normalizeHex(value: string): string | null {
  const trimmed = value.trim();
  if (!HEX_COLOR.test(trimmed)) return null;
  const hex = trimmed.slice(1).toLowerCase();
  if (hex.length === 3) return '#' + hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  return '#' + hex;
}

function channel(hex: string, offset: number): number {
  return parseInt(hex.slice(offset, offset + 2), 16) / 255;
}

export function relativeLuminance(hex: string): number {
  const value = normalizeHex(hex) ?? '#000000';
  const channels = [channel(value, 1), channel(value, 3), channel(value, 5)].map((c) =>
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4),
  );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const high = Math.max(la, lb);
  const low = Math.min(la, lb);
  return (high + 0.05) / (low + 0.05);
}

function toHex(rgb: readonly number[]): string {
  return (
    '#' +
    rgb
      .map((n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0'))
      .join('')
  );
}

function rgbOf(hex: string): [number, number, number] {
  const value = normalizeHex(hex) ?? '#000000';
  return [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16)];
}

export function mix(from: string, to: string, amount: number): string {
  const a = rgbOf(from);
  const b = rgbOf(to);
  const t = Math.max(0, Math.min(1, amount));
  return toHex([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
}

/** Picks the higher-contrast ink, adding pure black fallback for narrow mid-tone band. */
export function accentInk(accent: string): string {
  const white = contrastRatio('#ffffff', accent);
  const dark = contrastRatio('#0d0f12', accent);
  const best = white >= dark ? { color: '#ffffff', ratio: white } : { color: '#0d0f12', ratio: dark };
  if (best.ratio >= 4.5) return best.color;
  const black = contrastRatio('#000000', accent);
  return black > best.ratio ? '#000000' : best.color;
}

/**
 * Keeps an accent visible against a surface. A very light accent on paper and a
 * very dark accent on night both get a readable focus ring by blending toward
 * whichever ink contrasts with the surrounding surface until it clears the bar.
 */
export function ensureContrast(accent: string, surface: string, minimum = 3): string {
  return ensureContrastAcross(accent, [surface], minimum);
}

/** Checks every surface the control can sit on, including raised, hover and panel surfaces. */
export function ensureContrastAcross(accent: string, surfaces: readonly string[], minimum: number): string {
  const meets = (candidate: string): boolean => surfaces.every((surface) => contrastRatio(candidate, surface) >= minimum);
  if (meets(accent)) return accent;
  const target = relativeLuminance(surfaces[0]) > 0.42 ? '#000000' : '#ffffff';
  for (let step = 1; step <= 20; step += 1) {
    const candidate = mix(accent, target, step / 20);
    if (meets(candidate)) return candidate;
  }
  return target;
}

export interface AccentTokens {
  readonly accent: string;
  readonly ink: string;
  readonly ring: string;
  readonly tint: string;
  readonly edge: string;
}

export interface BaseSurface {
  readonly surface: string;
  readonly ink: string;
}

export const BASE_SURFACES: Record<ThemeMode, BaseSurface> = {
  light: { surface: '#fbfbfc', ink: '#18191b' },
  dark: { surface: '#18191b', ink: '#efefee' },
};

/** Every solid/translucent base surface a control or edge can sit on in each theme. */
export const THEME_SURFACES: Record<ThemeMode, readonly string[]> = {
  light: ['#ffffff', '#fbfbfc', '#f2f2f3', '#ededee', '#e9e9ea', '#e4e4e5', '#f7f7f5'],
  dark: ['#18191b', '#111213', '#131415', '#1f2124', '#232528', '#1b1c1f'],
};

export function accentTokens(accent: string, theme: ThemeMode): AccentTokens {
  const base = BASE_SURFACES[theme];
  const ink = accentInk(accent);
  const ring = ensureContrastAcross(accent, THEME_SURFACES[theme], 3);
  const tint = mix(base.surface, accent, theme === 'light' ? 0.12 : 0.2);
  // The selected nav row draws its 2px edge over the tint background itself.
  const edge = ensureContrastAcross(accent, [...THEME_SURFACES[theme], tint], 3.2);
  return { accent, ink, ring, tint, edge };
}

export function presetColor(preset: AccentPreset, theme: ThemeMode): string {
  return theme === 'light' ? preset.light : preset.dark;
}

export function parseAccentChoice(raw: string | null): AccentChoice {
  if (raw !== null && raw !== '') {
    try {
      const parsed = JSON.parse(raw) as Partial<AccentChoice> & { id?: unknown };
      if (parsed.kind === 'preset' && typeof parsed.id === 'string' && ACCENT_PRESETS.some((item) => item.id === parsed.id)) {
        return { kind: 'preset', id: parsed.id };
      }
      if (parsed.kind === 'custom') {
        const hex = normalizeHex(String((parsed as { color?: unknown }).color ?? ''));
        if (hex) return { kind: 'custom', color: hex };
      }
    } catch {
      // Fall through to default accent.
    }
  }
  return DEFAULT_ACCENT_CHOICE;
}

export function formatContrast(value: number): string {
  return value.toFixed(2) + ':1';
}
