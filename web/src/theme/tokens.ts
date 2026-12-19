import { defineTokens } from '@chakra-ui/react';

export const tokens = defineTokens({
  fonts: {
    body: {
      value:
        '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    },
    mono: {
      value: '"Cascadia Mono", "Cascadia Code", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
    },
  },
  fontSizes: {
    ui: {
      caption: { value: '0.6875rem' },
      label: { value: '0.75rem' },
      control: { value: '0.8125rem' },
      body: { value: '0.875rem' },
      reading: { value: '0.9375rem' },
      input: { value: '1rem' },
      title: { value: '1.0625rem' },
      heading: { value: '1.125rem' },
    },
  },
  lineHeights: {
    ui: {
      tight: { value: '1.25' },
      snug: { value: '1.35' },
      normal: { value: '1.5' },
      relaxed: { value: '1.6' },
      reading: { value: '1.72' },
      code: { value: '1.55' },
    },
  },
  fontWeights: {
    regular: { value: '400' },
    medium: { value: '500' },
    semibold: { value: '600' },
    strong: { value: '650' },
    bold: { value: '700' },
  },
  radii: {
    xs: { value: '4px' },
    sm: { value: '6px' },
    md: { value: '8px' },
    lg: { value: '10px' },
    xl: { value: '12px' },
    '2xl': { value: '16px' },
    '3xl': { value: '20px' },
    full: { value: '999px' },
  },
  durations: {
    fast: { value: '120ms' },
    base: { value: '170ms' },
    medium: { value: '200ms' },
    slow: { value: '260ms' },
  },
  easings: {
    standard: { value: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
    exit: { value: 'cubic-bezier(0.4, 0, 1, 1)' },
  },
  blurs: {
    glass: { value: '28px' },
    glassStrong: { value: '30px' },
  },
  spacing: {
    ui: {
      hair: { value: '2px' },
      '1': { value: '4px' },
      '2': { value: '8px' },
      '3': { value: '12px' },
      '4': { value: '16px' },
      '5': { value: '20px' },
      '6': { value: '24px' },
      '7': { value: '28px' },
      '8': { value: '32px' },
      '9': { value: '36px' },
      '10': { value: '40px' },
      '11': { value: '44px' },
      '12': { value: '48px' },
      '14': { value: '56px' },
      '15': { value: '60px' },
    },
  },
  sizes: {
    layout: {
      sidebar: { value: '248px' },
      sidebarCompact: { value: '224px' },
      panel: { value: '320px' },
      panelCompact: { value: '284px' },
      drawerStart: { value: '320px' },
      drawerEnd: { value: '360px' },
      dialog: { value: '460px' },
      menuMin: { value: '220px' },
      menuMax: { value: '320px' },
      toolbar: { value: '60px' },
      toolbarMobile: { value: '56px' },
      reading: { value: '720px' },
      composer: { value: '760px' },
      touch: { value: '44px' },
    },
  },
});
