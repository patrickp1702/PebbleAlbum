/**
 * SVG Studio uses Pebble's design tokens (CSS variables in src/style.css → the
 * same `pebble-*` utilities), so the tool looks like part of the same family.
 * The token map is duplicated from the root tailwind.config.js (ESM, cannot be
 * required from here); keep the two in step.
 */
const path = require('node:path');

const token = (name) => `rgb(var(--ui-${name}) / <alpha-value>)`;
const repo = path.resolve(__dirname, '../..');

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'src/**/*.{vue,ts}'),
    path.join(repo, 'src/components/ui/**/*.{vue,ts}'),
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        pebble: {
          bg: token('canvas'),
          surface: token('panel'),
          'surface-2': token('raised'),
          hover: token('hover'),
          pressed: token('pressed'),
          border: token('border'),
          'border-strong': token('border-strong'),
          text: token('text'),
          'text-dim': token('text-dim'),
          'text-off': token('text-off'),
          accent: token('accent'),
          'accent-hover': token('accent-hover'),
          'accent-pressed': token('accent-pressed'),
          'accent-soft': token('accent-text'),
          'on-accent': token('on-accent'),
          success: token('success'),
          warning: token('warning'),
          'on-warning': token('on-warning'),
          danger: token('danger'),
          'danger-fill': token('danger-fill'),
        },
      },
      fontFamily: {
        ui: ['system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
      },
      fontSize: {
        '2xs': ['11px', { lineHeight: '15px' }],
        xs: ['12px', { lineHeight: '16px' }],
        sm: ['13px', { lineHeight: '18px' }],
        base: ['14px', { lineHeight: '20px' }],
        lg: ['16px', { lineHeight: '22px' }],
        xl: ['20px', { lineHeight: '26px' }],
        '2xl': ['24px', { lineHeight: '30px' }],
      },
      borderRadius: { sm: '3px', DEFAULT: '4px', md: '6px', lg: '8px', xl: '10px', '2xl': '12px' },
      boxShadow: { pop: 'var(--ui-shadow-pop)', modal: 'var(--ui-shadow-modal)' },
      transitionDuration: { DEFAULT: '120ms' },
    },
  },
  plugins: [],
};
