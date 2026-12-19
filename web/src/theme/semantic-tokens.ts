import { defineSemanticTokens } from '@chakra-ui/react';

const light = (value: string, dark: string) => ({ value: { _light: value, _dark: dark } });

export const semanticTokens = defineSemanticTokens({
  colors: {
    bg: {
      DEFAULT: light('#ffffff', '#1f2124'),
      canvas: light('#fbfbfc', '#18191b'),
      sidebar: light('#ededee', '#111213'),
      panel: light('#f2f2f3', '#131415'),
      raised: light('#ffffff', '#1f2124'),
      sunken: light('#e9e9ea', '#111214'),
      hover: light('#e4e4e5', '#232528'),
      code: light('#f1f1f2', '#0f1012'),
      subtle: light('#f2f2f3', '#131415'),
      muted: light('#e9e9ea', '#111214'),
      emphasized: light('#e4e4e5', '#232528'),
      scrim: { value: 'rgba(10, 11, 13, 0.36)' },
    },
    fg: {
      DEFAULT: light('#18191b', '#efefee'),
      secondary: light('#3f4247', '#c9cbcf'),
      muted: light('#5f6369', '#9a9da4'),
      subtle: light('#85898f', '#74787f'),
    },
    border: {
      DEFAULT: light('#e1e1e3', '#2a2c30'),
      subtle: light('#ececee', '#202226'),
      strong: light('#cbcbce', '#3d4046'),
    },
    status: {
      done: light('#126b32', '#6fcf97'),
      running: light('#1a5fd0', '#79a8ff'),
      waiting: light('#8a5a00', '#e0a84b'),
      failed: light('#b42318', '#ff8f84'),
      stopped: light('#5f6369', '#9a9da4'),
    },
    glass: {
      bg: light('rgba(251, 251, 252, 0.70)', 'rgba(24, 25, 27, 0.64)'),
      strong: light('rgba(255, 255, 255, 0.82)', 'rgba(31, 33, 36, 0.80)'),
      solid: light('#f7f7f5', '#1b1c1f'),
      solidStrong: light('#ffffff', '#232528'),
      border: light('rgba(24, 25, 27, 0.14)', 'rgba(255, 255, 255, 0.14)'),
      highlight: light('rgba(255, 255, 255, 0.94)', 'rgba(255, 255, 255, 0.14)'),
    },
    accent: {
      solid: { value: 'var(--starhelm-accent)' },
      ink: { value: 'var(--starhelm-accent-ink)' },
      ring: { value: 'var(--starhelm-accent-ring)' },
      tint: { value: 'var(--starhelm-accent-tint)' },
      edge: { value: 'var(--starhelm-accent-edge)' },
    },
  },
  shadows: {
    control: {
      value: {
        _light: 'inset 0 1px 0 rgba(255,255,255,0.94), 0 1px 2px rgba(0,0,0,0.04)',
        _dark: 'inset 0 1px 0 rgba(255,255,255,0.14), 0 1px 2px rgba(0,0,0,0.04)',
      },
    },
    glass: {
      value: {
        _light:
          'inset 0 1px 0 rgba(255,255,255,0.94), 0 14px 36px rgba(22,24,28,0.14), 0 2px 6px rgba(22,24,28,0.06)',
        _dark:
          'inset 0 1px 0 rgba(255,255,255,0.14), 0 16px 40px rgba(0,0,0,0.42), 0 2px 8px rgba(0,0,0,0.24)',
      },
    },
    drawerStart: { value: '18px 0 44px rgba(0,0,0,0.22)' },
    drawerEnd: { value: '-18px 0 44px rgba(0,0,0,0.22)' },
  },
});
