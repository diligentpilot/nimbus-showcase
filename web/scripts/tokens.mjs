// Single source of truth for theme token VALUES (hex). src/styles/tokens.css is generated from this by scripts/contrast.mjs --write.
// v2 "Cloud" palette (docs/design/v2/DESIGN-NOTES.md, home-welcome.html). No navy: light is ink-on-sky, dark is a soft slate night.
export const light = {
  background: '#EEF8FE', foreground: '#2A2E35',
  card: '#FFFFFF', 'card-foreground': '#2A2E35',
  popover: '#FFFFFF', 'popover-foreground': '#2A2E35',
  primary: '#276FA2', 'primary-foreground': '#FFFFFF',
  secondary: '#EEF3F7', 'secondary-foreground': '#2A2E35',
  muted: '#F3F7FA', 'muted-foreground': '#4B5563',
  accent: '#DCEEF9', 'accent-foreground': '#1F5F8E',
  sky: '#B5DEF7', 'sky-foreground': '#2A2E35',
  warm: '#FFD9B8', 'warm-foreground': '#6B3C12', butter: '#FFE9A8', 'butter-foreground': '#5C4509',
  destructive: '#B3382C', 'destructive-foreground': '#FFFFFF',
  success: '#25684A', 'success-soft': '#DDF1E7', 'success-soft-foreground': '#1E6244',
  warning: '#8A4A17', 'warning-soft': '#FFE9D6', 'warning-soft-foreground': '#8A4A17',
  danger: '#B3382C', 'danger-soft': '#FCE4E1', 'danger-soft-foreground': '#9B2C22',
  info: '#1F5F8E', 'info-soft': '#DCEEF9', 'info-soft-foreground': '#1F5F8E',
  border: '#E2E9F0', input: '#76818F', ring: '#276FA2',
  'sky-text': '#4B5563', 'chart-1': '#276FA2', 'chart-2': '#5A9BC2', 'chart-3': '#2A2E35', 'chart-4': '#C8641A', 'chart-5': '#25684A',
};
export const dark = {
  background: '#1E232B', foreground: '#F4F7FB',
  card: '#262C36', 'card-foreground': '#F4F7FB',
  popover: '#2A313C', 'popover-foreground': '#F4F7FB',
  primary: '#9DD2F3', 'primary-foreground': '#1E2735',
  secondary: '#303847', 'secondary-foreground': '#E2E8F2',
  muted: '#2A313C', 'muted-foreground': '#C9D2E0',
  accent: '#33445A', 'accent-foreground': '#E6F3FF',
  sky: '#9DD2F3', 'sky-foreground': '#1E2735',
  warm: '#5A4A44', 'warm-foreground': '#FFD9B8', butter: '#5A4F2E', 'butter-foreground': '#FFE9A8',
  destructive: '#FF9A90', 'destructive-foreground': '#2A0707',
  success: '#8FD9B3', 'success-soft': '#27423A', 'success-soft-foreground': '#9BE0BC',
  warning: '#FFD0A6', 'warning-soft': '#4A3D38', 'warning-soft-foreground': '#FFD0A6',
  danger: '#FFB3AB', 'danger-soft': '#4A3236', 'danger-soft-foreground': '#FFB3AB',
  info: '#A9D6F2', 'info-soft': '#2F4258', 'info-soft-foreground': '#A9D6F2',
  border: '#3A4354', input: '#8592A8', ring: '#9DD2F3',
  'sky-text': '#E2E8F2', 'chart-1': '#9DD2F3', 'chart-2': '#6A9FC4', 'chart-3': '#F4F7FB', 'chart-4': '#FFB27A', 'chart-5': '#8FD9B3',
};
// [foreground token, background token, minimum ratio]
export const pairs = [
  ['foreground', 'background', 4.5], ['sky-text', 'background', 4.5], ['foreground', 'card', 4.5], ['foreground', 'muted', 4.5],
  ['card-foreground', 'card', 4.5], ['popover-foreground', 'popover', 4.5],
  ['primary-foreground', 'primary', 4.5], ['primary', 'background', 4.5], ['primary', 'card', 4.5], ['primary', 'accent', 4.5],
  ['secondary-foreground', 'secondary', 4.5], ['accent-foreground', 'accent', 4.5], ['foreground', 'accent', 4.5],
  ['muted-foreground', 'background', 4.5], ['muted-foreground', 'card', 4.5], ['muted-foreground', 'muted', 4.5], ['muted-foreground', 'accent', 4.5], ['muted-foreground', 'secondary', 4.5],
  ['sky-foreground', 'sky', 4.5], ['warm-foreground', 'warm', 4.5], ['butter-foreground', 'butter', 4.5],
  ['destructive-foreground', 'destructive', 4.5], ['destructive', 'card', 4.5],
  ['success', 'card', 4.5], ['warning', 'card', 4.5], ['danger', 'card', 4.5], ['info', 'card', 4.5],
  ['success-soft-foreground', 'success-soft', 4.5], ['warning-soft-foreground', 'warning-soft', 4.5],
  ['danger-soft-foreground', 'danger-soft', 4.5], ['info-soft-foreground', 'info-soft', 4.5],
  // non-text (WCAG 1.4.11, 3:1)
  ['ring', 'background', 3], ['ring', 'card', 3], ['ring', 'muted', 3],
  ['input', 'card', 3], ['input', 'background', 3],
  ['chart-1', 'card', 3], ['chart-2', 'card', 3], ['chart-3', 'card', 3], ['chart-4', 'card', 3], ['chart-5', 'card', 3],
];
// Tile surfaces: white 94% (light) / slate 92% (dark) over the sky. [rgb, alpha]
export const tile = { light: { rgb: [255, 255, 255], a: 0.94 }, dark: { rgb: [40, 47, 60], a: 0.92 } };
